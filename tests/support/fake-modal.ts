import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, type Stats, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Duration, Effect, FileSystem, Layer } from "effect"
import type { ModalClient, SandboxCreateParams } from "modal"
import { PackageRoot, RUN_STORE_MOUNT, type Submission } from "../../src/executor"
import { makeModalExecutor, ModalSdk, ModalSettings } from "../../src/modal"
import type { ExecutorRecord, RunRecord, WorkerJob } from "../../src/types"
import { withEnvironment } from "./host-tools"
import { temporaryDirectory } from "./workspace"

const withoutTheProfileOfThisUser = withEnvironment({ MODAL_CONFIG_PATH: join(tmpdir(), "ultrafuzz-test-no-modal-profile.toml") })

export const sdk = await Effect.runPromise(Effect.scoped(Effect.andThen(withoutTheProfileOfThisUser, Effect.promise(() => import("modal")))))

const TOKEN = { tokenId: "ak-test", tokenSecret: "as-test" }

const transportThatIsNeverUsed = new sdk.ModalClient(TOKEN).cpClient

export const ID = "20261126-120000-ab12cd34"
export const OTHER_ID = "20261126-130000-11223344"
export const KEY = "test-key-that-must-stay-out-of-everything-but-the-secret"
export const CREDENTIAL = { variable: "OPENROUTER_API_KEY", value: KEY }

type ModalRecord = Extract<ExecutorRecord, { name: "modal" }>

interface RecordChanges extends Partial<Omit<RunRecord, "id" | "executor">> {
  readonly run?: string
  readonly modal?: Partial<ModalRecord>
}

export const record = ({ run = ID, modal = {}, ...changes }: RecordChanges = {}): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id: run,
  label: "baseline",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/pareto", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "launching",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-26T12:00:00Z",
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "modal", app: "ultrafuzz", environment: "main", cpu: 4, memory_mib: 8192, timeout_seconds: 3600, volume_name: run, runtime_id: null, ...modal },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${run}`, path: `attempts/baseline/runs/${run}`, pr_url: null },
  ...changes
})

export const finished = (run = ID): RunRecord => record({ run, state: "finished", status: "succeeded", end: "completed", exit_code: 0 })

export const listing = (directory: string, prefix = ""): Array<string> =>
  readdirSync(join(directory, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((item) => {
      const path = prefix ? `${prefix}/${item.name}` : item.name
      return item.isDirectory() ? [`${path}/`, ...listing(directory, path)] : [path]
    })

export const contents = (directory: string): string =>
  listing(directory)
    .filter((path) => !path.endsWith("/") && lstatSync(join(directory, path)).isFile())
    .map((path) => readFileSync(join(directory, path), "latin1"))
    .join("\n")

export const grpcFailure = (code: number, text: string): Error =>
  Object.assign(new Error(`/modal.client.ModalClient/SandboxWaitV2 ${text}`), { name: "ClientError", code })

export type StoreFiles = Readonly<Record<string, string | RunRecord>>

const mirror = (from: string, to: string): void => {
  rmSync(to, { recursive: true, force: true })
  if (Bun.spawnSync(["cp", "-a", from, to]).exitCode !== 0) throw new Error(`Could not copy ${from}`)
}

const isInStore = (path: string): boolean => path === RUN_STORE_MOUNT || path.startsWith(`${RUN_STORE_MOUNT}/`)

const lastPartOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1)

const typeOf = (stat: Stats): string => {
  if (stat.isFile()) return "file"
  if (stat.isDirectory()) return "directory"
  return stat.isSymbolicLink() ? "symlink" : "fifo"
}

const NEEDS_AN_ATTACHED_HANDLE: ReadonlyArray<string> = ["poll", "exec", "terminate", "filesystem", "reloadVolumes"]

interface FakeApp {
  readonly appId: string
  readonly name: string
}

interface FakeVolume {
  readonly volumeId: string
  readonly name: string
  readonly readOnly: boolean
  readonly withMountOptions: (options: { readonly readOnly?: boolean }) => FakeVolume
}

interface BuiltImage {
  readonly imageId: string
  readonly base: string
  readonly commands: ReadonlyArray<string>
}

interface ImagePlan {
  readonly base: string
  readonly commands: ReadonlyArray<string>
  readonly dockerfileCommands: (more: ReadonlyArray<string>) => ImagePlan
  readonly build: (app: FakeApp) => Promise<BuiltImage>
}

interface Mount {
  readonly volume: string
  readonly directory: string
  readonly readOnly: boolean
}

type SandboxOptions = Omit<SandboxCreateParams, "volumes"> & { readonly app?: string; readonly image?: unknown }

interface Request {
  readonly name: string
  readonly params?: unknown
}

interface ListedVolume {
  readonly name: string
  readonly createdAt: number
  readonly legacy?: boolean
}

interface ListRequest {
  readonly environmentName: string
  readonly pagination: { readonly maxObjects: number; readonly createdBefore: number }
}

export class FakeSandbox {
  readonly sandboxId: string
  readonly options: SandboxOptions
  readonly mounts: Readonly<Record<string, string>>
  readonly execs: Array<ReadonlyArray<string>> = []
  readonly execOptions: Array<unknown> = []
  readonly terminated: Array<{ readonly wait: boolean }> = []
  readonly stats: Array<string> = []
  readonly tails: Array<unknown> = []
  detached = 0
  reloads = 0
  exit: number | null = null
  private readonly modal: FakeModal
  private readonly mount: Mount | undefined
  private readonly disk: string

  constructor(made: {
    readonly modal: FakeModal
    readonly sandboxId: string
    readonly options: SandboxOptions
    readonly mounts?: Readonly<Record<string, string>>
    readonly mount: Mount | undefined
  }) {
    this.modal = made.modal
    this.sandboxId = made.sandboxId
    this.options = made.options
    this.mounts = made.mounts ?? {}
    this.mount = made.mount
    this.disk = made.modal.scratch()
  }

  handle(): FakeSandbox {
    const use = { attached: true }
    return new Proxy(this, {
      get: (box, key) => {
        if (key === "detach") {
          return () => {
            use.attached = false
            box.detached++
          }
        }
        if (!use.attached && NEEDS_AN_ATTACHED_HANDLE.includes(String(key))) throw new Error(`ClientClosedError: ${String(key)} was used after detach()`)
        const value: unknown = Reflect.get(box, key, box)
        return typeof value === "function" ? value.bind(box) : value
      }
    })
  }

  local(path: string): string {
    if (isInStore(path)) {
      if (this.mount === undefined) throw new Error(`No Volume is mounted at ${RUN_STORE_MOUNT} in ${this.sandboxId}`)
      return join(this.mount.directory, path.slice(RUN_STORE_MOUNT.length))
    }
    if (path.startsWith("/tmp/")) return join(this.disk, path.slice(5))
    throw new Error(`The fake sandbox has no path ${path}`)
  }

  private writable(path: string): string {
    if (isInStore(path) && this.mount?.readOnly) throw new Error("Read-only file system")
    return this.local(path)
  }

  private get kind(): "worker" | "helper" {
    return this.options.name ? "worker" : "helper"
  }

  private get writtenStore(): string | undefined {
    return this.mount === undefined || this.mount.readOnly ? undefined : this.mount.volume
  }

  private present(path: string): string {
    if (this.modal.unavailable) throw new sdk.NotFoundError("The Sandbox is unavailable. This Sandbox may have already shut down.")
    const local = this.local(path)
    if (!lstatSync(local, { throwIfNoEntry: false })) throw new sdk.SandboxFilesystemNotFoundError(`No such file or directory: ${path}`)
    return local
  }

  private ran(command: { readonly script: string; readonly zero: string; readonly paths: ReadonlyArray<string> }): number {
    const run = (locals: ReadonlyArray<string>): number =>
      Bun.spawnSync(["sh", "-c", command.script, command.zero, ...locals], { stdout: "ignore", stderr: "ignore" }).exitCode
    const [first = "", second = "", third] = command.paths
    if (command.paths.length === 3 && third !== undefined) return run([first, this.local(second), this.writable(third)])
    return command.paths.length === 2 ? run([this.local(first), this.local(second)]) : 0
  }

  readonly filesystem = {
    stat: async (path: string) => {
      this.stats.push(path)
      await this.modal.beforeStat?.()
      const local = this.present(path)
      const stat = lstatSync(local)
      return {
        name: lastPartOf(path),
        path: local,
        type: typeOf(stat),
        size: stat.size,
        mode: stat.mode & 0o7777,
        permissions: "",
        owner: "root",
        group: "root",
        modifiedTime: Math.floor(stat.mtimeMs / 1000),
        symlinkTarget: stat.isSymbolicLink() ? readlinkSync(local) : null
      }
    },
    readText: async (path: string) => readFileSync(this.present(path), "utf8"),
    writeText: async (data: string, path: string) => {
      const local = this.writable(path)
      this.modal.log.push(`write ${this.kind} ${lastPartOf(path)}`)
      mkdirSync(dirname(local), { recursive: true })
      writeFileSync(local, data)
    },
    copyFromLocal: async (from: string, path: string) => {
      const local = this.writable(path)
      copyFileSync(from, local)
      this.modal.uploads.push(readFileSync(local))
      if (this.modal.corrupt) writeFileSync(local, "x", { flag: "a" })
    },
    copyToLocal: async (path: string, to: string) => {
      this.modal.copies.push(path)
      const from = this.present(path)
      if (this.modal.copyFailure) throw this.modal.copyFailure
      await this.modal.copyWait
      mkdirSync(dirname(to), { recursive: true })
      if (this.modal.archive) writeFileSync(to, this.modal.archive)
      else copyFileSync(from, to)
      this.modal.arrived++
    }
  }

  readonly logs = {
    tail: (params?: unknown) => {
      const modal = this.modal
      this.tails.push(params)
      return (async function*() {
        if (modal.logFailure) throw modal.logFailure
        for (const message of modal.output) yield { message }
      })()
    }
  }

  readonly exec = async (command: ReadonlyArray<string>, options?: unknown) => {
    const [program = "", , script = "", zero = "", ...paths] = command
    this.execs.push(command)
    this.execOptions.push(options)
    this.modal.log.push(`exec ${this.kind} ${program === "sh" ? "script" : program}`)
    this.modal.onExec?.(this)
    const code = this.modal.exits.get(program) ?? (program === "sh" ? this.ran({ script, zero, paths }) : 0)
    if (code === 0 && program === "sync" && this.writtenStore !== undefined) this.modal.commit(this.writtenStore)
    return {
      wait: async () => {
        await this.modal.beforeWait?.()
        if (this.modal.waitFailure) throw this.modal.waitFailure
        return code
      },
      stderr: { readText: async () => this.modal.stderr }
    }
  }

  readonly poll = async () => {
    if (this.modal.pollFailure) throw this.modal.pollFailure
    return this.exit
  }

  readonly terminate = async (params?: { readonly wait?: boolean }) => {
    const wait = Boolean(params?.wait)
    this.terminated.push({ wait })
    this.modal.log.push(`terminate ${this.kind}`)
    if (this.kind === "helper") await this.modal.helperStop
    if (this.modal.terminateFailure) throw this.modal.terminateFailure
    this.exit ??= 137
    if (this.writtenStore !== undefined) {
      if (wait && !this.modal.delayed) this.modal.commit(this.writtenStore)
      else this.modal.pending.add(this.writtenStore)
    }
    return wait ? this.exit : undefined
  }

  readonly reloadVolumes = async () => {
    this.reloads++
    for (const name of this.modal.pending) this.modal.commit(name)
    this.modal.onReload?.(this.reloads)
  }
}

export class FakeModal {
  profile: Record<string, string | undefined> = { ...TOKEN }
  readonly log: Array<string> = []
  readonly stores = new Map<string, string>()
  readonly directories = new Map<string, string>()
  readonly committed = new Map<string, string>()
  readonly pending = new Set<string>()
  readonly volumeRequests: Array<Request> = []
  readonly deleted: Array<Request> = []
  readonly volumeIds = new Map<string, string>()
  readonly deletesById: Array<unknown> = []
  readonly appRequests: Array<Request> = []
  readonly boxes: Array<FakeSandbox> = []
  readonly named = new Map<string, FakeSandbox>()
  readonly lookups: Array<{ readonly app: string; readonly name: string; readonly params?: unknown }> = []
  readonly builds: Array<{ readonly base: string; readonly commands: ReadonlyArray<string>; readonly app: string }> = []
  readonly imageIds: Array<string> = []
  readonly secretEntries: Array<Record<string, string>> = []
  readonly uploads: Array<Buffer> = []
  readonly listed: Array<ListedVolume> = []
  readonly listRequests: Array<ListRequest> = []
  readonly copies: Array<string> = []
  readonly exits = new Map<string, number>()
  readonly buildFailures: Array<Error> = []
  arrived = 0
  delayed = false
  corrupt = false
  unavailable = false
  stderr = ""
  output: ReadonlyArray<string> = []
  archive: Buffer | undefined
  logFailure: Error | undefined
  buildFailure: Error | undefined
  copyFailure: Error | undefined
  waitFailure: Error | undefined
  pollFailure: Error | undefined
  lookupFailure: Error | undefined
  terminateFailure: Error | undefined
  secretFailure: Error | undefined
  deleteFailure: Error | undefined
  volumeFailure: Error | undefined
  createFailure: ((params: SandboxCreateParams) => Error | undefined) | undefined
  copyWait: Promise<void> | undefined
  helperStop: Promise<void> | undefined
  beforeBuild: (() => Promise<void>) | undefined
  beforeCreate: ((params: SandboxCreateParams) => Promise<void>) | undefined
  beforeStat: (() => Promise<void>) | undefined
  beforeWait: (() => Promise<void>) | undefined
  onExec: ((box: FakeSandbox) => void) | undefined
  onReload: ((count: number) => void) | undefined
  readonly scratch: () => string
  private readonly volumesMade: Array<FakeVolume> = []

  constructor(scratch: () => string) {
    this.scratch = scratch
  }

  client(): ModalClient {
    return Object.assign(new sdk.ModalClient({ ...TOKEN, cpClient: transportThatIsNeverUsed }), {
      profile: this.profile,
      apps: this.apps,
      images: this.images,
      secrets: this.secrets,
      volumes: this.volumes,
      sandboxes: this.sandboxes,
      cpClient: this.cpClient,
      environmentName: (environment?: string) => environment || ""
    })
  }

  workers(): Array<FakeSandbox> {
    return this.boxes.filter((box) => box.options.name)
  }

  helpers(): Array<FakeSandbox> {
    return this.boxes.filter((box) => !box.options.name)
  }

  workerAt(index: number): FakeSandbox {
    return this.oneOf("worker", index)
  }

  helperAt(index: number): FakeSandbox {
    return this.oneOf("helper", index)
  }

  directoryOf(name: string): string {
    const directory = this.directories.get(name)
    if (directory === undefined) throw new Error(`The fake has no Volume ${name}`)
    return directory
  }

  store(name: string, files: StoreFiles = {}): string {
    const directory = this.scratch()
    this.stores.set(name, directory)
    this.directories.set(name, directory)
    this.committed.set(name, this.scratch())
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true })
      writeFileSync(join(directory, path), typeof value === "string" ? value : JSON.stringify(value))
    }
    this.commit(name)
    return directory
  }

  commit(name: string): void {
    const committed = this.committed.get(name)
    if (committed === undefined) throw new Error(`The fake has no Volume ${name}`)
    this.pending.delete(name)
    mirror(this.directoryOf(name), committed)
  }

  worker(given: { readonly run?: string; readonly exit?: number | null } = {}): { readonly box: FakeSandbox; readonly run: RunRecord } {
    const { exit = null, run = ID } = given
    const directory = this.stores.get(run)
    const box = new FakeSandbox({
      modal: this,
      sandboxId: `sb-worker-${run}`,
      options: { name: run },
      mount: directory === undefined ? undefined : { volume: run, directory, readOnly: false }
    })
    box.exit = exit
    if (exit !== null && directory !== undefined) this.commit(run)
    this.boxes.push(box)
    this.named.set(run, box)
    return { box, run: record({ run, state: "running", modal: { runtime_id: box.sandboxId } }) }
  }

  volumeIdOf(name: string): string {
    return this.volumeIds.get(name) ?? `vo-${name}`
  }

  private oneOf(kind: "worker" | "helper", index: number): FakeSandbox {
    const box = (kind === "worker" ? this.workers() : this.helpers())[index]
    if (box === undefined) throw new Error(`The fake has no ${kind} sandbox ${index}`)
    return box
  }

  private volume({ name, readOnly }: Pick<FakeVolume, "name" | "readOnly">): FakeVolume {
    const made: FakeVolume = { volumeId: this.volumeIdOf(name), name, readOnly, withMountOptions: (options) => this.volume({ name, readOnly: Boolean(options.readOnly) }) }
    this.volumesMade.push(made)
    return made
  }

  private volumeMadeHere(mounted: unknown): FakeVolume {
    const made = this.volumesMade.find((volume) => volume === mounted)
    if (made === undefined) throw new Error("A sandbox request mounts a Volume that this fake did not make")
    return made
  }

  private image(base: string, commands: ReadonlyArray<string>): ImagePlan {
    return {
      base,
      commands,
      dockerfileCommands: (more) => this.image(base, [...commands, ...more]),
      build: async (app) => {
        await this.beforeBuild?.()
        this.builds.push({ base, commands, app: app.appId })
        const failure = this.buildFailures.shift() ?? this.buildFailure
        if (failure) throw failure
        return { imageId: `im-built-${this.builds.length}`, base, commands }
      }
    }
  }

  private mountOf(volume: FakeVolume | undefined): Mount | undefined {
    if (volume === undefined || !this.stores.has(volume.name)) return undefined
    const live = this.directoryOf(volume.name)
    const committed = this.committed.get(volume.name) ?? live
    if (!volume.readOnly) mirror(committed, live)
    return { volume: volume.name, directory: volume.readOnly ? committed : live, readOnly: volume.readOnly }
  }

  readonly apps = {
    fromName: async (name: string, params?: unknown): Promise<FakeApp> => {
      this.appRequests.push({ name, params })
      return { appId: `ap-${name}`, name }
    }
  }

  readonly images = {
    fromRegistry: (tag: string) => this.image(tag, []),
    fromId: async (imageId: string) => {
      this.imageIds.push(imageId)
      return { imageId }
    }
  }

  readonly secrets = {
    fromObject: async (entries: Record<string, string>) => {
      if (this.secretFailure) throw this.secretFailure
      this.secretEntries.push(entries)
      return { secret: this.secretEntries.length }
    }
  }

  readonly volumes = {
    fromName: async (name: string, params?: { readonly createIfMissing?: boolean }) => {
      this.volumeRequests.push({ name, params })
      if (this.volumeFailure) throw this.volumeFailure
      if (!this.stores.has(name)) {
        if (!params?.createIfMissing) throw new sdk.NotFoundError(`Volume '${name}' not found`)
        this.store(name)
      }
      return this.volume({ name, readOnly: false })
    },
    delete: async (name: string, params?: unknown) => {
      if (this.deleteFailure) throw this.deleteFailure
      this.deleted.push({ name, params })
      this.stores.delete(name)
    }
  }

  readonly sandboxes = {
    create: async (app: FakeApp, image: unknown, params: SandboxCreateParams) => {
      await this.beforeCreate?.(params)
      const failure = this.createFailure?.(params)
      if (failure) throw failure
      const { volumes = {}, ...options } = params
      const mounted = Object.entries(volumes).map(([path, volume]) => ({ path, volume: this.volumeMadeHere(volume) }))
      const box = new FakeSandbox({
        modal: this,
        sandboxId: `sb-${this.boxes.length + 1}`,
        options: { ...options, app: app.appId, image },
        mounts: Object.fromEntries(mounted.map(({ path, volume }) => [path, `${volume.name}:${volume.readOnly ? "ro" : "rw"}`])),
        mount: this.mountOf(mounted.find(({ path }) => path === RUN_STORE_MOUNT)?.volume)
      })
      this.boxes.push(box)
      if (params.name) this.named.set(params.name, box)
      this.log.push(`create ${params.name ? "worker" : "helper"}`)
      return box.handle()
    },
    fromId: async (sandboxId: string) =>
      this.boxes.find((box) => box.sandboxId === sandboxId)?.handle() ?? {
        sandboxId,
        poll: async () => {
          throw grpcFailure(5, "NOT_FOUND: Sandbox not found")
        },
        detach: () => {}
      },
    fromName: async (app: string, name: string, params?: unknown) => {
      this.lookups.push({ app, name, params })
      if (this.lookupFailure) throw this.lookupFailure
      const box = this.named.get(name)
      if (!box) throw new sdk.NotFoundError(`Sandbox with name '${name}' not found in App '${app}'`)
      return box.handle()
    }
  }

  readonly cpClient = {
    volumeDelete: async (request: { readonly volumeId?: string }) => {
      this.deletesById.push(request)
      if (this.deleteFailure) throw this.deleteFailure
      const name = [...this.stores.keys()].find((stored) => this.volumeIdOf(stored) === request.volumeId)
      if (name === undefined) throw grpcFailure(5, "NOT_FOUND: Volume not found")
      this.stores.delete(name)
      return {}
    },
    volumeList: async (request: ListRequest) => {
      this.listRequests.push(request)
      const { createdBefore, maxObjects } = request.pagination
      const items = [...this.listed]
        .sort((a, b) => b.createdAt - a.createdAt)
        .filter((item) => !createdBefore || item.createdAt < createdBefore)
        .slice(0, maxObjects)
      return {
        environmentName: request.environmentName,
        items: items.map((item) =>
          item.legacy
            ? { label: item.name, volumeId: `vo-${item.name}`, createdAt: item.createdAt, metadata: undefined }
            : {
              label: "",
              volumeId: `vo-${item.name}`,
              createdAt: 0,
              metadata: { version: 2, name: item.name, creationInfo: { createdAt: item.createdAt, createdBy: "test" } }
            }
        )
      }
    }
  }
}

export const sdkOverTransport = (answers: Readonly<Record<string, (request: unknown) => unknown>>) => {
  const calls: Array<{ readonly method: string; readonly request: unknown }> = []
  const stub = new Proxy(transportThatIsNeverUsed, {
    get: (_target, key) => async (request: unknown) => {
      const method = String(key)
      calls.push({ method, request })
      const answer = answers[method]
      if (answer === undefined) throw new Error(`The test has no answer for ${method}`)
      return answer(request)
    }
  })
  return { calls, client: new sdk.ModalClient({ ...TOKEN, cpClient: stub }) }
}

const WORKER_DOCKERFILE = 'FROM example/base:1\nARG TOOL=1\nRUN install \\\n  tool\nCOPY dist/worker.js /opt/ultrafuzz/worker.js\nWORKDIR /run-data\nCMD ["bun"]\n'

const packageIn = (scratch: string): string => {
  const directory = join(scratch, "package")
  mkdirSync(join(directory, "dist"), { recursive: true })
  mkdirSync(join(directory, "plugins"))
  writeFileSync(join(directory, "Dockerfile"), WORKER_DOCKERFILE)
  writeFileSync(join(directory, "dist/worker.js"), "// worker bundle\n")
  writeFileSync(join(directory, "plugins/plugin.js"), "// plugin\n")
  return directory
}

const stagedIn = (scratch: string, run: string): string => {
  const directory = join(scratch, "staging")
  const job: WorkerJob = {
    record: record({ run, state: "prepared" }),
    deadline_at: "2000-01-01T00:00:00.000Z",
    workspace: "/run-data/workspace",
    output_dir: "/run-data/outputs",
    profile_dir: "/run-data/profile",
    reference_dir: "/run-data/reference",
    prompt_path: "/run-data/prompt.txt"
  }
  mkdirSync(join(directory, "profile/skills"), { recursive: true })
  writeFileSync(join(directory, "source.tar.gz"), "source archive")
  writeFileSync(join(directory, "prompt.txt"), "Audit this source.")
  writeFileSync(join(directory, "profile/skills/check.sh"), "#!/bin/sh\n")
  chmodSync(join(directory, "profile/skills/check.sh"), 0o700)
  writeFileSync(join(directory, "profile/prompt.mdx"), "Audit.")
  chmodSync(join(directory, "profile/prompt.mdx"), 0o600)
  symlinkSync("prompt.mdx", join(directory, "profile/alias.mdx"))
  writeFileSync(join(directory, "job.json"), JSON.stringify(job))
  return directory
}

export const filesWhoseRemovalNeverEnds = (path: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs): FileSystem.FileSystem => ({
        ...fs,
        remove: (removed, options) => removed === path ? Effect.never : fs.remove(removed, options)
      }))
    ),
    BunFileSystem.layer
  ))

interface ExecutorOptions {
  readonly settings?: Partial<ModalSettings>
  readonly files?: Layer.Layer<FileSystem.FileSystem>
  readonly client?: () => ModalClient
}

export const modalWorld = Effect.gen(function*() {
  const root = yield* temporaryDirectory
  const production = yield* ModalSettings
  const scratch = (): string => mkdtempSync(join(root, "scratch-"))
  const modal = new FakeModal(scratch)
  const packageRoot = packageIn(scratch())
  const staged = (run = ID): string => stagedIn(scratch(), run)

  const executorWith = (given: ExecutorOptions = {}) => {
    const client = given.client ?? (() => modal.client())
    const made = makeModalExecutor.pipe(
      Effect.provide(Layer.fresh(Layer.merge(Layer.succeed(ModalSdk, ModalSdk.of({ client: Effect.sync(client), errors: sdk })), Layer.succeed(PackageRoot, packageRoot)))),
      Effect.provideService(ModalSettings, { ...production, retryPause: Duration.zero, ...given.settings })
    )
    return given.files === undefined ? made : Effect.provide(made, given.files)
  }

  const executor = yield* executorWith()
  const submission = (run: RunRecord = record()): Submission => ({ record: run, stagingDirectory: staged(run.id), credential: CREDENTIAL })

  const launch = (run?: RunRecord) => Effect.map(executor.launch(submission(run)), (launched) => launched.runtimeId)

  return { modal, executor, executorWith, packageRoot, scratch, staged, submission, launch }
})
