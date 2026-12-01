import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Scope } from "effect"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import { type DashboardOfTest, dashboardServing } from "./support/dashboard"
import { liveLayer } from "./support/effect"
import type { Executor } from "./support/platform-fakes"
import { registryAt, temporaryDirectory, workspaceAt } from "./support/workspace"

const live = liveLayer(BunFileSystem.layer)

const RUN = "20261103-130000-11223344"

const CONFIG = `[defaults]
harness = "opencode"
model = "example/model"
audit_profile = "v2/pareto"
[openrouter]
key_env = "ULTRAFUZZ_DASHBOARD_SERVER_TEST_KEY"
[docker]
cpu = 1
memory_mib = 1024
timeout_seconds = 3600
[repositories.example]
url = "https://github.com/example/source"
`

const endedAndNotCollected = (id: string): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id,
  label: "baseline",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/pareto", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "finished",
  status: "succeeded",
  end: "completed",
  exit_code: 0,
  created_at: "2026-11-03T12:00:00Z",
  started_at: "2026-11-03T12:00:01Z",
  finished_at: "2026-11-03T13:00:00Z",
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: "container-1" },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/baseline/runs/${id}`, pr_url: null }
})

const refuses = async (): Promise<never> => {
  throw new Error("Simulated store failure")
}

const noExecutor: Executor = { launch: refuses, observe: refuses, download: refuses, cancel: refuses, recover: refuses }

const freePort = Effect.promise(async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port ?? 0
  await probe.stop(true)
  return port
})

const dashboard = Effect.fn("dashboard")(function*(options: Omit<DashboardOfTest, "home" | "port" | "executor"> & { readonly executor?: Executor } = {}) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* (yield* workspaceAt(home)).init
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), CONFIG)
  const port = yield* freePort
  const untilTheTestEnds = yield* Effect.scope
  const started = yield* processOutput(Scope.provide(dashboardServing({ executor: noExecutor, ...options, home, port }), untilTheTestEnds))
  const address = `http://127.0.0.1:${port}`
  const answerOf = (request: () => Promise<Response>) =>
    Effect.promise(async () => {
      const response = await request()
      return { status: response.status, body: await response.text() }
    })
  return {
    home,
    notice: started.err,
    get: (path: string) => answerOf(() => fetch(`${address}${path}`)),
    post: (path: string, body: unknown) =>
      answerOf(() =>
        fetch(`${address}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-ultrafuzz-client": "dashboard" },
          body: JSON.stringify(body)
        })
      )
  }
})

live("a launch from the dashboard uses the configuration as it is when the launch is requested", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, notice, post } = yield* dashboard()
    expect(notice).toMatch(/^Ultrafuzz dashboard: http:\/\/127\.0\.0\.1:\d+\n$/)
    const launch = post("/api/runs", { repository: "other", label: "one" })
    expect(yield* launch).toEqual({ status: 400, body: `{"error":"Unknown repository other; add it to ultrafuzz.toml."}` })
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), `${CONFIG}[repositories.other]\nurl = "https://github.com/example/other"\n`)
    expect(yield* launch).toEqual({ status: 400, body: `{"error":"Set ULTRAFUZZ_DASHBOARD_SERVER_TEST_KEY to an OpenRouter API key."}` })
  }))

live("a registry that cannot be listed is an error of each list request and one line of each timed refresh, and the dashboard serves on", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, get } = yield* dashboard({ refreshPeriodMs: 40 })
    yield* fs.makeDirectory(join(home, "runs", RUN), { recursive: true })
    yield* fs.writeFileString(join(home, "runs", RUN, "run.json"), "{")
    const refused = yield* processOutput(Effect.gen(function*() {
      const answer = yield* get("/api/runs")
      yield* Effect.sleep("200 millis")
      return answer
    }))
    expect(refused.value).toEqual({ status: 400, body: `{"error":"JSON Parse error: Expected '}'"}` })
    expect(refused.err).toStartWith("Ultrafuzz dashboard could not refresh the run registry.\n")
    expect(new Set(refused.err.split("\n"))).toEqual(new Set(["Ultrafuzz dashboard could not refresh the run registry.", ""]))
    expect((yield* get("/api/bootstrap")).status).toBe(200)
    yield* fs.remove(join(home, "runs", RUN), { recursive: true })
    expect(yield* get("/api/runs")).toEqual({ status: 200, body: `{"runs":[]}` })
  }))

live("a request to the API is not cut by the idle time limit of the server, so a list that waits for its patience still answers", () =>
  Effect.gen(function*() {
    const store = Promise.withResolvers<void>()
    const download: Executor["download"] = async () => {
      await store.promise
      throw new Error("Simulated store failure")
    }
    const { home, get } = yield* dashboard({ staticRequestIdleTimeoutSeconds: 1, listPatienceMs: 4600, executor: { ...noExecutor, download } })
    yield* (yield* registryAt(home)).write(endedAndNotCollected(RUN))
    const answer = yield* get("/api/runs")
    expect(answer.status).toBe(200)
    expect(answer.body).toContain(`"collection":{"state":"pending"`)
    store.resolve()
  }), 15_000)
