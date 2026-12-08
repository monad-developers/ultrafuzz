import { createHash, randomBytes } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { Console, Context, type Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import type { Config } from "./config"
import { type CopiedPath, unpackDockerCopy } from "./docker-archive"
import { type DockerAnswer, type DockerArguments, DockerCli, type DockerCommand } from "./docker-cli"
import {
  admitStagedInputs,
  type CancelAnswer,
  type Executor,
  ExecutorFailure,
  jobAtHandOver,
  type Launched,
  LaunchNotStarted,
  LaunchUnconfirmed,
  notConfigured,
  type Observation,
  type OmittedOutput,
  PackageRoot,
  recordOfItsStore,
  reportUnusableRecord,
  type RemovedResource,
  retained,
  retainedWhileRuntimeRuns,
  RUN_ID_REFUSED,
  type RunResource,
  RUN_STORE_MOUNT,
  stageRuntime,
  STORED_RECORD_MAX_BYTES,
  type StoredRecordFile,
  storedRunRecord,
  type StoreFailure,
  type StoreIdentity,
  type StoreToRemove,
  type Submission,
  tarOfDirectory,
  unusableStoredRecord,
  withOutcome,
  WORKER_COMMAND,
  workerBundleMissing
} from "./executor"
import { BYTES_PER_MEBIBYTE, copyWholeTree, failInSystemWords, isFile, removeWholeTree, sizeOfRegularFile, textWithByteOrderMarkKept } from "./files"
import { redactedSentence } from "./redaction"
import { checked, type ExecutorRecord, type ExecutorResources, isRunId, RunId, RunRecord } from "./types"

const RUN_ID_LABEL = "ultrafuzz.run"
const RECORD_SCHEMA_LABEL = "ultrafuzz.schema"
const READER_RUN_ID_LABEL = "ultrafuzz.reader"
const DOCKERFILE_SHA256_LABEL = "ultrafuzz.dockerfile"

export const CleanupTimeLimit = Context.Reference<Duration.Input>("ultrafuzz/Docker/CleanupTimeLimit", {
  defaultValue: () => "30 seconds"
})

const RECORD_SCHEMA = RunRecord.fields.schema.literal
const SIGTERM_TO_SIGKILL_SECONDS = 300
const CONTAINER_TIMER_MARGIN_SECONDS = 120
const TAR_OVERHEAD_ALLOWANCE_BYTES = BYTES_PER_MEBIBYTE
const RECORD_ARCHIVE_MAX_BYTES = STORED_RECORD_MAX_BYTES + TAR_OVERHEAD_ALLOWANCE_BYTES
const READABLE_BY_EVERY_USER = 0o644
const FAILURE_DETAIL_CHARACTERS = 2000

const DOCKER_RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const CONTAINER_ID = /^[a-f0-9]{12,64}$/
const FULL_CONTAINER_ID = /^[a-f0-9]{64}$/
const VERBS_OF_TWO_WORDS = ["container", "volume", "image"]

const DAEMON_DID_NOT_ANSWER = /cannot connect to the docker daemon|docker daemon socket|error during connect/i
const NO_SUCH_CONTAINER = /no such (container|object)/i
const NO_SUCH_VOLUME = /no such volume/i
const NO_SUCH_CP_SOURCE = /no such container:path|could not find the file|no such file or directory/i

const HOST_CAPACITY_FORMAT = "{{.NCPU}} {{.MemTotal}} {{.OSType}}"
const CONTAINER_FORMAT = `{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "${RUN_ID_LABEL}"}}`
const VOLUME_OWNER_FORMAT = `{{index .Labels "${RUN_ID_LABEL}"}}`
const LABELLED_VOLUME_FORMAT = `{{.Name}} {{.Label "${RUN_ID_LABEL}"}}`
const STORE_FORMAT = `{{.Name}} {{.CreatedAt}} {{index .Labels "${RUN_ID_LABEL}"}} {{index .Labels "${RECORD_SCHEMA_LABEL}"}}`
const STORE_FORMAT_FIELDS = 4

const START_AS_ROOT = ["--user", "0:0"]
const INIT_REAPS_ORPHANS = "--init"
const SHOWN_ON_STDERR = { _tag: "ShownOnStderr" } as const

class DockerFailure extends Schema.TaggedError<DockerFailure>()("DockerFailure", { message: Schema.String }) {}

const failed = (message: string): DockerFailure => new DockerFailure({ message })

type DockerRecord = Extract<ExecutorRecord, { name: "docker" }>

const DockerResourceName = Schema.String.check(Schema.isPattern(DOCKER_RESOURCE_NAME))

const hasSafeDockerNames = checked(Schema.Struct({
  id: RunId,
  executor: Schema.Struct({ container_name: DockerResourceName, volume_name: DockerResourceName })
}))

const isDockerResourceName = Schema.is(DockerResourceName)

const handlesOf = (record: RunRecord): Result.Result<DockerRecord, DockerFailure> => {
  if (record.executor.name !== "docker") return Result.fail(failed(`Run ${record.id} belongs to the ${record.executor.name} executor, not Docker.`))
  if (!hasSafeDockerNames(record)) return Result.fail(failed(`Run ${record.id} has invalid Docker resource names.`))
  return Result.succeed(record.executor)
}

interface ClientExit {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const OUTPUT_LIMIT_EXIT_CODE = 1

const exitOf = (answer: DockerAnswer): ClientExit =>
  answer._tag === "Exited" ? answer : { code: OUTPUT_LIMIT_EXIT_CODE, stdout: "", stderr: answer.stderr }

const verbOf = (args: DockerArguments): string => VERBS_OF_TWO_WORDS.includes(args[0]) ? args.slice(0, 2).join(" ") : args[0]

const failureOf = (args: DockerArguments, exit: Pick<ClientExit, "code" | "stderr">): DockerFailure => {
  const detail = exit.stderr.trim().slice(-FAILURE_DETAIL_CHARACTERS) || "no error output"
  return failed(
    DAEMON_DID_NOT_ANSWER.test(detail)
      ? `The Docker daemon did not answer. Start Docker, and check that this user may use it. Docker said: ${detail}`
      : `docker ${verbOf(args)} failed (exit ${exit.code}): ${detail}`
  )
}

const hostRefusal = (resources: ExecutorResources, info: ClientExit): DockerFailure | undefined => {
  const [cpus, bytes, os] = info.stdout.trim().split(/\s+/)
  if (info.code !== 0 || !(Number(cpus) > 0) || !(Number(bytes) > 0)) {
    const printed = info.stdout.trim() || "nothing"
    return failureOf(["info"], { code: info.code, stderr: info.stderr.trim() || `Cannot connect to the Docker daemon (docker info printed: ${printed})` })
  }
  if (os !== "linux") return failed(`This Docker Engine runs ${os} containers. Ultrafuzz needs Linux containers.`)
  if (resources.cpu > Number(cpus)) {
    return failed(`The Docker host has ${cpus} CPUs, but the run asks for ${resources.cpu}. Lower cpu under [docker] in ultrafuzz.toml.`)
  }
  const availableMib = Math.floor(Number(bytes) / BYTES_PER_MEBIBYTE)
  if (resources.memory_mib > availableMib) {
    return failed(
      `The Docker host has ${availableMib} MiB of memory, but the run asks for ${resources.memory_mib} MiB. Lower memory_mib under [docker] in ultrafuzz.toml.`
    )
  }
  return undefined
}

type Lifecycle = "never-started" | "alive" | "ended"

interface Container {
  readonly id: string
  readonly lifecycle: Lifecycle
  readonly exit: number
  readonly run: string
}

interface Owned {
  readonly what: "container" | "volume"
  readonly name: string
  readonly run: string
}

const notOfTheRun = (owned: Owned): string => `Docker ${owned.what} ${owned.name} does not carry the label of run ${owned.run}. It is left alone.`

const LIFECYCLE_OF_STATUS = new Map<string, Lifecycle>([["created", "never-started"], ["running", "alive"], ["paused", "alive"], ["restarting", "alive"]])

const lifecycleOf = (status: string): Lifecycle => LIFECYCLE_OF_STATUS.get(status) ?? "ended"

const containerOf = (inspection: { readonly answer: string; readonly name: string }): Result.Result<Container, DockerFailure> => {
  const [id, status, exit, run = ""] = inspection.answer.trim().split(/\s+/)
  if (!id || !status || !Number.isInteger(Number(exit))) {
    return Result.fail(failed(`docker container inspect returned an unexpected answer for ${inspection.name}.`))
  }
  return Result.succeed({ id, lifecycle: lifecycleOf(status), exit: Number(exit), run })
}

const keptContainer = (seen: {
  readonly found: Container
  readonly container: RunResource
  readonly docker: DockerRecord
  readonly run: string
}): RemovedResource | undefined => {
  const { container, docker, found, run } = seen
  if (found.run !== run) return retained(container, notOfTheRun({ what: "container", name: docker.container_name, run }))
  if (found.lifecycle === "alive") return retainedWhileRuntimeRuns(container, "the container still runs")
  const recorded = docker.runtime_id ?? ""
  return FULL_CONTAINER_ID.test(recorded) && recorded !== found.id
    ? retained(container, `Docker container ${docker.container_name} has ID ${found.id}, not ${recorded}. It is left alone.`)
    : undefined
}

interface VolumeLook {
  readonly identity: StoreIdentity
  readonly run: string
  readonly schema: string
}

const volumeLookOf = (inspection: { readonly answer: string; readonly name: string }): Result.Result<VolumeLook, DockerFailure> => {
  const fields = inspection.answer.replace(/\r?\n$/, "").split(" ")
  const [name, createdAt = "", run = "", schema = ""] = fields
  if (fields.length !== STORE_FORMAT_FIELDS || name !== inspection.name) {
    return Result.fail(failed(`docker volume inspect returned an unexpected answer for ${inspection.name}.`))
  }
  return Result.succeed({ identity: { kind: "docker-volume", name, id: `${name}@${createdAt}`, createdAt: createdAt || null }, run, schema })
}

const reasonToKeepVolume = (seen: { readonly look: VolumeLook; readonly expected: StoreIdentity; readonly run: string }): string | undefined => {
  const { expected, look, run } = seen
  const { id, name } = look.identity
  if (look.run !== run) return notOfTheRun({ what: "volume", name, run })
  if (look.schema !== RECORD_SCHEMA) return `Docker volume ${name} does not carry the label ${RECORD_SCHEMA_LABEL}=${RECORD_SCHEMA}. It is left alone.`
  return id === expected.id ? undefined : `Docker volume ${name} has the identity ${id}, not ${expected.id}. It is left alone.`
}

const listsReadersOf = (run: string): string => `Remove reader containers of the run: docker ps -aq --filter label=${READER_RUN_ID_LABEL}=${run}`

interface LabelledVolume {
  readonly volume: string
  readonly run: string
}

const labelledVolumes = (listing: string): Array<LabelledVolume> =>
  listing.split("\n").flatMap((line) => {
    const [volume, run] = line.trim().split(/\s+/)
    return volume && run && isDockerResourceName(volume) && isRunId(run) ? [{ volume, run }] : []
  })

const runtimeIdOf = (created: { readonly answer: string; readonly containerName: string }): string => {
  const printed = created.answer.split(/\s+/).pop() ?? ""
  return CONTAINER_ID.test(printed) ? printed : created.containerName
}

const observationOf = (seen: { readonly container: Option.Option<Container>; readonly complete: Option.Option<RunRecord> }): Observation => {
  const container = Option.getOrUndefined(seen.container)
  if (Option.isSome(seen.complete)) return { _tag: "Completed", record: seen.complete.value, runtimeId: container?.id }
  if (container === undefined || container.lifecycle === "never-started") return { _tag: "Unknown" }
  return container.lifecycle === "alive" ? { _tag: "Alive", runtimeId: container.id } : { _tag: "Exited", code: container.exit, runtimeId: container.id }
}

const containerDeadlineTimer = (timeoutSeconds: number): Array<string> => [
  "-s",
  "TERM",
  "-k",
  String(SIGTERM_TO_SIGKILL_SECONDS),
  String(timeoutSeconds + CONTAINER_TIMER_MARGIN_SECONDS)
]

const createArguments = (creation: {
  readonly id: string
  readonly docker: DockerRecord
  readonly image: string
  readonly credentialVariable: string
}): DockerArguments => {
  const { docker, id, image } = creation
  const credentialPassedByName = ["--env", creation.credentialVariable]
  return [
    "create",
    "--name",
    docker.container_name,
    "--label",
    `${RUN_ID_LABEL}=${id}`,
    "--label",
    `${RECORD_SCHEMA_LABEL}=${RECORD_SCHEMA}`,
    "--mount",
    `type=volume,source=${docker.volume_name},target=${RUN_STORE_MOUNT}`,
    "--cpus",
    String(docker.cpu),
    "--memory",
    `${docker.memory_mib}m`,
    ...credentialPassedByName,
    ...START_AS_ROOT,
    "--workdir",
    RUN_STORE_MOUNT,
    INIT_REAPS_ORPHANS,
    "--stop-timeout",
    String(SIGTERM_TO_SIGKILL_SECONDS),
    "--entrypoint",
    "timeout",
    image,
    ...containerDeadlineTimer(docker.timeout_seconds),
    ...WORKER_COMMAND
  ]
}

type LeftByAFailedLaunch = "nothing-left" | "may-have-run"

const MAY_HAVE_RUN: LeftByAFailedLaunch = "may-have-run"

export const dockerExecutor = Effect.gen(function*() {
  const cli = yield* DockerCli
  const fs = yield* FileSystem.FileSystem
  const packageRoot = yield* PackageRoot
  const onDisk = Effect.provideService(FileSystem.FileSystem, fs)

  const exited = (command: DockerCommand) => Effect.map(cli.run(command), exitOf)

  const stdoutOrFail = Effect.fn("Docker.stdoutOrFail")(function*(command: DockerCommand) {
    const exit = yield* exited(command)
    if (exit.code !== 0) return yield* failureOf(command.args, exit)
    return exit.stdout.trim()
  })

  const withinCleanupLimit = <A, E>(cleanup: Effect.Effect<A, E>) =>
    Effect.flatMap(CleanupTimeLimit, (limit) => Effect.ignore(Effect.timeoutOption(cleanup, limit)))

  const removedFile = (file: string) => withinCleanupLimit(fs.remove(file, { force: true }))

  const privateDirectory = (prefix: string) =>
    Effect.acquireRelease(fs.makeTempDirectory({ prefix }), (directory) => withinCleanupLimit(onDisk(removeWholeTree(directory))))

  const requireHostCapacity = Effect.fn("Docker.requireHostCapacity")(function*(resources: ExecutorResources) {
    const refusal = hostRefusal(resources, yield* exited({ args: ["info", "--format", HOST_CAPACITY_FORMAT] }))
    if (refusal !== undefined) return yield* refusal
  })

  const isInLocalImageStore = (image: string) =>
    Effect.map(exited({ args: ["image", "inspect", "--format", "{{.Id}}", image] }), (exit) => exit.code === 0)

  const pulledIfAbsent = Effect.fn("Docker.pulledIfAbsent")(function*(image: string) {
    if (yield* isInLocalImageStore(image)) return image
    yield* Console.error(`Pulling worker image ${image}.`)
    const pulled = yield* exited({ args: ["pull", image], stdout: SHOWN_ON_STDERR })
    if (pulled.code !== 0) {
      return yield* failed(`docker pull ${image} failed (exit ${pulled.code}). Check image under [docker] in ultrafuzz.toml. The output of docker is above.`)
    }
    return image
  })

  const buildContextWithOnlyTheRuntime = Effect.fn("Docker.buildContextWithOnlyTheRuntime")(function*(sources: {
    readonly dockerfile: string
    readonly bundle: string
  }) {
    const context = yield* privateDirectory("ultrafuzz-image-")
    yield* fs.copyFile(sources.dockerfile, join(context, "Dockerfile"))
    yield* fs.makeDirectory(join(context, "dist"))
    yield* fs.copyFile(sources.bundle, join(context, "dist/worker.js"))
    yield* fs.chmod(join(context, "dist/worker.js"), READABLE_BY_EVERY_USER)
    yield* onDisk(copyWholeTree({ from: join(packageRoot, "plugins"), to: join(context, "plugins"), existingFiles: "kept" }))
    return context
  })

  const builtOncePerDockerfile = Effect.fn("Docker.builtOncePerDockerfile")(function*() {
    const dockerfile = join(packageRoot, "Dockerfile")
    const bundle = join(packageRoot, "dist/worker.js")
    const sha256 = createHash("sha256").update(yield* fs.readFile(dockerfile)).digest("hex")
    const tag = `ultrafuzz-worker:${sha256.slice(0, 16)}`
    if (yield* isInLocalImageStore(tag)) return tag
    if (!(yield* onDisk(isFile(bundle)))) return yield* workerBundleMissing()
    yield* Effect.scoped(Effect.gen(function*() {
      const context = yield* buildContextWithOnlyTheRuntime({ dockerfile, bundle })
      yield* Console.error(`Building worker image ${tag}. The first build can take a long time.`)
      const built = yield* exited({ args: ["build", "--tag", tag, "--label", `${DOCKERFILE_SHA256_LABEL}=${sha256}`, context], stdout: SHOWN_ON_STDERR })
      if (built.code !== 0) return yield* failed(`docker build failed (exit ${built.code}). The output of docker is above.`)
    }))
    if (!(yield* isInLocalImageStore(tag))) {
      return yield* failed(
        `docker build finished, but image ${tag} is not in the local image store. Use the default docker builder, or set image under [docker] in ultrafuzz.toml.`
      )
    }
    return tag
  })

  const usableImage = (configured: string | undefined) => configured ? pulledIfAbsent(configured) : builtOncePerDockerfile()

  const containerNamed = Effect.fn("Docker.containerNamed")(function*(name: string) {
    const exit = yield* exited({ args: ["container", "inspect", "--format", CONTAINER_FORMAT, name] })
    if (exit.code === 0) return Option.some(yield* Effect.fromResult(containerOf({ answer: exit.stdout, name })))
    if (NO_SUCH_CONTAINER.test(exit.stderr)) return Option.none<Container>()
    return yield* failureOf(["container", "inspect"], exit)
  })

  const inspected = Effect.fn("Docker.inspected")(function*(owned: { readonly container: string; readonly run: string }) {
    const found = yield* containerNamed(owned.container)
    if (Option.isSome(found) && found.value.run !== owned.run) return yield* failed(notOfTheRun({ what: "container", name: owned.container, run: owned.run }))
    return found
  })

  const ownedVolumeExists = Effect.fn("Docker.ownedVolumeExists")(function*(owned: { readonly volume: string; readonly run: string }) {
    const exit = yield* exited({ args: ["volume", "inspect", "--format", VOLUME_OWNER_FORMAT, owned.volume] })
    if (exit.code !== 0) {
      if (NO_SUCH_VOLUME.test(exit.stderr)) return false
      return yield* failureOf(["volume", "inspect"], exit)
    }
    if (exit.stdout.trim() !== owned.run) return yield* failed(notOfTheRun({ what: "volume", name: owned.volume, run: owned.run }))
    return true
  })

  const lookedAtVolume = Effect.fn("Docker.lookedAtVolume")(function*(volume: string) {
    const exit = yield* exited({ args: ["volume", "inspect", "--format", STORE_FORMAT, volume] })
    if (exit.code === 0) return Option.some(yield* Effect.fromResult(volumeLookOf({ answer: exit.stdout, name: volume })))
    if (NO_SUCH_VOLUME.test(exit.stderr)) return Option.none<VolumeLook>()
    return yield* failureOf(["volume", "inspect"], exit)
  })

  const unstartedReadOnlyReader = Effect.fn("Docker.unstartedReadOnlyReader")(function*(store: {
    readonly volume: string
    readonly run: string
    readonly image: string | undefined
  }) {
    const name = `ultrafuzz-reader-${store.run}-${randomBytes(4).toString("hex")}`
    const image = yield* usableImage(store.image)
    const mount = `type=volume,source=${store.volume},target=${RUN_STORE_MOUNT},readonly`
    const created = stdoutOrFail({
      args: ["create", "--name", name, "--label", `${READER_RUN_ID_LABEL}=${store.run}`, "--network", "none", "--mount", mount, image]
    })
    const removed = withinCleanupLimit(cli.run({ args: ["rm", "--force", name] }))
    const createdUnlessInterrupted = Effect.onInterrupt(Effect.as(created, name), () => removed)
    return yield* Effect.acquireRelease(createdUnlessInterrupted, () => removed, { interruptible: true })
  })

  const uploaded = Effect.fn("Docker.uploaded")(function*(upload: { readonly container: string; readonly directory: string; readonly archive: string }) {
    yield* Effect.addFinalizer(() => removedFile(upload.archive))
    yield* onDisk(tarOfDirectory(upload))
    yield* stdoutOrFail({ args: ["cp", "-", `${upload.container}:${RUN_STORE_MOUNT}`], stdin: { file: upload.archive } })
  }, Effect.scoped)

  const storedRecord = Effect.fn("Docker.storedRecord")(function*(source: { readonly container: string; readonly file: StoredRecordFile }) {
    const scratch = yield* privateDirectory("ultrafuzz-record-")
    const archive = join(scratch, "record.tar")
    const files = join(scratch, "files")
    const copied = yield* cli.run({
      args: ["cp", `${source.container}:${RUN_STORE_MOUNT}/${source.file}`, "-"],
      stdout: { _tag: "BoundedFile", file: archive, maxBytes: RECORD_ARCHIVE_MAX_BYTES }
    })
    if (copied._tag === "OutputLimitReached") return yield* unusableStoredRecord()
    if (copied.code !== 0) {
      if (NO_SUCH_CP_SOURCE.test(copied.stderr)) return Option.none<RunRecord>()
      return yield* failureOf(["cp"], copied)
    }
    const oneRecordFile: CopiedPath = { _tag: "RecordFile", name: source.file }
    const omitted = yield* onDisk(unpackDockerCopy({ archive, destination: files, copied: oneRecordFile }))
    const size = yield* onDisk(sizeOfRegularFile(join(files, source.file)))
    if (omitted.length > 0 || size === undefined || size > STORED_RECORD_MAX_BYTES) return yield* unusableStoredRecord()
    const text = textWithByteOrderMarkKept(yield* fs.readFile(join(files, source.file)))
    return Option.some(yield* Effect.fromResult(storedRunRecord(text)))
  }, Effect.scoped)

  const copiedOutputsOfStore = Effect.fn("Docker.copiedOutputsOfStore")(function*(copy: { readonly container: string; readonly destination: string }) {
    const archiveBesideDestination = `${copy.destination}.tar`
    yield* fs.makeDirectory(dirname(archiveBesideDestination), { recursive: true })
    yield* Effect.addFinalizer(() => removedFile(archiveBesideDestination))
    const copied = yield* exited({
      args: ["cp", `${copy.container}:${RUN_STORE_MOUNT}/outputs`, "-"],
      stdout: { _tag: "File", file: archiveBesideDestination }
    })
    yield* fs.makeDirectory(copy.destination, { recursive: true })
    if (copied.code !== 0) {
      if (NO_SUCH_CP_SOURCE.test(copied.stderr)) return Array.of<OmittedOutput>()
      return yield* failureOf(["cp"], copied)
    }
    const outputsDirectory: CopiedPath = { _tag: "Directory", name: "outputs" }
    return yield* onDisk(unpackDockerCopy({ archive: archiveBesideDestination, destination: copy.destination, copied: outputsDirectory }))
  }, Effect.scoped)

  const removeWhatNeverRan = Effect.fn("Docker.removeWhatNeverRan")(
    function*(left: { readonly docker: DockerRecord; readonly run: string }) {
      const container = yield* inspected({ container: left.docker.container_name, run: left.run })
      if (Option.isSome(container) && container.value.lifecycle !== "never-started") return MAY_HAVE_RUN
      if (Option.isSome(container)) yield* stdoutOrFail({ args: ["rm", left.docker.container_name] })
      const removed = yield* exited({ args: ["volume", "rm", left.docker.volume_name] })
      const nothingLeft: LeftByAFailedLaunch = removed.code === 0 || NO_SUCH_VOLUME.test(removed.stderr) ? "nothing-left" : MAY_HAVE_RUN
      return nothingLeft
    },
    Effect.catch(() => Effect.succeed(MAY_HAVE_RUN)),
    Effect.catchDefect(() => Effect.succeed(MAY_HAVE_RUN))
  )

  const beforeAnythingIsCreated = <A, E>(checks: Effect.Effect<A, E>) => Effect.mapError(checks, (cause) => new LaunchNotStarted({ cause }))

  const unconfirmed = <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.mapError(step, (cause) => new LaunchUnconfirmed({ cause }))

  const fillStoreThenStart = Effect.fn("Docker.fillStoreThenStart")(function*(filling: {
    readonly docker: DockerRecord
    readonly stagingDirectory: string
    readonly privateStartDirectory: string
  }) {
    const { docker, privateStartDirectory, stagingDirectory } = filling
    const archiveBesideStaging = `${stagingDirectory}.tar`
    yield* uploaded({ container: docker.container_name, directory: stagingDirectory, archive: archiveBesideStaging })
    const job = yield* onDisk(jobAtHandOver({ stagingDirectory, timeoutSeconds: docker.timeout_seconds }))
    const startFiles = join(privateStartDirectory, "files")
    yield* fs.makeDirectory(startFiles)
    yield* fs.writeFileString(join(startFiles, "job.json"), JSON.stringify(job), { mode: 0o644 })
    yield* fs.writeFileString(join(startFiles, "run.json"), JSON.stringify(job.record), { mode: 0o644 })
    yield* uploaded({ container: docker.container_name, directory: startFiles, archive: join(privateStartDirectory, "start.tar") })
    yield* stdoutOrFail({ args: ["start", docker.container_name] })
  }, failInSystemWords)

  const prepare = Effect.fn("Docker.prepare")(function*(record: RunRecord) {
    const docker = yield* Effect.fromResult(handlesOf(record))
    yield* requireHostCapacity(docker)
    yield* usableImage(docker.image)
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const launch = Effect.fn("Docker.launch")(function*(submission: Submission) {
    const { credential, record } = submission
    const stagingDirectory = resolve(submission.stagingDirectory)

    const nothingLeftOrUnconfirmed = (docker: DockerRecord) => <E>(failure: E) =>
      Effect.uninterruptible(Effect.flatMap(
        removeWhatNeverRan({ docker, run: record.id }),
        (left): Effect.Effect<never, LaunchNotStarted | LaunchUnconfirmed> =>
          left === "nothing-left" ? Effect.fail(new LaunchNotStarted({ cause: failure })) : Effect.fail(new LaunchUnconfirmed({ cause: failure }))
      ))

    const beforeCreate = Effect.gen(function*() {
      const docker = yield* unconfirmed(Effect.fromResult(handlesOf(record)))
      const image = yield* beforeAnythingIsCreated(failInSystemWords(Effect.gen(function*() {
        yield* requireHostCapacity(docker)
        const usable = yield* usableImage(docker.image)
        yield* onDisk(stageRuntime({ stagingDirectory, packageRoot }))
        yield* onDisk(admitStagedInputs(stagingDirectory, stagingDirectory))
        return usable
      })))
      const privateStartDirectory = yield* unconfirmed(failInSystemWords(privateDirectory("ultrafuzz-start-")))
      yield* Effect.catch(
        stdoutOrFail({ args: ["volume", "create", "--label", `${RUN_ID_LABEL}=${record.id}`, "--label", `${RECORD_SCHEMA_LABEL}=${RECORD_SCHEMA}`, docker.volume_name] }),
        nothingLeftOrUnconfirmed(docker)
      )
      return { docker, image, privateStartDirectory }
    })

    const { docker, image, privateStartDirectory } = yield* Effect.interruptible(beforeCreate)
    const createFillAndStart = Effect.gen(function*() {
      const answer = yield* stdoutOrFail({
        args: createArguments({ id: record.id, docker, image, credentialVariable: credential.variable }),
        clientEnvironment: { [credential.variable]: credential.value }
      })
      yield* fillStoreThenStart({ docker, stagingDirectory, privateStartDirectory })
      const launched: Launched = { runtimeId: runtimeIdOf({ answer, containerName: docker.container_name }) }
      return launched
    })
    return yield* Effect.uninterruptible(Effect.catch(createFillAndStart, nothingLeftOrUnconfirmed(docker)))
  }, Effect.scoped)

  const completionRecord = Effect.fn("Docker.completionRecord")(function*(place: {
    readonly docker: DockerRecord
    readonly run: string
    readonly container: Option.Option<Container>
  }) {
    const { docker, run } = place
    if (Option.isSome(place.container)) return yield* storedRecord({ container: docker.container_name, file: "complete.json" })
    if (!(yield* ownedVolumeExists({ volume: docker.volume_name, run }))) return Option.none<RunRecord>()
    return yield* Effect.scoped(Effect.flatMap(
      unstartedReadOnlyReader({ volume: docker.volume_name, run, image: docker.image }),
      (reader) => storedRecord({ container: reader, file: "complete.json" })
    ))
  })

  const observe = Effect.fn("Docker.observe")(function*(record: RunRecord) {
    const docker = yield* Effect.fromResult(handlesOf(record))
    const container = yield* inspected({ container: docker.container_name, run: record.id })
    const complete = yield* Effect.catchTag(
      completionRecord({ docker, run: record.id, container }),
      "StoredRecordUnusable",
      (failure) => Effect.as(reportUnusableRecord(record, failure), Option.none<RunRecord>())
    )
    if (Option.isSome(complete) && complete.value.id !== record.id) return yield* failed("Completion record belongs to another run")
    return observationOf({ container, complete })
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const downloadOutputs = Effect.fn("Docker.downloadOutputs")(function*(request: { readonly record: RunRecord; readonly destination: string }) {
    const { destination, record } = request
    const docker = yield* Effect.fromResult(handlesOf(record))
    if (Option.isSome(yield* inspected({ container: docker.container_name, run: record.id }))) {
      return yield* copiedOutputsOfStore({ container: docker.container_name, destination })
    }
    if (!(yield* ownedVolumeExists({ volume: docker.volume_name, run: record.id }))) {
      return yield* failed(`Docker volume ${docker.volume_name} was not found. The outputs of run ${record.id} cannot be collected.`)
    }
    return yield* Effect.scoped(Effect.flatMap(
      unstartedReadOnlyReader({ volume: docker.volume_name, run: record.id, image: docker.image }),
      (reader) => copiedOutputsOfStore({ container: reader, destination })
    ))
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const leaveCancelMarkerForTheWorker = (container: string) => cli.run({ args: ["exec", container, "touch", `${RUN_STORE_MOUNT}/cancelled`] })

  const askDaemonToStopWithGracePeriod = (container: string) => cli.startAndLeaveRunning(["stop", "-t", String(SIGTERM_TO_SIGKILL_SECONDS), container])

  const cancel = Effect.fn("Docker.cancel")(function*(record: RunRecord) {
    const docker = yield* Effect.fromResult(handlesOf(record))
    const container = yield* inspected({ container: docker.container_name, run: record.id })
    const runtimeUnknown: CancelAnswer = "runtime-unknown"
    const stopRequested: CancelAnswer = "stop-requested"
    if (Option.isNone(container)) return runtimeUnknown
    if (container.value.lifecycle !== "alive") return stopRequested
    yield* leaveCancelMarkerForTheWorker(docker.container_name)
    yield* askDaemonToStopWithGracePeriod(docker.container_name)
    return stopRequested
  }, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const recordOfStore = Effect.fn("Docker.recordOfStore")(function*(store: LabelledVolume & { readonly image: string | undefined }) {
    const reader = yield* unstartedReadOnlyReader(store)
    const complete = yield* storedRecord({ container: reader, file: "complete.json" })
    return Option.isSome(complete) ? complete : yield* storedRecord({ container: reader, file: "run.json" })
  }, Effect.scoped)

  const recoverRecords = Effect.fn("Docker.recoverRecords")(function*(request: { readonly config: Config; readonly id?: string | undefined }) {
    const { id } = request
    const settings = request.config.docker
    if (!settings) return yield* failed(notConfigured("docker"))
    if (id && !isRunId(id)) return yield* failed(RUN_ID_REFUSED)
    const filter = `label=${RUN_ID_LABEL}${id ? `=${id}` : ""}`
    const listing = yield* stdoutOrFail({ args: ["volume", "ls", "--filter", filter, "--format", LABELLED_VOLUME_FORMAT] })
    const records: Array<RunRecord> = []
    const failures: Array<StoreFailure> = []
    for (const { run, volume } of labelledVolumes(listing)) {
      const read = Effect.map(recordOfStore({ volume, run, image: settings.image }), (stored) => recordOfItsStore(stored, { run, executor: "docker", volume }))
      const found = yield* (id ? read : Effect.catch(failInSystemWords(read), (failure) => Effect.succeed(Result.fail(failure.message))))
      if (Result.isSuccess(found)) {
        records.push(found.success)
        continue
      }
      const reason = redactedSentence(found.failure)
      failures.push({ store: volume, reason })
      yield* Console.error(`Skipped Docker volume ${volume}: ${reason}`)
    }
    return { records, failures }
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const inspectStore = Effect.fn("Docker.inspectStore")(function*(record: RunRecord) {
    const docker = yield* Effect.fromResult(handlesOf(record))
    return Option.map(yield* lookedAtVolume(docker.volume_name), (look) => look.identity)
  }, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const removedContainer = Effect.fn("Docker.removedContainer")(function*(owned: { readonly docker: DockerRecord; readonly run: string }) {
    const { docker, run } = owned
    const recorded: RunResource = { kind: "docker-container", name: docker.container_name, id: docker.runtime_id }
    const found = yield* containerNamed(docker.container_name)
    if (Option.isNone(found)) return withOutcome(recorded, "absent")
    const container: RunResource = { ...recorded, id: found.value.id }
    const kept = keptContainer({ found: found.value, container, docker, run })
    if (kept !== undefined) return kept
    const removal = yield* exited({ args: ["rm", found.value.id] })
    if (removal.code === 0) return withOutcome(container, "deleted")
    return NO_SUCH_CONTAINER.test(removal.stderr) ? withOutcome(container, "absent") : retained(container, failureOf(["rm"], removal).message)
  })

  const removedVolume = Effect.fn("Docker.removedVolume")(
    function*(removal: StoreToRemove & { readonly volume: RunResource }) {
      const { expected, record, volume } = removal
      const look = yield* lookedAtVolume(volume.name)
      if (Option.isNone(look)) return withOutcome(volume, "absent")
      const reason = reasonToKeepVolume({ look: look.value, expected, run: record.id })
      if (reason !== undefined) return retained(volume, reason)
      const removed = yield* exited({ args: ["volume", "rm", volume.name] })
      if (removed.code === 0) return withOutcome(volume, "deleted")
      if (NO_SUCH_VOLUME.test(removed.stderr)) return withOutcome(volume, "absent")
      return retained(volume, `${failureOf(["volume", "rm"], removed).message} ${listsReadersOf(record.id)}`)
    },
    (removing, removal) => Effect.catch(removing, (failure) => Effect.succeed(retained(removal.volume, failure.message)))
  )

  const removeStore = Effect.fn("Docker.removeStore")(function*(removal: StoreToRemove) {
    const { expected, record } = removal
    const docker = yield* Effect.fromResult(handlesOf(record))
    const volume: RunResource = { kind: "docker-volume", name: docker.volume_name, id: expected.id }
    const container = yield* removedContainer({ docker, run: record.id })
    if (container.outcome === "retained") return [container, retained(volume, container.error)]
    return [container, yield* removedVolume({ record, expected, volume })]
  }, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const executor: Executor = { prepare, launch, observe, downloadOutputs, cancel, recoverRecords, inspectStore, removeStore }
  return executor
})
