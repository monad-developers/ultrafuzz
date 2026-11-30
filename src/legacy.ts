import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Clock, Deferred, Duration, Effect, Layer, Logger, ManagedRuntime, Predicate, Result, Schema, type Scope } from "effect"
import { prepareArtifacts } from "./artifacts"
import { type Config, Workspace } from "./config"
import { ProcessConsole } from "./console"
import { Engine, SourceStaging, SourceStagingFailed, type WatchEvent as WatchEventCase, type WatchRow as WatchRowCase, type WatchSelection } from "./engine"
import {
  type Executor as EffectExecutor,
  ExecutorFailure,
  ExecutorRegistry,
  jobWithDeadlineFromNow,
  LaunchNotStarted,
  LaunchUnconfirmed,
  type Observation as ObservationCase,
  StagedJobInvalid,
  stageRuntime as stageRuntimeInEffect,
  StoredRecordNotJson,
  storedRunRecord,
  UnknownExecutor
} from "./executor"
import { FileSystemFailure } from "./files"
import { WorkspaceHome } from "./home"
import { LockFailed } from "./lock"
import { type Profile, ProfileCatalog, type PromptContext } from "./profiles"
import { publishRun, ResultsMerged as ResultsMergedOfPublish } from "./publish"
import { OutputPackage, PackagingFailed, PublicationFailed, Publisher as PublisherService, redactedSentence, ResultsMerged } from "./reconciler"
import type { StopSignal } from "./runtime"
import { prepareDependency, prepareSource, stageInputs } from "./source"
import { InvalidRunId, isRunId, RunBusy, RunNotFound, RunRegistry, type SynchronousRecordUpdate } from "./store"
import type { ExecutorName, Harness, LaunchOptions, RunRecord, WorkerJob } from "./types"

export class LegacyFailure extends Schema.TaggedError<LegacyFailure>()("LegacyFailure", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export const fromPromise = Effect.fn("Legacy.fromPromise")(<A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new LegacyFailure({ cause }) })
)

const processOutput = Layer.mergeAll(ProcessConsole, Layer.succeed(Logger.LogToStderr, true))

export const toPromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, processOutput))

const withCode = (message: string, code: string): Error => Object.assign(new Error(message), { code })

const asBefore = (failure: unknown): unknown => {
  if (failure instanceof LegacyFailure || failure instanceof ExecutorFailure || failure instanceof LaunchUnconfirmed) return failure.cause
  if (failure instanceof PackagingFailed || failure instanceof SourceStagingFailed || failure instanceof PublicationFailed) return failure.cause
  if (failure instanceof StagedJobInvalid && failure.cause instanceof Error) return failure.cause
  if (failure instanceof RunNotFound) return withCode(failure.message, "ENOENT")
  if (failure instanceof RunBusy) return withCode(failure.message, "ELOCKED")
  if (failure instanceof FileSystemFailure || failure instanceof LockFailed) {
    if (failure.cause instanceof Error) return failure.cause
    return failure.code === undefined ? new Error(failure.message) : withCode(failure.message, failure.code)
  }
  return failure
}

const rejectAsBefore = <A>(promise: Promise<A>): Promise<A> =>
  promise.catch((failure: unknown) => {
    throw asBefore(failure)
  })

const workspace = (home: string) => Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home))

const inRegistry = <A, E>(home: string, use: (registry: RunRegistry["Service"]) => Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(Effect.scoped(RunRegistry.use(use)), Layer.provide(RunRegistry.layer, workspace(home)))))

const inWorkspace = <A, E>(home: string, use: (workspace: Workspace["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(Workspace.use(use), Layer.provide(Workspace.layer, workspace(home)))))

const inCatalog = <A, E>(home: string, use: (catalog: ProfileCatalog["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(ProfileCatalog.use(use), Layer.provide(ProfileCatalog.layer, workspace(home)))))

export function validateRunId(id: string): void {
  if (!isRunId(id)) throw new InvalidRunId({ id })
}

export const readRun = (home: string, id: string): Promise<RunRecord> => inRegistry(home, (registry) => registry.read(id))

export const listRuns = (home: string): Promise<Array<RunRecord>> => inRegistry(home, (registry) => registry.list)

export const writeRun = (home: string, record: RunRecord): Promise<void> => inRegistry(home, (registry) => registry.write(record))

export const updateRun = (home: string, id: string, update: SynchronousRecordUpdate): Promise<RunRecord> =>
  inRegistry(home, (registry) => registry.update(id, update))

export const withRunOperation = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  inRegistry(home, (registry) => Effect.andThen(registry.operation(id), fromPromise(operation)))

export const withRunOperationOnNewRun = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  inRegistry(home, (registry) => Effect.andThen(registry.operationOnNewRun(id), fromPromise(operation)))

export const listProfiles = (home: string): Promise<Array<Profile>> => inCatalog(home, (catalog) => catalog.list)

export const loadProfile = (home: string, name: string, harness?: Harness): Promise<Profile> => inCatalog(home, (catalog) => catalog.load(name, harness))

export const stageProfile = (home: string, profile: Profile, destination: string): Promise<string> =>
  inCatalog(home, (catalog) => catalog.stage(profile, destination))

export const renderPrompt = (home: string, profile: Profile, context: PromptContext): Promise<string> =>
  inCatalog(home, (catalog) => catalog.renderPrompt(profile, context))

export const initWorkspace = (home: string): Promise<void> => inWorkspace(home, (workspace) => workspace.init)

export const loadConfig = (home: string): Promise<Config> => inWorkspace(home, (workspace) => workspace.loadConfig)

export interface Observation {
  code: number | null | undefined
  runtime_id?: string | undefined
  complete: RunRecord | null
}

export interface Executor {
  prepare?(record: RunRecord): Promise<void>
  launch(record: RunRecord, staging: string, key: string): Promise<string>
  observe(record: RunRecord): Promise<Observation>
  download(record: RunRecord, destination: string): Promise<RunRecord["omitted"]>
  cancel(record: RunRecord): Promise<boolean>
  recover(config: Config, id?: string): Promise<Array<RunRecord>>
}

export type ExecutorSource = (name: ExecutorName) => Promise<Executor>

export async function loadExecutor(name: ExecutorName): Promise<Executor> {
  if (name === "docker") return new (await import("./docker")).DockerExecutor()
  if (name === "modal") return new (await import("./modal")).ModalExecutor()
  throw new UnknownExecutor({ name: String(name) })
}

const caseOf = (seen: Observation): ObservationCase => {
  if (seen.complete) return { _tag: "Completed", record: seen.complete, runtimeId: seen.runtime_id }
  if (seen.code === null) return { _tag: "Alive", runtimeId: seen.runtime_id }
  if (seen.code === undefined) return { _tag: "Unknown" }
  return { _tag: "Exited", code: seen.code, runtimeId: seen.runtime_id }
}

const asked = <A>(call: () => Promise<A>): Effect.Effect<A, ExecutorFailure> =>
  Effect.tryPromise({ try: call, catch: (cause) => new ExecutorFailure({ cause }) })

export const effectExecutor = (executor: Executor): EffectExecutor => ({
  prepare: (record) => asked(async () => executor.prepare?.(record)),
  launch: ({ record, stagingDirectory, apiKey }) =>
    Effect.tryPromise({
      try: () => executor.launch(record, stagingDirectory, apiKey),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    }),
  observe: (record) => Effect.map(asked(() => executor.observe(record)), caseOf),
  downloadOutputs: ({ record, destination }) => asked(() => executor.download(record, destination)),
  cancel: (record) => Effect.map(asked(() => executor.cancel(record)), (known) => known === false ? "runtime-unknown" : "stop-requested"),
  recoverRecords: ({ config, id }) => asked(() => executor.recover(config, id))
})

export const executorRegistryOf = (source: ExecutorSource = loadExecutor): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(
      Effect.tryPromise({
        try: () => source(name),
        catch: (cause) => cause instanceof UnknownExecutor ? cause : new ExecutorFailure({ cause })
      }),
      effectExecutor
    )
  )

export const stageRuntime = (staging: string, root: string): Promise<void> =>
  rejectAsBefore(toPromise(Effect.provide(stageRuntimeInEffect({ stagingDirectory: staging, packageRoot: root }), BunFileSystem.layer)))

export const startingJob = (staging: string, timeout_seconds: number): Promise<WorkerJob> =>
  rejectAsBefore(
    toPromise(Effect.provide(jobWithDeadlineFromNow({ stagingDirectory: staging, timeoutSeconds: timeout_seconds }), BunFileSystem.layer))
  )

export function storedRecord(text: string): RunRecord {
  const parsed = storedRunRecord(text)
  if (Result.isSuccess(parsed)) return parsed.success
  throw parsed.failure instanceof StoredRecordNotJson ? parsed.failure.cause : parsed.failure
}

export const outputPackageOfPromiseCode: Layer.Layer<OutputPackage> = Layer.succeed(
  OutputPackage,
  OutputPackage.of({
    prepare: (request) =>
      Effect.tryPromise({
        try: () => prepareArtifacts(request.collected, request.artifacts, request.record, [...request.secrets]),
        catch: (cause) => new PackagingFailed({ cause })
      })
  })
)

const staged = <A>(call: () => Promise<A>): Effect.Effect<A, SourceStagingFailed> =>
  Effect.tryPromise({ try: call, catch: (cause) => new SourceStagingFailed({ cause }) })

export const sourceStagingOfPromiseCode: Layer.Layer<SourceStaging> = Layer.succeed(
  SourceStaging,
  SourceStaging.of({
    snapshot: (request) => staged(() => prepareSource(request.repository, request.scope, request.destination, request.revision)),
    dependency: (request) => staged(() => prepareDependency(request.repository, request.revision, request.destination)),
    stageInputs: (inputs, destination) => staged(() => stageInputs(inputs.map((input) => ({ ...input })), destination))
  })
)

export type Publisher = typeof publishRun

export const publisherOf = (publish: Publisher = publishRun): Layer.Layer<PublisherService> =>
  Layer.succeed(
    PublisherService,
    PublisherService.of({
      publish: ({ record, packageDirectory }) =>
        Effect.tryPromise({
          try: () => publish(record, packageDirectory),
          catch: (cause) =>
            cause instanceof ResultsMergedOfPublish
              ? new ResultsMerged({ message: cause.message, pr_url: cause.pr_url })
              : new PublicationFailed({ cause })
        })
    })
  )

export interface WatchEvent {
  type: "started" | "ended" | "collected" | "collection_failed" | "published" | "publication_failed" | "gave_up"
  run: RunRecord
  attempt?: number
  attempts?: number
  error?: string
}

export interface WatchRow {
  id: string
  run: RunRecord | null
  gave_up: boolean
}

type Pause = (ms: number, signal?: AbortSignal) => Promise<void>

export interface WatchOptions {
  ids?: Array<string>
  label?: string | undefined
  interval?: number
  once?: boolean
  attempts?: number
  retry?: number | undefined
  patience?: number
  signal?: AbortSignal
  on?: (event: WatchEvent) => void
  sleep?: Pause
}

export const failure = (id: string, error: unknown): string =>
  `Run ${id}: ${
    Predicate.hasProperty(error, "code") && error.code === "ELOCKED"
      ? "another command is working on this run"
      : `the status check failed (${redactedSentence(error)})`
  }.`

const eventAsBefore = (event: WatchEventCase): WatchEvent => {
  switch (event._tag) {
    case "Started":
      return { type: "started", run: event.run }
    case "Ended":
      return { type: "ended", run: event.run }
    case "Collected":
      return { type: "collected", run: event.run }
    case "Published":
      return { type: "published", run: event.run }
    case "CollectionFailed":
      return { type: "collection_failed", run: event.run, attempt: event.attempt, attempts: event.attempts }
    case "PublicationFailed":
      return { type: "publication_failed", run: event.run, attempt: event.attempt, attempts: event.attempts }
    case "GaveUpAfterFailedAttempts":
      return { type: "gave_up", run: event.run, attempt: event.attempt, attempts: event.attempts }
    case "GaveUpAfterFailedStatusChecks":
      return { type: "gave_up", run: event.run, error: event.error }
  }
}

const rowAsBefore = (row: WatchRowCase): WatchRow =>
  row._tag === "Watched" ? { id: row.id, run: row.run, gave_up: row.gaveUp } : { id: row.id, run: null, gave_up: false }

const selectionOf = (options: WatchOptions): WatchSelection => {
  if (options.ids !== undefined && options.ids.length > 0) return { _tag: "Ids", ids: options.ids }
  return options.label === undefined ? { _tag: "Unsettled" } : { _tag: "Label", label: options.label }
}

const stopRequestOf = (signal: AbortSignal | undefined): Deferred.Deferred<StopSignal> | undefined => {
  if (signal === undefined) return undefined
  const stop = Deferred.makeUnsafe<StopSignal>()
  const request = (): void => {
    Deferred.doneUnsafe(stop, Effect.succeed("SIGINT"))
  }
  if (signal.aborted) request()
  else signal.addEventListener("abort", request, { once: true })
  return stop
}

const withPauseOfCaller = <A, E, R>(watching: Effect.Effect<A, E, R>, pause: { readonly interval: number; readonly sleep: Pause; readonly signal: AbortSignal | undefined }) =>
  Effect.flatMap(Clock.Clock, (clock) =>
    Effect.provideService(watching, Clock.Clock, {
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) =>
        Duration.toMillis(duration) === pause.interval ? Effect.promise(() => pause.sleep(pause.interval, pause.signal)) : clock.sleep(duration)
    }))

export const watchAsBefore = (engine: Engine["Service"], options: WatchOptions = {}) => {
  const { on, sleep } = options
  const interval = options.interval ?? 60_000
  const watching = engine.watch({
    selection: selectionOf(options),
    intervalMs: interval,
    once: options.once,
    maxFailedAttemptsInARow: options.attempts,
    firstRetryDelayMs: options.retry,
    statusFailurePatienceMs: options.patience,
    stopAfterCurrentRun: stopRequestOf(options.signal),
    onEvent: on === undefined ? undefined : (event) => Effect.sync(() => on(eventAsBefore(event)))
  })
  const paused = sleep === undefined ? watching : withPauseOfCaller(watching, { interval, sleep, signal: options.signal })
  return Effect.map(paused, (rows) => rows.map(rowAsBefore))
}

type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>

export const promiseEngine = (engine: Engine["Service"], run: Run) => ({
  list: () => run(engine.list),
  status: (id: string) => run(engine.status(id)),
  collect: (id: string, force = false) => run(engine.collect({ id, downloadAgain: force })),
  wait: (id: string, { interval = 5000, patience = 10 * 60_000, busy = 2 * 3_600_000 } = {}) =>
    run(engine.wait(id, { pollIntervalMs: interval, failurePatienceMs: patience, busyLockPatienceMs: busy })),
  watch: (options: WatchOptions = {}) => run(watchAsBefore(engine, options)),
  cancel: (id: string) => run(engine.cancel(id)),
  recover: (id?: string, name?: ExecutorName) => run(engine.recover({ id, executor: name })),
  launch: (options: LaunchOptions) => run(engine.launch(options))
})

export const collaboratorsOfPromiseCode = Layer.mergeAll(outputPackageOfPromiseCode, sourceStagingOfPromiseCode)

export async function createEngine(home: string, executors: ExecutorSource = loadExecutor, publisher: Publisher = publishRun) {
  const collaborators = Layer.mergeAll(
    RunRegistry.layer,
    Workspace.layer,
    ProfileCatalog.layer,
    executorRegistryOf(executors),
    publisherOf(publisher),
    collaboratorsOfPromiseCode
  )
  const services = Layer.provide(Engine.layer, collaborators)
  const runtime = ManagedRuntime.make(Layer.provideMerge(services, Layer.mergeAll(workspace(home), processOutput)))
  const run: Run = (effect) => rejectAsBefore(runtime.runPromise(effect))
  return promiseEngine(await rejectAsBefore(runtime.runPromise(Effect.map(Engine, (engine) => engine))), run)
}
