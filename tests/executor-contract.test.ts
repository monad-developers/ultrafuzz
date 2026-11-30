import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Result } from "effect"
import type { Config } from "../src/config"
import {
  type Executor,
  ExecutorFailure,
  ExecutorRegistry,
  LaunchNotStarted,
  LaunchUnconfirmed,
  stageRuntime,
  StoredRecordInvalid,
  StoredRecordNotJson,
  storedRunRecord,
  UnknownExecutor,
  WorkerBundleMissing
} from "../src/executor"
import { effectExecutor, type Executor as PromiseExecutor, executorRegistryOf, type Observation } from "../src/legacy"
import type { ExecutorName, RunRecord } from "../src/types"
import * as it from "./support/effect"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const ID = "20261103-120000-aabbccdd"

const record: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "" },
  profile: { name: "v2/pareto", sha256: "" },
  harness: { name: "opencode", model: "example/model" },
  state: "running",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: "2026-11-03T12:00:01Z",
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${ID}`, volume_name: `ultrafuzz-${ID}`, runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null }
}

const config: Config = {
  defaults: { executor: "docker", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
  docker: { cpu: 1, memory_mib: 1024, timeout_seconds: 3600 },
  openrouter: { key_env: "EXAMPLE_KEY" },
  repositories: {}
}

const refusing = (operation: string) => async (): Promise<never> => {
  throw new Error(`The test did not expect ${operation}.`)
}

const promiseExecutor = (answers: Partial<PromiseExecutor>): PromiseExecutor => ({
  launch: refusing("launch"),
  observe: refusing("observe"),
  download: refusing("download"),
  cancel: refusing("cancel"),
  recover: refusing("recover"),
  ...answers
})

const observed = (answer: Observation) => effectExecutor(promiseExecutor({ observe: async () => answer })).observe(record)

it.effect("the registry loads an executor at its first use, once, and never the one that no run asks for", () =>
  Effect.gen(function*() {
    const loads: Array<ExecutorName> = []
    const executor: Executor = effectExecutor(promiseExecutor({}))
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
    const registry = yield* Effect.provide(Effect.map(ExecutorRegistry, (service) => service), executorRegistryOf(async () => promiseExecutor({})))
    const noExecutor: ExecutorName = JSON.parse('"kubernetes"')
    const refused = yield* Effect.flip(registry.get(noExecutor))
    expect(refused).toBeInstanceOf(UnknownExecutor)
    expect(refused.message).toBe("Unknown executor kubernetes. Use one of: docker, modal.")
  }))

it.effect("an answer of a Promise executor becomes one of four cases, and a completion record wins over the exit code", () =>
  Effect.gen(function*() {
    const complete: RunRecord = { ...record, state: "finished" }
    expect(yield* observed({ code: 0, runtime_id: "c-1", complete })).toEqual({ _tag: "Completed", record: complete, runtimeId: "c-1" })
    expect(yield* observed({ code: undefined, complete })).toEqual({ _tag: "Completed", record: complete, runtimeId: undefined })
    expect(yield* observed({ code: null, runtime_id: "c-1", complete: null })).toEqual({ _tag: "Alive", runtimeId: "c-1" })
    expect(yield* observed({ code: 137, runtime_id: "c-1", complete: null })).toEqual({ _tag: "Exited", code: 137, runtimeId: "c-1" })
    expect(yield* observed({ code: 0, complete: null })).toEqual({ _tag: "Exited", code: 0, runtimeId: undefined })
    expect(yield* observed({ code: undefined, complete: null })).toEqual({ _tag: "Unknown" })
  }))

it.effect("a Promise executor says with its answer to cancel if a runtime was asked to stop", () =>
  Effect.gen(function*() {
    expect(yield* effectExecutor(promiseExecutor({ cancel: async () => true })).cancel(record)).toBe("stop-requested")
    expect(yield* effectExecutor(promiseExecutor({ cancel: async () => false })).cancel(record)).toBe("runtime-unknown")
  }))

it.effect("a failed launch keeps apart the one that left nothing on the platform and every other one", () =>
  Effect.gen(function*() {
    const submission = { record, stagingDirectory: "/nowhere", apiKey: "key" }
    const nothingLeft = new LaunchNotStarted({ cause: new Error("docker start failed (exit 125): no such runtime") })
    const sure = yield* Effect.flip(effectExecutor(promiseExecutor({ launch: () => Promise.reject(nothingLeft) })).launch(submission))
    expect(sure).toBe(nothingLeft)
    expect(sure.message).toBe("docker start failed (exit 125): no such runtime")
    const reset = new Error("connection reset")
    const unsure = yield* Effect.flip(effectExecutor(promiseExecutor({ launch: () => Promise.reject(reset) })).launch(submission))
    expect(unsure).toBeInstanceOf(LaunchUnconfirmed)
    expect(unsure).toMatchObject({ message: "connection reset", cause: reset })
    expect(yield* effectExecutor(promiseExecutor({ launch: async () => "c-1" })).launch(submission)).toBe("c-1")
  }))

it.effect("each other failure of a Promise executor keeps its sentence and its cause, and an executor without prepare prepares nothing", () =>
  Effect.gen(function*() {
    const cause = new Error("The docker command was not found.")
    const failing = effectExecutor(promiseExecutor({ observe: () => Promise.reject(cause), download: () => Promise.reject("only text") }))
    const failure = yield* Effect.flip(failing.observe(record))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(failure).toMatchObject({ message: "The docker command was not found.", cause })
    expect((yield* Effect.flip(failing.downloadOutputs({ record, destination: "/nowhere" }))).message).toBe("only text")
    expect(yield* failing.prepare(record)).toBeUndefined()
    const asked: Array<unknown> = []
    const recovering = effectExecutor(promiseExecutor({
      recover: async (settings, id) => {
        asked.push(settings, id)
        return [record]
      }
    }))
    expect(yield* recovering.recoverRecords({ config, id: ID })).toEqual([record])
    expect(asked).toEqual([config, ID])
  }))

live("the staged runtime is the worker bundle and the plugins of the package, and a package without the bundle is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* temporaryDirectory
    const packageRoot = join(root, "package")
    const stagingDirectory = join(root, "staging")
    yield* fs.makeDirectory(join(packageRoot, "plugins/opencode"), { recursive: true })
    yield* fs.writeFileString(join(packageRoot, "plugins/opencode/plugin.js"), "export {}\n")
    expect(yield* Effect.flip(stageRuntime({ stagingDirectory, packageRoot }))).toBeInstanceOf(WorkerBundleMissing)
    expect((yield* Effect.flip(stageRuntime({ stagingDirectory, packageRoot }))).message).toBe("Worker bundle missing. Run bun run build before launching.")
    yield* fs.makeDirectory(join(packageRoot, "dist"))
    yield* fs.writeFileString(join(packageRoot, "dist/worker.js"), "worker\n")
    yield* stageRuntime({ stagingDirectory, packageRoot })
    expect(yield* fs.readFileString(join(stagingDirectory, "runtime/worker.js"))).toBe("worker\n")
    expect(yield* fs.readFileString(join(stagingDirectory, "runtime/plugins/opencode/plugin.js"))).toBe("export {}\n")
  }))

it.effect("a stored record keeps each key that the check does not know, and text that is no record is refused in one of two ways", () =>
  Effect.gen(function*() {
    const text = JSON.stringify({ zebra: 1, schema: "ultrafuzz.run.v2", id: ID, executor: { name: "docker", later: true }, added_in_a_later_version: { n: 1 } })
    const stored = Result.getOrThrow(storedRunRecord(text))
    expect(JSON.stringify(stored)).toBe(text)
    const notJson = yield* Effect.flip(Effect.fromResult(storedRunRecord('{"schema":')))
    expect(notJson).toBeInstanceOf(StoredRecordNotJson)
    expect(notJson.cause).toBeInstanceOf(SyntaxError)
    const noRecord = yield* Effect.flip(Effect.fromResult(storedRunRecord(JSON.stringify({ schema: "ultrafuzz.run.v1", id: ID, executor: { name: "docker" } }))))
    expect(noRecord).toBeInstanceOf(StoredRecordInvalid)
    expect(noRecord.message).toBe("Invalid v0.2 run record")
  }))
