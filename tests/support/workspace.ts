import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { onTestFinished } from "bun:test"
import { resolve } from "node:path"
import { Effect, FileSystem, Layer, ManagedRuntime } from "effect"
import { applicationLayer } from "../../src/application"
import { type Config, Workspace } from "../../src/config"
import { Engine } from "../../src/engine"
import { WorkspaceHome } from "../../src/home"
import { type Profile, ProfileCatalog } from "../../src/profiles"
import { RunRegistry, type SynchronousRecordUpdate } from "../../src/store"
import type { LaunchRequest, RunRecord } from "../../src/types"
import { promised } from "./adapters"

export const bundledProfiles = resolve(import.meta.dir, "../../profiles")

export const temporaryDirectory = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-test-" })
})

const files = BunFileSystem.layer

const servicesOfWorkspace = (home: string) =>
  Layer.provide(Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer), Layer.mergeAll(files, WorkspaceHome.at(home)))

const servicesOfCatalog = (root: string) => Layer.provide(ProfileCatalog.at(root), files)

export const registryAt = Effect.fn("registryAt")((home: string) =>
  Effect.provide(Effect.map(RunRegistry, (registry) => registry), servicesOfWorkspace(home))
)

export const catalogAt = Effect.fn("catalogAt")((root: string) =>
  Effect.provide(Effect.map(ProfileCatalog, (catalog) => catalog), servicesOfCatalog(root))
)

export const workspaceAt = Effect.fn("workspaceAt")((home: string) =>
  Effect.provide(Effect.map(Workspace, (workspace) => workspace), servicesOfWorkspace(home))
)

const oneRuntimeUntilTheTestEnds = <R>(servicesAt: (place: string) => Layer.Layer<R>) => {
  const running = new Map<string, ManagedRuntime.ManagedRuntime<R, never>>()
  return (place: string): ManagedRuntime.ManagedRuntime<R, never> => {
    const known = running.get(place)
    if (known !== undefined) return known
    const runtime = ManagedRuntime.make(servicesAt(place))
    running.set(place, runtime)
    onTestFinished(() => {
      running.delete(place)
      return runtime.dispose()
    })
    return runtime
  }
}

const runtimeOfWorkspace = oneRuntimeUntilTheTestEnds(servicesOfWorkspace)

const runtimeOfCatalog = oneRuntimeUntilTheTestEnds(servicesOfCatalog)

const registryOf = async (home: string) => {
  const runtime = runtimeOfWorkspace(home)
  return promised(await runtime.runPromise(Effect.map(RunRegistry, (registry) => registry)), runtime.runPromise)
}

const workspaceOf = async (home: string) => {
  const runtime = runtimeOfWorkspace(home)
  return promised(await runtime.runPromise(Effect.map(Workspace, (workspace) => workspace)), runtime.runPromise)
}

const catalogOf = async (runtime: ManagedRuntime.ManagedRuntime<ProfileCatalog, never>) =>
  promised(await runtime.runPromise(Effect.map(ProfileCatalog, (catalog) => catalog)), runtime.runPromise)

export const readRun = async (home: string, id: string): Promise<RunRecord> => (await registryOf(home)).read(id)

export const listRuns = async (home: string): Promise<Array<RunRecord>> => (await registryOf(home)).list()

export const writeRun = async (home: string, record: RunRecord): Promise<void> => (await registryOf(home)).write(record)

export const updateRun = async (home: string, id: string, update: SynchronousRecordUpdate): Promise<RunRecord> =>
  (await registryOf(home)).update(id, update)

export const withRunOperation = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  runtimeOfWorkspace(home).runPromise(
    Effect.scoped(Effect.flatMap(RunRegistry, (registry) => Effect.andThen(registry.operation(id), Effect.promise(operation))))
  )

export const catalogPromises = (root: () => string) => {
  const catalog = () => catalogOf(runtimeOfCatalog(root()))
  return {
    listProfiles: async () => (await catalog()).list(),
    loadProfile: async (...args: Parameters<ProfileCatalog["Service"]["load"]>) => (await catalog()).load(...args),
    stageProfile: async (...args: Parameters<ProfileCatalog["Service"]["stage"]>) => (await catalog()).stage(...args),
    renderPrompt: async (...args: Parameters<ProfileCatalog["Service"]["renderPrompt"]>) => (await catalog()).renderPrompt(...args)
  }
}

export const profilesOfWorkspace = async (home: string): Promise<Array<Profile>> => (await catalogOf(runtimeOfWorkspace(home))).list()

export const initWorkspace = async (home: string): Promise<void> => (await workspaceOf(home)).init()

export const loadConfig = async (home: string): Promise<Config> => (await workspaceOf(home)).loadConfig()

const engineOfThisMachineAt = (home: string) =>
  Layer.provide(
    Engine.layer,
    Layer.provideMerge(Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer), Layer.merge(applicationLayer, WorkspaceHome.at(home)))
  )

export const launchAt = Effect.fn("launchAt")((home: string, options: LaunchRequest) =>
  Effect.provide(Engine.use((engine) => engine.launch(options)), engineOfThisMachineAt(home))
)
