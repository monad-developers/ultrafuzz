import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { Clock, Effect, FileSystem, Option, Result } from "effect"
import { listSync } from "tar"
import { applicationLayer } from "../src/application"
import type { Config } from "../src/config"
import {
  configuredExecutor,
  type Executor,
  executorRecord,
  ExecutorRegistry,
  jobAtHandOver,
  MODAL_MAX_RUN_SECONDS,
  RUN_STORE_MOUNT,
  sha256OfStagedWorker,
  stageRuntime,
  storedRunRecord,
  tarOfDirectory,
  WORKER_COMMAND
} from "../src/executor"
import { type ExecutorName, EXECUTORS, type RunRecord } from "../src/types"
import { executorThatIsNeverAsked } from "./support/cloud"
import { CONTAINER_ID, dockerHost, exits, NAME as DOCKER_NAME, withResources } from "./support/docker"
import * as it from "./support/effect"
import { ID as MODAL_RUN, modalWorld, record as modalRecord } from "./support/fake-modal"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const timed = it.layer(BunFileSystem.layer)

const ID = "20261103-120000-aabbccdd"

const modalTable = { app: "ultrafuzz", environment: "main", cpu: 4, memory_mib: 8192, timeout_seconds: 21600 }

const config: Config = {
  defaults: { executor: "docker", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
  docker: { cpu: 2, memory_mib: 4096, timeout_seconds: 21600, image: "example/worker:1" },
  modal: modalTable,
  openrouter: { key_env: "EXAMPLE_KEY" },
  repositories: {},
  retention: { days: 7 }
}

const recordOn = (settings: Config, request: { readonly name: ExecutorName; readonly seconds: number }) => {
  const executor = configuredExecutor(settings, request.name)
  if (executor === undefined) throw new Error(`The configuration of the test has no ${request.name} table.`)
  return executorRecord({ executor, id: ID, requestedTimeoutSeconds: request.seconds })
}

const OPERATIONS = ["prepare", "launch", "observe", "downloadOutputs", "cancel", "recoverRecords", "inspectStore", "removeStore"] as const

live("the registry of this machine has the Docker and the Modal executor, each with the operations of the contract", () =>
  Effect.gen(function*() {
    const registry = yield* Effect.provide(Effect.map(ExecutorRegistry, (service) => service), applicationLayer)
    for (const name of EXECUTORS) {
      const executor = yield* registry.get(name)
      expect([name, OPERATIONS.map((operation) => typeof executor[operation])]).toEqual([name, OPERATIONS.map(() => "function")])
    }
  }))

const loadedModulesOf = Effect.fn("loadedModulesOf")(function*(executor: ExecutorName) {
  const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures/executor/loaded-modules.ts"), executor], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = yield* Effect.promise(() => Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]))
  return { out, err, code }
})

live("a process that uses the Docker executor never loads the Modal client, and one that uses the Modal executor does", () =>
  Effect.gen(function*() {
    expect(yield* loadedModulesOf("docker")).toEqual({ out: '{"executor":"docker","modalClientLoaded":false}\n', err: "", code: 0 })
    expect(yield* loadedModulesOf("modal")).toEqual({ out: '{"executor":"modal","modalClientLoaded":true}\n', err: "", code: 0 })
  }), 30_000)

it.effect("the registry loads an executor at its first use, once, and never the one that no run asks for", () =>
  Effect.gen(function*() {
    const loads: Array<ExecutorName> = []
    const executor = executorThatIsNeverAsked
    const registry = yield* Effect.provide(
      Effect.map(ExecutorRegistry, (service) => service),
      ExecutorRegistry.loadedOnceBy((name) =>
        Effect.sync(() => {
          loads.push(name)
          return executor
        })
      )
    )
    expect(loads).toEqual([])
    const [first, second] = yield* Effect.all([registry.get("docker"), registry.get("docker")], { concurrency: "unbounded" })
    expect(first).toBe(executor)
    expect(second).toBe(executor)
    expect(yield* registry.get("docker")).toBe(executor)
    expect(loads).toEqual(["docker"])
  }))

test("each executor record holds the resolved settings of its table and the handles that its platform needs", () => {
  expect(recordOn(config, { name: "docker", seconds: 3600 })).toEqual({
    name: "docker",
    cpu: 2,
    memory_mib: 4096,
    timeout_seconds: 3600,
    image: "example/worker:1",
    container_name: `ultrafuzz-${ID}`,
    volume_name: `ultrafuzz-${ID}`,
    runtime_id: null
  })
  expect(recordOn(config, { name: "modal", seconds: 7200 })).toEqual({
    name: "modal",
    app: "ultrafuzz",
    environment: "main",
    cpu: 4,
    memory_mib: 8192,
    timeout_seconds: 7200,
    volume_name: ID,
    runtime_id: null
  })
})

test("an executor without a table in the configuration is not configured", () => {
  expect(configuredExecutor({ ...config, modal: undefined }, "modal")).toBeUndefined()
  expect(configuredExecutor({ ...config, docker: undefined }, "docker")).toBeUndefined()
})

test("a Modal record carries the time that a run can get there, and a Docker record the time that was asked for", () => {
  expect(MODAL_MAX_RUN_SECONDS).toBe(86_100)
  expect(recordOn(config, { name: "modal", seconds: 86_400 }).timeout_seconds).toBe(86_100)
  expect(recordOn(config, { name: "modal", seconds: 86_101 }).timeout_seconds).toBe(86_100)
  expect(recordOn(config, { name: "modal", seconds: 86_100 }).timeout_seconds).toBe(86_100)
  expect(recordOn({ ...config, modal: { ...modalTable, timeout_seconds: 86_400 } }, { name: "modal", seconds: 86_400 }).timeout_seconds).toBe(86_100)
  expect(recordOn(config, { name: "docker", seconds: 86_400 }).timeout_seconds).toBe(86_400)
})

test("the worker command copies the runtime out of the writable store and then runs the copy, with the shared mount point as its root", () => {
  expect(RUN_STORE_MOUNT).toBe("/run-data")
  expect(WORKER_COMMAND).toEqual(["sh", "-c", "mkdir -p /opt/ultrafuzz && cp -R /run-data/runtime/. /opt/ultrafuzz/ && exec bun /opt/ultrafuzz/worker.js --root /run-data"])
})

live("the staged runtime is the worker bundle and the plugins of the package, and a package without the bundle is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* temporaryDirectory
    const packageRoot = join(root, "package")
    const stagingDirectory = join(root, "staging")
    yield* fs.makeDirectory(join(packageRoot, "plugins/opencode"), { recursive: true })
    yield* fs.writeFileString(join(packageRoot, "plugins/opencode/plugin.js"), "export {}\n")
    expect((yield* Effect.flip(stageRuntime({ stagingDirectory, packageRoot }))).message).toBe("Worker bundle missing. Run bun run build before launching.")
    yield* fs.makeDirectory(join(packageRoot, "dist"))
    yield* fs.writeFileString(join(packageRoot, "dist/worker.js"), "worker\n")
    yield* stageRuntime({ stagingDirectory, packageRoot })
    expect(yield* fs.readFileString(join(stagingDirectory, "runtime/worker.js"))).toBe("worker\n")
    expect(yield* fs.readFileString(join(stagingDirectory, "runtime/plugins/opencode/plugin.js"))).toBe("export {}\n")
  }))

live("the archive of a staged directory names the entries of one directory in the order of their names, and a name that is gone when the archive is written fails the pack in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* temporaryDirectory
    const directory = join(root, "staging")
    yield* fs.makeDirectory(join(directory, "profile/skills"), { recursive: true })
    for (const name of ["profile/b.md", "profile/skills/SKILL.md", "profile/a.md", "profile/Z.md"]) yield* fs.writeFileString(join(directory, name), `${name}\n`)
    yield* tarOfDirectory({ directory, archive: join(root, "staging.tar") })
    const names: Array<string> = []
    listSync({ file: join(root, "staging.tar"), onEntry: (entry) => names.push(entry.path) })
    expect(names).toEqual(["./profile/", "./profile/Z.md", "./profile/a.md", "./profile/b.md", "./profile/skills/", "./profile/skills/SKILL.md"])
    const listsANameThatIsGone: FileSystem.FileSystem = { ...fs, readDirectory: () => Effect.succeed(["profile", "job.json"]) }
    const packed = tarOfDirectory({ directory, archive: join(root, "second.tar") })
    const failure = yield* Effect.flip(Effect.provideService(packed, FileSystem.FileSystem, listsANameThatIsGone))
    expect(failure.message).toBe(`ENOENT: no such file or directory, lstat '${join(directory, "job.json")}'`)
  }))

it.effect("a stored record keeps each key that the check does not know, and text that is no v0.2 record of a known executor is refused as unusable", () =>
  Effect.gen(function*() {
    const marks = { schema: "ultrafuzz.run.v2", id: ID, executor: { name: "docker" } }
    const text = JSON.stringify({ zebra: 1, ...marks, executor: { name: "docker", later: true }, added_in_a_later_version: { n: 1 } })
    const stored = Result.getOrThrow(storedRunRecord(text))
    expect(JSON.stringify(stored)).toBe(text)
    expect(Result.getOrThrow(storedRunRecord(JSON.stringify(marks))).id).toBe(ID)
    const notJson = yield* Effect.flip(Effect.fromResult(storedRunRecord('{"schema":')))
    expect(notJson).toMatchObject({ _tag: "StoredRecordUnusable", message: "JSON Parse error: Unexpected EOF" })
    const noRecords = [{ ...marks, schema: "ultrafuzz.run.v1" }, { ...marks, id: "../escape" }, { ...marks, executor: undefined }, { ...marks, executor: { name: "kubernetes" } }, null]
    for (const noRecord of noRecords) {
      const refused = yield* Effect.flip(Effect.fromResult(storedRunRecord(JSON.stringify(noRecord))))
      expect([noRecord, refused._tag, refused.message]).toEqual([noRecord, "StoredRecordUnusable", "Invalid v0.2 run record"])
    }
  }))

timed("the starting job is the staged job as a launching record that starts now, with its deadline counted from now, and a staged job that is missing, cut or no job is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const stagingDirectory = yield* temporaryDirectory
    const starting = jobAtHandOver({ stagingDirectory, timeoutSeconds: 3600 })
    expect(yield* Effect.flip(starting)).toMatchObject({ _tag: "FileSystemFailure", code: "ENOENT" })
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), '{"deadline_at":')
    const cut = yield* Effect.flip(starting)
    expect(cut.message).toBe("JSON Parse error: Unexpected EOF")
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify({ deadline_at: "2000-01-01T00:00:00.000Z", record: { id: ID } }))
    expect((yield* Effect.flip(starting)).message).toBe("The staged job.json is not a worker job.")
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify({ deadline_at: "2000-01-01T00:00:00.000Z", record: { id: ID, state: "prepared", started_at: null } }))
    const now = yield* Clock.currentTimeMillis
    const job = yield* starting
    expect(job.record).toMatchObject({ id: ID, state: "launching" })
    expect([Date.parse(job.record.started_at ?? ""), Date.parse(job.deadline_at)]).toEqual([now, now + 3_600_000])
  }))

const stagedJobWith = Effect.fn("stagedJobWith")(function*(record: object) {
  const fs = yield* FileSystem.FileSystem
  const stagingDirectory = yield* temporaryDirectory
  const staged = { deadline_at: "2000-01-01T00:00:00.000Z", record: { id: ID, state: "prepared", started_at: null, ...record } }
  yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify(staged))
  return stagingDirectory
})

const stagedWorker = Effect.fn("stagedWorker")(function*(stagingDirectory: string, bundle: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(join(stagingDirectory, "runtime"), { recursive: true })
  yield* fs.writeFileString(join(stagingDirectory, "runtime/worker.js"), bundle)
  return createHash("sha256").update(bundle).digest("hex")
})

const FROM_SOURCE = { command_line: { kind: "source" }, worker_sha256: "" } as const

timed("the starting job has the SHA-256 of the staged worker bundle in the build that the launch wrote, and the digest stays empty when no bundle is staged", () =>
  Effect.gen(function*() {
    const stagingDirectory = yield* stagedJobWith({ ultrafuzz_build: FROM_SOURCE })
    expect(yield* sha256OfStagedWorker(stagingDirectory)).toEqual(Option.none())
    expect((yield* jobAtHandOver({ stagingDirectory, timeoutSeconds: 3600 })).record.ultrafuzz_build).toEqual(FROM_SOURCE)
    const sha256 = yield* stagedWorker(stagingDirectory, "the bundle that is uploaded\n")
    expect(sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(yield* sha256OfStagedWorker(stagingDirectory)).toEqual(Option.some(sha256))
    const job = yield* jobAtHandOver({ stagingDirectory, timeoutSeconds: 3600 })
    expect(job.record.ultrafuzz_build).toEqual({ command_line: { kind: "source" }, worker_sha256: sha256 })
    expect(Object.keys(job.record.ultrafuzz_build ?? {})).toEqual(["command_line", "worker_sha256"])
  }))

timed("the starting job of a record without a build of ultrafuzz gets none, and a staged job whose build is no build is refused", () =>
  Effect.gen(function*() {
    const withoutBuild = yield* stagedJobWith({})
    yield* stagedWorker(withoutBuild, "a bundle\n")
    expect("ultrafuzz_build" in (yield* jobAtHandOver({ stagingDirectory: withoutBuild, timeoutSeconds: 3600 })).record).toBe(false)
    const noBuild = yield* stagedJobWith({ ultrafuzz_build: { command_line: "source" } })
    yield* stagedWorker(noBuild, "a bundle\n")
    expect((yield* Effect.flip(jobAtHandOver({ stagingDirectory: noBuild, timeoutSeconds: 3600 }))).message).toBe("The staged job.json is not a worker job.")
  }))

interface PlatformWithStore {
  readonly executor: Executor
  readonly run: RunRecord
  readonly hasStore: () => boolean
  readonly startRuntime: () => void
  readonly makeStoreAgain: () => void
  readonly loseStore: () => void
  readonly refuseRemoval: (words: string) => void
}

const dockerWithStore = Effect.gen(function*() {
  const { docker, executor } = yield* dockerHost()
  const run = withResources({ runtime_id: CONTAINER_ID })
  docker.ended(run)
  const platform: PlatformWithStore = {
    executor,
    run,
    hasStore: () => docker.volumes.has(DOCKER_NAME),
    startRuntime: () => docker.holds(run),
    makeStoreAgain: () => {
      docker.volumeFacts.set(DOCKER_NAME, { createdAt: "2026-12-01T08:00:00Z" })
    },
    loseStore: () => {
      docker.containers.clear()
      docker.volumes.clear()
    },
    refuseRemoval: (words) => {
      docker.scripts.set("volume rm", exits({ code: 1, stderr: words }))
    }
  }
  return platform
})

const modalWithStore = Effect.gen(function*() {
  const { executor, modal } = yield* modalWorld
  modal.store(MODAL_RUN)
  const { box } = modal.worker({ exit: 0 })
  const platform: PlatformWithStore = {
    executor,
    run: modalRecord({ state: "finished", modal: { runtime_id: box.sandboxId, volume_id: modal.volumeIdOf(MODAL_RUN) } }),
    hasStore: () => modal.stores.has(MODAL_RUN),
    startRuntime: () => {
      box.exit = null
    },
    makeStoreAgain: () => {
      modal.volumeIds.set(MODAL_RUN, "vo-made-again")
    },
    loseStore: () => {
      modal.stores.delete(MODAL_RUN)
    },
    refuseRemoval: (words) => {
      modal.deleteFailure = new Error(words)
    }
  }
  return platform
})

const PLATFORMS = [["Docker", dockerWithStore], ["Modal", modalWithStore]] as const

const storeOf = (executor: Executor, run: RunRecord) => Effect.map(executor.inspectStore(run), Option.getOrThrow)

type RemovedResource = Effect.Success<ReturnType<Executor["removeStore"]>>[number]

const reasonOf = (resource: RemovedResource | undefined): string => resource?.outcome === "retained" ? resource.error : ""

for (const [name, platformWithStore] of PLATFORMS) {
  timed(`on ${name}, the removal of the store of a run deletes each resource that the run owns, and the run has no store afterwards`, () =>
    Effect.gen(function*() {
      const { executor, hasStore, run } = yield* platformWithStore
      const expected = yield* storeOf(executor, run)
      const removed = yield* executor.removeStore({ record: run, expected })
      expect(removed.map((resource) => resource.outcome)).toEqual(removed.map(() => "deleted"))
      expect(removed.at(-1)).toEqual({ kind: expected.kind, name: expected.name, id: expected.id, outcome: "deleted" })
      expect(hasStore()).toBe(false)
      expect(yield* executor.inspectStore(run)).toEqual(Option.none())
    }))

  timed(`on ${name}, a store that was made again under the same name after the look is not the expected store: it is retained with the reason`, () =>
    Effect.gen(function*() {
      const { executor, hasStore, makeStoreAgain, run } = yield* platformWithStore
      const expected = yield* storeOf(executor, run)
      makeStoreAgain()
      const store = (yield* executor.removeStore({ record: run, expected })).at(-1)
      expect(store).toMatchObject({ kind: expected.kind, name: expected.name, outcome: "retained" })
      expect(reasonOf(store)).toEndWith("It is left alone.")
      expect(store).not.toHaveProperty("runtime")
      expect(hasStore()).toBe(true)
      expect((yield* storeOf(executor, run)).id).not.toBe(expected.id)
    }))

  timed(`on ${name}, a runtime that still runs keeps every resource of the run, and nothing is stopped or deleted`, () =>
    Effect.gen(function*() {
      const { executor, hasStore, run, startRuntime } = yield* platformWithStore
      const expected = yield* storeOf(executor, run)
      startRuntime()
      const removed = yield* executor.removeStore({ record: run, expected })
      expect(removed.map((resource) => resource.outcome)).toEqual(removed.map(() => "retained"))
      for (const resource of removed) expect(reasonOf(resource)).toMatch(/^the (container|sandbox) still runs$/)
      expect(removed.filter((resource) => resource.outcome === "retained" && resource.runtime === "alive").length).toBe(1)
      expect(hasStore()).toBe(true)
      expect(yield* executor.observe(run)).toMatchObject({ _tag: "Alive" })
    }))

  timed(`on ${name}, a store that is gone before the removal is reported as absent, with the identity that was expected`, () =>
    Effect.gen(function*() {
      const { executor, loseStore, run } = yield* platformWithStore
      const expected = yield* storeOf(executor, run)
      loseStore()
      const removed = yield* executor.removeStore({ record: run, expected })
      expect(removed.map((resource) => resource.outcome)).toEqual(removed.map(() => "absent"))
      expect(removed.at(-1)).toEqual({ kind: expected.kind, name: expected.name, id: expected.id, outcome: "absent" })
    }))

  timed(`on ${name}, a removal that the platform refuses is a retained store with the words of the platform, not a failed operation`, () =>
    Effect.gen(function*() {
      const { executor, hasStore, refuseRemoval, run } = yield* platformWithStore
      const expected = yield* storeOf(executor, run)
      refuseRemoval("the platform refused this removal")
      const store = (yield* executor.removeStore({ record: run, expected })).at(-1)
      expect(store).toMatchObject({ kind: expected.kind, name: expected.name, id: expected.id, outcome: "retained" })
      expect(reasonOf(store)).toContain("the platform refused this removal")
      expect(hasStore()).toBe(true)
    }))
}
