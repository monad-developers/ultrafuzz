import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Result } from "effect"
import { Engine, FirstRetryDelayMs, WaitLimits, type WatchEvent, WatchLimits, type WatchLimitValues, type WatchRow, type WatchSelection } from "../src/engine"
import { CredentialsNotFound, type Executor, ExecutorFailure, type Observation, type StoreIdentity } from "../src/executor"
import { settled } from "../src/reconciler"
import type { StopSignal } from "../src/runtime"
import { RunBusy } from "../src/store"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import {
  acceptedByAnAdapter,
  type Cloud,
  completionRecordOf,
  DOCKER_TABLE,
  END_OF_A_WORKER,
  engineOnCloud,
  executorWith,
  MINUTE,
  onExecutor,
  outputsOfAWorker,
  printedBy,
  systemTimeFrom,
  timeIs,
  timePasses,
  unanswered,
  unpublished,
  workspaceWithSource
} from "./support/cloud"
import { dockerRun } from "./support/docker"
import { TestConsole } from "effect/testing"
import * as it from "./support/effect"
import { withWaitLimits, withWatchLimits } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import { parked, TestTime } from "./support/time"

const timed = it.layer(BunFileSystem.layer)

const live = it.liveLayer(BunFileSystem.layer)

const unlessRoot = <Runner>(runner: Runner & { readonly skip: Runner }): Runner => process.getuid?.() === 0 ? runner.skip : runner

const local = engineOnCloud({ results: "none" })

const publishing = engineOnCloud()

const told = (events: Array<string>, states: Array<string> = []) => (event: WatchEvent) =>
  Effect.sync(() => {
    events.push(`${event.run.label} ${event._tag}${"attempt" in event ? ` ${event.attempt}` : ""}`)
    states.push(`${event._tag} of a run that is ${event.run.state}`)
  })

interface Watching {
  readonly selection?: WatchSelection
  readonly intervalMs?: number
  readonly once?: boolean
  readonly stop?: Deferred.Deferred<StopSignal>
  readonly limits?: Partial<WatchLimitValues & { readonly firstRetryDelayMs: number }>
  readonly between?: (cycle: number, events: ReadonlyArray<string>) => Effect.Effect<unknown>
  readonly states?: Array<string>
}

const RETRY_AT_EACH_CYCLE = { firstRetryDelayMs: 0 }

const watched = Effect.fn("watched")(function*(engine: Engine["Service"], options: Watching = {}) {
  const time = yield* TestTime
  const events: Array<string> = []
  const cycles = { ended: 0 }
  const intervalMs = options.intervalMs ?? MINUTE
  const watching = withWatchLimits(
    engine.watch({ selection: options.selection, intervalMs, once: options.once, stopAfterCurrentRun: options.stop, onEvent: told(events, options.states) }),
    options.limits ?? RETRY_AT_EACH_CYCLE
  )
  const between = (cycle: number) =>
    Effect.suspend(() => {
      cycles.ended = cycle
      if (cycle > 20) return Effect.die(new Error("The watch did not end."))
      return options.between?.(cycle, events) ?? Effect.void
    })
  const printed = yield* printedBy(time.intercept(watching, { every: intervalMs, between }))
  return { rows: printed.value, events, lines: printed.lines, cycles: cycles.ended }
})

const runsOf = (rows: ReadonlyArray<WatchRow>): ReadonlyArray<RunRecord> => rows.flatMap((row) => row._tag === "Watched" ? [row.run] : [])

const idsOf = (rows: ReadonlyArray<WatchRow>): ReadonlyArray<string> => rows.map((row) => row.id)

const withoutDetail = (line: string): string => line.replace(/\(.*\)/, "(...)")

const progress = (counts: string, seconds = 60): string => `Runs watched: ${counts} A cycle starts every ${seconds} seconds.`

timed("a watch collects each run in the cycle after it ended, settles a run without a report, and launches and cancels nothing", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch, registry } = yield* local
    const first = yield* launch({ repository: "example", label: "first" })
    const empty = yield* launch({ repository: "example", label: "empty" })
    const slow = yield* launch({ repository: "example", label: "slow" })
    yield* registry.write({ ...slow, state: "launching" })
    const seen: Array<number> = []
    const states: Array<string> = []
    const { rows, events, lines, cycles } = yield* watched(engine, {
      states,
      intervalMs: 90_000,
      between: (cycle, soFar) =>
        Effect.sync(() => {
          seen.push(soFar.length)
          if (cycle === 1) cloud.finish(first.id, { report: "# Report" })
          if (cycle === 2) cloud.finish(empty.id)
          if (cycle === 3) cloud.finish(slow.id, { report: "# Report" })
        })
    })
    expect(events).toEqual(["slow Started", "first Ended", "first Collected", "empty Ended", "empty Collected", "slow Ended", "slow Collected"])
    expect(states).toEqual(["Started of a run that is running", ...Array.from({ length: 3 }, () => ["Ended of a run that is finished", "Collected of a run that is finished"]).flat()])
    expect(seen).toEqual([1, 3, 5])
    expect(cycles).toBe(3)
    expect(rows).toMatchObject([
      { _tag: "Watched", id: first.id, gaveUp: false, run: { status: "succeeded", collection: { report: join(home, "runs", first.id, "artifacts/raw/report.md") } } },
      { _tag: "Watched", id: empty.id, gaveUp: false, run: { status: "failed", collection: { state: "collected", path: join(home, "runs", empty.id, "artifacts"), report: null } } },
      { _tag: "Watched", id: slow.id, gaveUp: false, run: { status: "succeeded" } }
    ])
    expect(runsOf(rows).map(settled)).toEqual([true, true, true])
    expect(cloud.observations).toBe(9)
    expect([cloud.launches, cloud.cancelled.length, cloud.downloads]).toEqual([3, 0, 3])
    expect(lines).toEqual([progress("3. Not settled: 3.", 90)])
  }))

timed("a watch ends on a prepared run that is older than two hours: the run ends as an error, with nothing to collect and without the executor", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "never-started" })
    const fiveHoursAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 5 }))
    yield* registry.write({ ...run, state: "prepared", started_at: null, created_at: fiveHoursAgo, executor: { ...run.executor, runtime_id: null } })
    cloud.observations = 0
    const { rows, events, lines, cycles } = yield* watched(engine)
    expect(events).toEqual(["never-started Ended", "never-started Collected"])
    expect(rows).toMatchObject([{ _tag: "Watched", id: run.id, gaveUp: false, run: { state: "finished", status: "failed", end: "error", collection: { state: "collected", path: null, report: null } } }])
    expect(runsOf(rows).map((record) => record.error)).toEqual(["The launch command ended before the run reached the executor."])
    expect(runsOf(rows).map(settled)).toEqual([true])
    expect([cycles, lines, cloud.observations, cloud.downloads]).toEqual([0, [], 0, 0])
  }))

timed("a watch continues after failed status checks and reports each row of failures of a run once", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, reconciler, statusCalls } = yield* local
    const flaky = yield* launch({ repository: "example", label: "flaky" })
    const busy = yield* launch({ repository: "example", label: "busy" })
    const calls = new Map<string, number>()
    statusCalls.answer = (id) =>
      Effect.suspend(() => {
        const call = (calls.get(id) ?? 0) + 1
        calls.set(id, call)
        if (id === flaky.id && [1, 2, 4].includes(call)) return Effect.die(new Error("14 UNAVAILABLE: connection lost"))
        if (id === busy.id && call === 1) return Effect.fail(new RunBusy({ id, lock: "operation" }))
        return reconciler.status(id)
      })
    const { rows, events, lines, cycles } = yield* watched(engine, {
      between: (cycle) =>
        Effect.sync(() => {
          if (cycle !== 4) return
          cloud.finish(flaky.id, { report: "# Report" })
          cloud.finish(busy.id, { report: "# Report" })
        })
    })
    expect(cycles).toBe(4)
    expect([...calls]).toEqual([[flaky.id, 5], [busy.id, 5]])
    expect(events).toEqual(["flaky Ended", "flaky Collected", "busy Ended", "busy Collected"])
    expect(rows).toMatchObject([{ _tag: "Watched", gaveUp: false }, { _tag: "Watched", gaveUp: false }])
    expect(runsOf(rows).map(settled)).toEqual([true, true])
    const failed = `Run ${flaky.id}: the status check failed (14 UNAVAILABLE: connection lost). The watch tries again at each cycle.`
    expect(lines).toEqual([
      failed,
      `Run ${busy.id}: another command is working on this run. The watch tries again at each cycle.`,
      progress("2. Not settled: 2. Failing status checks: 2."),
      failed
    ])
  }))

timed("a watch tries a failed collection and a failed publication again in later cycles, and tells each failed attempt with its number", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "retry", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Simulated transport failure"
    publications.failure = unpublished
    const { rows, events, cycles } = yield* watched(engine, {
      between: (cycle) =>
        Effect.sync(() => {
          if (cycle === 2) cloud.downloadFailure = undefined
          if (cycle === 4) publications.failure = undefined
        })
    })
    expect(events).toEqual([
      "retry Ended",
      "retry CollectionFailed 1",
      "retry CollectionFailed 2",
      "retry Collected",
      "retry PublicationFailed 1",
      "retry PublicationFailed 2",
      "retry Published"
    ])
    expect(cycles).toBe(4)
    expect([cloud.downloads, publications.attempts]).toEqual([3, 3])
    expect(rows).toMatchObject([{ id: run.id, gaveUp: false, run: { status: "succeeded", collection: { state: "collected" }, publication: { state: "published" } } }])
    expect(runsOf(rows).map(settled)).toEqual([true])
  }))

timed("a watch tells the end, the collection and the publication of a run that one status call settles, in that order", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* publishing
    const run = yield* launch({ repository: "example", label: "at-once", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const { rows, events } = yield* watched(engine)
    expect(events).toEqual(["at-once Ended", "at-once Collected", "at-once Published"])
    expect(runsOf(rows).map(settled)).toEqual([true])
  }))

const withBrokenRun = Effect.gen(function*() {
  const fixture = yield* local
  const broken = yield* fixture.launch({ repository: "example", label: "broken" })
  const downloads = { failed: 0 }
  fixture.cloud.finish(broken.id, { report: "# Report" })
  fixture.cloud.onDownload = (record) =>
    Effect.suspend(() => {
      if (record.id !== broken.id) return Effect.void
      downloads.failed++
      return Effect.fail(unanswered("Store is gone"))
    })
  return { ...fixture, broken, downloads }
})

timed("a watch gives up a run after five failed collections in a row, and continues with the other runs", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, broken, downloads } = yield* withBrokenRun
    const other = yield* launch({ repository: "example", label: "other" })
    const { rows, events, cycles } = yield* watched(engine, { between: (cycle) => Effect.sync(() => cycle === 7 ? cloud.finish(other.id, { report: "# Report" }) : undefined) })
    expect(events).toEqual([
      "broken Ended",
      ...[1, 2, 3, 4, 5].map((attempt) => `broken CollectionFailed ${attempt}`),
      "broken GaveUpAfterFailedAttempts 5",
      "other Ended",
      "other Collected"
    ])
    expect([downloads.failed, cycles]).toEqual([5, 7])
    expect(rows).toMatchObject([
      { id: broken.id, gaveUp: true, run: { state: "finished", collection: { state: "failed", error: "Store is gone" } } },
      { id: other.id, gaveUp: false, run: { collection: { state: "collected" } } }
    ])
  }))

timed("a new watch of a run whose collection failed before starts the count of attempts again, up to the limit of its caller", () =>
  Effect.gen(function*() {
    const { engine, broken, downloads } = yield* withBrokenRun
    yield* engine.status(broken.id)
    const short = yield* watched(engine, { selection: { _tag: "Ids", ids: [broken.id] }, limits: { ...RETRY_AT_EACH_CYCLE, maxFailedAttemptsInARow: 2 } })
    expect(short.events).toEqual(["broken CollectionFailed 1", "broken CollectionFailed 2", "broken GaveUpAfterFailedAttempts 2"])
    expect([downloads.failed, short.cycles]).toEqual([3, 1])
    expect(short.rows).toMatchObject([{ id: broken.id, gaveUp: true }])
  }))

timed("a run that was active again between two failed collections starts the count of attempts of a watch again", () =>
  Effect.gen(function*() {
    const { engine, reconciler, statusCalls, broken } = yield* withBrokenRun
    yield* engine.status(broken.id)
    const calls = { made: 0 }
    statusCalls.answer = (id) =>
      Effect.suspend(() => {
        calls.made++
        return calls.made === 2 ? Effect.map(reconciler.status(id), (record): RunRecord => ({ ...record, state: "running" })) : reconciler.status(id)
      })
    const again = yield* watched(engine, { selection: { _tag: "Ids", ids: [broken.id] }, limits: { ...RETRY_AT_EACH_CYCLE, maxFailedAttemptsInARow: 2 } })
    expect(again.events).toEqual([
      "broken CollectionFailed 1",
      "broken Started",
      "broken Ended",
      "broken CollectionFailed 1",
      "broken CollectionFailed 2",
      "broken GaveUpAfterFailedAttempts 2"
    ])
  }))

const withSettledAndOpenRuns = Effect.gen(function*() {
  const fixture = yield* local
  const done = yield* fixture.launch({ repository: "example", label: "nightly" })
  fixture.cloud.finish(done.id, { report: "# Report" })
  yield* fixture.engine.status(done.id)
  const active = yield* fixture.launch({ repository: "example", label: "nightly" })
  const other = yield* fixture.launch({ repository: "example", label: "other" })
  return { ...fixture, done, active, other, observedBefore: fixture.cloud.observations }
})

timed("a watch with once does one cycle over the runs that are not settled, pauses for nothing and writes no line", () =>
  Effect.gen(function*() {
    const { cloud, engine, active, other, observedBefore } = yield* withSettledAndOpenRuns
    const once = yield* watched(engine, { once: true })
    expect(once.rows).toMatchObject([{ id: active.id, run: { state: "running" } }, { id: other.id, run: { state: "running" } }])
    expect([once.rows.length, once.cycles, cloud.observations - observedBefore, once.events, once.lines]).toEqual([2, 0, 2, [], []])
  }))

timed("a watch by ID keeps the order of the IDs, names an ID that the workspace does not have in its rows and in one line, and asks nothing about a run that is settled", () =>
  Effect.gen(function*() {
    const { cloud, engine, done, other, observedBefore } = yield* withSettledAndOpenRuns
    cloud.finish(other.id, { report: "# Report" })
    const unknown = "20200101-000000-00000000"
    const byId = yield* watched(engine, { selection: { _tag: "Ids", ids: [unknown, other.id, done.id] } })
    expect(byId.rows).toMatchObject([
      { _tag: "Unusable", id: unknown },
      { _tag: "Watched", id: other.id, gaveUp: false, run: { collection: { state: "collected" } } },
      { _tag: "Watched", id: done.id, gaveUp: false, run: { collection: { state: "collected" } } }
    ])
    expect(byId.events).toEqual(["other Ended", "other Collected"])
    expect(byId.lines).toEqual([`Run ${unknown}: this workspace has no such run.`])
    expect([byId.cycles, cloud.observations - observedBefore]).toEqual([0, 1])
  }))

timed("a watch by label takes each run of the label, also a settled one, and asks nothing about a run of another label", () =>
  Effect.gen(function*() {
    const { cloud, engine, done, active, other, observedBefore } = yield* withSettledAndOpenRuns
    const labelled = yield* watched(engine, {
      selection: { _tag: "Label", label: "nightly" },
      between: (cycle) => Effect.sync(() => cycle === 2 ? cloud.finish(active.id, { report: "# Report" }) : undefined)
    })
    expect(idsOf(labelled.rows)).toEqual([done.id, active.id])
    expect(labelled.events).toEqual(["nightly Ended", "nightly Collected"])
    expect([labelled.cycles, cloud.observations - observedBefore]).toEqual([2, 3])
    expect((yield* engine.list).find((run) => run.id === other.id)).toMatchObject({ state: "running", last_observed_at: null })
  }))

timed("a watch with nothing to watch ends at once: for a label that no run has, and when each run is settled", () =>
  Effect.gen(function*() {
    const { cloud, engine, active, other } = yield* withSettledAndOpenRuns
    expect(yield* watched(engine, { selection: { _tag: "Label", label: "none" } })).toEqual({ rows: [], events: [], lines: [], cycles: 0 })
    cloud.finish(active.id)
    cloud.finish(other.id)
    yield* engine.status(active.id)
    yield* engine.status(other.id)
    const observed = cloud.observations
    expect(yield* watched(engine)).toEqual({ rows: [], events: [], lines: [], cycles: 0 })
    expect(cloud.observations).toBe(observed)
  }))

timed("a watch picks up a run that is launched while it runs", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const early = yield* launch({ repository: "example", label: "early" })
    const late: Array<RunRecord> = []
    const { rows, events, cycles } = yield* watched(engine, {
      between: (cycle) =>
        Effect.gen(function*() {
          if (cycle === 1) {
            late.push(yield* Effect.orDie(launch({ repository: "example", label: "late" })))
            cloud.finish(early.id, { report: "# Report" })
          }
          if (cycle === 3) for (const run of late) cloud.finish(run.id, { report: "# Report" })
        })
    })
    expect(events).toEqual(["early Ended", "early Collected", "late Started", "late Ended", "late Collected"])
    expect(cycles).toBe(3)
    expect(idsOf(rows)).toEqual([early.id, ...late.map((run) => run.id)])
    expect(runsOf(rows).map(settled)).toEqual([true, true])
  }))

timed("a watch that was given IDs does not pick up a run that is launched while it runs", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const fixed = yield* launch({ repository: "example", label: "fixed" })
    const extra: Array<RunRecord> = []
    const named = yield* watched(engine, {
      selection: { _tag: "Ids", ids: [fixed.id] },
      between: () =>
        Effect.gen(function*() {
          extra.push(yield* Effect.orDie(launch({ repository: "example", label: "extra" })))
          cloud.finish(fixed.id, { report: "# Report" })
        })
    })
    expect(idsOf(named.rows)).toEqual([fixed.id])
    expect(named.events).toEqual(["fixed Ended", "fixed Collected"])
    expect((yield* engine.list).filter((run) => run.label === "extra").map((run) => run.last_observed_at)).toEqual([null])
  }))

timed("a stop request during the refresh of a run ends the watch after that run: its collection is finished, and the next run is not asked about", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const first = yield* launch({ repository: "example", label: "first" })
    const second = yield* launch({ repository: "example", label: "second" })
    cloud.finish(first.id, { report: "# Report" })
    cloud.finish(second.id, { report: "# Report" })
    const stop = yield* Deferred.make<StopSignal>()
    cloud.onDownload = () => Effect.asVoid(Deferred.succeed(stop, "SIGINT"))
    const stopped = yield* watched(engine, { stop })
    expect(stopped.events).toEqual(["first Ended", "first Collected"])
    expect(stopped.rows).toMatchObject([
      { id: first.id, run: { state: "finished", collection: { state: "collected" } } },
      { id: second.id, run: { state: "running", collection: { state: "pending" } } }
    ])
    expect(yield* fs.readFileString(join(home, "runs", first.id, "artifacts/raw/report.md"))).toBe("# Report")
    expect([cloud.observations, cloud.downloads, stopped.cycles]).toEqual([1, 1, 0])
  }))

timed("a stop request during the pause of a watch ends the watch without another cycle", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const second = yield* launch({ repository: "example", label: "second" })
    const third = yield* launch({ repository: "example", label: "third" })
    cloud.finish(second.id, { report: "# Report" })
    const stop = yield* Deferred.make<StopSignal>()
    const paused = yield* watched(engine, { stop, between: () => Deferred.succeed(stop, "SIGINT") })
    expect(paused.events).toEqual(["second Ended", "second Collected"])
    expect(paused.rows).toMatchObject([{ id: second.id, run: { state: "finished" } }, { id: third.id, run: { state: "running" } }])
    expect([cloud.observations, paused.cycles]).toEqual([2, 1])
  }))

timed("a stop request that came before the watch starts no status call, and the watch returns its rows", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "early-stop" })
    const stop = yield* Deferred.make<StopSignal>()
    yield* Deferred.succeed(stop, "SIGINT")
    const stopped = yield* watched(engine, { stop })
    expect(stopped.rows).toMatchObject([{ _tag: "Watched", id: run.id, gaveUp: false, run: { state: "running" } }])
    expect([cloud.observations, stopped.cycles, stopped.events, stopped.lines]).toEqual([0, 0, [], []])
  }))

timed("a watch writes its progress line at most once in ten minutes", () =>
  Effect.gen(function*() {
    const { engine, launch } = yield* local
    yield* launch({ repository: "example", label: "long" })
    const stop = yield* Deferred.make<StopSignal>()
    const { lines, cycles } = yield* watched(engine, {
      stop,
      between: (cycle) => Effect.andThen(timePasses(4 * MINUTE), cycle === 7 ? Deferred.succeed(stop, "SIGINT") : Effect.void)
    })
    expect(cycles).toBe(7)
    expect(lines).toEqual([progress("1. Not settled: 1."), progress("1. Not settled: 1."), progress("1. Not settled: 1.")])
  }))

const registryClosedFor = Effect.fn("registryClosedFor")(function*(home: string) {
  const fs = yield* FileSystem.FileSystem
  const runs = join(home, "runs")
  yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(runs, 0o700)))
  return { close: Effect.orDie(fs.chmod(runs, 0o000)), open: Effect.orDie(fs.chmod(runs, 0o700)) }
})

unlessRoot(timed)("a run list that cannot be read in a later cycle of a watch is told once, and the watch continues with the runs that it has", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "listed" })
    const registry = yield* registryClosedFor(home)
    const { rows, events, lines } = yield* watched(engine, {
      between: (cycle) => cycle === 1 ? registry.close : Effect.andThen(registry.open, Effect.sync(() => cloud.finish(run.id, { report: "# Report" })))
    })
    expect(events).toEqual(["listed Ended", "listed Collected"])
    expect(runsOf(rows).map(settled)).toEqual([true])
    expect(lines.map(withoutDetail)).toEqual([
      progress("1. Not settled: 1."),
      "The run list could not be read (...). The watch continues with the runs that it has.",
      `Run ${run.id}: the status check failed (...). The watch tries again at each cycle.`
    ])
  }))

unlessRoot(timed)("a watch fails at once when the run list cannot be read at its start", () =>
  Effect.gen(function*() {
    const { home, engine, launch } = yield* local
    yield* launch({ repository: "example", label: "listed" })
    const registry = yield* registryClosedFor(home)
    yield* registry.close
    expect((yield* Effect.flip(engine.watch({ intervalMs: MINUTE }))).message).toContain("EACCES")
  }))

const DAMAGED = "20200101-000000-0badbad0"

const cannotBeRead = (id: string): string => `Run ${id}: the record cannot be read (...). The watch does not work on this run.`

const recordFileOf = (home: string, id: string): string => join(home, "runs", id, "run.json")

timed("a record that is damaged or removed while a watch runs ends the work on that run only: one line for each, and the other runs are collected", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const good = yield* launch({ repository: "example", label: "good" })
    const cut = yield* launch({ repository: "example", label: "cut" })
    const gone = yield* launch({ repository: "example", label: "gone" })
    yield* fs.makeDirectory(join(home, "runs", DAMAGED))
    yield* fs.writeFileString(recordFileOf(home, DAMAGED), '{"schema":')
    const late: Array<RunRecord> = []
    const { rows, events, lines, cycles } = yield* watched(engine, {
      between: (cycle) =>
        Effect.orDie(Effect.gen(function*() {
          if (cycle === 1) {
            yield* fs.writeFileString(recordFileOf(home, cut.id), '{"schema":')
            yield* fs.remove(join(home, "runs", gone.id), { recursive: true })
            late.push(yield* launch({ repository: "example", label: "late" }))
          }
          if (cycle === 2) for (const run of [good, ...late]) cloud.finish(run.id, { report: "# Report" })
        }))
    })
    expect(events).toEqual(["late Started", "good Ended", "good Collected", "late Ended", "late Collected"])
    expect(cycles).toBe(2)
    expect(rows).toMatchObject([
      { _tag: "Watched", id: good.id },
      { _tag: "Unusable", id: cut.id },
      { _tag: "Unusable", id: gone.id },
      { _tag: "Watched", id: late[0]?.id }
    ])
    expect(runsOf(rows).map(settled)).toEqual([true, true])
    expect(lines.filter((line) => !line.startsWith("Runs watched")).map(withoutDetail)).toEqual([
      cannotBeRead(DAMAGED),
      cannotBeRead(cut.id),
      `Run ${gone.id}: the record was removed. The watch stops work on this run.`
    ])
    expect(yield* fs.readDirectory(join(home, "runs"))).not.toContain(gone.id)
  }))

timed("a watch tells the records that cannot be read in the order of their IDs, not in the order in which the file system lists the runs", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine } = yield* local
    const damaged = ["f3", "a1", "e9", "c5", "c2", "d7", "b4", "d8", "e0"].map((end, index) => `2020010${index + 1}-000000-000000${end}`)
    for (const id of [...damaged].sort((a, b) => a.slice(-2) < b.slice(-2) ? -1 : 1)) {
      yield* fs.makeDirectory(join(home, "runs", id))
      yield* fs.writeFileString(recordFileOf(home, id), '{"schema":')
    }
    const { lines } = yield* watched(engine, { once: true })
    expect(lines.filter((line) => line.startsWith("Run ")).map(withoutDetail)).toEqual(damaged.map(cannotBeRead))
  }))

const withDamagedAndRemovedRecords = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const fixture = yield* local
  const good = yield* fixture.launch({ repository: "example", label: "good" })
  const cut = yield* fixture.launch({ repository: "example", label: "cut" })
  const gone = yield* fixture.launch({ repository: "example", label: "gone" })
  fixture.cloud.finish(good.id, { report: "# Report" })
  yield* fixture.engine.status(good.id)
  yield* fs.makeDirectory(join(fixture.home, "runs", DAMAGED))
  yield* fs.writeFileString(recordFileOf(fixture.home, DAMAGED), '{"schema":')
  yield* fs.writeFileString(recordFileOf(fixture.home, cut.id), '{"schema":')
  yield* fs.remove(join(fixture.home, "runs", gone.id), { recursive: true })
  return { ...fixture, good, cut, gone }
})

timed("a watch by ID gives a row without a run for a record that is damaged and for one that is gone, with one line for each, and works on the others", () =>
  Effect.gen(function*() {
    const { engine, good, cut, gone } = yield* withDamagedAndRemovedRecords
    const byId = yield* watched(engine, { selection: { _tag: "Ids", ids: [DAMAGED, good.id, cut.id, gone.id] } })
    expect(byId.rows).toMatchObject([
      { _tag: "Unusable", id: DAMAGED },
      { _tag: "Watched", id: good.id, run: { collection: { state: "collected" } } },
      { _tag: "Unusable", id: cut.id },
      { _tag: "Unusable", id: gone.id }
    ])
    expect(byId.lines.map(withoutDetail)).toEqual([cannotBeRead(DAMAGED), cannotBeRead(cut.id), `Run ${gone.id}: this workspace has no such run.`])
  }))

timed("a watch by label leaves out a record that is damaged", () =>
  Effect.gen(function*() {
    const { engine, good } = yield* withDamagedAndRemovedRecords
    expect(idsOf((yield* watched(engine, { selection: { _tag: "Label", label: "good" } })).rows)).toEqual([good.id])
  }))

timed("a watch refuses an ID that has not the form of a run ID", () =>
  Effect.gen(function*() {
    const { engine } = yield* local
    expect((yield* Effect.flip(engine.watch({ selection: { _tag: "Ids", ids: ["not-an-id"] }, intervalMs: MINUTE }))).message).toBe("Invalid run id")
  }))

timed("a watch moves the attempts of a failed collection apart: 2, 4, 8 and 16 minutes", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "outage" })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Simulated transport failure"
    const tried: Array<number> = []
    const { rows, events, cycles } = yield* watched(engine, {
      limits: {},
      between: (cycle) =>
        Effect.suspend(() => {
          if (cloud.downloads > tried.length) tried.push(cycle)
          return timePasses(2 * MINUTE)
        })
    })
    expect(tried).toEqual([1, 2, 4, 8])
    expect([cloud.downloads, cycles]).toEqual([5, 15])
    expect(rows).toMatchObject([{ id: run.id, gaveUp: true }])
    expect(events).toEqual(["outage Ended", ...[1, 2, 3, 4, 5].map((attempt) => `outage CollectionFailed ${attempt}`), "outage GaveUpAfterFailedAttempts 5"])
  }))

timed("a watch tries a failed collection again in the cycle 2 minutes after the failure, and not in a cycle one millisecond before", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "outage" })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Simulated transport failure"
    const failedAt = DateTime.formatIso(yield* DateTime.now)
    const downloadsAfterCycle: Array<number> = []
    const { events } = yield* watched(engine, {
      limits: { maxFailedAttemptsInARow: 2 },
      between: (cycle) =>
        Effect.suspend(() => {
          downloadsAfterCycle.push(cloud.downloads)
          return timeIs(failedAt, cycle === 1 ? 2 * MINUTE - 1 : 2 * MINUTE)
        })
    })
    expect([downloadsAfterCycle, cloud.downloads]).toEqual([[1, 1], 2])
    expect(events).toEqual(["outage Ended", "outage CollectionFailed 1", "outage CollectionFailed 2", "outage GaveUpAfterFailedAttempts 2"])
  }))

timed("a watch does not tell the start of a run again when the run was recorded as lost, could not be collected, and runs again", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "back" })
    cloud.observation = { _tag: "Unknown" }
    cloud.downloadFailure = "Docker volume was not found"
    const { events } = yield* watched(engine, {
      between: (cycle) =>
        Effect.suspend(() => {
          if (cycle === 1) return timePasses(31 * MINUTE)
          cloud.observation = undefined
          cloud.downloadFailure = undefined
          if (cycle === 3) cloud.finish(run.id, { report: "# Report" })
          return Effect.void
        })
    })
    expect(events).toEqual(["back Ended", "back CollectionFailed 1", "back Ended", "back Collected"])
  }))

timed("a watch gives a run up only when each status check for it failed for two hours", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, reconciler, statusCalls } = yield* local
    const flaky = yield* launch({ repository: "example", label: "flaky" })
    const stuck = yield* launch({ repository: "example", label: "stuck" })
    const platform = { outage: true }
    statusCalls.answer = (id) => Effect.suspend(() => id === stuck.id || platform.outage ? Effect.die(new Error("credentials are absent")) : reconciler.status(id))
    const { rows, events, lines, cycles } = yield* watched(engine, {
      between: (cycle) =>
        Effect.andThen(
          timePasses(10 * MINUTE),
          Effect.sync(() => {
            if (cycle === 12) platform.outage = false
            if (cycle === 13) cloud.finish(flaky.id, { report: "# Report" })
          })
        )
    })
    expect(events).toEqual(["stuck GaveUpAfterFailedStatusChecks", "flaky Ended", "flaky Collected"])
    expect(cycles).toBe(13)
    expect(rows).toMatchObject([{ id: flaky.id, gaveUp: false, run: { state: "finished" } }, { id: stuck.id, gaveUp: true, run: { state: "running" } }])
    expect(lines.filter((line) => line.includes("status check failed"))).toEqual(
      [flaky.id, stuck.id].map((id) => `Run ${id}: the status check failed (credentials are absent). The watch tries again at each cycle.`)
    )
  }))

timed("a watch refreshes a run again when a slow launch revived it after a lost verdict", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const scope = yield* Effect.scope
    const { cloud, engine, launch } = yield* local
    const other = yield* launch({ repository: "example", label: "other" })
    const submission = { inFlight: false }
    const submitted = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const observe = cloud.observe
    const unknown: Observation = { _tag: "Unknown" }
    cloud.observe = (record) => Effect.suspend(() => record.label === "slow" && submission.inFlight ? Effect.succeed(unknown) : observe(record))
    cloud.onLaunch = (record) =>
      Effect.gen(function*() {
        if (record.label !== "slow") return
        submission.inFlight = true
        yield* timePasses(31 * MINUTE)
        yield* Deferred.succeed(submitted, undefined)
        yield* Deferred.await(released)
        submission.inFlight = false
      })
    const launches: Array<Fiber.Fiber<RunRecord>> = []
    const slow: Array<RunRecord> = []
    const { rows, events } = yield* watched(engine, {
      between: (cycle) =>
        Effect.orDie(Effect.gen(function*() {
          if (cycle === 1) {
            launches.push(yield* Effect.forkIn(Effect.orDie(launch({ repository: "example", label: "slow" })), scope))
            yield* Deferred.await(submitted)
          }
          if (cycle === 2) {
            yield* Deferred.succeed(released, undefined)
            slow.push(...(yield* Effect.forEach(launches, Fiber.join, { concurrency: 1 })))
          }
          if (cycle === 3) for (const run of [other, ...slow]) cloud.finish(run.id, { report: "# Report" })
        }))
    })
    expect(events).toEqual(["slow Ended", "slow Collected", "slow Started", "other Ended", "other Collected", "slow Ended", "slow Collected"])
    expect(rows).toMatchObject([
      { id: other.id, run: { end: "completed", status: "succeeded" } },
      { id: slow[0]?.id, run: { end: "completed", status: "succeeded" } }
    ])
    expect(runsOf(rows).map(settled)).toEqual([true, true])
    expect(yield* fs.readFileString(runsOf(rows)[1]?.collection.report ?? "")).toBe("# Report")
  }))

timed("a run that a watch gave up is settled in the result of the watch when another command collected it", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const broken = yield* launch({ repository: "example", label: "broken" })
    const other = yield* launch({ repository: "example", label: "other" })
    cloud.finish(broken.id, { report: "# Report" })
    const store = { repaired: false }
    cloud.onDownload = (record) =>
      Effect.suspend(() => {
        if (record.id === broken.id && !store.repaired) return Effect.fail(unanswered("Store is not ready"))
        if (record.id !== other.id) return Effect.void
        store.repaired = true
        return Effect.orDie(Effect.asVoid(engine.collect({ id: broken.id, downloadAgain: false })))
      })
    const { rows, events } = yield* watched(engine, {
      limits: { ...RETRY_AT_EACH_CYCLE, maxFailedAttemptsInARow: 2 },
      between: (cycle) => Effect.sync(() => cycle === 2 ? cloud.finish(other.id, { report: "# Report" }) : undefined)
    })
    expect(events).toEqual(["broken Ended", "broken CollectionFailed 1", "broken CollectionFailed 2", "broken GaveUpAfterFailedAttempts 2", "other Ended", "other Collected"])
    expect(rows).toMatchObject([{ id: broken.id, gaveUp: false }, { id: other.id, gaveUp: false }])
    expect(runsOf(rows).map((run) => [settled(run), run.collection.report !== null])).toEqual([[true, true], [true, true]])
  }))

timed("a watch writes a line when one status call takes long, and the notice ends with the call", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { engine, launch, reconciler, statusCalls } = yield* local
    const run = yield* launch({ repository: "example", label: "long" })
    const early: Array<string> = []
    statusCalls.answer = (id) =>
      Effect.gen(function*() {
        yield* time.asleep(10 * MINUTE)
        early.push(...(yield* printedBy(time.advance(10 * MINUTE - 1))).lines)
        yield* timePasses(10 * MINUTE)
        yield* time.advance(1)
        return yield* reconciler.status(id)
      })
    const { lines } = yield* watched(engine, { once: true })
    expect(lines).toEqual([`Run ${run.id}: the status call has taken 20 minutes.`])
    const stop = yield* Deferred.make<StopSignal>()
    const asleepInPause: Array<number> = []
    yield* watched(engine, {
      stop,
      between: () =>
        Effect.suspend(() => {
          asleepInPause.push(...parked())
          return Deferred.succeed(stop, "SIGINT")
        })
    })
    expect([early, asleepInPause]).toEqual([[], []])
  }))

const dockerOnly = workspaceWithSource({ tables: DOCKER_TABLE, results: "none" })

const watchPausedUntilStopped = Effect.fn("watchPausedUntilStopped")(function*(pause: { readonly intervalMs: number; readonly waitedMs: number }) {
  const { home } = yield* dockerOnly
  const alive: Observation = { _tag: "Alive", runtimeId: "runtime-1" }
  const observed = { times: 0 }
  const asked = yield* Deferred.make<void>()
  const executor = executorWith({
    launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
    observe: () =>
      Effect.suspend(() => {
        observed.times++
        return Effect.as(Deferred.succeed(asked, undefined), alive)
      })
  })
  const paused = Effect.gen(function*() {
    const engine = yield* Engine
    const run = yield* engine.launch({ repository: "example", label: "watched" })
    const stop = yield* Deferred.make<StopSignal>()
    const watching = yield* Effect.forkChild(engine.watch({ intervalMs: pause.intervalMs, stopAfterCurrentRun: stop }))
    yield* Deferred.await(asked)
    yield* Effect.sleep(pause.waitedMs)
    const stillPaused = watching.pollUnsafe() === undefined
    yield* Deferred.succeed(stop, "SIGTERM")
    return { run, stillPaused, rows: yield* Fiber.join(watching) }
  }).pipe(onExecutor({ home, executor }))
  const { value, err } = yield* processOutput(paused)
  return { ...value, err, observed: observed.times }
})

live("a stop request ends the hour-long pause of a watch, and the watch returns the run that it holds", () =>
  Effect.gen(function*() {
    const { run, stillPaused, rows, observed, err } = yield* watchPausedUntilStopped({ intervalMs: 3_600_000, waitedMs: 50 })
    expect(stillPaused).toBe(true)
    expect(rows).toMatchObject([{ _tag: "Watched", id: run.id, gaveUp: false, run: { state: "running" } }])
    expect([observed, err]).toEqual([1, "Runs watched: 1. Not settled: 1. A cycle starts every 3600 seconds.\n"])
  }))

live("the pause of a watch is real also for an interval that is too long for a timer: the run is asked about once", () =>
  Effect.gen(function*() {
    const { stillPaused, observed } = yield* watchPausedUntilStopped({ intervalMs: 2 ** 31, waitedMs: 300 })
    expect([stillPaused, observed]).toEqual([true, 1])
  }))

const NOON = "2026-11-03T12:00:00Z"

live("a completion record with the three marks only makes each status call throw: a wait reports it with its patience, and a watch writes one line and works on the other run", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    yield* systemTimeFrom(NOON)
    const bare = { id: "", asked: 0 }
    const executor = executorWith({
      launch: ({ record }) => Effect.succeed({ runtimeId: `runtime-of-${record.label}` }),
      observe: (record) =>
        Effect.suspend(() => {
          if (record.id !== bare.id) return Effect.succeed<Observation>({ _tag: "Completed", record: completionRecordOf(record) })
          bare.asked++
          const marks = { schema: record.schema, id: record.id, executor: { name: record.executor.name } }
          return Effect.as(timePasses(4 * MINUTE), { _tag: "Completed", record: acceptedByAnAdapter(marks) })
        }),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    const events: Array<string> = []
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "bare" })
      const other = yield* engine.launch({ repository: "example", label: "other" })
      bare.id = run.id
      const thrown = Result.getOrThrow(Exit.findDefect(yield* Effect.exit(engine.status(run.id))))
      const gaveUp = yield* Effect.flip(withWaitLimits(engine.wait(run.id), { pollIntervalMs: 1 }))
      const asked = bare.asked
      const rows = yield* withWatchLimits(
        engine.watch({ selection: { _tag: "Ids", ids: [run.id, other.id] }, intervalMs: 1, onEvent: told(events) }),
        { statusFailurePatienceMs: 8 * MINUTE }
      )
      return { run, other, thrown, gaveUp, asked, rows }
    }).pipe(onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    const { run, other, thrown, gaveUp, rows } = value
    expect(thrown).toBeInstanceOf(TypeError)
    const sentence = `Run ${run.id}: the status check failed (${thrown instanceof Error ? thrown.message : ""}).`
    expect(gaveUp.message).toBe(sentence)
    expect(value.asked).toBe(1 + 4)
    expect(events).toEqual(["other Ended", "other Collected", "bare GaveUpAfterFailedStatusChecks"])
    expect(rows).toMatchObject([
      { _tag: "Watched", id: run.id, gaveUp: true, run: { state: "running", collection: { state: "pending" } } },
      { _tag: "Watched", id: other.id, gaveUp: false, run: { state: "finished", end: "completed", collection: { state: "collected" } } }
    ])
    expect(err.split("\n")).toEqual([
      `${sentence} Still waiting; this command tries again for up to 10 minutes.`,
      `${sentence} The watch tries again at each cycle.`,
      "Runs watched: 2. Not settled: 1. Failing status checks: 1. A cycle starts every 0 seconds.",
      ""
    ])
  }))

const withoutOmittedPaths = (record: RunRecord): RunRecord => {
  const { omitted: _omitted, ...withoutOmitted } = { ...record, ...END_OF_A_WORKER }
  return acceptedByAnAdapter(withoutOmitted)
}

live("a completion record without the list of omitted paths is a failed collection for a watch, which tries it again, gives the run up and works on the other run", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    const incomplete = { id: "" }
    const executor = executorWith({
      launch: ({ record }) => Effect.succeed({ runtimeId: `runtime-of-${record.label}` }),
      observe: (record) =>
        Effect.sync((): Observation => ({ _tag: "Completed", record: record.id === incomplete.id ? withoutOmittedPaths(record) : completionRecordOf(record) })),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    const events: Array<string> = []
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "incomplete" })
      const other = yield* engine.launch({ repository: "example", label: "other" })
      incomplete.id = run.id
      const rows = yield* withWatchLimits(
        engine.watch({ selection: { _tag: "Ids", ids: [run.id, other.id] }, intervalMs: 1, onEvent: told(events) }),
        { firstRetryDelayMs: 0, maxFailedAttemptsInARow: 3 }
      )
      return { run, other, rows, waited: yield* withWaitLimits(engine.wait(run.id), { pollIntervalMs: 1 }) }
    }).pipe(onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    expect(events).toEqual([
      "incomplete Ended",
      "incomplete CollectionFailed 1",
      "other Ended",
      "other Collected",
      "incomplete CollectionFailed 2",
      "incomplete CollectionFailed 3",
      "incomplete GaveUpAfterFailedAttempts 3"
    ])
    expect(value.rows).toMatchObject([
      { _tag: "Watched", id: value.run.id, gaveUp: true, run: { state: "finished", collection: { state: "failed", error: expect.stringContaining("omitted") } } },
      { _tag: "Watched", id: value.other.id, gaveUp: false, run: { state: "finished", collection: { state: "collected" } } }
    ])
    expect(value.waited).toMatchObject({ state: "finished", collection: { state: "failed" } })
    expect(err).toBe("Runs watched: 2. Not settled: 1. A cycle starts every 0 seconds.\n")
  }))

live("a wait and a watch read their limits and the first retry delay from the context of the command that calls them, and the defaults are the limits of the commands", () =>
  Effect.gen(function*() {
    expect(yield* WaitLimits).toEqual({ pollIntervalMs: 5000, failurePatienceMs: 10 * MINUTE, busyLockPatienceMs: 120 * MINUTE })
    expect(yield* WatchLimits).toEqual({ statusFailurePatienceMs: 120 * MINUTE, maxFailedAttemptsInARow: 5 })
    expect(yield* FirstRetryDelayMs).toBe(2 * MINUTE)
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    const unanswering = { id: "" }
    const executor = executorWith({
      launch: ({ record }) => Effect.succeed({ runtimeId: `runtime-of-${record.label}` }),
      observe: (record) =>
        Effect.suspend(() =>
          record.id === unanswering.id
            ? Effect.fail(unanswered("the platform gave no answer"))
            : Effect.succeed<Observation>({ _tag: "Completed", record: withoutOmittedPaths(record) })
        ),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    const limitsOfTheCaller = Layer.mergeAll(
      Layer.succeed(WaitLimits, { pollIntervalMs: 1, failurePatienceMs: 0, busyLockPatienceMs: 0 }),
      Layer.succeed(WatchLimits, { statusFailurePatienceMs: 0, maxFailedAttemptsInARow: 2 }),
      Layer.succeed(FirstRetryDelayMs, 0)
    )
    const events: Array<string> = []
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const incomplete = yield* engine.launch({ repository: "example", label: "incomplete" })
      const silent = yield* engine.launch({ repository: "example", label: "silent" })
      unanswering.id = silent.id
      const rows = yield* engine.watch({ selection: { _tag: "Ids", ids: [incomplete.id] }, intervalMs: 1, onEvent: told(events) })
      return { incomplete, silent, rows, gaveUp: yield* Effect.flip(engine.wait(silent.id)) }
    }).pipe(Effect.provide(limitsOfTheCaller), onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    expect(events).toEqual(["incomplete Ended", "incomplete CollectionFailed 1", "incomplete CollectionFailed 2", "incomplete GaveUpAfterFailedAttempts 2"])
    expect(value.rows).toMatchObject([{ _tag: "Watched", id: value.incomplete.id, gaveUp: true, run: { collection: { state: "failed" } } }])
    expect(value.gaveUp.message).toBe(`Run ${value.silent.id}: the status check failed (the platform gave no answer).`)
    expect(err).toBe("Runs watched: 1. Not settled: 1. A cycle starts every 0 seconds.\n")
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_ENGINE_WATCH_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-redaction-test"

const inSecretHome = workspaceWithSource({ home: HOST_SECRET, tables: DOCKER_TABLE, results: "none" })

live("a watch redacts a secret of the host in the line of a record that cannot be read, in the line of a failed status check and in the error of the run that it gives up", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const { root, home } = yield* inSecretHome
    const noDirectory = "20200101-000000-0badbad0"
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.fail(unanswered(`the platform refused ${HOST_SECRET}`))
    })
    const errors: Array<string> = []
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "given-up" })
      yield* fs.writeFileString(join(home, "runs", noDirectory), "")
      const rows = yield* withWatchLimits(
        engine.watch({
          intervalMs: 1,
          onEvent: (event) =>
            Effect.sync(() => {
              if (event._tag === "GaveUpAfterFailedStatusChecks") errors.push(event.error)
            })
        }),
        { statusFailurePatienceMs: 0 }
      )
      return { run, rows }
    }).pipe(onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    expect(value.rows).toMatchObject([{ _tag: "Watched", id: value.run.id, gaveUp: true }])
    expect(errors).toEqual(["the platform refused [REDACTED]"])
    expect(err.split("\n")).toEqual([
      `Run ${noDirectory}: the record cannot be read (Run registry path must be a directory, not a symlink: ${root}/[REDACTED]/runs/${noDirectory}). The watch does not work on this run.`,
      `Run ${value.run.id}: the status check failed (the platform refused [REDACTED]). The watch tries again at each cycle.`,
      "Runs watched: 1. Not settled: 1. Failing status checks: 1. A cycle starts every 0 seconds.",
      ""
    ])
  }))

unlessRoot(live)("a watch redacts a secret of the host in the line of a run list that could not be read", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const { root, home } = yield* inSecretHome
    const outputs = yield* outputsOfAWorker
    const closed = join(home, "runs", "20200101-000000-0badbad1")
    yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(closed, 0o700)))
    const observed = { times: 0 }
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () =>
        Effect.suspend(() => {
          observed.times++
          if (observed.times > 1) return Effect.succeed<Observation>({ _tag: "Exited", code: 0 })
          return Effect.as(Effect.orDie(fs.makeDirectory(closed, { mode: 0o000 })), { _tag: "Alive", runtimeId: "runtime-1" })
        }),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      yield* engine.launch({ repository: "example", label: "listed" })
      return yield* engine.watch({ intervalMs: 1 })
    }).pipe(onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    expect(value).toMatchObject([{ _tag: "Watched", gaveUp: false, run: { state: "finished", collection: { state: "collected" } } }])
    expect(err.split("\n")).toEqual([
      "Runs watched: 1. Not settled: 1. A cycle starts every 0 seconds.",
      `The run list could not be read (EACCES: permission denied, lstat '${root}/[REDACTED]/runs/20200101-000000-0badbad1/run.json'). The watch continues with the runs that it has.`,
      ""
    ])
  }))

const DAY = 24 * 60 * MINUTE

const OLD_ON_DOCKER = "20261001-120000-00000001"
const OLD_ON_MODAL = "20261001-120000-00000002"
const ENDED_LATER = "20261001-120000-00000003"

const decided = (home: string, decision: "accepted" | "declined") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.writeFileString(
      join(home, "automatic-cleanup.json"),
      JSON.stringify({ schema: "ultrafuzz.automatic-cleanup.v2", decision, decided_at: "2026-11-01T00:00:00.000Z", timer: null })
    ))

const endedBefore = (ms: number, changes: Partial<RunRecord> & { readonly id: string }): RunRecord =>
  dockerRun({
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    finished_at: new Date(Date.now() - ms).toISOString(),
    collection: { state: "collected", path: "/packages/run", report: "/packages/run/raw/report.md" },
    ...changes
  })

const onModal = (record: RunRecord): RunRecord => ({
  ...record,
  executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: record.id, runtime_id: `sb-${record.id}`, volume_id: `vo-${record.id}` }
})

const storeOf = (record: RunRecord): StoreIdentity => ({ kind: record.executor.name === "modal" ? "modal-volume" : "docker-volume", name: record.executor.volume_name, id: `store-${record.id}`, createdAt: null })

const storesOn = (platform: Cloud, answers: Partial<Pick<Executor, "inspectStore" | "removeStore">> = {}): Array<string> => {
  const asked: Array<string> = []
  platform.inspectStore = (record) =>
    Effect.suspend(() => {
      asked.push(`inspect ${record.id}`)
      return answers.inspectStore?.(record) ?? Effect.succeed(Option.some(storeOf(record)))
    })
  platform.removeStore = (removal) =>
    Effect.suspend(() => {
      asked.push(`remove ${removal.record.id}`)
      const { kind, name, id } = removal.expected
      return answers.removeStore?.(removal) ?? Effect.succeed([{ kind, name, id, outcome: "deleted" }])
    })
  return asked
}

const CREDENTIALS_LINE = "The credentials of the modal executor were not found. Cleanup leaves the runs of that executor as they are."

timed("with automatic cleanup accepted, a watch removes the store of an old ended Docker run and of an old ended Modal run in its first cycle, with one event for each, and leaves a run that is not old enough", () =>
  Effect.gen(function*() {
    const { home, cloud, modal, engine, registry } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "old-docker" }))
    yield* registry.write(onModal(endedBefore(8 * DAY, { id: OLD_ON_MODAL, label: "old-modal" })))
    yield* registry.write(endedBefore(6 * DAY, { id: ENDED_LATER, label: "young" }))
    const asked = { docker: storesOn(cloud), modal: storesOn(modal) }
    const { rows, events, lines, cycles } = yield* watched(engine, { once: true })
    expect(events).toEqual(["old-docker StoreRemoved", "old-modal StoreRemoved"])
    expect(asked).toEqual({ docker: [`inspect ${OLD_ON_DOCKER}`, `remove ${OLD_ON_DOCKER}`], modal: [`inspect ${OLD_ON_MODAL}`, `remove ${OLD_ON_MODAL}`] })
    expect([rows, lines, cycles]).toEqual([[], [], 0])
    const states = yield* Effect.forEach([OLD_ON_DOCKER, OLD_ON_MODAL, ENDED_LATER], (id) => Effect.map(registry.read(id), (run) => run.cleanup?.state), { concurrency: 1 })
    expect(states).toEqual(["deleted", "deleted", undefined])
    const again = yield* watched(engine, { once: true })
    expect([again.events, asked.docker.length, asked.modal.length]).toEqual([[], 2, 2])
  }))

timed("without a decision about automatic cleanup and with a declined one, a watch loads no executor for a removal and removes nothing, on either executor", () =>
  Effect.gen(function*() {
    const { home, cloud, modal, engine, registry, requested } = yield* local
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "old-docker" }))
    yield* registry.write(onModal(endedBefore(8 * DAY, { id: OLD_ON_MODAL, label: "old-modal" })))
    const asked = { docker: storesOn(cloud), modal: storesOn(modal) }
    const undecided = yield* watched(engine, { once: true })
    yield* decided(home, "declined")
    const declined = yield* watched(engine, { once: true })
    expect([undecided.events, undecided.lines, declined.events, declined.lines]).toEqual([[], [], [], []])
    expect([asked, requested]).toEqual([{ docker: [], modal: [] }, []])
    expect([(yield* registry.read(OLD_ON_DOCKER)).cleanup, (yield* registry.read(OLD_ON_MODAL)).cleanup]).toEqual([undefined, undefined])
  }))

timed("a watch reads the decision about automatic cleanup in each cycle, and attempts the store of one run once: a failed removal and a run without credentials are not tried again in a later cycle, and a run that becomes old enough is removed then", () =>
  Effect.gen(function*() {
    const { home, cloud, modal, engine, launch, registry } = yield* local
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "refused" }))
    yield* registry.write(onModal(endedBefore(8 * DAY, { id: OLD_ON_MODAL, label: "without-credentials" })))
    yield* registry.write(endedBefore(7 * DAY - MINUTE / 2, { id: ENDED_LATER, label: "young" }))
    const active = yield* launch({ repository: "example", label: "active" })
    const asked = {
      docker: storesOn(cloud, {
        removeStore: ({ record, expected: { kind, name, id } }) =>
          Effect.succeed([{ kind, name, id, ...(record.id === OLD_ON_DOCKER ? { outcome: "retained", error: "volume is in use" } as const : { outcome: "deleted" } as const) }])
      }),
      modal: storesOn(modal, { inspectStore: () => Effect.fail(new ExecutorFailure({ cause: new CredentialsNotFound({ message: "Modal credentials were not found." }) })) })
    }
    const seen: Array<ReadonlyArray<string>> = []
    const accepted = Effect.orDie(Effect.provideService(decided(home, "accepted"), FileSystem.FileSystem, yield* FileSystem.FileSystem))
    const { rows, events, lines, cycles } = yield* watched(engine, {
      between: (cycle, soFar) =>
        Effect.gen(function*() {
          seen.push([...soFar])
          if (cycle === 1) yield* accepted
          if (cycle === 2) yield* timePasses(MINUTE)
          if (cycle === 4) cloud.finish(active.id, { report: "# Report" })
        })
    })
    expect(seen).toEqual([[], ["refused StoreRemovalFailed"], ["refused StoreRemovalFailed", "young StoreRemoved"], ["refused StoreRemovalFailed", "young StoreRemoved"]])
    expect(events).toEqual(["refused StoreRemovalFailed", "young StoreRemoved", "active Ended", "active Collected"])
    expect(asked).toEqual({
      docker: [`inspect ${OLD_ON_DOCKER}`, `remove ${OLD_ON_DOCKER}`, `inspect ${ENDED_LATER}`, `remove ${ENDED_LATER}`],
      modal: [`inspect ${OLD_ON_MODAL}`]
    })
    expect(lines).toEqual([progress("1. Not settled: 1."), CREDENTIALS_LINE])
    expect([cycles, idsOf(rows), runsOf(rows).map(settled)]).toEqual([4, [active.id], [true]])
    expect([(yield* registry.read(OLD_ON_DOCKER)).cleanup, (yield* registry.read(OLD_ON_MODAL)).cleanup]).toMatchObject([{ state: "failed", error: "volume is in use" }, undefined])
  }))

const NOT_COLLECTED = { state: "pending", path: null, report: null } as const

const NOTHING_LEFT = /^The store of this run was removed by cleanup at \S+\. Nothing can be collected\.$/

timed("a watch that removes the store of a watched run before its collection makes the status call of that run in the same cycle, also in the pause before the next attempt: the row is settled with a failed collection, the executor is asked for nothing more, and the watch ends", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "lost", collection: NOT_COLLECTED }))
    cloud.downloadFailure = "the volume cannot be read"
    const asked = storesOn(cloud)
    const { rows, events, lines, cycles } = yield* watched(engine, { selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] }, limits: { firstRetryDelayMs: 2 * MINUTE } })
    expect(events).toEqual(["lost CollectionFailed 1", "lost StoreRemoved"])
    expect([cycles, lines, cloud.downloads, cloud.observations, asked]).toEqual([0, [], 1, 0, [`inspect ${OLD_ON_DOCKER}`, `remove ${OLD_ON_DOCKER}`]])
    expect(rows).toMatchObject([{ _tag: "Watched", id: OLD_ON_DOCKER, gaveUp: false, run: { state: "finished", collection: { state: "failed", path: null, report: null }, cleanup: { state: "deleted" } } }])
    expect(runsOf(rows).map(settled)).toEqual([true])
    expect(runsOf(rows).map((run) => run.collection.error)).toEqual([expect.stringMatching(NOTHING_LEFT)])
    expect(runsOf(rows)).toEqual([yield* registry.read(OLD_ON_DOCKER)])
  }))

timed("a stop request that comes during the removal of the store of a watched run does not leave the status call of that run out: the watch ends with the run settled", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "lost", collection: NOT_COLLECTED }))
    cloud.downloadFailure = "the volume cannot be read"
    const stop = yield* Deferred.make<StopSignal>()
    storesOn(cloud, { removeStore: ({ expected: { kind, name, id } }) => Effect.as(Deferred.succeed(stop, "SIGTERM"), [{ kind, name, id, outcome: "deleted" }]) })
    const { rows, events, cycles } = yield* watched(engine, { selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] }, stop, limits: { firstRetryDelayMs: 2 * MINUTE } })
    expect([events, cycles]).toEqual([["lost CollectionFailed 1", "lost StoreRemoved"], 0])
    expect(runsOf(rows).map((run) => [settled(run), run.collection.error])).toEqual([[true, expect.stringMatching(NOTHING_LEFT)]])
  }))

timed("a watch that gave a run up and then removes its store records the failed collection that names the removal, and holds the run as settled and not as given up", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "given-up", collection: NOT_COLLECTED }))
    cloud.downloadFailure = "the volume cannot be read"
    storesOn(cloud)
    const { rows, events, cycles } = yield* watched(engine, { selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] }, limits: { firstRetryDelayMs: 0, maxFailedAttemptsInARow: 1 } })
    expect([events, cycles]).toEqual([["given-up CollectionFailed 1", "given-up GaveUpAfterFailedAttempts 1", "given-up StoreRemoved"], 0])
    expect(rows).toMatchObject([{ _tag: "Watched", gaveUp: false, run: { collection: { state: "failed" }, cleanup: { state: "deleted" } } }])
    expect(runsOf(rows).map((run) => [settled(run), run.collection.error])).toEqual([[true, expect.stringMatching(NOTHING_LEFT)]])
    expect(cloud.downloads).toBe(1)
  }))

timed("a watch that ends in the cycle in which the status call after the removal of a store failed returns the record of the registry for that run: the run is settled, and its store is removed", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry, reconciler, statusCalls } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "lost", collection: NOT_COLLECTED }))
    cloud.downloadFailure = "the volume cannot be read"
    storesOn(cloud)
    const calls = { made: 0 }
    statusCalls.answer = (id) => Effect.suspend(() => ++calls.made === 1 ? reconciler.status(id) : Effect.fail(new RunBusy({ id, lock: "operation" })))
    const { rows, events, lines, cycles } = yield* watched(engine, { selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] }, once: true, limits: { firstRetryDelayMs: 2 * MINUTE } })
    expect([events, cycles, calls.made]).toEqual([["lost CollectionFailed 1", "lost StoreRemoved"], 0, 2])
    expect(lines).toEqual([`Run ${OLD_ON_DOCKER}: another command is working on this run. The watch tries again at each cycle.`])
    expect(rows).toMatchObject([{ _tag: "Watched", gaveUp: false, run: { collection: { state: "failed", error: "the volume cannot be read" }, cleanup: { state: "deleted" } } }])
    expect(runsOf(rows).map(settled)).toEqual([true])
    expect(runsOf(rows)).toEqual([yield* registry.read(OLD_ON_DOCKER)])
  }))

const OPEN_PUBLICATION = { state: "pending", repository: "owner/private-results", branch: `ultrafuzz/${OLD_ON_DOCKER}`, path: `attempts/baseline/runs/${OLD_ON_DOCKER}`, pr_url: null } as const

timed("a watch that removes the store of a watched run that is collected makes no status call for it: the next publication attempt waits for its pause", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry, publications } = yield* publishing
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "collected", publication: OPEN_PUBLICATION }))
    publications.failure = unpublished
    storesOn(cloud)
    const attemptsAfterCycle: Array<number> = []
    const { rows, events, cycles } = yield* watched(engine, {
      selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] },
      limits: { firstRetryDelayMs: 2 * MINUTE },
      between: () =>
        Effect.suspend(() => {
          attemptsAfterCycle.push(publications.attempts)
          publications.failure = undefined
          return timePasses(MINUTE)
        })
    })
    expect(events).toEqual(["collected PublicationFailed 1", "collected StoreRemoved", "collected Published"])
    expect([attemptsAfterCycle, cycles, publications.attempts]).toEqual([[1, 1], 2, 2])
    expect(rows).toMatchObject([{ _tag: "Watched", gaveUp: false, run: { collection: { state: "collected" }, publication: { state: "published" }, cleanup: { state: "deleted" } } }])
  }))

timed("a watch that gave up the publication of a collected run and then removes its store makes no further attempt and still holds the run as given up", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry, publications } = yield* publishing
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "collected", publication: OPEN_PUBLICATION }))
    publications.failure = unpublished
    storesOn(cloud)
    const { rows, events, cycles } = yield* watched(engine, { selection: { _tag: "Ids", ids: [OLD_ON_DOCKER] }, limits: { firstRetryDelayMs: 0, maxFailedAttemptsInARow: 1 } })
    expect([events, cycles]).toEqual([["collected PublicationFailed 1", "collected GaveUpAfterFailedAttempts 1", "collected StoreRemoved"], 0])
    expect(publications.attempts).toBe(1)
    expect(rows).toMatchObject([{ _tag: "Watched", gaveUp: true, run: { collection: { state: "collected" }, publication: { state: "failed" } } }])
    expect(yield* registry.read(OLD_ON_DOCKER)).toMatchObject({ publication: { state: "failed" }, cleanup: { state: "deleted" } })
  }))

unlessRoot(timed)("a cleanup pass that fails as a whole is told once and does not end the watch: the run in work is collected in a later cycle", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    yield* decided(home, "accepted")
    const run = yield* launch({ repository: "example", label: "watched" })
    const asked = storesOn(cloud)
    const runs = join(home, "runs")
    yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(runs, 0o700)))
    yield* fs.chmod(runs, 0o300)
    const { rows, events, lines, cycles } = yield* watched(engine, {
      selection: { _tag: "Ids", ids: [run.id] },
      between: (cycle) => Effect.sync(() => cycle === 2 ? cloud.finish(run.id, { report: "# Report" }) : undefined)
    })
    expect(events).toEqual(["watched Ended", "watched Collected"])
    expect(lines.map(withoutDetail)).toEqual(["The cleanup pass of this watch failed (...). The watch goes on.", progress("1. Not settled: 1.")])
    expect([cycles, runsOf(rows).map(settled), asked]).toEqual([2, [true], []])
  }))

unlessRoot(timed)("a cleanup pass that fails again after a pass that worked is told again", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    yield* decided(home, "accepted")
    const run = yield* launch({ repository: "example", label: "watched" })
    const runs = join(home, "runs")
    const listable = (mode: number) => Effect.orDie(fs.chmod(runs, mode))
    yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(runs, 0o700)))
    yield* listable(0o300)
    const PASS_FAILED = "The cleanup pass of this watch failed (...). The watch goes on."
    const toldAfterCycle: Array<number> = []
    const { events, lines, cycles } = yield* watched(engine, {
      selection: { _tag: "Ids", ids: [run.id] },
      between: (cycle) =>
        Effect.gen(function*() {
          toldAfterCycle.push((yield* TestConsole.errorLines).map((line) => withoutDetail(String(line))).filter((line) => line === PASS_FAILED).length)
          if (cycle === 2) yield* listable(0o700)
          if (cycle === 3) yield* listable(0o300)
          if (cycle === 4) cloud.finish(run.id, { report: "# Report" })
        })
    })
    expect(toldAfterCycle).toEqual([1, 1, 1, 2])
    expect(lines.map(withoutDetail)).toEqual([PASS_FAILED, progress("1. Not settled: 1."), PASS_FAILED])
    expect([events, cycles]).toEqual([["watched Ended", "watched Collected"], 4])
  }))

timed("a stop request that came before the cleanup pass of a cycle leaves the pass out", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, registry } = yield* local
    yield* decided(home, "accepted")
    yield* registry.write(endedBefore(8 * DAY, { id: OLD_ON_DOCKER, label: "old-docker" }))
    const asked = storesOn(cloud)
    const stop = yield* Deferred.make<StopSignal>()
    yield* Deferred.succeed(stop, "SIGTERM")
    const stopped = yield* watched(engine, { stop })
    expect([stopped.events, stopped.lines, asked]).toEqual([[], [], []])
    expect((yield* watched(engine, { once: true })).events).toEqual(["old-docker StoreRemoved"])
  }))
