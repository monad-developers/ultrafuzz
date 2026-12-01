import { Effect, Exit, Layer, Scope } from "effect"
import { Workspace } from "../../src/config"
import { ListPatienceMs, RefreshPeriodMs, serve, StaticRequestIdleTimeoutSeconds } from "../../src/dashboard"
import { Engine } from "../../src/engine"
import { WorkspaceHome } from "../../src/home"
import { ProfileCatalog } from "../../src/profiles"
import { RunBusy, RunRegistry } from "../../src/store"
import { type Executor, hasSystemCode, platformOf } from "./platform-fakes"

type EngineOfTest = (engine: Engine["Service"]) => Engine["Service"]

const engineWhoseLockIsBusyWhenTheFakeSaysSo = (changed: EngineOfTest) =>
  Layer.effect(
    Engine,
    Effect.map(Engine, (engine) =>
      changed(Engine.of({
        ...engine,
        status: (id) =>
          Effect.catchTag(engine.status(id), "ExecutorFailure", (failure) =>
            Effect.fail(hasSystemCode(failure.cause, "ELOCKED") ? new RunBusy({ id, lock: "operation" }) : failure))
      })))
  ).pipe(Layer.provide(Engine.layer))

export interface DashboardOfTest {
  readonly home: string
  readonly port: number
  readonly executor: Executor
  readonly listPatienceMs?: number | undefined
  readonly refreshPeriodMs?: number | undefined
  readonly staticRequestIdleTimeoutSeconds?: number | undefined
  readonly engineOf?: EngineOfTest | undefined
}

const pausesOf = (options: DashboardOfTest) =>
  Layer.mergeAll(
    options.listPatienceMs === undefined ? Layer.empty : Layer.succeed(ListPatienceMs, options.listPatienceMs),
    options.refreshPeriodMs === undefined ? Layer.empty : Layer.succeed(RefreshPeriodMs, options.refreshPeriodMs),
    options.staticRequestIdleTimeoutSeconds === undefined
      ? Layer.empty
      : Layer.succeed(StaticRequestIdleTimeoutSeconds, options.staticRequestIdleTimeoutSeconds)
  )

export const dashboardServing = Effect.fn("dashboardServing")(function*(options: DashboardOfTest) {
  const workspace = Layer.provideMerge(Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer), WorkspaceHome.at(options.home))
  const platform = platformOf({ executors: async () => options.executor })
  const engine = engineWhoseLockIsBusyWhenTheFakeSaysSo(options.engineOf ?? ((unchanged) => unchanged))
  const services = Layer.provideMerge(engine, Layer.provideMerge(workspace, Layer.merge(platform, pausesOf(options))))
  yield* Effect.provideContext(serve(options.port), yield* Layer.build(services))
})

export const serveDashboard = async (options: DashboardOfTest): Promise<() => void> => {
  const scope = Scope.makeUnsafe()
  await Effect.runPromise(Scope.provide(dashboardServing(options), scope))
  return () => {
    void Effect.runPromise(Scope.close(scope, Exit.void))
  }
}
