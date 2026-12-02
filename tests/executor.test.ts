import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { Clock, Effect, FileSystem, Result } from "effect"
import { applicationLayer } from "../src/application"
import type { Config } from "../src/config"
import {
  configuredExecutor,
  executorRecord,
  ExecutorRegistry,
  jobWithDeadlineFromNow,
  MODAL_MAX_RUN_SECONDS,
  RUN_STORE_MOUNT,
  stageRuntime,
  storedRunRecord,
  WORKER_COMMAND
} from "../src/executor"
import { type ExecutorName, EXECUTORS } from "../src/types"
import { executorThatIsNeverAsked } from "./support/cloud"
import * as it from "./support/effect"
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
  repositories: {}
}

const recordOn = (settings: Config, request: { readonly name: ExecutorName; readonly seconds: number }) => {
  const executor = configuredExecutor(settings, request.name)
  if (executor === undefined) throw new Error(`The configuration of the test has no ${request.name} table.`)
  return executorRecord({ executor, id: ID, requestedTimeoutSeconds: request.seconds })
}

const OPERATIONS = ["prepare", "launch", "observe", "downloadOutputs", "cancel", "recoverRecords"] as const

live("the registry of this machine has the Docker and the Modal executor, each with the operations of the contract, and no other executor", () =>
  Effect.gen(function*() {
    const registry = yield* Effect.provide(Effect.map(ExecutorRegistry, (service) => service), applicationLayer)
    for (const name of EXECUTORS) {
      const executor = yield* registry.get(name)
      expect([name, OPERATIONS.map((operation) => typeof executor[operation])]).toEqual([name, OPERATIONS.map(() => "function")])
    }
    // @ts-expect-error: kubernetes is no executor
    const refused = yield* Effect.flip(registry.get("kubernetes"))
    expect(refused.message).toBe("Unknown executor kubernetes. Use one of: docker, modal.")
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

it.effect("the registry refuses a name that is no executor with the sentence that names the executors", () =>
  Effect.gen(function*() {
    const registry = yield* Effect.provide(Effect.map(ExecutorRegistry, (service) => service), ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executorThatIsNeverAsked)))
    // @ts-expect-error: kubernetes is no executor
    const refused = yield* Effect.flip(registry.get("kubernetes"))
    expect(refused.message).toBe("Unknown executor kubernetes. Use one of: docker, modal.")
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
    const starting = jobWithDeadlineFromNow({ stagingDirectory, timeoutSeconds: 3600 })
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
