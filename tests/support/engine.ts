import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { onTestFinished } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { Workspace } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import { Engine } from "../../src/engine"
import { type Executor, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, LaunchUnconfirmed, UnknownExecutor } from "../../src/executor"
import { FileSystemFailure } from "../../src/files"
import { WorkspaceHome } from "../../src/home"
import { collaboratorsOfPromiseCode, promiseEngine, type Publisher, publisherOf, watchAsBefore, type WatchOptions, type WatchRow } from "../../src/legacy"
import { LockFailed } from "../../src/lock"
import { ProfileCatalog } from "../../src/profiles"
import { ForcedCollectionFailed, Publisher as PublisherService, RunReconciler, type StatusFailure } from "../../src/reconciler"
import { InvalidRunId, RunBusy, RunNotFound, RunRecordDamaged, RunRegistry, RunRegistryDamaged } from "../../src/store"
import type { ExecutorName, RunRecord } from "../../src/types"
import type { Asynchronous } from "./adapters"
import * as TestTime from "./time"

export type FakeExecutor = Asynchronous<Executor>

export type FakeExecutors = (name: ExecutorName) => Promise<FakeExecutor>

type Status = (id: string) => Promise<RunRecord>

type PausedWatchOptions = Omit<WatchOptions, "sleep">

const asked = <A>(call: () => Promise<A> | A): Effect.Effect<A, ExecutorFailure> =>
  Effect.tryPromise({ try: async () => call(), catch: (cause) => new ExecutorFailure({ cause }) })

export const executorOf = (fake: FakeExecutor): Executor => ({
  prepare: (record) => asked(() => fake.prepare(record)),
  launch: (submission) =>
    Effect.tryPromise({
      try: async () => fake.launch(submission),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    }),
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
  UnknownExecutor,
  ForcedCollectionFailed
]

const isStatusFailure = (thrown: unknown): thrown is StatusFailure => STATUS_FAILURES.some((failure) => thrown instanceof failure)

const failsOrDiesAsThrown = (status: () => Promise<RunRecord>): Effect.Effect<RunRecord, StatusFailure> =>
  Effect.catchDefect(Effect.promise(status), (thrown) => isStatusFailure(thrown) ? Effect.fail(thrown) : Effect.die(thrown))

export const registryOf = (executors: FakeExecutors): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(Effect.tryPromise({ try: () => executors(name), catch: (cause) => new ExecutorFailure({ cause }) }), executorOf)
  )

interface Platforms {
  readonly executors: Layer.Layer<ExecutorRegistry>
  readonly publisher: Layer.Layer<PublisherService>
}

const collaboratorsOfTests = (platforms: Platforms) =>
  Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer, platforms.executors, platforms.publisher, collaboratorsOfPromiseCode)

const placeOfTests = (home: string) => Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home), ProcessConsole)

export const engineWith = (fakes: { readonly home: string; readonly executors: Layer.Layer<ExecutorRegistry>; readonly publisher?: Layer.Layer<PublisherService> }) =>
  Layer.provideMerge(
    Layer.provideMerge(
      Engine.layerOverReconciler,
      Layer.provideMerge(RunReconciler.layer, collaboratorsOfTests({ executors: fakes.executors, publisher: fakes.publisher ?? publisherOf() }))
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
