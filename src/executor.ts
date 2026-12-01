import { join, resolve } from "node:path"
import { Context, DateTime, Effect, FileSystem, Layer, Result, Schema } from "effect"
import type { Config } from "./config"
import { failInSystemWords } from "./files"
import { checked, ExecutorName, type ExecutorRecord, RunId, RunRecord, WorkerJob } from "./types"

export const RUN_STORE_MOUNT = "/run-data"

export const PackageRoot = Context.Reference<string>("ultrafuzz/PackageRoot", {
  defaultValue: () => resolve(import.meta.dir, "..")
})

const MODAL_SANDBOX_MAX_SECONDS = 86_400
export const COMPLETION_RECORD_SLACK_SECONDS = 300
export const MODAL_MAX_RUN_SECONDS = MODAL_SANDBOX_MAX_SECONDS - COMPLETION_RECORD_SLACK_SECONDS

const RUNTIME_COPY_DIRECTORY = "/opt/ultrafuzz"
const copyRuntimeOutOfWritableStore = `mkdir -p ${RUNTIME_COPY_DIRECTORY} && cp -R ${RUN_STORE_MOUNT}/runtime/. ${RUNTIME_COPY_DIRECTORY}/`
const runWorkerFromCopy = `exec bun ${RUNTIME_COPY_DIRECTORY}/worker.js --root ${RUN_STORE_MOUNT}`
export const WORKER_COMMAND = ["sh", "-c", `${copyRuntimeOutOfWritableStore} && ${runWorkerFromCopy}`]

export type Observation =
  | { readonly _tag: "Completed"; readonly record: RunRecord; readonly runtimeId?: string | undefined }
  | { readonly _tag: "Alive"; readonly runtimeId?: string | undefined }
  | { readonly _tag: "Exited"; readonly code: number; readonly runtimeId?: string | undefined }
  | { readonly _tag: "Unknown" }

export type CancelAnswer = "stop-requested" | "runtime-unknown"

export type OmittedOutput = RunRecord["omitted"][number]

const sentenceOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

export class LaunchNotStarted extends Schema.TaggedError<LaunchNotStarted>()("LaunchNotStarted", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class LaunchUnconfirmed extends Schema.TaggedError<LaunchUnconfirmed>()("LaunchUnconfirmed", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class ExecutorFailure extends Schema.TaggedError<ExecutorFailure>()("ExecutorFailure", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class UnknownExecutor extends Schema.TaggedError<UnknownExecutor>()("UnknownExecutor", { name: Schema.String }) {
  override get message() {
    return `Unknown executor ${this.name}. Use one of: ${ExecutorName.literals.join(", ")}.`
  }
}

export class WorkerBundleMissing extends Schema.TaggedError<WorkerBundleMissing>()("WorkerBundleMissing", {}) {
  override get message() {
    return "Worker bundle missing. Run bun run build before launching."
  }
}

export class StagedJobInvalid extends Schema.TaggedError<StagedJobInvalid>()("StagedJobInvalid", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class StoredRecordNotJson extends Schema.TaggedError<StoredRecordNotJson>()("StoredRecordNotJson", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class StoredRecordInvalid extends Schema.TaggedError<StoredRecordInvalid>()("StoredRecordInvalid", {}) {
  override get message() {
    return "Invalid v0.2 run record"
  }
}

const openPlatformRequests = { count: 0 }

export function unansweredRequest(): () => void {
  const request = { open: true }
  openPlatformRequests.count++
  return () => {
    if (!request.open) return
    request.open = false
    openPlatformRequests.count--
  }
}

export const unansweredRequests = (): number => openPlatformRequests.count

export interface Submission {
  readonly record: RunRecord
  readonly stagingDirectory: string
  readonly apiKey: string
}

export interface Executor {
  readonly prepare: (record: RunRecord) => Effect.Effect<void, ExecutorFailure>
  readonly launch: (submission: Submission) => Effect.Effect<string, LaunchNotStarted | LaunchUnconfirmed>
  readonly observe: (record: RunRecord) => Effect.Effect<Observation, ExecutorFailure>
  readonly downloadOutputs: (request: { readonly record: RunRecord; readonly destination: string }) => Effect.Effect<Array<OmittedOutput>, ExecutorFailure>
  readonly cancel: (record: RunRecord) => Effect.Effect<CancelAnswer, ExecutorFailure>
  readonly recoverRecords: (request: { readonly config: Config; readonly id?: string | undefined }) => Effect.Effect<Array<RunRecord>, ExecutorFailure>
}

export type ExecutorLoader<R = never> = (name: ExecutorName) => Effect.Effect<Executor, ExecutorFailure | UnknownExecutor, R>

export class ExecutorRegistry extends Context.Service<ExecutorRegistry, {
  readonly get: (name: ExecutorName) => Effect.Effect<Executor, ExecutorFailure | UnknownExecutor>
}>()("ultrafuzz/ExecutorRegistry") {
  static readonly loadedOnceBy = <R = never>(load: ExecutorLoader<R>): Layer.Layer<ExecutorRegistry, never, R> =>
    Layer.effect(
      ExecutorRegistry,
      Effect.gen(function*() {
        const platform = yield* Effect.context<R>()
        const docker = yield* Effect.cached(Effect.provideContext(load("docker"), platform))
        const modal = yield* Effect.cached(Effect.provideContext(load("modal"), platform))
        return ExecutorRegistry.of({
          get: (name) => {
            switch (name) {
              case "docker":
                return docker
              case "modal":
                return modal
              default:
                return Effect.fail(new UnknownExecutor({ name: String(name satisfies never) }))
            }
          }
        })
      })
    )
}

type Settings<Name extends ExecutorName> = NonNullable<Config[Name]>

export type ConfiguredExecutor =
  | { readonly name: "docker"; readonly settings: Settings<"docker"> }
  | { readonly name: "modal"; readonly settings: Settings<"modal"> }

export const configuredExecutor = (config: Config, name: ExecutorName): ConfiguredExecutor | undefined => {
  if (name === "modal") return config.modal === undefined ? undefined : { name, settings: config.modal }
  return config.docker === undefined ? undefined : { name, settings: config.docker }
}

const dockerResourceName = (id: string): string => `ultrafuzz-${id}`

export const executorRecord = (plan: {
  readonly executor: ConfiguredExecutor
  readonly id: string
  readonly requestedTimeoutSeconds: number
}): ExecutorRecord => {
  const { executor, id, requestedTimeoutSeconds } = plan
  if (executor.name === "modal") {
    return {
      name: executor.name,
      ...executor.settings,
      timeout_seconds: Math.min(requestedTimeoutSeconds, MODAL_MAX_RUN_SECONDS),
      volume_name: id,
      runtime_id: null
    }
  }
  return {
    name: executor.name,
    ...executor.settings,
    timeout_seconds: requestedTimeoutSeconds,
    container_name: dockerResourceName(id),
    volume_name: dockerResourceName(id),
    runtime_id: null
  }
}

export const stageRuntime = Effect.fn("Executor.stageRuntime")(function*(place: {
  readonly stagingDirectory: string
  readonly packageRoot: string
}) {
  const fs = yield* FileSystem.FileSystem
  const destination = join(place.stagingDirectory, "runtime")
  yield* fs.makeDirectory(destination, { recursive: true })
  const bundle = join(place.packageRoot, "dist/worker.js")
  const isBundled = yield* Effect.match(fs.stat(bundle), { onFailure: () => false, onSuccess: (info) => info.type === "File" })
  if (!isBundled) return yield* new WorkerBundleMissing()
  yield* fs.copyFile(bundle, join(destination, "worker.js"))
  yield* fs.copy(join(place.packageRoot, "plugins"), join(destination, "plugins"), { overwrite: true })
}, failInSystemWords)

const PropertiesThatTheDeadlineChanges = Schema.Struct({
  deadline_at: WorkerJob.fields.deadline_at,
  record: Schema.Struct({ state: RunRecord.fields.state, started_at: RunRecord.fields.started_at })
})

const hasThePropertiesThatTheDeadlineChanges = checked(PropertiesThatTheDeadlineChanges)

const isTrustedAsWorkerJob = (staged: unknown): staged is WorkerJob => hasThePropertiesThatTheDeadlineChanges(staged)

export const jobWithDeadlineFromNow = Effect.fn("Executor.jobWithDeadlineFromNow")(function*(start: {
  readonly stagingDirectory: string
  readonly timeoutSeconds: number
}) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(join(start.stagingDirectory, "job.json"))
  const staged = yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new StagedJobInvalid({ cause }) })
  if (!isTrustedAsWorkerJob(staged)) return yield* new StagedJobInvalid({ cause: "The staged job.json is not a worker job." })
  const now = yield* DateTime.now
  staged.deadline_at = DateTime.formatIso(DateTime.add(now, { seconds: start.timeoutSeconds }))
  staged.record.started_at = DateTime.formatIso(now)
  staged.record.state = "launching"
  return staged
}, failInSystemWords)

const PropertiesThatMarkAStoredRecord = Schema.Struct({
  schema: RunRecord.fields.schema,
  id: RunId,
  executor: Schema.Struct({ name: ExecutorName })
})

const hasTheMarksOfAStoredRecord = checked(PropertiesThatMarkAStoredRecord)

const isTrustedAsStoredRecord = (stored: unknown): stored is RunRecord => hasTheMarksOfAStoredRecord(stored)

export const storedRunRecord = (text: string): Result.Result<RunRecord, StoredRecordNotJson | StoredRecordInvalid> =>
  Result.flatMap(
    Result.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new StoredRecordNotJson({ cause }) }),
    (stored) => isTrustedAsStoredRecord(stored) ? Result.succeed(stored) : Result.fail(new StoredRecordInvalid())
  )
