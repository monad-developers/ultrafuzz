import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Clock, Duration, Effect, Exit, Fiber, FileSystem, Layer, Scope } from "effect"
import { HostEnvironment } from "../src/engine"
import { Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import { type DashboardOfTest, dashboardServing } from "./support/dashboard"
import { liveLayer } from "./support/effect"
import { heldByAnotherProcess } from "./support/lock-holder"
import type { Executor } from "./support/platform-fakes"
import { registryAt, temporaryDirectory, workspaceAt } from "./support/workspace"

const live = liveLayer(BunFileSystem.layer)
const withChildren = liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))


const RUN = "20261103-130000-11223344"

const KEY = "ULTRAFUZZ_DASHBOARD_SERVER_TEST_KEY"

const configOf = (source: string): string =>
  `[defaults]
harness = "opencode"
model = "example/model"
audit_profile = "v2/pareto"
[openrouter]
key_env = "${KEY}"
[docker]
cpu = 1
memory_mib = 1024
timeout_seconds = 3600
[repositories.example]
url = ${JSON.stringify(source)}
`

const CONFIG = configOf("https://github.com/example/source")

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

const running = (id: string): RunRecord => ({
  ...endedAndNotCollected(id),
  state: "running",
  status: "pending",
  end: null,
  exit_code: null,
  finished_at: null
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

interface DashboardOfThisFile extends Omit<DashboardOfTest, "home" | "port" | "executor"> {
  readonly executor?: Executor
  readonly config?: string
  readonly environment?: Readonly<Record<string, string>>
  readonly clock?: Clock.Clock
}

const outcomeOf = (request: () => Promise<Response>) =>
  Effect.promise(() =>
    request().then(
      (response) => `answered ${response.status}`,
      (failure: unknown) => `no answer: ${failure instanceof Error ? failure.name : String(failure)}`
    )
  )

const dashboard = Effect.fn("dashboard")(function*(options: DashboardOfThisFile = {}) {
  const { clock, config = CONFIG, environment = {}, ...served } = options
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* (yield* workspaceAt(home)).init
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), config)
  const port = yield* freePort
  const untilItIsStopped = yield* Scope.make()
  const stop = Scope.close(untilItIsStopped, Exit.void)
  yield* Effect.addFinalizer(() => stop)
  const serving = Scope.provide(dashboardServing({ executor: noExecutor, ...served, home, port }), untilItIsStopped).pipe(
    Effect.provideService(HostEnvironment, environment),
    Effect.provideService(Clock.Clock, clock ?? (yield* Clock.Clock))
  )
  const started = yield* processOutput(serving)
  const address = `http://127.0.0.1:${port}`
  const answerOf = (request: () => Promise<Response>) =>
    Effect.promise(async () => {
      const response = await request()
      return { status: response.status, body: await response.text() }
    })
  const pageRequest = (body: unknown, signal?: AbortSignal): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", "x-ultrafuzz-client": "dashboard" },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal })
  })
  return {
    home,
    notice: started.err,
    stop,
    get: (path: string) => answerOf(() => fetch(`${address}${path}`)),
    post: (path: string, body: unknown) => answerOf(() => fetch(`${address}${path}`, pageRequest(body))),
    outcomeOfGet: (path: string, signal?: AbortSignal) => outcomeOf(() => fetch(`${address}${path}`, signal === undefined ? {} : { signal })),
    outcomeOfPost: (path: string, body: unknown, signal?: AbortSignal) => outcomeOf(() => fetch(`${address}${path}`, pageRequest(body, signal)))
  }
})

const callThatIsHeld = () => {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    enter: async (): Promise<void> => {
      reached.resolve()
      await released.promise
    },
    reached: Effect.promise(() => reached.promise),
    release: Effect.sync(() => released.resolve())
  }
}

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    expect(await Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" }).exited).toBe(0)
  })

const sourceRepository = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const source = yield* temporaryDirectory
  yield* git(source, "init", "-q")
  yield* fs.writeFileString(join(source, "contract.sol"), "contract Example {}\n")
  yield* git(source, "add", ".")
  yield* git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
  return source
})

const PAUSES_ARE_SHORTER_BY = 25

const clockWithShorterPauses = Effect.map(Clock.Clock, (real): Clock.Clock => ({
  currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
  currentTimeMillis: real.currentTimeMillis,
  currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
  currentTimeNanos: real.currentTimeNanos,
  monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: real.monotonicTimeNanos,
  sleep: (duration) => real.sleep(Duration.millis(Duration.toMillis(duration) / PAUSES_ARE_SHORTER_BY))
}))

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

const PAGE_FIELDS = { repository: "example", label: "one" }

live("a launch request that is no object, or that has a value of another JSON type than the page sends, is refused before a run exists", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, post } = yield* dashboard({ environment: { [KEY]: "a-key-that-is-never-stored" } })
    const runsBefore = yield* fs.readDirectory(join(home, "runs"))
    const bodies = [
      null,
      "text",
      [PAGE_FIELDS],
      { ...PAGE_FIELDS, repository: ["example"] },
      { ...PAGE_FIELDS, label: 5 },
      { ...PAGE_FIELDS, audit_profile: 5 },
      { ...PAGE_FIELDS, model: 5 },
      { ...PAGE_FIELDS, effort: 5 },
      { ...PAGE_FIELDS, key_env: [KEY] },
      { ...PAGE_FIELDS, revision: 5 },
      { ...PAGE_FIELDS, properties: 5 },
      { ...PAGE_FIELDS, inputs: "x" },
      { ...PAGE_FIELDS, inputs: [{ path: "/tmp" }] },
      { ...PAGE_FIELDS, inputs: [{ name: "a", repository: 5 }] }
    ]
    for (const body of bodies) {
      expect(yield* post("/api/runs", body)).toEqual({ status: 400, body: `{"error":"Invalid launch request"}` })
    }
    expect(yield* fs.readDirectory(join(home, "runs"))).toEqual(runsBefore)
  }))

live("a launch request keeps the sentences of the launch checks for a missing field and for the four fields that those checks type, and null is an absent field", () =>
  Effect.gen(function*() {
    const { post } = yield* dashboard()
    const refusalOf = (body: unknown) => Effect.map(post("/api/runs", body), (answer) => answer.body)
    expect(yield* refusalOf({})).toBe(`{"error":"Unknown repository undefined; add it to ultrafuzz.toml."}`)
    expect(yield* refusalOf({ repository: "example" })).toBe(`{"error":"--label is required; use letters, digits, dots, underscores or hyphens."}`)
    expect(yield* refusalOf({ ...PAGE_FIELDS, harness: 5 })).toBe(`{"error":"Unsupported harness"}`)
    expect(yield* refusalOf({ ...PAGE_FIELDS, executor: 5 })).toBe(`{"error":"--executor must be one of docker, modal."}`)
    expect(yield* refusalOf({ ...PAGE_FIELDS, publish: "on" })).toBe(`{"error":"publish must be true or false."}`)
    expect(yield* refusalOf({ ...PAGE_FIELDS, timeout_seconds: "3600" })).toBe(
      `{"error":"Timeout must be between 3600 and 86400 seconds, including continuation and export time."}`
    )
    const everyOptionalFieldNull = {
      ...PAGE_FIELDS,
      audit_profile: null,
      executor: null,
      revision: null,
      harness: null,
      model: null,
      effort: null,
      properties: null,
      key_env: null,
      inputs: null,
      timeout_seconds: null
    }
    expect(yield* refusalOf(everyOptionalFieldNull)).toBe(`{"error":"Set ${KEY} to an OpenRouter API key."}`)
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

live("a refresh pass that ends with a defect is an error of the list request and one line of each timed refresh, and the dashboard serves on", () =>
  Effect.gen(function*() {
    const { get } = yield* dashboard({
      refreshPeriodMs: 40,
      engineOf: (engine) => ({ ...engine, list: Effect.die(new Error("a defect in the pass")) })
    })
    const refused = yield* processOutput(Effect.gen(function*() {
      const answer = yield* get("/api/runs")
      yield* Effect.sleep("200 millis")
      return answer
    }))
    expect(refused.value).toEqual({ status: 400, body: `{"error":"a defect in the pass"}` })
    expect(new Set(refused.err.split("\n"))).toEqual(new Set(["Ultrafuzz dashboard could not refresh the run registry.", ""]))
    expect((yield* get("/api/bootstrap")).status).toBe(200)
  }))

const withACollectionThatThrowsAtItsFirstRead = (record: RunRecord): RunRecord => {
  const reads = { count: 0 }
  return {
    ...record,
    get collection(): RunRecord["collection"] {
      if (reads.count++ === 0) throw new Error("a defect in the step of one run")
      return record.collection
    }
  }
}

live("a defect in the step of one run before its status check marks that run alone, and the other run of the pass is still checked", () =>
  Effect.gen(function*() {
    const other = "20261103-140000-55667788"
    const observed: Array<string> = []
    const executor: Executor = {
      ...noExecutor,
      observe: async (record) => {
        observed.push(record.id)
        return { code: null, runtime_id: "container-1", complete: null }
      }
    }
    const { home, get } = yield* dashboard({
      executor,
      engineOf: (engine) => ({
        ...engine,
        list: Effect.map(engine.list, (records) => records.map((record) => record.id === RUN ? withACollectionThatThrowsAtItsFirstRead(record) : record))
      })
    })
    const registry = yield* registryAt(home)
    yield* registry.write(endedAndNotCollected(RUN))
    yield* registry.write(running(other))
    const listed = yield* processOutput(get("/api/runs"))
    expect(listed.value.status).toBe(200)
    expect(listed.value.body).toContain(`"refresh_error":"Run ${RUN}: the status check failed (a defect in the step of one run)."`)
    expect(listed.value.body.split(`"refresh_error"`).length).toBe(2)
    expect(observed).toEqual([other])
    expect(listed.err).toBe(`Run ${RUN}: the status check failed (a defect in the step of one run). The dashboard shows the stored record and tries again at each refresh.\n`)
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

live("a stop request waits for the status check of a run and for the collection that follows it", () =>
  Effect.gen(function*() {
    const download = callThatIsHeld()
    const executor: Executor = {
      ...noExecutor,
      observe: async () => ({ code: 0, complete: null }),
      download: async () => {
        await download.enter()
        throw new Error("Simulated store failure")
      }
    }
    const { home, stop, outcomeOfGet } = yield* dashboard({ executor })
    const runs = yield* registryAt(home)
    yield* runs.write(running(RUN))
    const answer = yield* Effect.forkScoped(outcomeOfGet(`/api/runs/${RUN}`))
    yield* download.reached
    const stopping = yield* Effect.forkScoped(stop)
    yield* Effect.sleep("300 millis")
    expect(stopping.pollUnsafe()).toBeUndefined()
    expect((yield* runs.read(RUN)).collection.state).toBe("pending")
    expect(yield* Fiber.join(answer)).toStartWith("no answer: ")
    expect(yield* outcomeOfGet("/api/bootstrap")).toStartWith("no answer: ")
    yield* download.release
    yield* Fiber.join(stopping)
    const record = yield* runs.read(RUN)
    expect([record.state, record.collection.state]).toEqual(["finished", "failed"])
  }))

live("a stop request waits for a cancel that the executor has not answered", () =>
  Effect.gen(function*() {
    const cancel = callThatIsHeld()
    const executor: Executor = {
      ...noExecutor,
      cancel: async () => {
        await cancel.enter()
        return true
      }
    }
    const { home, stop, outcomeOfPost } = yield* dashboard({ executor })
    const runs = yield* registryAt(home)
    yield* runs.write(running(RUN))
    yield* Effect.forkScoped(outcomeOfPost(`/api/runs/${RUN}/cancel`, {}))
    yield* cancel.reached
    const stopping = yield* Effect.forkScoped(stop)
    yield* Effect.sleep("300 millis")
    expect(stopping.pollUnsafe()).toBeUndefined()
    expect((yield* runs.read(RUN)).end).toBeNull()
    yield* cancel.release
    yield* Fiber.join(stopping)
    expect((yield* runs.read(RUN)).end).toBe("cancelled")
  }))

live("a stop request waits for a launch that the executor has not accepted, and the record has the runtime ID", () =>
  Effect.gen(function*() {
    const launch = callThatIsHeld()
    const executor: Executor = {
      ...noExecutor,
      prepare: async () => {},
      launch: async () => {
        await launch.enter()
        return "container-9"
      }
    }
    const { home, stop, outcomeOfPost } = yield* dashboard({ executor, config: configOf(yield* sourceRepository), environment: { [KEY]: "not-a-real-key" } })
    const runs = yield* registryAt(home)
    yield* Effect.forkScoped(outcomeOfPost("/api/runs", { repository: "example", label: "one" }))
    yield* launch.reached
    const stopping = yield* Effect.forkScoped(stop)
    yield* Effect.sleep("300 millis")
    expect(stopping.pollUnsafe()).toBeUndefined()
    expect((yield* runs.list).map((record) => [record.state, record.executor.runtime_id])).toEqual([["launching", null]])
    yield* launch.release
    yield* Fiber.join(stopping)
    expect((yield* runs.list).map((record) => [record.state, record.executor.runtime_id])).toEqual([["running", "container-9"]])
  }), 15_000)

live("a client that leaves during the image step of a launch does not interrupt the launch", () =>
  Effect.gen(function*() {
    const prepare = callThatIsHeld()
    const executor: Executor = { ...noExecutor, prepare: prepare.enter, launch: async () => "container-9" }
    const { home, stop, outcomeOfPost } = yield* dashboard({ executor, config: configOf(yield* sourceRepository), environment: { [KEY]: "not-a-real-key" } })
    const client = new AbortController()
    const answer = yield* Effect.forkScoped(outcomeOfPost("/api/runs", { repository: "example", label: "one" }, client.signal))
    yield* prepare.reached
    client.abort()
    expect(yield* Fiber.join(answer)).toBe("no answer: AbortError")
    yield* Effect.sleep("300 millis")
    yield* prepare.release
    yield* stop
    expect((yield* (yield* registryAt(home)).list).map((record) => [record.state, record.executor.runtime_id])).toEqual([["running", "container-9"]])
  }), 15_000)

live("a client that leaves during a cancel does not interrupt the cancel", () =>
  Effect.gen(function*() {
    const cancel = callThatIsHeld()
    const executor: Executor = {
      ...noExecutor,
      cancel: async () => {
        await cancel.enter()
        return true
      }
    }
    const { home, stop, outcomeOfPost } = yield* dashboard({ executor })
    const runs = yield* registryAt(home)
    yield* runs.write(running(RUN))
    const client = new AbortController()
    const answer = yield* Effect.forkScoped(outcomeOfPost(`/api/runs/${RUN}/cancel`, {}, client.signal))
    yield* cancel.reached
    client.abort()
    expect(yield* Fiber.join(answer)).toBe("no answer: AbortError")
    yield* Effect.sleep("300 millis")
    expect((yield* runs.read(RUN)).end).toBeNull()
    yield* cancel.release
    yield* stop
    expect((yield* runs.read(RUN)).end).toBe("cancelled")
  }))

live("a client that leaves during the status check of a run does not stop the collection that follows", () =>
  Effect.gen(function*() {
    const observe = callThatIsHeld()
    const calls: Array<string> = []
    const executor: Executor = {
      ...noExecutor,
      observe: async () => {
        await observe.enter()
        return { code: 0, complete: null }
      },
      download: async () => {
        calls.push("download")
        throw new Error("Simulated store failure")
      }
    }
    const { home, stop, outcomeOfGet } = yield* dashboard({ executor })
    const runs = yield* registryAt(home)
    yield* runs.write(running(RUN))
    const client = new AbortController()
    const answer = yield* Effect.forkScoped(outcomeOfGet(`/api/runs/${RUN}`, client.signal))
    yield* observe.reached
    client.abort()
    expect(yield* Fiber.join(answer)).toBe("no answer: AbortError")
    yield* Effect.sleep("300 millis")
    yield* observe.release
    yield* stop
    const record = yield* runs.read(RUN)
    expect([record.state, record.collection.state, calls]).toEqual(["finished", "failed", ["download"]])
  }))

withChildren("a run whose operation lock another process holds is listed as it is stored, with no mark and no line, and is checked after the release", () =>
  Effect.gen(function*() {
    const calls: Array<string> = []
    const executor: Executor = {
      ...noExecutor,
      observe: async () => {
        calls.push("observe")
        return { code: null, complete: null }
      }
    }
    const { home, get } = yield* dashboard({ executor, listPatienceMs: 600_000, clock: yield* clockWithShorterPauses })
    yield* (yield* registryAt(home)).write(running(RUN))
    const holder = yield* heldByAnotherProcess(join(home, "runs", RUN, "operation"))
    const whileHeld = yield* processOutput(get("/api/runs"))
    expect(whileHeld.value.status).toBe(200)
    expect(whileHeld.value.body).not.toContain("refresh_error")
    expect(whileHeld.value.body).toContain(`"last_observed_at":null`)
    expect([whileHeld.err, calls]).toEqual(["", []])
    expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
    const afterRelease = yield* get("/api/runs")
    expect(afterRelease.body).not.toContain(`"last_observed_at":null`)
    expect(calls).toEqual(["observe"])
  }), 30_000)
