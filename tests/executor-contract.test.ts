import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Result } from "effect"
import {
  type Executor,
  ExecutorRegistry,
  jobWithDeadlineFromNow,
  StagedJobInvalid,
  stageRuntime,
  StoredRecordInvalid,
  StoredRecordNotJson,
  storedRunRecord,
  UnknownExecutor,
  WorkerBundleMissing
} from "../src/executor"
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

const neverAsked = (operation: string) => () => Effect.die(new Error(`The test did not expect ${operation}.`))

const executorThatIsNeverAsked: Executor = {
  prepare: neverAsked("prepare"),
  launch: neverAsked("launch"),
  observe: neverAsked("observe"),
  downloadOutputs: neverAsked("downloadOutputs"),
  cancel: neverAsked("cancel"),
  recoverRecords: neverAsked("recoverRecords")
}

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
    const noExecutor: ExecutorName = JSON.parse('"kubernetes"')
    const refused = yield* Effect.flip(registry.get(noExecutor))
    expect(refused).toBeInstanceOf(UnknownExecutor)
    expect(refused.message).toBe("Unknown executor kubernetes. Use one of: docker, modal.")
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

live("the starting job is the staged job with its deadline counted from now, and a staged job that is missing, cut or no job is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const stagingDirectory = yield* temporaryDirectory
    const starting = jobWithDeadlineFromNow({ stagingDirectory, timeoutSeconds: 3600 })
    expect(yield* Effect.flip(starting)).toMatchObject({ _tag: "FileSystemFailure", code: "ENOENT" })
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), '{"deadline_at":')
    const cut = yield* Effect.flip(starting)
    expect(cut).toBeInstanceOf(StagedJobInvalid)
    expect(cut).toMatchObject({ message: "JSON Parse error: Unexpected EOF", cause: expect.any(SyntaxError) })
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify({ deadline_at: "2000-01-01T00:00:00.000Z", record: { id: ID } }))
    expect((yield* Effect.flip(starting)).message).toBe("The staged job.json is not a worker job.")
    yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify({ deadline_at: "2000-01-01T00:00:00.000Z", record: { ...record, state: "prepared" } }))
    const job = yield* starting
    expect(job.record).toMatchObject({ id: ID, state: "launching" })
    expect(Date.parse(job.deadline_at) - Date.parse(job.record.started_at ?? "")).toBe(3_600_000)
  }))
