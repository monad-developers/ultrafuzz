import { join } from "node:path"
import { Effect, FileSystem, Layer, type PlatformError, Result } from "effect"
import { extractSync, Header, type HeaderData, listSync } from "tar"
import { dockerExecutor } from "../../src/docker"
import { type DockerAnswer, type DockerArguments, DockerCli, type DockerCliFailure, type DockerCommand } from "../../src/docker-cli"
import { PackageRoot, storedRunRecord } from "../../src/executor"
import { checked, type RunRecord, WorkerJob } from "../../src/types"

export const RUN = "20261103-120000-aabbccdd"
export const OTHER_RUN = "20261103-130000-11223344"
export const NAME = `ultrafuzz-${RUN}`
export const CONTAINER_ID = `${"c0ffee".repeat(10)}abcd`
export const VOLUME_CREATED_AT = "2026-11-03T12:00:00Z"
export const KEY = "test-key-that-must-stay-out-of-every-argument"
export const CREDENTIAL = { variable: "OPENROUTER_API_KEY", value: KEY }

type DockerBlock = Extract<RunRecord["executor"], { name: "docker" }>

const blockOf = (id: string): DockerBlock => ({
  name: "docker",
  cpu: 2,
  memory_mib: 4096,
  timeout_seconds: 3600,
  container_name: `ultrafuzz-${id}`,
  volume_name: `ultrafuzz-${id}`,
  runtime_id: null
})

export const dockerRun = (changes: Partial<RunRecord> = {}): RunRecord => {
  const id = changes.id ?? RUN
  return {
    schema: "ultrafuzz.run.v2",
    id,
    label: "baseline",
    ultrafuzz_version: "0.2.0",
    source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
    profile: { name: "v2/pareto", sha256: "b".repeat(64) },
    harness: { name: "opencode", model: "example/model" },
    state: "launching",
    status: "pending",
    end: null,
    exit_code: null,
    created_at: "2026-11-03T12:00:00Z",
    started_at: null,
    finished_at: null,
    last_observed_at: null,
    session_id: null,
    continuation: null,
    inputs: [],
    omitted: [],
    usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
    executor: { ...blockOf(id), image: "example/worker:1" },
    collection: { state: "pending", path: null, report: null },
    publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/baseline/runs/${id}`, pr_url: null },
    ...changes
  }
}

export const withResources = (resources: Partial<DockerBlock>): RunRecord => dockerRun({ executor: { ...blockOf(RUN), image: "example/worker:1", ...resources } })

export const withoutImage = (id: string = RUN): RunRecord => dockerRun({ id, executor: blockOf(id) })

export const tarEntry = (header: HeaderData, body = ""): Buffer => {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  new Header({ mode: 0o600, uid: 10001, gid: 10001, mtime: new Date(0), type: "File", ...header, size: data.length }).encode(block, 0)
  return Buffer.concat([block, data, Buffer.alloc((512 - data.length % 512) % 512)])
}

export const tarOf = (...entries: ReadonlyArray<Buffer>): Buffer => Buffer.concat([...entries, Buffer.alloc(1024)])

export const tarWithFile = (name: string, content: unknown): Buffer =>
  tarOf(tarEntry({ path: name }, typeof content === "string" ? content : JSON.stringify(content)))

export const listing: (directory: string, prefix?: string) => Effect.Effect<Array<string>, PlatformError.PlatformError, FileSystem.FileSystem> = Effect.fn(
  "listing"
)(function*(directory, prefix = "") {
  const fs = yield* FileSystem.FileSystem
  const entries = [...(yield* fs.readDirectoryEntries(join(directory, prefix)))].sort((a, b) => a.name.localeCompare(b.name))
  const found: Array<string> = []
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.type === "Directory") found.push(`${path}/`, ...(yield* listing(directory, path)))
    else found.push(path)
  }
  return found
})

export const textOfRegularFiles = Effect.fn("textOfRegularFiles")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const texts: Array<string> = []
  for (const path of yield* listing(directory)) {
    if ((yield* fs.lstat(join(directory, path))).type === "File") texts.push(Buffer.from(yield* fs.readFile(join(directory, path))).toString("latin1"))
  }
  return texts.join("\n")
})

interface FakeContainer {
  readonly id: string
  status: string
  readonly exit: number
  readonly run: string
  readonly volume: string | undefined
}

export interface DockerCall extends DockerCommand {
  readonly leftRunning?: true
}

interface Upload {
  readonly target: string
  readonly files: ReadonlyArray<string>
  readonly text: string
  readonly owners: ReadonlyArray<string>
  readonly job: WorkerJob | undefined
  readonly run: RunRecord | undefined
}

type Answer = Effect.Effect<DockerAnswer, DockerCliFailure>

export type Script = (command: DockerCommand, usual: Answer) => Answer

export const exited = (answer: Partial<{ code: number; stdout: string; stderr: string }> = {}): DockerAnswer => ({
  _tag: "Exited",
  code: 0,
  stdout: "",
  stderr: "",
  ...answer
})

export const exits = (answer: Partial<{ code: number; stdout: string; stderr: string }>): Script => () => Effect.succeed(exited(answer))

const verbOf = (args: ReadonlyArray<string>): string => {
  const [first = "", second = ""] = args
  return ["container", "volume", "image"].includes(first) ? `${first} ${second}` : first
}

export const fileOfStdout = (command: DockerCommand): string =>
  command.stdout !== undefined && (command.stdout._tag === "File" || command.stdout._tag === "BoundedFile") ? command.stdout.file : ""

export const fileOfStdin = (command: DockerCommand | undefined): string => typeof command?.stdin === "object" ? command.stdin.file : ""

const isWorkerJob = checked(WorkerJob)

const noSuchContainer = (name: string): DockerAnswer => exited({ code: 1, stderr: `Error response from daemon: No such container: ${name}` })

const fakeDocker = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const unpacked = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-fake-docker-" })
  const calls: Array<DockerCall> = []
  const images = new Set(["example/worker:1"])
  const containers = new Map<string, FakeContainer>()
  const volumes = new Map<string, string>()
  const volumeFacts = new Map<string, { readonly createdAt?: string; readonly schema?: string }>()
  const store = new Map<string, Uint8Array>()
  const uploads: Array<Upload> = []
  const builds: Array<{ readonly files: ReadonlyArray<string>; readonly dockerfile: string }> = []
  const bundleModes: Array<number> = []
  const scripts = new Map<string, Script>()
  const daemon = { statusAfterStart: "running", buildLoadsImage: true }

  const textIfPresent = Effect.fn("fakeDocker.textIfPresent")(function*(file: string) {
    return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined
  })

  const copiedToStore = Effect.fn("fakeDocker.copiedToStore")(function*(command: DockerCommand) {
    const archive = fileOfStdin(command)
    const local = yield* fs.makeTempDirectory({ directory: unpacked })
    const owners = new Set<string>()
    listSync({ file: archive, onEntry: (entry) => owners.add(`${entry.uid ?? 0}:${entry.gid ?? 0}`) })
    extractSync({ file: archive, cwd: local })
    const job: unknown = JSON.parse((yield* textIfPresent(join(local, "job.json"))) ?? "null")
    uploads.push({
      target: command.args.at(-1) ?? "",
      files: yield* listing(local),
      text: yield* textOfRegularFiles(local),
      owners: [...owners],
      job: isWorkerJob(job) ? job : undefined,
      run: Result.getOrUndefined(storedRunRecord((yield* textIfPresent(join(local, "run.json"))) ?? ""))
    })
    return exited()
  })

  const copiedFromStore = Effect.fn("fakeDocker.copiedFromStore")(function*(command: DockerCommand) {
    const [name = "", path = ""] = (command.args[1] ?? "").split(":")
    const container = containers.get(name)
    if (container === undefined) return noSuchContainer(name)
    const bytes = store.get(`${container.volume}:${path}`)
    if (bytes === undefined) return exited({ code: 1, stderr: `Error response from daemon: Could not find the file ${path} in container ${name}` })
    yield* fs.writeFile(fileOfStdout(command), bytes)
    return exited()
  })

  const created = (args: DockerArguments): DockerAnswer => {
    const valueOf = (flag: string): string => args[args.indexOf(flag) + 1] ?? ""
    const label = (name: string): string => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? ""
    const name = valueOf("--name")
    if (containers.has(name)) return exited({ code: 1, stderr: `Conflict. The container name "/${name}" is already in use` })
    const id = label("ultrafuzz.reader") ? `reader-${name}` : CONTAINER_ID
    containers.set(name, { id, status: "created", exit: 0, run: label("ultrafuzz.run"), volume: /source=([^,]+),/.exec(valueOf("--mount"))?.[1] })
    return exited({ stdout: `${id}\n` })
  }

  const labelledVolumes = (filter: string): DockerAnswer => {
    const [, wanted] = filter.replace(/^label=/, "").split("=")
    const lines = [...volumes].filter(([, run]) => run && (!wanted || run === wanted)).map(([volume, run]) => `${volume} ${run}`)
    return exited({ stdout: lines.join("\n") })
  }

  const inspectedVolume = (format: string, name: string): string => {
    const run = volumes.get(name) ?? ""
    const facts = volumeFacts.get(name)
    return format
      .replaceAll("{{.Name}}", name)
      .replaceAll("{{.CreatedAt}}", facts?.createdAt ?? VOLUME_CREATED_AT)
      .replaceAll('{{index .Labels "ultrafuzz.run"}}', run)
      .replaceAll('{{index .Labels "ultrafuzz.schema"}}', facts?.schema ?? (run ? "ultrafuzz.run.v2" : ""))
  }

  const removedContainer = (nameOrId: string): DockerAnswer => {
    const [name] = [...containers].find(([known, container]) => known === nameOrId || container.id === nameOrId) ?? []
    return name !== undefined && containers.delete(name) ? exited() : noSuchContainer(nameOrId)
  }

  const usual = (command: DockerCommand): Answer =>
    Effect.gen(function*() {
      const { args } = command
      const last = args.at(-1) ?? ""
      const container = containers.get(last)
      switch (verbOf(args)) {
        case "info":
          return exited({ stdout: "8 16777216000 linux\n" })
        case "image inspect":
          return images.has(last) ? exited({ stdout: "sha256:1\n" }) : exited({ code: 1, stderr: `Error response from daemon: No such image: ${last}` })
        case "pull":
          images.add(last)
          return exited()
        case "build":
          builds.push({ files: yield* listing(last), dockerfile: yield* fs.readFileString(join(last, "Dockerfile")) })
          bundleModes.push((yield* fs.stat(join(last, "dist/worker.js"))).mode & 0o777)
          if (daemon.buildLoadsImage) images.add(args[args.indexOf("--tag") + 1] ?? "")
          return exited()
        case "volume create":
          volumes.set(last, args.find((arg) => arg.startsWith("ultrafuzz.run="))?.slice("ultrafuzz.run=".length) ?? "")
          return exited({ stdout: `${last}\n` })
        case "volume inspect":
          return volumes.has(last)
            ? exited({ stdout: `${inspectedVolume(args[args.indexOf("--format") + 1] ?? "", last)}\n` })
            : exited({ code: 1, stderr: `Error response from daemon: get ${last}: no such volume` })
        case "volume ls":
          return labelledVolumes(args[args.indexOf("--filter") + 1] ?? "")
        case "volume rm":
          return volumes.delete(last) ? exited() : exited({ code: 1, stderr: "no such volume" })
        case "create":
          return created(args)
        case "start":
          if (container === undefined) return noSuchContainer(last)
          container.status = daemon.statusAfterStart
          return exited({ stdout: `${last}\n` })
        case "container inspect":
          return container === undefined ? noSuchContainer(last) : exited({ stdout: `${container.id} ${container.status} ${container.exit} ${container.run}\n` })
        case "cp":
          return yield* (last === "-" ? copiedFromStore(command) : copiedToStore(command))
        case "rm":
          return removedContainer(last)
        case "exec":
        case "stop":
          return exited()
        default:
          return yield* Effect.die(new Error(`The fake Docker has no answer for: ${args.join(" ")}`))
      }
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.orDie)

  const answerTo = (call: DockerCall): Answer =>
    Effect.suspend(() => {
      calls.push(call)
      const script = scripts.get(verbOf(call.args))
      return script === undefined ? usual(call) : script(call, usual(call))
    })

  const holds = (record: RunRecord, state: Partial<FakeContainer> = {}): void => {
    if (record.executor.name !== "docker") return
    const { container_name, volume_name } = record.executor
    containers.set(container_name, { id: CONTAINER_ID, status: "running", exit: 0, run: record.id, volume: volume_name, ...state })
    volumes.set(volume_name, record.id)
  }

  const ended = (record: RunRecord, left: { readonly exit?: number; readonly complete?: unknown; readonly outputs?: Uint8Array } = {}): void => {
    holds(record, { status: "exited", exit: left.exit ?? 0 })
    const volume = `ultrafuzz-${record.id}`
    if (left.complete !== undefined) store.set(`${volume}:/run-data/complete.json`, tarWithFile("complete.json", left.complete))
    if (left.outputs !== undefined) store.set(`${volume}:/run-data/outputs`, left.outputs)
  }

  return {
    calls,
    images,
    containers,
    volumes,
    volumeFacts,
    store,
    uploads,
    builds,
    bundleModes,
    scripts,
    daemon,
    holds,
    ended,
    verbs: (): Array<string> => calls.map((call) => verbOf(call.args)),
    find: (verb: string): Array<DockerCall> => calls.filter((call) => verbOf(call.args) === verb),
    layer: Layer.succeed(
      DockerCli,
      DockerCli.of({
        run: answerTo,
        startAndLeaveRunning: (args) => Effect.asVoid(answerTo({ args, leftRunning: true }))
      })
    )
  }
})

export const packageRoot = Effect.fn("packageRoot")(function*(dockerfile: string = "FROM scratch\n") {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-test-" })
  yield* fs.writeFileString(join(root, "Dockerfile"), dockerfile)
  yield* fs.makeDirectory(join(root, "dist"))
  yield* fs.writeFileString(join(root, "dist/worker.js"), "worker bundle\n")
  yield* fs.makeDirectory(join(root, "plugins"))
  yield* fs.writeFileString(join(root, "plugins/guard.js"), "plugin\n")
  yield* fs.writeFileString(join(root, "secret.env"), "must not enter the build context\n")
  return root
})

export const stagedRun = Effect.fn("stagedRun")(function*(record: RunRecord) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-test-" }), "staging")
  const job: WorkerJob = {
    record,
    deadline_at: "2000-01-01T00:00:00.000Z",
    workspace: "/run-data/workspace",
    output_dir: "/run-data/outputs",
    profile_dir: "/run-data/profile",
    reference_dir: "/run-data/reference",
    prompt_path: "/run-data/prompt.txt"
  }
  yield* fs.makeDirectory(join(directory, "profile/skills"), { recursive: true })
  yield* fs.makeDirectory(join(directory, "reference/notes"), { recursive: true })
  yield* fs.writeFileString(join(directory, "source.tar.gz"), "archive")
  yield* fs.writeFileString(join(directory, "prompt.txt"), "Audit the source.")
  yield* fs.writeFileString(join(directory, "profile/skills/SKILL.md"), "skill", { mode: 0o600 })
  yield* fs.writeFileString(join(directory, "reference/notes/a.md"), "note")
  yield* fs.symlink("a.md", join(directory, "reference/notes/link.md"))
  yield* fs.writeFileString(join(directory, "job.json"), JSON.stringify(job))
  return directory
})

export const executorOver = Effect.fn("executorOver")(function*(cli: Layer.Layer<DockerCli>, root: string) {
  return yield* Effect.provide(dockerExecutor, Layer.fresh(Layer.mergeAll(cli, Layer.succeed(PackageRoot, root))))
})

export const dockerHost = Effect.fn("dockerHost")(function*(dockerfile?: string) {
  const docker = yield* fakeDocker
  const root = yield* packageRoot(dockerfile)
  return { docker, root, executor: yield* executorOver(docker.layer, root) }
})
