import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { onTestFinished } from "bun:test"
import { Clock, Deferred, Duration, Effect, Layer, Logger, ManagedRuntime } from "effect"
import { Workspace } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import {
  Engine,
  type WaitLimitValues,
  WaitLimits,
  type WatchEvent as WatchEventCase,
  type WatchLimitValues,
  WatchLimits,
  type WatchRow as WatchRowCase,
  type WatchSelection
} from "../../src/engine"
import { type Executor, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, LaunchUnconfirmed, ExecutorRefused } from "../../src/executor"
import { FileSystemFailure } from "../../src/files"
import { WorkspaceHome } from "../../src/home"
import { LockFailed } from "../../src/lock"
import { ProfileCatalog } from "../../src/profiles"
import type { Publisher as PublisherService } from "../../src/publish"
import { ForcedCollectionFailed, RunReconciler, type StatusFailure } from "../../src/reconciler"
import { FirstRetryDelayMs } from "../../src/retry"
import type { StopSignal } from "../../src/runtime"
import { InvalidRunId, RunBusy, RunNotFound, RunRecordDamaged, RunRegistry, RunRegistryDamaged } from "../../src/store"
import type { ExecutorName, LaunchOptions, RunRecord } from "../../src/types"
import type { Asynchronous } from "./adapters"
import {
  type ExecutorSource,
  type Publisher,
  publisherOf,
  registryOf as registryOfPromiseExecutors,
  sourceStagingAndOutputPackageOfThisMachine
} from "./platform-fakes"
import * as TestTime from "./time"

export type FakeExecutor = Asynchronous<Executor>

export type FakeExecutors = (name: ExecutorName) => Promise<FakeExecutor>

type Status = (id: string) => Promise<RunRecord>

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

type PausedWatchOptions = Omit<WatchOptions, "sleep">

const asked = <A>(call: () => Promise<A> | A): Effect.Effect<A, ExecutorFailure> =>
  Effect.tryPromise({ try: async () => call(), catch: (cause) => new ExecutorFailure({ cause }) })

export const executorOf = (fake: FakeExecutor): Executor => ({
  prepare: (record) => asked(() => fake.prepare(record)),
  launch: (submission) =>
    Effect.interruptible(Effect.tryPromise({
      try: async () => fake.launch(submission),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    })),
  observe: (record) => asked(() => fake.observe(record)),
  downloadOutputs: (request) => asked(() => fake.downloadOutputs(request)),
  cancel: (record) => asked(() => fake.cancel(record)),
  recoverRecords: (request) => asked(() => fake.recoverRecords(request))
})

const STATUS_FAILURES = [
  InvalidRunId,
  RunNotFound,
  RunRecordDamaged,
  RunRegistryDamaged,
  FileSystemFailure,
  RunBusy,
  LockFailed,
  ExecutorFailure,
  ExecutorRefused,
  ForcedCollectionFailed
]

const isStatusFailure = (thrown: unknown): thrown is StatusFailure => STATUS_FAILURES.some((failure) => thrown instanceof failure)

const failsOrDiesAsThrown = (status: () => Promise<RunRecord>): Effect.Effect<RunRecord, StatusFailure> =>
  Effect.catchDefect(Effect.promise(status), (thrown) => isStatusFailure(thrown) ? Effect.fail(thrown) : Effect.die(thrown))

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
    default:
      return event satisfies never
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

type Given<Limits> = { readonly [Name in keyof Limits]?: Limits[Name] | undefined }

export const withWaitLimits = <A, E, R>(waiting: Effect.Effect<A, E, R>, given: Given<WaitLimitValues>) =>
  Effect.flatMap(WaitLimits, (limits) =>
    Effect.provideService(waiting, WaitLimits, {
      pollIntervalMs: given.pollIntervalMs ?? limits.pollIntervalMs,
      failurePatienceMs: given.failurePatienceMs ?? limits.failurePatienceMs,
      busyLockPatienceMs: given.busyLockPatienceMs ?? limits.busyLockPatienceMs
    }))

export const withWatchLimits = <A, E, R>(watching: Effect.Effect<A, E, R>, given: Given<WatchLimitValues & { readonly firstRetryDelayMs: number }>) =>
  Effect.flatMap(Effect.all([WatchLimits, FirstRetryDelayMs], { concurrency: 1 }), ([limits, firstRetryDelayMs]) =>
    watching.pipe(
      Effect.provideService(WatchLimits, {
        statusFailurePatienceMs: given.statusFailurePatienceMs ?? limits.statusFailurePatienceMs,
        maxFailedAttemptsInARow: given.maxFailedAttemptsInARow ?? limits.maxFailedAttemptsInARow
      }),
      Effect.provideService(FirstRetryDelayMs, given.firstRetryDelayMs ?? firstRetryDelayMs)
    ))

export const watchAsBefore = Effect.fn("watchAsBefore")(function*(engine: Engine["Service"], options: WatchOptions = {}) {
  const { on, sleep } = options
  const interval = options.interval ?? 60_000
  const watching = withWatchLimits(
    engine.watch({
      selection: selectionOf(options),
      intervalMs: interval,
      once: options.once,
      stopAfterCurrentRun: stopRequestOf(options.signal),
      onEvent: on === undefined ? undefined : (event) => Effect.sync(() => on(eventAsBefore(event)))
    }),
    { maxFailedAttemptsInARow: options.attempts, firstRetryDelayMs: options.retry, statusFailurePatienceMs: options.patience }
  )
  const rows = yield* (sleep === undefined ? watching : withPauseOfCaller(watching, { interval, sleep, signal: options.signal }))
  return rows.map(rowAsBefore)
})

type Run = <A, E>(effect: Effect.Effect<A, E>) => Promise<A>

export const promiseEngine = (engine: Engine["Service"], run: Run) => ({
  list: () => run(engine.list),
  status: (id: string) => run(engine.status(id)),
  collect: (id: string, force = false) => run(engine.collect({ id, downloadAgain: force })),
  wait: (id: string, given: { interval?: number; patience?: number; busy?: number } = {}) =>
    run(withWaitLimits(engine.wait(id), { pollIntervalMs: given.interval, failurePatienceMs: given.patience, busyLockPatienceMs: given.busy })),
  watch: (options: WatchOptions = {}) => run(watchAsBefore(engine, options)),
  cancel: (id: string) => run(engine.cancel(id)),
  recover: (id?: string, name?: ExecutorName) => run(engine.recover({ id, executor: name })),
  launch: (options: LaunchOptions) => run(engine.launch(options))
})

export const registryOf = (executors: FakeExecutors): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(Effect.tryPromise({ try: () => executors(name), catch: (cause) => new ExecutorFailure({ cause }) }), executorOf)
  )

interface Platforms {
  readonly executors: Layer.Layer<ExecutorRegistry>
  readonly publisher: Layer.Layer<PublisherService>
}

const collaboratorsOfTests = (platforms: Platforms) =>
  Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer, platforms.executors, platforms.publisher, sourceStagingAndOutputPackageOfThisMachine)

const placeOfTests = (home: string) => Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home), ProcessConsole)

export const engineWith = (fakes: { readonly home: string; readonly executors: Layer.Layer<ExecutorRegistry>; readonly publisher?: Layer.Layer<PublisherService> }) =>
  Layer.provideMerge(
    Layer.provideMerge(
      Engine.layerOverReconciler,
      Layer.provideMerge(RunReconciler.layer, collaboratorsOfTests({ executors: fakes.executors, publisher: fakes.publisher ?? publisherOf(undefined) }))
    ),
    placeOfTests(fakes.home)
  )

export async function createEngine(home: string, executors: FakeExecutors, publisher?: Publisher) {
  const seam: { reconciler?: RunReconciler["Service"]; time?: TestTime.TestTime["Service"] } = {}
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => runtime.runPromise(effect)
  const realReconciler = (): RunReconciler["Service"] => {
    if (seam.reconciler === undefined) throw new Error("The engine of the test is not built yet.")
    return seam.reconciler
  }
  const statusOfTheReconciler: Status = (id) => run(realReconciler().status(id))
  const replaceable: { status: Status } = { status: statusOfTheReconciler }

  const reconcilerWithReplaceableStatus = Layer.provide(
    Layer.effect(
      RunReconciler,
      Effect.map(RunReconciler, (real) => {
        seam.reconciler = real
        return RunReconciler.of({
          collect: real.collect,
          status: (id) =>
            Effect.suspend(() =>
              replaceable.status === statusOfTheReconciler
                ? real.status(id)
                : failsOrDiesAsThrown(() => replaceable.status(id))
            )
        })
      })
    ),
    RunReconciler.layer
  )

  const collaborators = collaboratorsOfTests({ executors: registryOf(executors), publisher: publisherOf(publisher) })
  const engineOverSeam = Layer.provide(Engine.layerOverReconciler, Layer.provideMerge(reconcilerWithReplaceableStatus, collaborators))
  const runtime = ManagedRuntime.make(Layer.provideMerge(engineOverSeam, placeOfTests(home)))
  onTestFinished(() => runtime.dispose())
  const service = await runtime.runPromise(Effect.map(Engine, (engine) => engine))

  const watchWithPausesReplaced = (options: PausedWatchOptions, between: (cycle: number) => unknown): Promise<Array<WatchRow>> =>
    run(Effect.provide(
      Effect.gen(function*() {
        const time = yield* TestTime.TestTime
        seam.time = time
        return yield* time.intercept(watchAsBefore(service, options), {
          every: options.interval ?? 60_000,
          between: (cycle) => Effect.promise(async () => between(cycle))
        })
      }),
      TestTime.layer
    ))

  const clockOfTheWatch = (): TestTime.TestTime["Service"] => {
    if (seam.time === undefined) throw new Error("No watch of this engine runs on the test clock.")
    return seam.time
  }

  const engine = {
    ...promiseEngine(service, run),
    watchWithPausesReplaced,
    clockOfTheWatch,
    get status(): Status {
      return replaceable.status
    },
    set status(replacement: Status) {
      replaceable.status = replacement
    }
  }
  return engine
}

export async function engineOverPromiseExecutors(home: string, executors: ExecutorSource, publisher?: Publisher) {
  const collaborators = collaboratorsOfTests({ executors: registryOfPromiseExecutors(executors), publisher: publisherOf(publisher) })
  const place = Layer.merge(placeOfTests(home), Layer.succeed(Logger.LogToStderr, true))
  const runtime = ManagedRuntime.make(Layer.provideMerge(Layer.provide(Engine.layer, collaborators), place))
  return promiseEngine(await runtime.runPromise(Effect.map(Engine, (engine) => engine)), runtime.runPromise)
}
