import { isAbsolute, join, resolve } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Option, Result, Schema } from "effect"
import { create as createTar } from "tar"
import type { Config } from "./config"
import {
  ANY_EXECUTE_BIT,
  BYTES_PER_MEBIBYTE,
  copyWholeTree,
  failInSystemWords,
  type FileSystemFailure,
  isFile,
  isInside,
  namesInAnyOrder,
  readTextWithoutByteOrderMark,
  sha256OfFile
} from "./files"
import type { Credential } from "./routes"
import { parsedJson, sentenceOf } from "./thrown"
import { checked, ExecutorName, type ExecutorRecord, RunBuild, RunId, RunRecord, WorkerJob } from "./types"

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

export class LaunchUnconfirmed extends Schema.TaggedError<LaunchUnconfirmed>()("LaunchUnconfirmed", {
  cause: Schema.Defect(),
  storeId: Schema.optional(Schema.String)
}) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class ExecutorFailure extends Schema.TaggedError<ExecutorFailure>()("ExecutorFailure", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class CredentialsNotFound extends Schema.TaggedError<CredentialsNotFound>()("CredentialsNotFound", { message: Schema.String }) {}

export class ExecutorRefused extends Schema.TaggedError<ExecutorRefused>()("ExecutorRefused", { message: Schema.String }) {}

const refused = (message: string): ExecutorRefused => new ExecutorRefused({ message })

export class StoredRecordUnusable extends Schema.TaggedError<StoredRecordUnusable>()("StoredRecordUnusable", { message: Schema.String }) {}

export const RUN_ID_REFUSED = "Invalid run id"

export const notConfigured = (name: ExecutorName): string => `Executor ${name} is not configured. Add a [${name}] table to ultrafuzz.toml.`

export const workerBundleMissing = (): ExecutorRefused => refused("Worker bundle missing. Run bun run build before launching.")

export interface Submission {
  readonly record: RunRecord
  readonly stagingDirectory: string
  readonly credential: Credential
}

export interface StoreFailure {
  readonly store: string
  readonly reason: string
}

export interface RecoveredRecords {
  readonly records: Array<RunRecord>
  readonly failures: Array<StoreFailure>
}

export interface Launched {
  readonly runtimeId: string
  readonly storeId?: string | undefined
}

export interface StoreIdentity {
  readonly kind: "modal-volume" | "docker-volume"
  readonly name: string
  readonly id: string
  readonly createdAt: string | null
}

export interface RunResource {
  readonly kind: StoreIdentity["kind"] | "docker-container"
  readonly name: string
  readonly id: string | null
}

export type RemovedResource =
  & RunResource
  & ({ readonly outcome: "deleted" | "absent" } | { readonly outcome: "retained"; readonly error: string; readonly runtime?: "alive" })

export const withOutcome = (resource: RunResource, outcome: "deleted" | "absent"): RemovedResource => ({ ...resource, outcome })

export const retained = (resource: RunResource, error: string): RemovedResource => ({ ...resource, outcome: "retained", error })

export const retainedWhileRuntimeRuns = (resource: RunResource, error: string): RemovedResource => ({
  ...resource,
  outcome: "retained",
  error,
  runtime: "alive"
})

export const NO_RECORDED_VOLUME_ID = "launched before store identities were recorded; remove the Volume by hand"

export interface StoreToRemove {
  readonly record: RunRecord
  readonly expected: StoreIdentity
}

export interface Executor {
  readonly prepare: (record: RunRecord) => Effect.Effect<void, ExecutorFailure>
  readonly launch: (submission: Submission) => Effect.Effect<Launched, LaunchNotStarted | LaunchUnconfirmed>
  readonly observe: (record: RunRecord) => Effect.Effect<Observation, ExecutorFailure>
  readonly downloadOutputs: (request: { readonly record: RunRecord; readonly destination: string }) => Effect.Effect<Array<OmittedOutput>, ExecutorFailure>
  readonly cancel: (record: RunRecord) => Effect.Effect<CancelAnswer, ExecutorFailure>
  readonly recoverRecords: (request: { readonly config: Config; readonly id?: string | undefined }) => Effect.Effect<RecoveredRecords, ExecutorFailure>
  readonly inspectStore: (record: RunRecord) => Effect.Effect<Option.Option<StoreIdentity>, ExecutorFailure>
  readonly removeStore: (removal: StoreToRemove) => Effect.Effect<Array<RemovedResource>, ExecutorFailure>
}

type ExecutorLoader<R = never> = (name: ExecutorName) => Effect.Effect<Executor, ExecutorFailure | ExecutorRefused, R>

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
        return ExecutorRegistry.of({ get: (name) => ({ docker, modal })[name] })
      })
    )
}

type Settings<Name extends ExecutorName> = NonNullable<Config[Name]>

type ConfiguredExecutor =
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

export const withStoreId = (executor: ExecutorRecord, storeId: string | undefined): ExecutorRecord =>
  executor.name === "modal" && storeId !== undefined ? { ...executor, volume_id: storeId } : executor

export const withHandlesOf = (executor: ExecutorRecord, launched: Launched): ExecutorRecord =>
  withStoreId({ ...executor, runtime_id: launched.runtimeId }, launched.storeId)

const stagedWorkerBundle = (stagingDirectory: string): string => join(stagingDirectory, "runtime/worker.js")

export const stageRuntime = Effect.fn("Executor.stageRuntime")(function*(place: {
  readonly stagingDirectory: string
  readonly packageRoot: string
}) {
  const fs = yield* FileSystem.FileSystem
  const destination = join(place.stagingDirectory, "runtime")
  yield* fs.makeDirectory(destination, { recursive: true })
  const bundle = join(place.packageRoot, "dist/worker.js")
  if (!(yield* isFile(bundle))) return yield* workerBundleMissing()
  yield* fs.copyFile(bundle, stagedWorkerBundle(place.stagingDirectory))
  yield* copyWholeTree({ from: join(place.packageRoot, "plugins"), to: join(destination, "plugins"), existingFiles: "replaced" })
}, failInSystemWords)

const READABLE_BY_THE_HARNESS_USER = { directory: 0o755, executable: 0o755, file: 0o644 }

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
          return yield* refused("Input symlink escapes the staged run")
        }
      } else if (entry.type === "Directory") {
        yield* fs.chmod(path, READABLE_BY_THE_HARNESS_USER.directory)
        yield* admitStagedInputs(path, stagedRun)
      } else if (entry.type === "File") {
        const isExecutable = ((yield* fs.stat(path)).mode & ANY_EXECUTE_BIT) !== 0
        yield* fs.chmod(path, isExecutable ? READABLE_BY_THE_HARNESS_USER.executable : READABLE_BY_THE_HARNESS_USER.file)
      } else return yield* refused(`Cannot upload non-regular input: ${entry.name}`)
    }
  },
  failInSystemWords
)

export const tarOfDirectory = Effect.fn("Executor.tarOfDirectory")(function*(pack: { readonly directory: string; readonly archive: string }) {
  const names = yield* namesInAnyOrder(pack.directory)
  yield* Effect.tryPromise({
    try: () => createTar({ file: pack.archive, cwd: pack.directory, portable: true, strict: true }, names.map((name) => `./${name}`)),
    catch: (cause) => refused(sentenceOf(cause))
  })
}, failInSystemWords)

export const sha256OfStagedWorker = Effect.fn("Executor.sha256OfStagedWorker")((stagingDirectory: string) =>
  Effect.option(sha256OfFile(stagedWorkerBundle(stagingDirectory)))
)

const isStagedJob = checked(Schema.Struct({
  deadline_at: WorkerJob.fields.deadline_at,
  record: Schema.Struct({ state: RunRecord.fields.state, started_at: RunRecord.fields.started_at, ultrafuzz_build: Schema.optional(RunBuild) })
}))

const isTrustedAsWorkerJob = (staged: unknown): staged is WorkerJob => isStagedJob(staged)

export const jobAtHandOver = Effect.fn("Executor.jobAtHandOver")(function*(start: {
  readonly stagingDirectory: string
  readonly timeoutSeconds: number
}) {
  const text = yield* readTextWithoutByteOrderMark(join(start.stagingDirectory, "job.json"))
  const staged = yield* parsedJson(text, refused)
  if (!isTrustedAsWorkerJob(staged)) return yield* refused("The staged job.json is not a worker job.")
  const now = yield* DateTime.now
  staged.deadline_at = DateTime.formatIso(DateTime.add(now, { seconds: start.timeoutSeconds }))
  staged.record.started_at = DateTime.formatIso(now)
  staged.record.state = "launching"
  const uploaded = yield* sha256OfStagedWorker(start.stagingDirectory)
  if (staged.record.ultrafuzz_build !== undefined && Option.isSome(uploaded)) staged.record.ultrafuzz_build.worker_sha256 = uploaded.value
  return staged
}, failInSystemWords)

export const STORED_RECORD_MAX_BYTES = 16 * BYTES_PER_MEBIBYTE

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

export const recordOfItsStore = (
  stored: Option.Option<RunRecord>,
  store: { readonly run: string; readonly executor: ExecutorName; readonly volume: string }
): Result.Result<RunRecord, string> => {
  if (Option.isNone(stored)) return Result.fail("The store has no run record")
  const { executor, id } = stored.value
  const foreign = [
    ...(id === store.run ? [] : ["id"]),
    ...(executor.name === store.executor ? [] : ["executor.name"]),
    ...(executor.volume_name === store.volume ? [] : ["executor.volume_name"])
  ]
  return foreign.length === 0 ? Result.succeed(stored.value) : Result.fail(`The stored run record does not match its store (${foreign.join(", ")})`)
}

export const reportUnusableRecord = (record: RunRecord, failure: StoredRecordUnusable): Effect.Effect<void> =>
  record.state === "finished"
    ? Effect.void
    : Console.error(`The completion record of run ${record.id} cannot be used (${failure.message}). The run is handled as a run without one.`)
