import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { resolve } from "node:path"
import { Effect, FileSystem, Layer, type Scope } from "effect"
import { initWorkspace, loadConfig } from "../../src/config"
import { createEngine } from "../../src/engine"
import { WorkspaceHome } from "../../src/home"
import { fromPromise } from "../../src/legacy"
import { listProfiles, loadProfile, type Profile, renderPrompt, stageProfile, type PromptContext } from "../../src/profiles"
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

const inCatalog = <A>(root: string, call: () => Promise<A>) =>
  fromPromise(() => {
    process.env["ULTRAFUZZ_PROFILE_DIR"] = root
    return call()
  })

export const catalogAt = (root: string) =>
  Effect.succeed({
    list: inCatalog(root, () => listProfiles()),
    load: (name: string, harness?: Harness) => inCatalog(root, () => loadProfile(name, harness)),
    stage: (profile: Profile, destination: string) => fromPromise(() => stageProfile(profile, destination)),
    renderPrompt: (profile: Profile, context: PromptContext) => fromPromise(() => renderPrompt(profile, context))
  })

export const workspaceAt = (home: string) =>
  Effect.succeed({
    init: fromPromise(() => initWorkspace(home)),
    loadConfig: fromPromise(() => loadConfig(home))
  })

export const launchAt = (home: string, options: LaunchOptions) =>
  fromPromise(async () => (await createEngine(home)).launch(options))
