import { isAbsolute, join, resolve } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Result, Schema } from "effect"
import { create as createTar } from "tar"
import type { Config } from "./config"
import { failInSystemWords, type FileSystemFailure, isFile, isInside } from "./files"
import { sentenceOf } from "./thrown"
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

export class ExecutorRefused extends Schema.TaggedError<ExecutorRefused>()("ExecutorRefused", { message: Schema.String }) {}

export class StoredRecordUnusable extends Schema.TaggedError<StoredRecordUnusable>()("StoredRecordUnusable", { message: Schema.String }) {}

export const INVALID_RUN_ID = "Invalid run id"

export const notConfigured = (name: ExecutorName): string => `Executor ${name} is not configured. Add a [${name}] table to ultrafuzz.toml.`

export const workerBundleMissing = (): ExecutorRefused => new ExecutorRefused({ message: "Worker bundle missing. Run bun run build before launching." })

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

export type ExecutorLoader<R = never> = (name: ExecutorName) => Effect.Effect<Executor, ExecutorFailure | ExecutorRefused, R>

export class ExecutorRegistry extends Context.Service<ExecutorRegistry, {
  readonly get: (name: ExecutorName) => Effect.Effect<Executor, ExecutorFailure | ExecutorRefused>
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
                return Effect.fail(new ExecutorRefused({ message: `Unknown executor ${String(name satisfies never)}. Use one of: ${ExecutorName.literals.join(", ")}.` }))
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
  if (!(yield* isFile(bundle))) return yield* workerBundleMissing()
  yield* fs.copyFile(bundle, join(destination, "worker.js"))
  yield* fs.copy(join(place.packageRoot, "plugins"), join(destination, "plugins"), { overwrite: true })
}, failInSystemWords)

const READABLE_BY_THE_HARNESS_USER = { directory: 0o755, executable: 0o755, file: 0o644 }
const ANY_EXECUTE_BIT = 0o111

export const admitStagedInputs: (
  directory: string,
  stagedRun: string
) => Effect.Effect<void, ExecutorRefused | FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Executor.admitStagedInputs")(
  function*(directory: string, stagedRun: string) {
    const fs = yield* FileSystem.FileSystem
    for (const entry of yield* fs.readDirectoryEntries(directory)) {
      const path = join(directory, entry.name)
      if (entry.type === "SymbolicLink") {
        const link = yield* fs.readLink(path)
        if (isAbsolute(link) || !isInside(stagedRun, resolve(directory, link))) {
          return yield* new ExecutorRefused({ message: "Input symlink escapes the staged run" })
        }
      } else if (entry.type === "Directory") {
        yield* fs.chmod(path, READABLE_BY_THE_HARNESS_USER.directory)
        yield* admitStagedInputs(path, stagedRun)
      } else if (entry.type === "File") {
        const isExecutable = ((yield* fs.stat(path)).mode & ANY_EXECUTE_BIT) !== 0
        yield* fs.chmod(path, isExecutable ? READABLE_BY_THE_HARNESS_USER.executable : READABLE_BY_THE_HARNESS_USER.file)
      } else return yield* new ExecutorRefused({ message: `Cannot upload non-regular input: ${entry.name}` })
    }
  },
  failInSystemWords
)

export const tarOfDirectory = Effect.fn("Executor.tarOfDirectory")(function*(pack: { readonly directory: string; readonly archive: string }) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(pack.directory)
  yield* Effect.tryPromise({
    try: () => createTar({ file: pack.archive, cwd: pack.directory, portable: true }, names.map((name) => `./${name}`)),
    catch: (cause) => new ExecutorRefused({ message: sentenceOf(cause) })
  })
}, failInSystemWords)

const isStagedJob = checked(Schema.Struct({
  deadline_at: WorkerJob.fields.deadline_at,
  record: Schema.Struct({ state: RunRecord.fields.state, started_at: RunRecord.fields.started_at })
}))

const isTrustedAsWorkerJob = (staged: unknown): staged is WorkerJob => isStagedJob(staged)

export const jobWithDeadlineFromNow = Effect.fn("Executor.jobWithDeadlineFromNow")(function*(start: {
  readonly stagingDirectory: string
  readonly timeoutSeconds: number
}) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(join(start.stagingDirectory, "job.json"))
  const staged = yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new ExecutorRefused({ message: sentenceOf(cause) }) })
  if (!isTrustedAsWorkerJob(staged)) return yield* new ExecutorRefused({ message: "The staged job.json is not a worker job." })
  const now = yield* DateTime.now
  staged.deadline_at = DateTime.formatIso(DateTime.add(now, { seconds: start.timeoutSeconds }))
  staged.record.started_at = DateTime.formatIso(now)
  staged.record.state = "launching"
  return staged
}, failInSystemWords)

export const STORED_RECORD_MAX_BYTES = 16 * 1024 * 1024

export type StoredRecordFile = "complete.json" | "run.json"

const hasStoredRecordMarks = checked(Schema.Struct({
  schema: RunRecord.fields.schema,
  id: RunId,
  executor: Schema.Struct({ name: ExecutorName })
}))

const isTrustedAsStoredRecord = (stored: unknown): stored is RunRecord => hasStoredRecordMarks(stored)

const unusable = (message: string): StoredRecordUnusable => new StoredRecordUnusable({ message })

export const unusableStoredRecord = (): StoredRecordUnusable => unusable("Invalid stored run record")

export const storedRunRecord = (text: string): Result.Result<RunRecord, StoredRecordUnusable> =>
  Result.flatMap(
    Result.try({ try: (): unknown => JSON.parse(text), catch: (cause) => unusable(sentenceOf(cause)) }),
    (stored) => isTrustedAsStoredRecord(stored) ? Result.succeed(stored) : Result.fail(unusable("Invalid v0.2 run record"))
  )

export const reportUnusableRecord = (record: RunRecord, failure: StoredRecordUnusable): Effect.Effect<void> =>
  record.state === "finished"
    ? Effect.void
    : Console.error(`The completion record of run ${record.id} cannot be used (${failure.message}). The run is handled as a run without one.`)
