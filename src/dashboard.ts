import { join, resolve } from "node:path"
import { Clock, Console, Context, Deferred, Effect, FiberSet, Layer, Result, Schema, type Scope } from "effect"
import { Workspace } from "./config"
import { Engine, statusFailureSentence, WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW } from "./engine"
import { WorkspaceHome } from "./home"
import { ProfileCatalog } from "./profiles"
import { defectAsFailure, settled } from "./reconciler"
import { FirstRetryDelayMs } from "./retry"
import { InvalidRunId, isRunId } from "./store"
import type { LaunchOptions, RunRecord } from "./types"

export const ListPatienceMs = Context.Reference<number>("ultrafuzz/DashboardListPatienceMs", { defaultValue: () => 2000 })

export const StaticRequestIdleTimeoutSeconds = Context.Reference<number>("ultrafuzz/DashboardStaticRequestIdleTimeoutSeconds", {
  defaultValue: () => 120
})

export const RefreshPeriodMs = Context.Reference<number>("ultrafuzz/DashboardRefreshPeriodMs", { defaultValue: () => 5000 })

const RUNS_REFRESHED_AT_ONCE = 4
const NO_IDLE_TIME_LIMIT = 0
const SERVER_STOP_LIMIT = "5 seconds"
const LOOPBACK_ADDRESS = "127.0.0.1"

const webRoot = resolve(import.meta.dir, "../web")

const assets = new Map([
  ["/", "index.html"],
  ["/app.js", "app.js"],
  ["/style.css", "style.css"],
  ["/ultrafuzz-logo.svg", "ultrafuzz-logo.svg"]
])

const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers })

export class DashboardPortRefused extends Schema.TaggedError<DashboardPortRefused>()("DashboardPortRefused", {}) {
  override get message() {
    return "Dashboard port must be between 1 and 65535."
  }
}

const sentenceOf = (thrown: unknown): string => thrown instanceof Error ? thrown.message : String(thrown)

export class DashboardNotStarted extends Schema.TaggedError<DashboardNotStarted>()("DashboardNotStarted", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class RequestBodyUnreadable extends Schema.TaggedError<RequestBodyUnreadable>()("RequestBodyUnreadable", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

class FileNotChecked extends Schema.TaggedError<FileNotChecked>()("FileNotChecked", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

const isPresent = (file: Bun.BunFile) => Effect.tryPromise({ try: () => file.exists(), catch: (cause) => new FileNotChecked({ cause }) })

export const usablePort = Effect.fn("Dashboard.usablePort")(function*(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* new DashboardPortRefused()
  return port
})

type ListedRun = RunRecord & { readonly refresh_error?: string }

interface RetryPlan {
  readonly step: string
  readonly failures: number
  readonly retryAt: number
}

const stepOf = (record: RunRecord): string => `${record.collection.state}/${record.publication.state}`

const changedByAnotherCommand = (held: RetryPlan, record: RunRecord): boolean => record.state !== "finished" || stepOf(record) !== held.step

const waitsForItsNextAttempt = (held: RetryPlan, now: number): boolean => held.failures >= WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW || now < held.retryAt

const afterFailedAttempt = (plan: { readonly held: RetryPlan | undefined; readonly next: RunRecord; readonly now: number; readonly firstRetryDelayMs: number }): RetryPlan => {
  const failures = (plan.held?.step === stepOf(plan.next) ? plan.held.failures : 0) + 1
  return { step: stepOf(plan.next), failures, retryAt: plan.now + plan.firstRetryDelayMs * 2 ** (failures - 1) }
}

const isSentByThePageOfThisServer = (request: Request, url: URL): boolean => {
  const origin = request.headers.get("origin")
  return request.method === "POST" &&
    request.headers.get("x-ultrafuzz-client") === "dashboard" &&
    (!origin || origin === url.origin) &&
    (request.headers.get("content-type")?.startsWith("application/json") ?? false)
}

function leftToTheLaunchChecksOfTheEngine(_body: unknown): asserts _body is LaunchOptions {}

const collectedReportPath = (home: string, id: string): string => join(home, "runs", id, "artifacts/raw/report.md")

const statusOfFailure = (failure: { readonly _tag: string }, path: string): number =>
  failure._tag === "RunNotFound" && path.startsWith("/api/runs/") ? 404 : 400

const onePassForAllWhoAsk = Effect.fn("Dashboard.onePassForAllWhoAsk")(function*<A, E, R>(pass: Effect.Effect<A, E, R>, workInProgress: FiberSet.FiberSet) {
  const context = yield* Effect.context<R>()
  const inFlight: { pass: Deferred.Deferred<A, E> | undefined } = { pass: undefined }
  const startedOrJoined = Effect.suspend(() => {
    if (inFlight.pass !== undefined) return Deferred.await(inFlight.pass)
    const mine = Deferred.makeUnsafe<A, E>()
    inFlight.pass = mine
    return pass.pipe(
      Effect.provideContext(context),
      Effect.exit,
      Effect.flatMap((exit) => {
        inFlight.pass = undefined
        return Deferred.done(mine, exit)
      }),
      FiberSet.run(workInProgress),
      Effect.andThen(Deferred.await(mine))
    )
  })
  return { startedOrJoined }
})

export const serve = Effect.fn("Dashboard.serve")(function*(port: number) {
  const home = yield* WorkspaceHome
  const engine = yield* Engine
  const workspace = yield* Workspace
  const catalog = yield* ProfileCatalog
  const listPatienceMs = yield* ListPatienceMs
  const firstRetryDelayMs = yield* FirstRetryDelayMs
  const idleTimeout = yield* StaticRequestIdleTimeoutSeconds
  const refreshPeriodMs = yield* RefreshPeriodMs
  const workInProgress = yield* FiberSet.make()
  yield* Effect.addFinalizer(() => FiberSet.awaitEmpty(workInProgress))
  const statusCheckFailureByRun = new Map<string, string>()
  const retryPlanByRun = new Map<string, RetryPlan>()

  const withRefreshError = (record: RunRecord): ListedRun => {
    const failure = statusCheckFailureByRun.get(record.id)
    return failure === undefined ? record : { ...record, refresh_error: failure }
  }

  const refreshedUnlessItsPlanWaits = Effect.fn("Dashboard.refreshedUnlessItsPlanWaits")(function*(record: RunRecord) {
    if (settled(record)) {
      retryPlanByRun.delete(record.id)
      return record
    }
    const held = retryPlanByRun.get(record.id)
    if (held !== undefined && changedByAnotherCommand(held, record)) retryPlanByRun.delete(record.id)
    else if (held !== undefined && waitsForItsNextAttempt(held, yield* Clock.currentTimeMillis)) return record
    const next = yield* defectAsFailure(engine.status(record.id))
    if (next.state !== "finished" || settled(next)) retryPlanByRun.delete(record.id)
    else {
      retryPlanByRun.set(
        record.id,
        afterFailedAttempt({ held: retryPlanByRun.get(record.id), next, now: yield* Clock.currentTimeMillis, firstRetryDelayMs })
      )
    }
    return next
  })

  const refreshedOrStoredWithItsFailure = Effect.fn("Dashboard.refreshedOrStoredWithItsFailure")(function*(stale: RunRecord) {
    const checked = yield* Effect.result(refreshedUnlessItsPlanWaits(stale))
    if (Result.isSuccess(checked)) {
      statusCheckFailureByRun.delete(stale.id)
      return checked.success satisfies ListedRun
    }
    if (checked.failure._tag !== "RunBusy") {
      const text = statusFailureSentence(stale.id, checked.failure)
      if (!statusCheckFailureByRun.has(stale.id)) {
        yield* Console.error(`${text} The dashboard shows the stored record and tries again at each refresh.`)
      }
      statusCheckFailureByRun.set(stale.id, text)
    }
    return withRefreshError(stale)
  })

  const refreshEachRun = Effect.gen(function*() {
    const records = yield* engine.list
    const listed: Array<ListedRun> = []
    for (let first = 0; first < records.length; first += RUNS_REFRESHED_AT_ONCE) {
      const batch = records.slice(first, first + RUNS_REFRESHED_AT_ONCE)
      listed.push(...(yield* Effect.forEach(batch, refreshedOrStoredWithItsFailure, { concurrency: "unbounded" })))
    }
    return listed
  })

  const refresh = yield* onePassForAllWhoAsk(refreshEachRun, workInProgress)

  const storedAfterPatience = Effect.andThen(Effect.sleep(listPatienceMs), Effect.map(engine.list, (records) => records.map(withRefreshError)))

  const launchWithCurrentConfig = Effect.fn("Dashboard.launchWithCurrentConfig")(function*(body: unknown) {
    const current = yield* Engine
    leftToTheLaunchChecksOfTheEngine(body)
    return yield* current.launch(body)
  }, Effect.provide(Layer.fresh(Engine.layer)))

  const route = Effect.fn("Dashboard.route")(function*(request: Request, url: URL) {
    const path = url.pathname
    if (path === "/api/bootstrap" && request.method === "GET") {
      const config = yield* workspace.loadConfig
      return json({ defaults: config.defaults, repositories: config.repositories, profiles: yield* catalog.list })
    }
    if (path === "/api/runs" && request.method === "GET") {
      return json({ runs: yield* Effect.raceFirst(refresh.startedOrJoined, storedAfterPatience) })
    }
    if (path === "/api/runs" && request.method === "POST") {
      const body: unknown = yield* Effect.tryPromise({ try: () => request.json(), catch: (cause) => new RequestBodyUnreadable({ cause }) })
      return json({ run: yield* launchWithCurrentConfig(body) }, 201)
    }
    const [, id, action] = /^\/api\/runs\/([a-zA-Z0-9_-]+)(\/cancel|\/report)?$/.exec(path) ?? []
    if (id !== undefined && request.method === "GET" && action === undefined) return json({ run: yield* engine.status(id) })
    if (id !== undefined && request.method === "POST" && action === "/cancel") return json({ run: yield* engine.cancel(id) })
    if (id !== undefined && request.method === "GET" && action === "/report") {
      if (!isRunId(id)) return yield* new InvalidRunId({ id })
      const report = Bun.file(collectedReportPath(home, id))
      if (yield* isPresent(report)) {
        return new Response(report, { headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } })
      }
      return json({ error: "This run has no collected report." }, 404)
    }
    const asset = request.method === "GET" ? assets.get(path) : undefined
    if (asset !== undefined) {
      const file = Bun.file(resolve(webRoot, asset))
      if (yield* isPresent(file)) return new Response(file, { headers })
    }
    return json({ error: "Not found." }, 404)
  })

  const respond = (request: Request): Effect.Effect<Response, never, Effect.Services<ReturnType<typeof route>>> => {
    const url = new URL(request.url)
    const allowedHosts = [`${LOOPBACK_ADDRESS}:${port}`, `localhost:${port}`]
    if (!allowedHosts.includes(request.headers.get("host") ?? "")) return Effect.succeed(json({ error: "Loopback host required." }, 403))
    if (request.method !== "GET" && !isSentByThePageOfThisServer(request, url)) {
      return Effect.succeed(json({ error: "Same-origin dashboard request required." }, 403))
    }
    return route(request, url).pipe(
      Effect.catch((failure) => Effect.succeed(json({ error: failure.message }, statusOfFailure(failure, url.pathname)))),
      Effect.catchDefect((defect) => Effect.succeed(json({ error: sentenceOf(defect) }, 400)))
    )
  }

  const answer = yield* FiberSet.runtimePromise(workInProgress)<Effect.Services<ReturnType<typeof respond>>>()

  const server = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.serve({
          hostname: LOOPBACK_ADDRESS,
          port,
          idleTimeout,
          fetch: (request, listener) => {
            if (new URL(request.url).pathname.startsWith("/api/")) listener.timeout(request, NO_IDLE_TIME_LIMIT)
            return answer(respond(request))
          }
        }),
      catch: (cause) => new DashboardNotStarted({ cause })
    }),
    (listener) => Effect.timeoutOption(Effect.ignore(Effect.tryPromise(() => listener.stop(true))), SERVER_STOP_LIMIT)
  )

  const refreshWithoutAPage = Effect.catch(refresh.startedOrJoined, () => Console.error("Ultrafuzz dashboard could not refresh the run registry."))
  yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(refreshPeriodMs), FiberSet.run(workInProgress, refreshWithoutAPage))))
  yield* Console.error(`Ultrafuzz dashboard: http://${LOOPBACK_ADDRESS}:${server.port}`)
  return { url: `http://${LOOPBACK_ADDRESS}:${port}` }
})

export type DashboardServices = Exclude<Effect.Services<ReturnType<typeof serve>>, Scope.Scope>
