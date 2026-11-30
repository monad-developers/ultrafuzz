import { resolve } from "node:path"
import { Effect, FileSystem } from "effect"
import { initWorkspace, loadConfig } from "../../src/config"
import { createEngine } from "../../src/engine"
import { fromPromise } from "../../src/legacy"
import { listProfiles, loadProfile, type Profile, renderPrompt, stageProfile, type PromptContext } from "../../src/profiles"
import { listRuns, readRun, updateRun, withRunOperation, writeRun } from "../../src/store"
import type { Harness, LaunchOptions, RunRecord } from "../../src/types"

export const bundledProfiles = resolve(import.meta.dir, "../../profiles")

export const temporaryDirectory = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-test-" })
})

interface Held {
  readonly release: () => Promise<void>
}

const holdOperation = (home: string, id: string, onNewRun: boolean): Promise<Held> =>
  new Promise<Held>((resolveHeld, reject) => {
    const gate = Promise.withResolvers<void>()
    const done = withRunOperation(home, id, () => {
      resolveHeld({
        release: () => {
          gate.resolve()
          return done
        }
      })
      return gate.promise
    }, onNewRun)
    done.catch(reject)
  })

const operation = (home: string, id: string, onNewRun: boolean) =>
  Effect.asVoid(Effect.acquireRelease(fromPromise(() => holdOperation(home, id, onNewRun)), (held) => Effect.promise(() => held.release())))

export const registryAt = (home: string) =>
  Effect.succeed({
    read: (id: string) => fromPromise(() => readRun(home, id)),
    list: fromPromise(() => listRuns(home)),
    write: (record: RunRecord) => fromPromise(() => writeRun(home, record)),
    update: (id: string, update: (record: RunRecord) => RunRecord) => fromPromise(() => updateRun(home, id, update)),
    operation: (id: string) => operation(home, id, false),
    operationOnNewRun: (id: string) => operation(home, id, true)
  })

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
