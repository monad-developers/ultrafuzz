import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { resolve } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { applicationLayer } from "../../src/application"
import { Workspace } from "../../src/config"
import { Engine } from "../../src/engine"
import { WorkspaceHome } from "../../src/home"
import { ProfileCatalog } from "../../src/profiles"
import { RunRegistry } from "../../src/store"
import type { LaunchOptions } from "../../src/types"

export const bundledProfiles = resolve(import.meta.dir, "../../profiles")

export const temporaryDirectory = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-test-" })
})

const files = BunFileSystem.layer

const servicesOfWorkspace = (home: string) =>
  Layer.fresh(Layer.provide(Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer), Layer.mergeAll(files, WorkspaceHome.at(home))))

const servicesOfCatalog = (root: string) => Layer.fresh(Layer.provide(ProfileCatalog.at(root), files))

export const registryAt = Effect.fn("registryAt")((home: string) =>
  Effect.provide(Effect.map(RunRegistry, (registry) => registry), servicesOfWorkspace(home))
)

export const catalogAt = Effect.fn("catalogAt")((root: string) =>
  Effect.provide(Effect.map(ProfileCatalog, (catalog) => catalog), servicesOfCatalog(root))
)

export const workspaceAt = Effect.fn("workspaceAt")((home: string) =>
  Effect.provide(Effect.map(Workspace, (workspace) => workspace), servicesOfWorkspace(home))
)

const engineOfThisMachineAt = (home: string) =>
  Layer.fresh(Layer.provide(
    Engine.layer,
    Layer.provideMerge(Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer), Layer.merge(applicationLayer, WorkspaceHome.at(home)))
  ))

export const launchAt = Effect.fn("launchAt")((home: string, options: LaunchOptions) =>
  Effect.provide(Engine.use((engine) => engine.launch(options)), engineOfThisMachineAt(home))
)
