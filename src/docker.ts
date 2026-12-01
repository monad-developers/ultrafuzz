import { createHash, randomBytes } from "node:crypto"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Console, Context, type Duration, Effect, FileSystem, Option, Result, Schema } from "effect"
import { create as createArchive } from "tar"
import type { Config } from "./config"
import { type CopiedPath, unpackDockerCopy } from "./docker-archive"
import { type DockerAnswer, type DockerArguments, DockerCli, type DockerCommand } from "./docker-cli"
import {
  type CancelAnswer,
  type Executor,
  ExecutorFailure,
  jobWithDeadlineFromNow,
  LaunchNotStarted,
  LaunchUnconfirmed,
  type Observation,
  type OmittedOutput,
  PackageRoot,
  RUN_STORE_MOUNT,
  stageRuntime,
  type StoredRecordInvalid,
  type StoredRecordNotJson,
  storedRunRecord,
  type Submission,
  WORKER_COMMAND,
  WorkerBundleMissing
} from "./executor"
import { failInSystemWords, type FileSystemFailure, isFile, textWithByteOrderMarkKept } from "./files"
import { checked, type ExecutorRecord, type ExecutorResources, RunId, RunRecord } from "./types"

export const RUN_ID_LABEL = "ultrafuzz.run"
export const RECORD_SCHEMA_LABEL = "ultrafuzz.schema"
export const READER_RUN_ID_LABEL = "ultrafuzz.reader"
export const DOCKERFILE_SHA256_LABEL = "ultrafuzz.dockerfile"

export const CleanupTimeLimit = Context.Reference<Duration.Input>("ultrafuzz/Docker/CleanupTimeLimit", {
  defaultValue: () => "30 seconds"
})

const RECORD_SCHEMA = RunRecord.fields.schema.literal
const SIGTERM_TO_SIGKILL_SECONDS = 300
const CONTAINER_TIMER_MARGIN_SECONDS = 120
const BYTES_PER_MEBIBYTE = 1024 * 1024
const MAX_STORED_RECORD_BYTES = 16 * BYTES_PER_MEBIBYTE
const TAR_OVERHEAD_ALLOWANCE_BYTES = BYTES_PER_MEBIBYTE
const RECORD_ARCHIVE_MAX_BYTES = MAX_STORED_RECORD_BYTES + TAR_OVERHEAD_ALLOWANCE_BYTES
const FAILURE_DETAIL_CHARACTERS = 2000

const DOCKER_RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const CONTAINER_ID = /^[a-f0-9]{12,64}$/
const VERBS_OF_TWO_WORDS = ["container", "volume", "image"]
const STATUSES_OF_A_LIVE_CONTAINER = ["running", "paused", "restarting"]
const STATUS_OF_A_CONTAINER_THAT_NEVER_STARTED = "created"

const DAEMON_DID_NOT_ANSWER = /cannot connect to the docker daemon|docker daemon socket|error during connect/i
const NO_SUCH_CONTAINER = /no such (container|object)/i
const NO_SUCH_VOLUME = /no such volume/i
const WORDINGS_OF_DOCKER_CP_FOR_A_MISSING_SOURCE = /no such container:path|could not find the file|no such file or directory/i

const HOST_CAPACITY_FORMAT = "{{.NCPU}} {{.MemTotal}} {{.OSType}}"
const CONTAINER_FORMAT = `{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "${RUN_ID_LABEL}"}}`
const VOLUME_OWNER_FORMAT = `{{index .Labels "${RUN_ID_LABEL}"}}`
const LABELLED_VOLUME_FORMAT = `{{.Name}} {{.Label "${RUN_ID_LABEL}"}}`

const KEY_PASSED_BY_NAME = ["--env", "OPENROUTER_API_KEY"]
const START_AS_ROOT = ["--user", "0:0"]
const INIT_REAPS_ORPHANS = "--init"
const READABLE_BY_THE_HARNESS_USER = { directory: 0o755, executable: 0o755, file: 0o644 }
const ANY_EXECUTE_BIT = 0o111
const withoutTheOwnerOfTheHost = { portable: true } as const
const SHOWN_ON_STDERR = { _tag: "ShownOnStderr" } as const

export class DockerDaemonUnreachable extends Schema.TaggedError<DockerDaemonUnreachable>()("DockerDaemonUnreachable", { detail: Schema.String }) {
  override get message() {
    return `The Docker daemon did not answer. Start Docker, and check that this user may use it. Docker said: ${this.detail}`
  }
}

export class DockerCommandFailed extends Schema.TaggedError<DockerCommandFailed>()("DockerCommandFailed", {
  verb: Schema.String,
  exitCode: Schema.Number,
  detail: Schema.String
}) {
  override get message() {
    return `docker ${this.verb} failed (exit ${this.exitCode}): ${this.detail}`
  }
}

export class NotADockerRun extends Schema.TaggedError<NotADockerRun>()("NotADockerRun", { id: Schema.String, executor: Schema.String }) {
  override get message() {
    return `Run ${this.id} belongs to the ${this.executor} executor, not Docker.`
  }
}

export class DockerResourceNamesInvalid extends Schema.TaggedError<DockerResourceNamesInvalid>()("DockerResourceNamesInvalid", { id: Schema.String }) {
  override get message() {
    return `Run ${this.id} has invalid Docker resource names.`
  }
}

export class InputSymlinkEscapes extends Schema.TaggedError<InputSymlinkEscapes>()("InputSymlinkEscapes", {}) {
  override get message() {
    return "Input symlink escapes the staged run"
  }
}

export class InputNotRegular extends Schema.TaggedError<InputNotRegular>()("InputNotRegular", { name: Schema.String }) {
  override get message() {
    return `Cannot upload non-regular input: ${this.name}`
  }
}

export class ArchiveNotWritten extends Schema.TaggedError<ArchiveNotWritten>()("ArchiveNotWritten", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class NotLinuxContainers extends Schema.TaggedError<NotLinuxContainers>()("NotLinuxContainers", { os: Schema.String }) {
  override get message() {
    return `This Docker Engine runs ${this.os} containers. Ultrafuzz needs Linux containers.`
  }
}

export class HostHasTooFewCpus extends Schema.TaggedError<HostHasTooFewCpus>()("HostHasTooFewCpus", { available: Schema.String, asked: Schema.Number }) {
  override get message() {
    return `The Docker host has ${this.available} CPUs, but the run asks for ${this.asked}. Lower cpu under [docker] in ultrafuzz.toml.`
  }
}

export class HostHasTooLittleMemory extends Schema.TaggedError<HostHasTooLittleMemory>()("HostHasTooLittleMemory", {
  availableMib: Schema.Number,
  askedMib: Schema.Number
}) {
  override get message() {
    return `The Docker host has ${this.availableMib} MiB of memory, but the run asks for ${this.askedMib} MiB. Lower memory_mib under [docker] in ultrafuzz.toml.`
  }
}

export class ImagePullFailed extends Schema.TaggedError<ImagePullFailed>()("ImagePullFailed", { image: Schema.String, exitCode: Schema.Number }) {
  override get message() {
    return `docker pull ${this.image} failed (exit ${this.exitCode}). Check image under [docker] in ultrafuzz.toml. The output of docker is above.`
  }
}

export class ImageBuildFailed extends Schema.TaggedError<ImageBuildFailed>()("ImageBuildFailed", { exitCode: Schema.Number }) {
  override get message() {
    return `docker build failed (exit ${this.exitCode}). The output of docker is above.`
  }
}

export class BuiltImageNotInLocalStore extends Schema.TaggedError<BuiltImageNotInLocalStore>()("BuiltImageNotInLocalStore", { tag: Schema.String }) {
  override get message() {
    return `docker build finished, but image ${this.tag} is not in the local image store. Use the default docker builder, or set image under [docker] in ultrafuzz.toml.`
  }
}

export class ContainerAnswerUnexpected extends Schema.TaggedError<ContainerAnswerUnexpected>()("ContainerAnswerUnexpected", { name: Schema.String }) {
  override get message() {
    return `docker container inspect returned an unexpected answer for ${this.name}.`
  }
}

export class ContainerOfAnotherOwner extends Schema.TaggedError<ContainerOfAnotherOwner>()("ContainerOfAnotherOwner", { name: Schema.String, id: Schema.String }) {
  override get message() {
    return `Docker container ${this.name} does not carry the label of run ${this.id}. It is left alone.`
  }
}

export class VolumeOfAnotherOwner extends Schema.TaggedError<VolumeOfAnotherOwner>()("VolumeOfAnotherOwner", { name: Schema.String, id: Schema.String }) {
  override get message() {
    return `Docker volume ${this.name} does not carry the label of run ${this.id}. It is left alone.`
  }
}

export class StoredRecordUnusable extends Schema.TaggedError<StoredRecordUnusable>()("StoredRecordUnusable", {}) {
  override get message() {
    return "Invalid stored run record"
  }
}

export class CompletionRecordOfAnotherRun extends Schema.TaggedError<CompletionRecordOfAnotherRun>()("CompletionRecordOfAnotherRun", {}) {
  override get message() {
    return "Completion record belongs to another run"
  }
}

export class VolumeNotFound extends Schema.TaggedError<VolumeNotFound>()("VolumeNotFound", { volume: Schema.String, id: Schema.String }) {
  override get message() {
    return `Docker volume ${this.volume} was not found. The outputs of run ${this.id} cannot be collected.`
  }
}

export class DockerNotConfigured extends Schema.TaggedError<DockerNotConfigured>()("DockerNotConfigured", {}) {
  override get message() {
    return "Executor docker is not configured. Add a [docker] table to ultrafuzz.toml."
  }
}

export class RecoveryIdInvalid extends Schema.TaggedError<RecoveryIdInvalid>()("RecoveryIdInvalid", {}) {
  override get message() {
    return "Invalid run id"
  }
}

type DockerRecord = Extract<ExecutorRecord, { name: "docker" }>

const DockerResourceName = Schema.String.check(Schema.isPattern(DOCKER_RESOURCE_NAME))

const NamesThatCannotBeReadAsAnOptionOrAPath = Schema.Struct({
  id: RunId,
  executor: Schema.Struct({ container_name: DockerResourceName, volume_name: DockerResourceName })
})

const hasNamesThatCannotBeReadAsAnOptionOrAPath = checked(NamesThatCannotBeReadAsAnOptionOrAPath)

const isRunId = Schema.is(RunId)

const isDockerResourceName = Schema.is(DockerResourceName)

const handlesOf = (record: RunRecord): Result.Result<DockerRecord, NotADockerRun | DockerResourceNamesInvalid> => {
  if (record.executor.name !== "docker") return Result.fail(new NotADockerRun({ id: record.id, executor: record.executor.name }))
  if (!hasNamesThatCannotBeReadAsAnOptionOrAPath(record)) return Result.fail(new DockerResourceNamesInvalid({ id: record.id }))
  return Result.succeed(record.executor)
}

interface ClientExit {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const EXIT_CODE_OF_A_CLIENT_STOPPED_AT_ITS_OUTPUT_LIMIT = 1

const exitOf = (answer: DockerAnswer): ClientExit =>
  answer._tag === "Exited" ? answer : { code: EXIT_CODE_OF_A_CLIENT_STOPPED_AT_ITS_OUTPUT_LIMIT, stdout: "", stderr: answer.stderr }

const verbOf = (args: DockerArguments): string => VERBS_OF_TWO_WORDS.includes(args[0]) ? args.slice(0, 2).join(" ") : args[0]

const failureOf = (args: DockerArguments, exit: Pick<ClientExit, "code" | "stderr">): DockerDaemonUnreachable | DockerCommandFailed => {
  const detail = exit.stderr.trim().slice(-FAILURE_DETAIL_CHARACTERS) || "no error output"
  return DAEMON_DID_NOT_ANSWER.test(detail) ? new DockerDaemonUnreachable({ detail }) : new DockerCommandFailed({ verb: verbOf(args), exitCode: exit.code, detail })
}

type HostRefusal = DockerDaemonUnreachable | DockerCommandFailed | NotLinuxContainers | HostHasTooFewCpus | HostHasTooLittleMemory

const hostRefusal = (resources: ExecutorResources, info: ClientExit): HostRefusal | undefined => {
  const [cpus, bytes, os] = info.stdout.trim().split(/\s+/)
  if (info.code !== 0 || !(Number(cpus) > 0) || !(Number(bytes) > 0)) {
    const printed = info.stdout.trim() || "nothing"
    return failureOf(["info"], { code: info.code, stderr: info.stderr.trim() || `Cannot connect to the Docker daemon (docker info printed: ${printed})` })
  }
  if (os !== "linux") return new NotLinuxContainers({ os: String(os) })
  if (resources.cpu > Number(cpus)) return new HostHasTooFewCpus({ available: String(cpus), asked: resources.cpu })
  const availableMib = Math.floor(Number(bytes) / BYTES_PER_MEBIBYTE)
  if (resources.memory_mib > availableMib) return new HostHasTooLittleMemory({ availableMib, askedMib: resources.memory_mib })
  return undefined
}

type Lifecycle = "never-started" | "alive" | "ended"

interface Container {
  readonly id: string
  readonly lifecycle: Lifecycle
  readonly exit: number
}

const lifecycleOf = (status: string): Lifecycle => {
  if (status === STATUS_OF_A_CONTAINER_THAT_NEVER_STARTED) return "never-started"
  return STATUSES_OF_A_LIVE_CONTAINER.includes(status) ? "alive" : "ended"
}

const containerOf = (inspection: {
  readonly answer: string
  readonly name: string
  readonly run: string
}): Result.Result<Container, ContainerAnswerUnexpected | ContainerOfAnotherOwner> => {
  const [id, status, exit, owner] = inspection.answer.trim().split(/\s+/)
  if (!id || !status || !Number.isInteger(Number(exit))) return Result.fail(new ContainerAnswerUnexpected({ name: inspection.name }))
  if (owner !== inspection.run) return Result.fail(new ContainerOfAnotherOwner({ name: inspection.name, id: inspection.run }))
  return Result.succeed({ id, lifecycle: lifecycleOf(status), exit: Number(exit) })
}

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

export const createArguments = (creation: { readonly id: string; readonly docker: DockerRecord; readonly image: string }): DockerArguments => {
  const { docker, id, image } = creation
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
    ...KEY_PASSED_BY_NAME,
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

type UnusableStoredRecord = StoredRecordUnusable | StoredRecordNotJson | StoredRecordInvalid

const UNUSABLE_STORED_RECORD_TAGS: ReadonlyArray<string> = ["StoredRecordUnusable", "StoredRecordNotJson", "StoredRecordInvalid"] satisfies ReadonlyArray<
  UnusableStoredRecord["_tag"]
>

const givesTheSameAnswerAtEachRead = <E extends { readonly _tag: string }>(failure: E): failure is Extract<E, UnusableStoredRecord> =>
  UNUSABLE_STORED_RECORD_TAGS.includes(failure._tag)

const skippedInAScanOfAllStores = (namedRun: string | undefined) => <E extends { readonly _tag: string }>(failure: E): failure is Extract<E, UnusableStoredRecord> =>
  !namedRun && givesTheSameAnswerAtEachRead(failure)

type LeftByAFailedLaunch = "nothing-left" | "may-have-run"

const MAY_HAVE_RUN: LeftByAFailedLaunch = "may-have-run"

type StoredRecordFile = "complete.json" | "run.json"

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

  const removedFileWithinTheTimeLimit = (file: string) =>
    Effect.flatMap(CleanupTimeLimit, (limit) => Effect.ignore(Effect.timeoutOption(fs.remove(file, { force: true }), limit)))

  const removedDirectoryWithinTheTimeLimit = (directory: string) =>
    Effect.flatMap(CleanupTimeLimit, (limit) => Effect.ignore(Effect.timeoutOption(fs.remove(directory, { recursive: true, force: true }), limit)))

  const privateDirectory = (prefix: string) => Effect.acquireRelease(fs.makeTempDirectory({ prefix }), removedDirectoryWithinTheTimeLimit)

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
    if (pulled.code !== 0) return yield* new ImagePullFailed({ image, exitCode: pulled.code })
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
    yield* fs.copy(join(packageRoot, "plugins"), join(context, "plugins"))
    return context
  })

  const builtOncePerDockerfile = Effect.fn("Docker.builtOncePerDockerfile")(function*() {
    const dockerfile = join(packageRoot, "Dockerfile")
    const bundle = join(packageRoot, "dist/worker.js")
    const sha256 = createHash("sha256").update(yield* fs.readFile(dockerfile)).digest("hex")
    const tag = `ultrafuzz-worker:${sha256.slice(0, 16)}`
    if (yield* isInLocalImageStore(tag)) return tag
    if (!(yield* onDisk(isFile(bundle)))) return yield* new WorkerBundleMissing()
    yield* Effect.scoped(Effect.gen(function*() {
      const context = yield* buildContextWithOnlyTheRuntime({ dockerfile, bundle })
      yield* Console.error(`Building worker image ${tag}. The first build can take a long time.`)
      const built = yield* exited({ args: ["build", "--tag", tag, "--label", `${DOCKERFILE_SHA256_LABEL}=${sha256}`, context], stdout: SHOWN_ON_STDERR })
      if (built.code !== 0) return yield* new ImageBuildFailed({ exitCode: built.code })
    }))
    if (!(yield* isInLocalImageStore(tag))) return yield* new BuiltImageNotInLocalStore({ tag })
    return tag
  })

  const usableImage = (configured: string | undefined) => configured ? pulledIfAbsent(configured) : builtOncePerDockerfile()

  const inspected = Effect.fn("Docker.inspected")(function*(owned: { readonly container: string; readonly run: string }) {
    const exit = yield* exited({ args: ["container", "inspect", "--format", CONTAINER_FORMAT, owned.container] })
    if (exit.code === 0) return Option.some(yield* Effect.fromResult(containerOf({ answer: exit.stdout, name: owned.container, run: owned.run })))
    if (NO_SUCH_CONTAINER.test(exit.stderr)) return Option.none<Container>()
    return yield* failureOf(["container", "inspect"], exit)
  })

  const ownedVolumeExists = Effect.fn("Docker.ownedVolumeExists")(function*(owned: { readonly volume: string; readonly run: string }) {
    const exit = yield* exited({ args: ["volume", "inspect", "--format", VOLUME_OWNER_FORMAT, owned.volume] })
    if (exit.code !== 0) {
      if (NO_SUCH_VOLUME.test(exit.stderr)) return false
      return yield* failureOf(["volume", "inspect"], exit)
    }
    if (exit.stdout.trim() !== owned.run) return yield* new VolumeOfAnotherOwner({ name: owned.volume, id: owned.run })
    return true
  })

  const removedReaderWithinTheTimeLimit = (reader: string) =>
    Effect.flatMap(CleanupTimeLimit, (limit) => Effect.ignore(Effect.timeoutOption(cli.run({ args: ["rm", "--force", reader] }), limit)))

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
    const createdUnlessInterrupted = Effect.onInterrupt(Effect.as(created, name), () => removedReaderWithinTheTimeLimit(name))
    return yield* Effect.acquireRelease(createdUnlessInterrupted, removedReaderWithinTheTimeLimit, { interruptible: true })
  })

  const uploaded = Effect.fn("Docker.uploaded")(function*(upload: { readonly container: string; readonly directory: string; readonly archive: string }) {
    yield* Effect.addFinalizer(() => removedFileWithinTheTimeLimit(upload.archive))
    const entries = (yield* fs.readDirectory(upload.directory)).map((name) => `./${name}`)
    yield* Effect.tryPromise({
      try: () => createArchive({ file: upload.archive, cwd: upload.directory, ...withoutTheOwnerOfTheHost }, entries),
      catch: (cause) => new ArchiveNotWritten({ cause })
    })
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
    if (copied._tag === "OutputLimitReached") return yield* new StoredRecordUnusable()
    if (copied.code !== 0) {
      if (WORDINGS_OF_DOCKER_CP_FOR_A_MISSING_SOURCE.test(copied.stderr)) return Option.none<RunRecord>()
      return yield* failureOf(["cp"], copied)
    }
    const oneRecordFile: CopiedPath = { _tag: "RecordFile", name: source.file }
    const omitted = yield* onDisk(unpackDockerCopy({ archive, destination: files, copied: oneRecordFile }))
    const size = yield* Effect.match(fs.lstat(join(files, source.file)), {
      onFailure: () => undefined,
      onSuccess: (info) => info.type === "File" ? Number(info.size) : undefined
    })
    if (omitted.length > 0 || size === undefined || size > MAX_STORED_RECORD_BYTES) return yield* new StoredRecordUnusable()
    const text = textWithByteOrderMarkKept(yield* fs.readFile(join(files, source.file)))
    return Option.some(yield* Effect.fromResult(storedRunRecord(text)))
  }, Effect.scoped)

  const copiedOutputsOfStore = Effect.fn("Docker.copiedOutputsOfStore")(function*(copy: { readonly container: string; readonly destination: string }) {
    const archiveBesideDestination = `${copy.destination}.tar`
    yield* fs.makeDirectory(dirname(archiveBesideDestination), { recursive: true })
    yield* Effect.addFinalizer(() => removedFileWithinTheTimeLimit(archiveBesideDestination))
    const copied = yield* exited({
      args: ["cp", `${copy.container}:${RUN_STORE_MOUNT}/outputs`, "-"],
      stdout: { _tag: "File", file: archiveBesideDestination }
    })
    yield* fs.makeDirectory(copy.destination, { recursive: true })
    if (copied.code !== 0) {
      if (WORDINGS_OF_DOCKER_CP_FOR_A_MISSING_SOURCE.test(copied.stderr)) return Array.of<OmittedOutput>()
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

  const admitInputsReadableByTheHarnessUser: (
    directory: string,
    stagedRun: string
  ) => Effect.Effect<void, InputSymlinkEscapes | InputNotRegular | FileSystemFailure> = Effect.fn("Docker.admitInputsReadableByTheHarnessUser")(
    function*(directory: string, stagedRun: string) {
      for (const entry of yield* fs.readDirectoryEntries(directory)) {
        const path = join(directory, entry.name)
        if (entry.type === "SymbolicLink") {
          const link = yield* fs.readLink(path)
          const fromStagedRun = relative(stagedRun, resolve(directory, link))
          const escapes = isAbsolute(link) || fromStagedRun === ".." || fromStagedRun.startsWith(`..${sep}`) || isAbsolute(fromStagedRun)
          if (escapes) return yield* new InputSymlinkEscapes()
        } else if (entry.type === "Directory") {
          yield* fs.chmod(path, READABLE_BY_THE_HARNESS_USER.directory)
          yield* admitInputsReadableByTheHarnessUser(path, stagedRun)
        } else if (entry.type === "File") {
          const isExecutable = ((yield* fs.stat(path)).mode & ANY_EXECUTE_BIT) !== 0
          yield* fs.chmod(path, isExecutable ? READABLE_BY_THE_HARNESS_USER.executable : READABLE_BY_THE_HARNESS_USER.file)
        } else return yield* new InputNotRegular({ name: entry.name })
      }
    },
    failInSystemWords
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
    const job = yield* onDisk(jobWithDeadlineFromNow({ stagingDirectory, timeoutSeconds: docker.timeout_seconds }))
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
    const { apiKey, record } = submission
    const stagingDirectory = resolve(submission.stagingDirectory)

    const nothingLeftOrUnconfirmed = (docker: DockerRecord) => <E>(failure: E) =>
      Effect.uninterruptible(Effect.flatMap(
        removeWhatNeverRan({ docker, run: record.id }),
        (left): Effect.Effect<never, LaunchNotStarted | LaunchUnconfirmed> =>
          left === "nothing-left" ? Effect.fail(new LaunchNotStarted({ cause: failure })) : Effect.fail(new LaunchUnconfirmed({ cause: failure }))
      ))

    const untilTheCallThatCreatesTheContainer = Effect.gen(function*() {
      const docker = yield* unconfirmed(Effect.fromResult(handlesOf(record)))
      const image = yield* beforeAnythingIsCreated(failInSystemWords(Effect.gen(function*() {
        yield* requireHostCapacity(docker)
        const usable = yield* usableImage(docker.image)
        yield* onDisk(stageRuntime({ stagingDirectory, packageRoot }))
        yield* admitInputsReadableByTheHarnessUser(stagingDirectory, stagingDirectory)
        return usable
      })))
      const privateStartDirectory = yield* unconfirmed(failInSystemWords(privateDirectory("ultrafuzz-start-")))
      yield* Effect.catch(
        stdoutOrFail({ args: ["volume", "create", "--label", `${RUN_ID_LABEL}=${record.id}`, "--label", `${RECORD_SCHEMA_LABEL}=${RECORD_SCHEMA}`, docker.volume_name] }),
        nothingLeftOrUnconfirmed(docker)
      )
      return { docker, image, privateStartDirectory }
    })

    const { docker, image, privateStartDirectory } = yield* Effect.interruptible(untilTheCallThatCreatesTheContainer)
    const fromTheCallThatCreatesTheContainer = Effect.gen(function*() {
      const answer = yield* stdoutOrFail({
        args: createArguments({ id: record.id, docker, image }),
        clientEnvironment: { OPENROUTER_API_KEY: apiKey }
      })
      yield* fillStoreThenStart({ docker, stagingDirectory, privateStartDirectory })
      return runtimeIdOf({ answer, containerName: docker.container_name })
    })
    return yield* Effect.uninterruptible(Effect.catch(fromTheCallThatCreatesTheContainer, nothingLeftOrUnconfirmed(docker)))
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

  const announceUnusableRecordUnlessTheRunHasEnded = (record: RunRecord, failure: UnusableStoredRecord) =>
    record.state === "finished"
      ? Effect.void
      : Console.error(`The completion record of run ${record.id} cannot be used (${failure.message}). The run is handled as a run without one.`)

  const observe = Effect.fn("Docker.observe")(function*(record: RunRecord) {
    const docker = yield* Effect.fromResult(handlesOf(record))
    const container = yield* inspected({ container: docker.container_name, run: record.id })
    const complete = yield* Effect.catchIf(
      completionRecord({ docker, run: record.id, container }),
      givesTheSameAnswerAtEachRead,
      (failure) => Effect.as(announceUnusableRecordUnlessTheRunHasEnded(record, failure), Option.none<RunRecord>())
    )
    if (Option.isSome(complete) && complete.value.id !== record.id) return yield* new CompletionRecordOfAnotherRun()
    return observationOf({ container, complete })
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const downloadOutputs = Effect.fn("Docker.downloadOutputs")(function*(request: { readonly record: RunRecord; readonly destination: string }) {
    const { destination, record } = request
    const docker = yield* Effect.fromResult(handlesOf(record))
    if (Option.isSome(yield* inspected({ container: docker.container_name, run: record.id }))) {
      return yield* copiedOutputsOfStore({ container: docker.container_name, destination })
    }
    if (!(yield* ownedVolumeExists({ volume: docker.volume_name, run: record.id }))) {
      return yield* new VolumeNotFound({ volume: docker.volume_name, id: record.id })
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
    if (!settings) return yield* new DockerNotConfigured()
    if (id && !isRunId(id)) return yield* new RecoveryIdInvalid()
    const filter = `label=${RUN_ID_LABEL}${id ? `=${id}` : ""}`
    const listing = yield* stdoutOrFail({ args: ["volume", "ls", "--filter", filter, "--format", LABELLED_VOLUME_FORMAT] })
    const records: Array<RunRecord> = []
    for (const { run, volume } of labelledVolumes(listing)) {
      const stored = yield* Effect.catchIf(
        recordOfStore({ volume, run, image: settings.image }),
        skippedInAScanOfAllStores(id),
        (failure) => Effect.as(Console.error(`Skipped Docker volume ${volume}: ${failure.message}`), Option.none<RunRecord>())
      )
      if (Option.isNone(stored)) continue
      const record = stored.value
      if (record.id === run && record.executor.name === "docker" && record.executor.volume_name === volume) records.push(record)
    }
    return records
  }, failInSystemWords, Effect.mapError((cause) => new ExecutorFailure({ cause })))

  const executor: Executor = { prepare, launch, observe, downloadOutputs, cancel, recoverRecords }
  return executor
})
