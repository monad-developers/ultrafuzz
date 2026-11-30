import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { resolve } from "node:path"
import { Effect, FileSystem, Layer, type Scope } from "effect"
import { initWorkspace, loadConfig } from "../../src/config"
import { createEngine } from "../../src/engine"
import { WorkspaceHome } from "../../src/home"
import { fromPromise } from "../../src/legacy"
import { type Profile, ProfileCatalog, type PromptContext } from "../../src/profiles"
import { RunRegistry, type SynchronousRecordUpdate } from "../../src/store"
import type { Harness, LaunchOptions, RunRecord } from "../../src/types"

export const bundledProfiles = resolve(import.meta.dir, "../../profiles")

export const temporaryDirectory = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-test-" })
})

const files = BunFileSystem.layer

export const registryAt = (home: string) =>
  Effect.provide(RunRegistry.use((registry) => Effect.succeed(registry)), Layer.provide(RunRegistry.layer, Layer.mergeAll(files, WorkspaceHome.at(home))))

const inRegistry = <A, E>(home: string, use: (registry: RunRegistry["Service"]) => Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(registryAt(home), use)))

export const readRun = (home: string, id: string): Promise<RunRecord> => inRegistry(home, (registry) => registry.read(id))

export const listRuns = (home: string): Promise<Array<RunRecord>> => inRegistry(home, (registry) => registry.list)

export const writeRun = (home: string, record: RunRecord): Promise<void> => inRegistry(home, (registry) => registry.write(record))

export const updateRun = (home: string, id: string, update: SynchronousRecordUpdate): Promise<RunRecord> =>
  inRegistry(home, (registry) => registry.update(id, update))

export const withRunOperation = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  inRegistry(home, (registry) => Effect.andThen(registry.operation(id), Effect.promise(operation)))

export const catalogAt = (root: string) =>
  Effect.provide(ProfileCatalog.use((catalog) => Effect.succeed(catalog)), Layer.provide(ProfileCatalog.at(root), files))

export const catalogPromises = (root: () => string) => {
  const inCatalog = <A, E>(use: (catalog: ProfileCatalog["Service"]) => Effect.Effect<A, E>): Promise<A> =>
    Effect.runPromise(Effect.flatMap(catalogAt(root()), use))
  return {
    listProfiles: () => inCatalog((catalog) => catalog.list),
    loadProfile: (name: string, harness?: Harness) => inCatalog((catalog) => catalog.load(name, harness)),
    stageProfile: (profile: Profile, destination: string) => inCatalog((catalog) => catalog.stage(profile, destination)),
    renderPrompt: (profile: Profile, context: PromptContext) => inCatalog((catalog) => catalog.renderPrompt(profile, context))
  }
}

export const workspaceAt = (home: string) =>
  Effect.succeed({
    init: fromPromise(() => initWorkspace(home)),
    loadConfig: fromPromise(() => loadConfig(home))
  })

export const launchAt = (home: string, options: LaunchOptions) =>
  fromPromise(async () => (await createEngine(home)).launch(options))
