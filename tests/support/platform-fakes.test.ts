import { expect } from "bun:test"
import { Effect } from "effect"
import type { Config } from "../../src/config"
import { ExecutorFailure, LaunchNotStarted, LaunchUnconfirmed } from "../../src/executor"
import type { RunRecord } from "../../src/types"
import * as it from "./effect"
import { contractOf, type Executor as PromiseExecutor, type Observation, promiseExecutor as promiseShapeOf } from "./platform-fakes"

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

const observed = (answer: Observation) => contractOf(promiseExecutor({ observe: async () => answer })).observe(record)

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
    expect(yield* contractOf(promiseExecutor({ cancel: async () => true })).cancel(record)).toBe("stop-requested")
    expect(yield* contractOf(promiseExecutor({ cancel: async () => false })).cancel(record)).toBe("runtime-unknown")
  }))

it.effect("a failed launch keeps apart the one that left nothing on the platform and every other one", () =>
  Effect.gen(function*() {
    const submission = { record, stagingDirectory: "/nowhere", apiKey: "key" }
    const nothingLeft = new LaunchNotStarted({ cause: new Error("docker start failed (exit 125): no such runtime") })
    const sure = yield* Effect.flip(contractOf(promiseExecutor({ launch: () => Promise.reject(nothingLeft) })).launch(submission))
    expect(sure).toBe(nothingLeft)
    expect(sure.message).toBe("docker start failed (exit 125): no such runtime")
    const reset = new Error("connection reset")
    const unsure = yield* Effect.flip(contractOf(promiseExecutor({ launch: () => Promise.reject(reset) })).launch(submission))
    expect(unsure).toBeInstanceOf(LaunchUnconfirmed)
    expect(unsure).toMatchObject({ message: "connection reset", cause: reset })
    expect(yield* contractOf(promiseExecutor({ launch: async () => "c-1" })).launch(submission)).toBe("c-1")
  }))

it.effect("each other failure of a Promise executor keeps its sentence and its cause, and an executor without prepare prepares nothing", () =>
  Effect.gen(function*() {
    const cause = new Error("The docker command was not found.")
    const failing = contractOf(promiseExecutor({ observe: () => Promise.reject(cause), download: () => Promise.reject("only text") }))
    const failure = yield* Effect.flip(failing.observe(record))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(failure).toMatchObject({ message: "The docker command was not found.", cause })
    expect((yield* Effect.flip(failing.downloadOutputs({ record, destination: "/nowhere" }))).message).toBe("only text")
    expect(yield* failing.prepare(record)).toBeUndefined()
    const asked: Array<unknown> = []
    const recovering = contractOf(promiseExecutor({
      recover: async (settings, id) => {
        asked.push(settings, id)
        return [record]
      }
    }))
    expect(yield* recovering.recoverRecords({ config, id: ID })).toEqual([record])
    expect(asked).toEqual([config, ID])
  }))

it.effect("the Promise shape of an executor gives the old answers, and rejects with the cause of a failure", () =>
  Effect.gen(function*() {
    const complete: RunRecord = { ...record, state: "finished" }
    const cause = new Error("The docker command was not found.")
    const nothingLeft = new LaunchNotStarted({ cause: new Error("docker start failed (exit 125): no such runtime") })
    const answers = [{ _tag: "Completed", record: complete, runtimeId: "c-1" }, { _tag: "Alive", runtimeId: "c-1" }, { _tag: "Exited", code: 137, runtimeId: "c-1" }, { _tag: "Unknown" }] as const
    const asked = { observations: 0 }
    const shaped = promiseShapeOf({
      prepare: () => Effect.void,
      launch: ({ apiKey }) => apiKey === "key" ? Effect.succeed("c-1") : Effect.fail(apiKey === "refused" ? nothingLeft : new LaunchUnconfirmed({ cause })),
      observe: () => Effect.suspend(() => Effect.succeed(answers[asked.observations++ % answers.length] ?? { _tag: "Unknown" })),
      downloadOutputs: () => Effect.fail(new ExecutorFailure({ cause })),
      cancel: (asked) => Effect.succeed(asked.state === "running" ? "stop-requested" : "runtime-unknown"),
      recoverRecords: ({ id }) => Effect.succeed(id === ID ? [record] : [])
    }, Effect.runPromise)
    const rejection = (call: Promise<unknown>) => Effect.promise(() => call.then(() => "resolved", (thrown: unknown) => thrown))
    expect(yield* Effect.promise(() => shaped.launch(record, "/nowhere", "key"))).toBe("c-1")
    expect(yield* rejection(shaped.launch(record, "/nowhere", "refused"))).toBe(nothingLeft)
    expect(yield* rejection(shaped.launch(record, "/nowhere", "reset"))).toBe(cause)
    expect(yield* rejection(shaped.download(record, "/nowhere"))).toBe(cause)
    expect(yield* Effect.promise(() => shaped.observe(record))).toEqual({ code: undefined, runtime_id: "c-1", complete })
    expect(yield* Effect.promise(() => shaped.observe(record))).toEqual({ code: null, runtime_id: "c-1", complete: null })
    expect(yield* Effect.promise(() => shaped.observe(record))).toEqual({ code: 137, runtime_id: "c-1", complete: null })
    expect(yield* Effect.promise(() => shaped.observe(record))).toEqual({ code: undefined, runtime_id: undefined, complete: null })
    expect(yield* Effect.promise(() => shaped.cancel(record))).toBe(true)
    expect(yield* Effect.promise(() => shaped.cancel(complete))).toBe(false)
    expect(yield* Effect.promise(() => shaped.recover(config, ID))).toEqual([record])
  }))
