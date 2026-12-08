import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Result } from "effect"
import { Engine } from "../src/engine"
import type { ExecutorFailure, Observation } from "../src/executor"
import { PublicationFailed, Publisher } from "../src/publish"
import { endedWithNothingOnExecutor, RunReconciler, settled } from "../src/reconciler"
import { RunRegistry } from "../src/store"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import {
  acceptedByAnAdapter,
  type Cloud,
  completionRecordOf,
  configOf,
  DOCKER_TABLE,
  END_OF_A_WORKER,
  engineOnCloud,
  executorWith,
  idOf,
  MINUTE,
  onExecutor,
  outputsOfAWorker,
  printedBy,
  pullRequestOf,
  stillRunningAfterAMoment,
  timeIs,
  timePasses,
  unanswered,
  unpublished,
  workspaceWithSource
} from "./support/cloud"
import * as it from "./support/effect"
import { withWaitLimits } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import { memberAt } from "./support/json"
import { mergedResultsDiffer } from "./support/publication"
import { TestTime } from "./support/time"

const LOST_AFTER_UNKNOWN_MS = 30 * 60_000

const ID = "20261103-120000-aabbccdd"

const STARTED = "2026-11-03T12:00:01.000Z"

const running: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/pareto", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "running",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00.000Z",
  started_at: STARTED,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${ID}`, volume_name: `ultrafuzz-${ID}`, runtime_id: "c-1" },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "pending", repository: "owner/results", branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null }
}

test("a run with nothing on the executor ends with nothing to collect and nothing to publish, and without the marks of a poll", () => {
  const polled: RunRecord = { ...running, state: "launching", end: "lost", unknown_since: STARTED, unrecorded: true, error: "upload failed" }
  const ended = endedWithNothingOnExecutor(polled, { end: "error", at: "2026-11-03T12:05:00.000Z" })
  expect(ended).toEqual({
    ...running,
    state: "finished",
    status: "failed",
    end: "error",
    finished_at: "2026-11-03T12:05:00.000Z",
    collection: { state: "collected", path: null, report: null },
    publication: { ...running.publication, state: "disabled" },
    error: "upload failed"
  })
})

const FINISHED = { state: "finished", collection: { state: "collected", path: "/package", report: null }, publication: { ...running.publication, state: "disabled" } } as const

test("only a finished run that is collected and has no open publication is settled", () => {
  const published = { ...running.publication, state: "published" } as const
  const verdicts = [
    settled({ ...running, ...FINISHED }),
    settled({ ...running, ...FINISHED, publication: published }),
    settled({ ...running, ...FINISHED, publication: { ...running.publication, state: "pending" } }),
    settled({ ...running, ...FINISHED, publication: { ...running.publication, state: "failed" } }),
    settled({ ...running, ...FINISHED, collection: { state: "pending", path: null, report: null } }),
    settled({ ...running, ...FINISHED, collection: { state: "failed", path: null, report: null } }),
    settled({ ...running, ...FINISHED, state: "running" })
  ]
  expect(verdicts).toEqual([true, true, false, false, false, false, false])
})

const timed = it.layer(BunFileSystem.layer)

const live = it.liveLayer(BunFileSystem.layer)

const local = engineOnCloud({ results: "none" })

const publishing = engineOnCloud()

const NOTHING_COLLECTED = { state: "pending", path: null, report: null }

const doubt = (run: { readonly id: string; readonly since: string; readonly minutes: number }): string =>
  `Run ${run.id}: the docker executor does not know this run. Check the credentials and the environment of this command. The run is recorded as lost if the answer stays the same for 30 minutes. The first such answer was at ${run.since}; ${run.minutes} minutes are left.`

timed("a run that ended with a report is collected: the record names the package and the report, and the package does not name the workspace", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "local" })
    cloud.finish(run.id, { report: "# Report\nNo findings." })
    const done = yield* engine.status(run.id)
    const packagePath = join(home, "runs", run.id, "artifacts")
    expect(done.status).toBe("succeeded")
    expect(done.collection).toEqual({ state: "collected", path: packagePath, report: join(packagePath, "raw/report.md") })
    expect(done.publication.state).toBe("disabled")
    expect(yield* fs.readFileString(join(packagePath, "raw/report.md"))).toContain("No findings.")
    expect(yield* fs.readFileString(join(packagePath, "run.yml"))).not.toContain(home)
    expect((yield* engine.list)[0]?.collection.report).toBe(join(packagePath, "raw/report.md"))
  }))

timed("a collected run is downloaded again only by a forced collection, and a run that is not published never reaches the publisher", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* local
    const run = yield* launch({ repository: "example", label: "local" })
    cloud.finish(run.id, { report: "# Report\nNo findings." })
    yield* engine.status(run.id)
    yield* engine.status(run.id)
    yield* engine.collect({ id: run.id, downloadAgain: false })
    expect(cloud.downloads).toBe(1)
    expect((yield* engine.collect({ id: run.id, downloadAgain: true })).collection.state).toBe("collected")
    expect(cloud.downloads).toBe(2)
    expect(publications.attempts).toBe(0)
  }))

timed("a run that ended without a report is collected as failed, with no report path", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "no-report" })
    cloud.finish(run.id)
    const done = yield* engine.status(run.id)
    expect(done.status).toBe("failed")
    expect(done.collection).toEqual({ state: "collected", path: join(home, "runs", run.id, "artifacts"), report: null })
  }))

timed("a publication that fails is recorded with its error beside the collected package, and the next status publishes without a new download", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    expect((yield* engine.status(run.id)).state).toBe("running")
    cloud.finish(run.id, { report: "# Properties\nP-001: balances are conserved." })
    publications.failure = unpublished
    const failed = yield* engine.status(run.id)
    expect(failed.publication.state).toBe("failed")
    expect(failed.publication.error).toBe("Simulated publication failure")
    expect(failed.collection.state).toBe("collected")
    expect(failed.collection.error).toBeUndefined()
    publications.failure = undefined
    const published = yield* engine.status(run.id)
    expect(published.publication.state).toBe("published")
    expect(published.publication.error).toBeUndefined()
    expect(published.status).toBe("succeeded")
    expect([publications.attempts, cloud.downloads]).toEqual([2, 1])
  }))

timed("two status calls of one ended run at the same time collect and publish it once", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const entered = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    cloud.onDownload = () => Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(released))
    const first = yield* Effect.forkChild(engine.status(run.id))
    yield* Deferred.await(entered)
    const second = yield* Effect.forkChild(engine.status(run.id))
    yield* time.asleep(250)
    yield* Deferred.succeed(released, undefined)
    const collected = yield* Fiber.join(first)
    yield* time.advance(250)
    const records = [collected, yield* Fiber.join(second)]
    expect(records.map((record) => [record.publication.state, record.publication.error])).toEqual([["published", undefined], ["published", undefined]])
    expect([publications.attempts, cloud.downloads]).toEqual([1, 1])
  }))

timed("a collection of a published run downloads nothing, and a forced one downloads and publishes again and writes the same run.yml", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    yield* engine.status(run.id)
    const metadata = join(home, "runs", run.id, "artifacts/run.yml")
    const before = yield* fs.readFileString(metadata)
    yield* engine.collect({ id: run.id, downloadAgain: false })
    expect([cloud.downloads, publications.attempts]).toEqual([1, 1])
    yield* engine.collect({ id: run.id, downloadAgain: true })
    expect([cloud.downloads, publications.attempts]).toEqual([2, 2])
    expect(yield* fs.readFileString(metadata)).toBe(before)
  }))

timed("a download that fails is a failed collection with its error: the publication stays pending and the publisher is not asked", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "broken", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Simulated transport failure"
    const failed = yield* engine.status(run.id)
    expect(failed.collection).toEqual({ state: "failed", path: null, report: null, error: "Simulated transport failure" })
    expect(failed.publication.state).toBe("pending")
    expect(failed.publication.error).toBeUndefined()
    expect(publications.attempts).toBe(0)
  }))

timed("a transcript that is not text is a failed collection that names the mandatory artifact, and a later collection of good outputs is published without the error", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "broken", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    cloud.outputs.set(run.id, { "raw/transcript.jsonl": Uint8Array.from([0, 255, 1]) })
    const rejected = yield* engine.status(run.id)
    expect(rejected.collection.state).toBe("failed")
    expect(rejected.collection.error).toContain("mandatory artifact raw/transcript.jsonl")
    expect(publications.attempts).toBe(0)
    cloud.outputs.delete(run.id)
    const done = yield* engine.collect({ id: run.id, downloadAgain: false })
    expect(done.collection.state).toBe("collected")
    expect(done.collection.error).toBeUndefined()
    expect(done.publication.state).toBe("published")
    expect(publications.attempts).toBe(1)
  }))

timed("a forced collection that fails keeps the earlier package and the record, fails the command with the reason, and later commands leave the run as it is", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch, publications, registry } = yield* publishing
    const run = yield* launch({ repository: "example", label: "kept", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const done = yield* engine.status(run.id)
    cloud.downloadFailure = "Store is gone"
    const refused = yield* Effect.flip(engine.collect({ id: run.id, downloadAgain: true }))
    expect(refused.message).toBe(`Run ${run.id}: the forced collection failed (Store is gone). The earlier package is kept, and the record is not changed.`)
    expect(cloud.downloads).toBe(2)
    const stale = yield* registry.read(run.id)
    expect(stale).toEqual(done)
    expect(settled(stale)).toBe(true)
    expect(yield* fs.readFileString(join(done.collection.path ?? "", "raw/report.md"))).toContain("# Report")
    expect(yield* engine.status(run.id)).toEqual(done)
    expect(yield* engine.collect({ id: run.id, downloadAgain: false })).toEqual(done)
    expect(yield* engine.watch({ intervalMs: MINUTE, once: true })).toEqual([])
    expect([cloud.downloads, publications.attempts]).toEqual([2, 1])
  }))

timed("a forced collection of a run that was never collected records the failure and does not fail the command", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "broken" })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Store is gone"
    expect((yield* engine.status(run.id)).collection.state).toBe("failed")
    expect((yield* engine.collect({ id: run.id, downloadAgain: true })).collection).toEqual({ state: "failed", path: null, report: null, error: "Store is gone" })
  }))

timed("a runtime that exits without a completion record ends the run at once as an error with its exit code, and the outputs are collected", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const killed = yield* launch({ repository: "example", label: "killed" })
    cloud.observation = { _tag: "Exited", code: 137, runtimeId: "sb-killed" }
    const now = DateTime.formatIso(yield* DateTime.now)
    const ended = yield* engine.status(killed.id)
    expect(ended).toEqual({
      ...killed,
      state: "finished",
      status: "failed",
      end: "error",
      exit_code: 137,
      finished_at: now,
      last_observed_at: now,
      collection: ended.collection,
      publication: ended.publication,
      error: "Worker exited without a completion record; retained outputs will be collected.",
      unrecorded: true
    })
    expect(ended.collection).toMatchObject({ state: "collected", report: null })
    expect(Object.keys(ended).slice(-2)).toEqual(["error", "unrecorded"])
    expect(cloud.downloads).toBe(1)
  }))

timed("a cancelled run whose runtime exits without a completion record ends as cancelled, with the exit code", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const stopped = yield* launch({ repository: "example", label: "stopped" })
    yield* engine.cancel(stopped.id)
    cloud.observation = { _tag: "Exited", code: 143 }
    expect(yield* engine.status(stopped.id)).toMatchObject({ state: "finished", end: "cancelled", exit_code: 143 })
  }))

timed("a run that has an error from before keeps that error when its runtime exits without a completion record", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "earlier" })
    yield* registry.update(run.id, (draft) => ({ ...draft, error: "an earlier cause" }))
    cloud.observation = { _tag: "Exited", code: 1 }
    expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", end: "error", exit_code: 1, error: "an earlier cause", unrecorded: true })
  }))

timed("a run that ended without a completion record is failed also when its outputs cannot be downloaded", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "no-outputs" })
    cloud.observation = { _tag: "Exited", code: 137 }
    cloud.downloadFailure = "Docker volume was not found"
    const ended = yield* engine.status(run.id)
    expect([ended.state, ended.status, ended.end, ended.collection.state]).toEqual(["finished", "failed", "error", "failed"])
  }))

timed("an exit code ends the doubt about a run: the record of its end does not hold the time of the first unknown answer", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "doubted" })
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    expect((yield* engine.status(run.id)).unknown_since).toBe(since)
    cloud.observation = { _tag: "Exited", code: 137 }
    const ended = yield* engine.status(run.id)
    expect([ended.end, ended.unknown_since]).toEqual(["error", undefined])
  }))

timed("a status call during the launch of a run that the executor does not know leaves the run launching, and nothing is downloaded", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    cloud.observation = { _tag: "Unknown" }
    const during: Array<RunRecord> = []
    cloud.onLaunch = (record) => Effect.orDie(Effect.asVoid(Effect.tap(engine.status(record.id), (seen) => Effect.sync(() => during.push(seen)))))
    const lost = yield* launch({ repository: "example", label: "lost" })
    expect(during).toMatchObject([{ state: "launching", status: "pending", end: null, collection: { state: "pending" } }])
    expect(cloud.downloads).toBe(0)
    expect(lost.state).toBe("running")
  }))

timed("a launching run that the executor does not know is ended as lost only when the hand-over is more than 30 minutes old, and the line names the time of the hand-over", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    cloud.observation = { _tag: "Unknown" }
    const during: Array<{ readonly value: RunRecord; readonly lines: ReadonlyArray<string> }> = []
    const handedOver = { at: "" }
    const launching: Array<RunRecord> = []
    cloud.onLaunch = (record) =>
      Effect.orDie(Effect.gen(function*() {
        handedOver.at = record.started_at ?? ""
        launching.push(record)
        yield* timeIs(handedOver.at, LOST_AFTER_UNKNOWN_MS)
        during.push(yield* printedBy(engine.status(record.id)))
        yield* timeIs(handedOver.at, LOST_AFTER_UNKNOWN_MS + 1)
        during.push(yield* printedBy(engine.status(record.id)))
      }))
    const run = yield* launch({ repository: "example", label: "slow" })
    const [young, old] = during
    expect(young?.value).toMatchObject({ state: "launching", status: "pending", end: null, started_at: handedOver.at })
    const atTheLimit = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(handedOver.at), { milliseconds: LOST_AFTER_UNKNOWN_MS }))
    expect([young?.value]).toEqual(launching.map((record) => ({ ...record, last_observed_at: atTheLimit })))
    expect([young?.value.unknown_since, young?.lines]).toEqual([undefined, []])
    expect(old?.value).toMatchObject({ state: "finished", status: "failed", end: "lost", exit_code: null, unrecorded: true })
    expect(old?.value.unknown_since).toBeUndefined()
    expect(old?.lines).toEqual([`Run ${run.id}: the docker executor has not known this run since ${handedOver.at}. The run is recorded as lost.`])
  }))

timed("a launching run is ended as lost by the time of its hand-over and not by the time of its creation, and by the time of its creation when its record has no hand-over", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "old-record" })
    const later = yield* launch({ repository: "example", label: "handed-over" })
    const handedOver = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(later.created_at), { seconds: 5 }))
    yield* registry.update(run.id, (draft) => ({ ...draft, state: "launching", started_at: null }))
    yield* registry.update(later.id, (draft) => ({ ...draft, state: "launching", started_at: handedOver }))
    cloud.observation = { _tag: "Unknown" }
    yield* timeIs(run.created_at, LOST_AFTER_UNKNOWN_MS)
    expect((yield* printedBy(engine.status(run.id))).lines).toEqual([])
    yield* timeIs(run.created_at, LOST_AFTER_UNKNOWN_MS + 1)
    const lost = yield* printedBy(engine.status(run.id))
    expect(lost.value).toMatchObject({ state: "finished", end: "lost" })
    expect(lost.lines).toEqual([`Run ${run.id}: the docker executor has not known this run since ${run.created_at}. The run is recorded as lost.`])
    yield* timeIs(handedOver, LOST_AFTER_UNKNOWN_MS)
    expect(yield* printedBy(engine.status(later.id))).toMatchObject({ value: { state: "launching" }, lines: [] })
    yield* timeIs(handedOver, LOST_AFTER_UNKNOWN_MS + 1)
    expect((yield* printedBy(engine.status(later.id))).lines).toEqual([`Run ${later.id}: the docker executor has not known this run since ${handedOver}. The run is recorded as lost.`])
  }))

timed("a running run that the executor does not know is in doubt for 30 minutes: it stays running with the time of the first such answer, and one warning", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "lost" })
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    const first = yield* printedBy(engine.status(run.id))
    expect(first.value).toEqual({ ...run, last_observed_at: since, unknown_since: since })
    expect(Object.keys(first.value).at(-1)).toBe("unknown_since")
    expect(first.lines).toEqual([doubt({ id: run.id, since, minutes: 30 })])
    yield* timePasses(MINUTE)
    const second = yield* printedBy(engine.status(run.id))
    expect(second.value).toMatchObject({ state: "running", unknown_since: since })
    expect(second.lines).toEqual([])
    expect(cloud.downloads).toBe(0)
  }))

timed("a doubt ends when the executor knows the run again, and a new doubt is told again and ends the run as lost only after its own 30 minutes", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "lost" })
    cloud.observation = { _tag: "Unknown" }
    yield* engine.status(run.id)
    yield* timePasses(20 * MINUTE)
    cloud.observation = { _tag: "Alive", runtimeId: "sb-back" }
    const back = yield* engine.status(run.id)
    expect([back.unknown_since, back.executor.runtime_id]).toEqual([undefined, "sb-back"])
    cloud.observation = { _tag: "Alive" }
    expect((yield* engine.status(run.id)).executor.runtime_id).toBe("sb-back")
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    const again = yield* printedBy(engine.status(run.id))
    expect(again.value).toMatchObject({ state: "running", unknown_since: since })
    expect(again.lines).toEqual([doubt({ id: run.id, since, minutes: 30 })])
    yield* timeIs(since, LOST_AFTER_UNKNOWN_MS - 1)
    expect((yield* engine.status(run.id)).state).toBe("running")
    yield* timeIs(since, LOST_AFTER_UNKNOWN_MS)
    const lostAt = DateTime.formatIso(yield* DateTime.now)
    const gone = yield* printedBy(engine.status(run.id))
    expect(gone.lines).toEqual([`Run ${run.id}: the docker executor has not known this run since ${since}. The run is recorded as lost.`])
    expect(gone.value).toEqual({
      ...again.value,
      state: "finished",
      status: "failed",
      end: "lost",
      finished_at: lostAt,
      last_observed_at: lostAt,
      collection: gone.value.collection,
      publication: gone.value.publication,
      error: "Worker exited without a completion record; retained outputs will be collected.",
      unrecorded: true
    })
    expect(gone.value.collection.state).toBe("collected")
    expect(Object.keys(gone.value).slice(-3)).toEqual(["unknown_since", "error", "unrecorded"])
    expect(cloud.downloads).toBe(1)
  }))

timed("each engine warns once about an executor that does not know a run, with the minutes that are left, and the engine that sees the 30 minutes pass records the run as lost", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, secondEngine } = yield* local
    const run = yield* launch({ repository: "example", label: "unknown" })
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    const first = yield* printedBy(Effect.all([engine.status(run.id), engine.status(run.id), engine.status(run.id)], { concurrency: 1 }))
    expect(first.lines).toEqual([doubt({ id: run.id, since, minutes: 30 })])
    yield* timeIs(since, 10 * MINUTE)
    const second = yield* secondEngine
    expect((yield* printedBy(Effect.all([second.status(run.id), second.status(run.id)], { concurrency: 1 }))).lines).toEqual([doubt({ id: run.id, since, minutes: 20 })])
    yield* timeIs(since, 29 * MINUTE + 30_000)
    const inTheLastMinute = yield* printedBy((yield* secondEngine).status(run.id))
    expect(inTheLastMinute.lines).toEqual([doubt({ id: run.id, since, minutes: 20 }).replace("20 minutes are left.", "1 minute is left.")])
    yield* timeIs(since, 31 * MINUTE)
    const third = yield* secondEngine
    const lost = yield* printedBy(third.status(run.id))
    expect(lost.value.end).toBe("lost")
    expect(lost.lines).toEqual([`Run ${run.id}: the docker executor has not known this run since ${since}. The run is recorded as lost.`])
  }))

timed("a cancelled run that the executor does not know waits 30 minutes too, and is then recorded as cancelled", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "elsewhere" })
    expect(yield* engine.cancel(run.id)).toMatchObject({ state: "running", end: "cancelled" })
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    const first = yield* printedBy(engine.status(run.id))
    expect(first.value).toMatchObject({ state: "running", end: "cancelled", finished_at: null })
    yield* timeIs(since, LOST_AFTER_UNKNOWN_MS + 1000)
    const ended = yield* printedBy(engine.status(run.id))
    expect(ended.value).toMatchObject({ state: "finished", status: "failed", end: "cancelled" })
    expect([...first.lines, ...ended.lines]).toEqual([
      doubt({ id: run.id, since, minutes: 30 }),
      `Run ${run.id}: the docker executor has not known this run since ${since}. The run is recorded as cancelled.`
    ])
  }))

timed("a collection that was made before the run ended is replaced when the run ends", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "earlier" })
    const artifacts = join(home, "runs", run.id, "artifacts")
    yield* fs.makeDirectory(artifacts, { recursive: true })
    yield* fs.writeFileString(join(artifacts, "run.yml"), "stale: true\n")
    yield* registry.write({ ...run, collection: { state: "collected", path: artifacts, report: null } })
    cloud.reports.set(run.id, "# Report")
    cloud.observation = { _tag: "Exited", code: 1 }
    const done = yield* engine.status(run.id)
    expect(cloud.downloads).toBe(1)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "error", collection: { state: "collected", report: join(artifacts, "raw/report.md") } })
    expect(yield* fs.readFileString(join(artifacts, "run.yml"))).not.toContain("stale")
  }))

timed("a run that ended without a completion record stays settled and is asked about again at each status, without a new download", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const late = yield* launch({ repository: "example", label: "late-record" })
    cloud.observation = { _tag: "Exited", code: 124, runtimeId: `sb-${late.id}` }
    const first = yield* engine.status(late.id)
    expect(first).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: 124, unrecorded: true, collection: { state: "collected", report: null } })
    expect(settled(first)).toBe(true)
    expect(yield* engine.status(late.id)).toEqual(first)
    expect([cloud.observations, cloud.downloads]).toEqual([2, 1])
  }))

timed("a completion record that comes after the run was ended without one corrects the verdict: the run is collected again, and the executor is not asked after that", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch } = yield* local
    const late = yield* launch({ repository: "example", label: "late-record" })
    cloud.observation = { _tag: "Exited", code: 124, runtimeId: `sb-${late.id}` }
    yield* engine.status(late.id)
    cloud.finish(late.id, { report: "# Report\nWritten before the stop." })
    cloud.observation = { _tag: "Completed", record: cloud.records.get(late.id) ?? late }
    const found = yield* printedBy(engine.status(late.id))
    expect(found.lines).toEqual([`Run ${late.id}: the completion record is there now. The run is collected again.`])
    expect(found.value).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, collection: { state: "collected" } })
    expect([found.value.unrecorded, found.value.error, found.value.executor.runtime_id]).toEqual([undefined, undefined, `sb-${late.id}`])
    expect(yield* fs.readFileString(found.value.collection.report ?? "")).toContain("Written before the stop.")
    expect(cloud.downloads).toBe(2)
    yield* engine.status(late.id)
    expect(cloud.observations).toBe(2)
  }))

const lostWithFailedCollection = Effect.fn("lostWithFailedCollection")(function*(label: string) {
  const fixture = yield* local
  const run = yield* fixture.launch({ repository: "example", label })
  fixture.cloud.observation = { _tag: "Unknown" }
  fixture.cloud.downloadFailure = "Docker volume was not found"
  const since = DateTime.formatIso(yield* DateTime.now)
  const told = yield* printedBy(Effect.gen(function*() {
    yield* fixture.engine.status(run.id)
    yield* timeIs(since, LOST_AFTER_UNKNOWN_MS + 1000)
    return yield* fixture.engine.status(run.id)
  }))
  return { ...fixture, run, since, lost: told.value }
})

timed("a run that was recorded as lost and runs again is revived: the record of its end is dropped, and it ends later as any run", () =>
  Effect.gen(function*() {
    const { cloud, engine, run, lost } = yield* lostWithFailedCollection("alive")
    expect(lost).toMatchObject({ state: "finished", end: "lost", unrecorded: true, collection: { state: "failed" } })
    cloud.observation = undefined
    cloud.downloadFailure = undefined
    const revived = yield* printedBy(engine.status(run.id))
    expect(revived.lines).toEqual([`Run ${run.id}: the docker executor knows this run again, and it runs. The record of its end (lost) is dropped.`])
    expect(revived.value).toMatchObject({ state: "running", status: "pending", end: null, exit_code: null, finished_at: null, collection: NOTHING_COLLECTED })
    expect([revived.value.error, revived.value.unrecorded, revived.value.unknown_since]).toEqual([undefined, undefined, undefined])
    cloud.finish(run.id, { report: "# Report" })
    expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "collected" } })
  }))

timed("a run that was recorded as lost and is found ended with an exit code is corrected to an error, once, with the time of the first verdict", () =>
  Effect.gen(function*() {
    const { cloud, engine, run, since, lost } = yield* lostWithFailedCollection("dead")
    expect(lost).toMatchObject({ state: "finished", end: "lost", exit_code: null, unrecorded: true, unknown_since: since, collection: { state: "failed" } })
    cloud.observation = { _tag: "Exited", code: 137, runtimeId: "sb-found" }
    cloud.downloadFailure = undefined
    const corrected = yield* printedBy(engine.status(run.id))
    expect(corrected.lines).toEqual([
      `Run ${run.id}: the docker executor knows this run again. It ended with code 137 and without a completion record. The record of its end (lost) is corrected.`
    ])
    expect(corrected.value).toMatchObject({
      state: "finished",
      status: "failed",
      end: "error",
      exit_code: 137,
      unrecorded: true,
      executor: { runtime_id: "sb-found" },
      collection: { state: "collected", report: null }
    })
    expect(corrected.value.unknown_since).toBeUndefined()
    expect(corrected.value.finished_at).toBe(lost.finished_at)
    expect(cloud.downloads).toBe(2)
    const again = yield* printedBy(engine.status(run.id))
    expect(again.value).toEqual(corrected.value)
    expect(again.lines).toEqual([])
    expect(cloud.downloads).toBe(2)
  }))

timed("a run that was recorded as lost stays lost while the executor still does not know it", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const still = yield* launch({ repository: "example", label: "still" })
    cloud.observation = { _tag: "Unknown" }
    const since = DateTime.formatIso(yield* DateTime.now)
    yield* engine.status(still.id)
    yield* timeIs(since, LOST_AFTER_UNKNOWN_MS + 1000)
    const verdict = yield* engine.status(still.id)
    expect(yield* engine.status(still.id)).toEqual(verdict)
    expect(verdict).toMatchObject({ end: "lost", exit_code: null })
  }))

timed("an executor that cannot be asked again does not fail the status of a run that ended without a completion record: one line, and the run stays as it is", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const gone = yield* launch({ repository: "example", label: "gone" })
    cloud.observation = { _tag: "Exited", code: 137 }
    const ended = yield* engine.status(gone.id)
    cloud.observe = () => Effect.fail(unanswered("The docker command was not found."))
    const same = yield* printedBy(engine.status(gone.id))
    expect(same.lines).toEqual([
      `Run ${gone.id}: the docker executor could not be asked again for the completion record (The docker command was not found.). The run stays as it is.`
    ])
    expect(same.value).toEqual(ended)
  }))

const endedWithoutRecordAndPublished = Effect.fn("endedWithoutRecordAndPublished")(function*(label: string) {
  const fixture = yield* publishing
  const run = yield* fixture.launch({ repository: "example", label, publish: true })
  fixture.cloud.observation = { _tag: "Exited", code: 124, runtimeId: `sb-${run.id}` }
  const first = yield* fixture.engine.status(run.id)
  fixture.cloud.observation = undefined
  return { ...fixture, first, artifacts: join(fixture.home, "runs", run.id, "artifacts") }
})

const mergedLine = (run: { readonly id: string; readonly url: string; readonly artifacts: string }): string =>
  `Run ${run.id}: the pull request of this run was merged (${run.url}), and the new package differs from the merged files. The merged files stay as they are. The new package is on this machine only: ${run.artifacts}`

timed("a late completion record does not open the publication of a run whose pull request was merged: the run stays published, with the reason, and one line names the local package", () =>
  Effect.gen(function*() {
    const { cloud, engine, publications, first, artifacts } = yield* endedWithoutRecordAndPublished("merged")
    const url = pullRequestOf(first.id)
    expect(first).toMatchObject({ unrecorded: true, collection: { state: "collected" }, publication: { state: "published", pr_url: url } })
    expect(settled(first)).toBe(true)
    expect(publications.attempts).toBe(1)
    const merged = mergedResultsDiffer({ id: first.id })
    publications.failure = merged
    cloud.finish(first.id, { report: "# Report\nWritten before the stop." })
    const found = yield* printedBy(engine.status(first.id))
    expect(found.lines).toEqual([`Run ${first.id}: the completion record is there now. The run is collected again.`, mergedLine({ id: first.id, url, artifacts })])
    expect(found.value).toMatchObject({
      status: "succeeded",
      end: "completed",
      collection: { state: "collected", report: join(artifacts, "raw/report.md") },
      publication: { state: "published", pr_url: url, error: merged.message }
    })
    expect(settled(found.value)).toBe(true)
    expect([publications.attempts, cloud.downloads]).toEqual([2, 2])
  }))

timed("a run whose publication was closed as merged is left alone by status, collect and watch, and a forced collection tells the same line again", () =>
  Effect.gen(function*() {
    const { cloud, engine, publications, first } = yield* endedWithoutRecordAndPublished("merged")
    publications.failure = mergedResultsDiffer({ id: first.id })
    cloud.finish(first.id, { report: "# Report\nWritten before the stop." })
    const found = yield* engine.status(first.id)
    const after = yield* printedBy(Effect.all([engine.status(first.id), engine.collect({ id: first.id, downloadAgain: false })], { concurrency: 1 }))
    expect(after.value).toEqual([found, found])
    expect(after.lines).toEqual([])
    expect(yield* engine.watch({ intervalMs: MINUTE })).toEqual([])
    expect(publications.attempts).toBe(2)
    const forced = yield* printedBy(engine.collect({ id: first.id, downloadAgain: true }))
    expect(settled(forced.value)).toBe(true)
    expect(forced.lines).toHaveLength(1)
    expect(forced.lines[0]).toContain("the pull request of this run was merged")
  }))

timed("a failed publication of a run that has a pull request keeps the pull request, and is closed when the pull request is found merged", () =>
  Effect.gen(function*() {
    const { cloud, engine, publications, first } = yield* endedWithoutRecordAndPublished("other")
    publications.failure = unpublished
    cloud.finish(first.id, { report: "# Report" })
    expect((yield* engine.status(first.id)).publication).toMatchObject({ state: "failed", error: "Simulated publication failure", pr_url: pullRequestOf(first.id) })
    publications.failure = mergedResultsDiffer({ id: first.id })
    expect(settled(yield* engine.status(first.id))).toBe(true)
  }))

timed("merged results of a run that has no pull request are a failed publication, and no line is written", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    publications.failure = mergedResultsDiffer({ id: "never" })
    const never = yield* launch({ repository: "example", label: "never", publish: true })
    cloud.finish(never.id, { report: "# Report" })
    const told = yield* printedBy(engine.status(never.id))
    expect(told.value.publication).toMatchObject({ state: "failed", pr_url: null })
    expect(told.lines).toEqual([])
  }))

timed("merged results that name their pull request close the publication of a run that did not have one, with that pull request", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch, publications } = yield* publishing
    const recovered = yield* launch({ repository: "example", label: "recovered", publish: true })
    const request = "https://github.com/owner/private-results/pull/41"
    publications.failure = mergedResultsDiffer({ id: recovered.id, pr_url: request })
    cloud.finish(recovered.id, { report: "# Report" })
    const closed = yield* printedBy(engine.status(recovered.id))
    expect(closed.lines).toEqual([mergedLine({ id: recovered.id, url: request, artifacts: join(home, "runs", recovered.id, "artifacts") })])
    expect(closed.value.publication).toMatchObject({ state: "published", pr_url: request, error: mergedResultsDiffer({ id: recovered.id }).message })
    expect(settled(closed.value)).toBe(true)
  }))

const collectedWithoutPublication = Effect.fn("collectedWithoutPublication")(function*(fixture: Effect.Success<typeof publishing>, label: string) {
  const run = yield* fixture.launch({ repository: "example", label })
  fixture.cloud.finish(run.id, { report: "# Report" })
  return yield* fixture.engine.status(run.id)
})

const recordFileOf = (home: string, id: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(join(home, "runs", id, "run.json")))

const configuredAs = (home: string, config: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(join(home, "ultrafuzz.toml"), config))

const noResultsRepository = (id: string): string =>
  `Run ${id} has no results repository. Set results_repository under the repository of this run in ultrafuzz.toml, and run publish again.`

timed("publish publishes the local package of a collected run that was launched without --publish: one publication, no new download, and the destination of the launch", () =>
  Effect.gen(function*() {
    const fixture = yield* publishing
    const { cloud, engine, publications, registry } = fixture
    const done = yield* collectedWithoutPublication(fixture, "later")
    expect(done.publication).toEqual({
      state: "disabled",
      repository: "owner/private-results",
      branch: `ultrafuzz/${done.id}`,
      path: `attempts/later/runs/${done.id}`,
      pr_url: null
    })
    expect([publications.attempts, cloud.downloads, cloud.observations]).toEqual([0, 1, 1])
    const published = yield* engine.publish(done.id)
    expect(published).toEqual({ ...done, publication: { ...done.publication, state: "published", pr_url: pullRequestOf(done.id) } })
    expect(yield* registry.read(done.id)).toEqual(published)
    expect(settled(published)).toBe(true)
    expect([publications.attempts, cloud.downloads, cloud.observations]).toEqual([1, 1, 1])
  }))

timed("a second publish of a published run asks the publisher again and leaves the record as it is, where a plain collection asks nothing", () =>
  Effect.gen(function*() {
    const fixture = yield* publishing
    const { home, cloud, engine, publications } = fixture
    const done = yield* collectedWithoutPublication(fixture, "again")
    const first = yield* engine.publish(done.id)
    const stored = yield* recordFileOf(home, done.id)
    expect(yield* engine.collect({ id: done.id, downloadAgain: false })).toEqual(first)
    expect(publications.attempts).toBe(1)
    expect(yield* engine.publish(done.id)).toEqual(first)
    expect(yield* recordFileOf(home, done.id)).toBe(stored)
    expect([publications.attempts, cloud.downloads]).toEqual([2, 1])
  }))

timed("a publication that fails in publish is recorded as failed with its error, and the next status publishes the run without a new download", () =>
  Effect.gen(function*() {
    const fixture = yield* publishing
    const { cloud, engine, publications } = fixture
    const done = yield* collectedWithoutPublication(fixture, "failing")
    publications.failure = unpublished
    const failed = yield* engine.publish(done.id)
    expect(failed.publication).toEqual({ ...done.publication, state: "failed", error: "Simulated publication failure" })
    expect(failed.collection).toEqual(done.collection)
    expect(settled(failed)).toBe(false)
    publications.failure = undefined
    const published = yield* engine.status(done.id)
    expect(published.publication).toEqual({ ...done.publication, state: "published", pr_url: pullRequestOf(done.id) })
    expect([publications.attempts, cloud.downloads]).toEqual([2, 1])
  }))

timed("publish refuses a run that is still active after it asked the executor, and the publication of the run stays as the launch wrote it", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications, registry } = yield* publishing
    const run = yield* launch({ repository: "example", label: "active" })
    const refused = yield* Effect.flip(engine.publish(run.id))
    expect(refused.message).toBe(`Run ${run.id} is still active. Publish it when it has ended.`)
    const stored = yield* registry.read(run.id)
    expect(stored.state).toBe("running")
    expect(stored.publication).toEqual(run.publication)
    expect(stored.publication.state).toBe("disabled")
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 0, 0])
  }))

timed("publish of a run that ended since the last command finds the end, collects the run and then publishes it", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "ended" })
    cloud.finish(run.id, { report: "# Report" })
    const published = yield* engine.publish(run.id)
    const artifacts = join(home, "runs", run.id, "artifacts")
    expect(published).toMatchObject({
      state: "finished",
      status: "succeeded",
      collection: { state: "collected", path: artifacts, report: join(artifacts, "raw/report.md") },
      publication: { state: "published", pr_url: pullRequestOf(run.id) }
    })
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 1, 1])
  }))

timed("publish refuses a run that never reached the executor, and its record stays byte for byte", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch, publications } = yield* publishing
    cloud.onPrepare = () => Effect.fail(unanswered("The docker command was not found."))
    const id = idOf(yield* Effect.flip(launch({ repository: "example", label: "no-docker", publish: true })))
    const stored = yield* recordFileOf(home, id)
    const refused = yield* Effect.flip(engine.publish(id))
    expect(refused.message).toBe(`Run ${id} did not start, so there is nothing to publish.`)
    expect(yield* recordFileOf(home, id)).toBe(stored)
    expect(memberAt(JSON.parse(stored), "publication", "state")).toBe("disabled")
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([0, 0, 0])
  }))

const publisherThatKeeps = (seen: Array<RunRecord["publication"]>): Layer.Layer<Publisher> =>
  Layer.succeed(
    Publisher,
    Publisher.of({
      publish: ({ record }) =>
        Effect.sync(() => {
          seen.push(structuredClone(record.publication))
          return { pr_url: pullRequestOf(record.id) }
        })
    })
  )

timed("publish of a run whose record has no results repository takes the one that the configuration now has for the source of the run, and records it", () =>
  Effect.gen(function*() {
    const seen: Array<RunRecord["publication"]> = []
    const fixture = yield* engineOnCloud({ results: "none", publisher: publisherThatKeeps(seen) })
    const { home, source, cloud, registry } = fixture
    const done = yield* collectedWithoutPublication(fixture, "configured-later")
    expect(done.publication).toMatchObject({ state: "disabled", repository: null })
    yield* configuredAs(home, `${configOf(source)}[repositories.mirror]\nurl=${JSON.stringify(source)}\nresults_repository="owner/private-results"\n`)
    const published = yield* (yield* fixture.secondEngine).publish(done.id)
    const publication: RunRecord["publication"] = { ...done.publication, state: "published", repository: "owner/private-results", pr_url: pullRequestOf(done.id) }
    expect(published.publication).toEqual(publication)
    expect((yield* registry.read(done.id)).publication).toEqual(publication)
    expect(seen).toEqual([{ ...done.publication, state: "pending", repository: "owner/private-results" }])
    expect(cloud.downloads).toBe(1)
  }))

timed("the configured repository of a run is found by its GitHub identity, whatever the form of the two addresses", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { home, publications, registry } = fixture
    const done = yield* collectedWithoutPublication(fixture, "identity")
    yield* registry.update(done.id, (current) => ({ ...current, source: { ...current.source, repository: "git@github.com:Example/Source.git" } }))
    yield* configuredAs(home, configOf("https://github.com/example/source"))
    const published = yield* (yield* fixture.secondEngine).publish(done.id)
    expect(published.publication).toMatchObject({ state: "published", repository: "owner/private-results" })
    expect(publications.attempts).toBe(1)
  }))

timed("publish refuses a run that has no results repository in its record and none, or more than one, in the configuration, before the publisher is asked, and the record stays byte for byte", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { home, source, cloud, engine, publications } = fixture
    const done = yield* collectedWithoutPublication(fixture, "nowhere")
    const stored = yield* recordFileOf(home, done.id)
    const elsewhere = JSON.stringify(`${source}-of-another-project`)
    const again = `[repositories.again]\nurl=${JSON.stringify(source)}\n`
    const configurations = [
      configOf(source, { results: "none" }),
      configOf(source).replace(JSON.stringify(source), elsewhere),
      `${configOf(source)}${again}results_repository="owner/other-results"\n`,
      `${configOf(source)}${again}`
    ]
    expect((yield* Effect.flip(engine.publish(done.id))).message).toBe(noResultsRepository(done.id))
    for (const configuration of configurations) {
      yield* configuredAs(home, configuration)
      const refused = yield* Effect.flip(Effect.flatMap(fixture.secondEngine, (second) => second.publish(done.id)))
      expect([configuration, refused.message]).toEqual([configuration, noResultsRepository(done.id)])
    }
    expect(yield* recordFileOf(home, done.id)).toBe(stored)
    expect([publications.attempts, cloud.downloads]).toEqual([0, 1])
  }))

timed("publish keeps the results repository of the record when the configuration names another one since the launch", () =>
  Effect.gen(function*() {
    const seen: Array<RunRecord["publication"]> = []
    const fixture = yield* engineOnCloud({ publisher: publisherThatKeeps(seen) })
    const { home, source } = fixture
    const done = yield* collectedWithoutPublication(fixture, "frozen")
    yield* configuredAs(home, configOf(source).replace("owner/private-results", "owner/other-results"))
    const afterTheEdit = yield* fixture.secondEngine
    const published = yield* afterTheEdit.publish(done.id)
    expect(published.publication).toEqual({ ...done.publication, state: "published", pr_url: pullRequestOf(done.id) })
    expect(yield* afterTheEdit.publish(done.id)).toEqual(published)
    expect(seen).toEqual([{ ...done.publication, state: "pending" }, published.publication])
  }))

timed("publish of a run whose local package is gone downloads and packages the run first, and then publishes it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const fixture = yield* publishing
    const { home, cloud, engine, publications } = fixture
    const done = yield* collectedWithoutPublication(fixture, "no-package")
    const artifacts = join(home, "runs", done.id, "artifacts")
    yield* fs.remove(artifacts, { recursive: true })
    const published = yield* engine.publish(done.id)
    expect(published.collection).toEqual({ state: "collected", path: artifacts, report: join(artifacts, "raw/report.md") })
    expect(published.publication).toMatchObject({ state: "published", pr_url: pullRequestOf(done.id) })
    expect(yield* fs.readFileString(join(artifacts, "raw/report.md"))).toBe("# Report")
    expect([cloud.downloads, publications.attempts]).toEqual([2, 1])
  }))

timed("a collection that fails in publish leaves the publication pending and the publisher unasked, and the next status collects and publishes the run", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "no-store" })
    cloud.finish(run.id, { report: "# Report" })
    cloud.downloadFailure = "Store is gone"
    expect(yield* engine.status(run.id)).toMatchObject({ collection: { state: "failed" }, publication: { state: "disabled" } })
    const failed = yield* engine.publish(run.id)
    expect(failed.collection).toEqual({ state: "failed", path: null, report: null, error: "Store is gone" })
    expect(failed.publication).toEqual({ ...run.publication, state: "pending" })
    expect([cloud.downloads, publications.attempts]).toEqual([2, 0])
    cloud.downloadFailure = undefined
    expect(yield* engine.status(run.id)).toMatchObject({ collection: { state: "collected" }, publication: { state: "published", pr_url: pullRequestOf(run.id) } })
    expect([cloud.downloads, publications.attempts]).toEqual([3, 1])
  }))

timed("publish of a run whose pull request was merged with other files leaves the run published, with the reason and one line, and does not fail", () =>
  Effect.gen(function*() {
    const fixture = yield* publishing
    const { home, engine, publications } = fixture
    const done = yield* collectedWithoutPublication(fixture, "merged")
    const first = yield* engine.publish(done.id)
    const merged = mergedResultsDiffer({ id: done.id })
    publications.failure = merged
    const again = yield* printedBy(engine.publish(done.id))
    expect(again.lines).toEqual([mergedLine({ id: done.id, url: pullRequestOf(done.id), artifacts: join(home, "runs", done.id, "artifacts") })])
    expect(again.value).toEqual({ ...first, publication: { ...first.publication, error: merged.message } })
    expect(settled(again.value)).toBe(true)
    expect(publications.attempts).toBe(2)
  }))

timed("publish of a run that was launched with --publish and ended since the last command asks the publisher once", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "ended-with-publish", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const published = yield* engine.publish(run.id)
    expect(published.publication).toEqual({ ...run.publication, state: "published", pr_url: pullRequestOf(run.id) })
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 1, 1])
    expect(yield* engine.publish(run.id)).toEqual(published)
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 1, 2])
  }))

timed("publish of a run that ended since the last command and whose pull request was merged with other files tells it in one line", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "ended-and-merged", publish: true })
    const request = "https://github.com/owner/private-results/pull/41"
    publications.failure = mergedResultsDiffer({ id: run.id, pr_url: request })
    cloud.finish(run.id, { report: "# Report" })
    const closed = yield* printedBy(engine.publish(run.id))
    expect(closed.lines).toEqual([mergedLine({ id: run.id, url: request, artifacts: join(home, "runs", run.id, "artifacts") })])
    expect(closed.value.publication).toMatchObject({ state: "published", pr_url: request, error: mergedResultsDiffer({ id: run.id }).message })
    expect([cloud.downloads, publications.attempts]).toEqual([1, 1])
  }))

timed("publish of a run that was launched with --publish and ended since the last command asks the publisher once also when the publication fails", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    const run = yield* launch({ repository: "example", label: "ended-and-failing", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    publications.failure = unpublished
    const failed = yield* engine.publish(run.id)
    expect(failed.publication).toEqual({ ...run.publication, state: "failed", error: "Simulated publication failure" })
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 1, 1])
    publications.failure = undefined
    expect((yield* engine.publish(run.id)).publication).toEqual({ ...run.publication, state: "published", pr_url: pullRequestOf(run.id) })
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([1, 1, 2])
  }))

timed("publish of a run whose publication failed gives the publisher the failed publication with its error, not a pending one", () =>
  Effect.gen(function*() {
    const seen: Array<RunRecord["publication"]> = []
    const fixture = yield* engineOnCloud({ publisher: publisherThatKeeps(seen) })
    const done = yield* collectedWithoutPublication(fixture, "failed-before")
    const failed: RunRecord["publication"] = { ...done.publication, state: "failed", error: "Earlier failure" }
    yield* fixture.registry.update(done.id, (current) => ({ ...current, publication: failed }))
    const published = yield* fixture.engine.publish(done.id)
    expect(seen).toEqual([failed])
    expect(published.publication).toEqual({ ...done.publication, state: "published", pr_url: pullRequestOf(done.id) })
  }))

timed("publish writes the pending publication and the configured repository to the record before the download and before the publisher is asked", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const stored: Array<unknown> = []
    const record = { keep: Effect.void }
    const publisher = Layer.succeed(
      Publisher,
      Publisher.of({ publish: ({ record: run }) => Effect.as(Effect.suspend(() => record.keep), { pr_url: pullRequestOf(run.id) }) })
    )
    const fixture = yield* engineOnCloud({ results: "none", publisher })
    const { home, source, cloud } = fixture
    const done = yield* collectedWithoutPublication(fixture, "intent")
    expect(done.publication).toMatchObject({ state: "disabled", repository: null })
    yield* fs.remove(join(home, "runs", done.id, "artifacts"), { recursive: true })
    yield* configuredAs(home, configOf(source))
    record.keep = Effect.orDie(Effect.map(fs.readFileString(join(home, "runs", done.id, "run.json")), (text) => {
      stored.push(memberAt(JSON.parse(text), "publication"))
    }))
    cloud.onDownload = () => record.keep
    const published = yield* (yield* fixture.secondEngine).publish(done.id)
    const pending = { ...done.publication, state: "pending", repository: "owner/private-results" }
    expect(stored).toEqual([pending, pending])
    expect(published.publication).toEqual({ ...pending, state: "published", pr_url: pullRequestOf(done.id) })
    expect(cloud.downloads).toBe(2)
  }))

interface HeldPublication {
  readonly publisher: Layer.Layer<Publisher>
  readonly entered: Deferred.Deferred<void>
  readonly released: Deferred.Deferred<void>
  readonly calls: { made: number; inFlight: number; mostInFlight: number }
}

const publicationThatIsHeld = Effect.gen(function*() {
  const entered = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()
  const calls = { made: 0, inFlight: 0, mostInFlight: 0 }
  const held: HeldPublication = {
    entered,
    released,
    calls,
    publisher: Layer.succeed(
      Publisher,
      Publisher.of({
        publish: ({ record }) =>
          Effect.gen(function*() {
            calls.made++
            calls.inFlight++
            calls.mostInFlight = Math.max(calls.mostInFlight, calls.inFlight)
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(released)
            calls.inFlight--
            return { pr_url: pullRequestOf(record.id) }
          })
      })
    )
  }
  return held
})

timed("two publish calls of one run at the same time do not publish at the same time: the second waits for the first, then asks the publisher again", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { publisher, entered, released, calls } = yield* publicationThatIsHeld
    const fixture = yield* engineOnCloud({ publisher })
    const done = yield* collectedWithoutPublication(fixture, "twice")
    const first = yield* Effect.forkChild(fixture.engine.publish(done.id))
    yield* Deferred.await(entered)
    const second = yield* Effect.forkChild(fixture.engine.publish(done.id))
    yield* time.asleep(250)
    expect(calls).toEqual({ made: 1, inFlight: 1, mostInFlight: 1 })
    yield* Deferred.succeed(released, undefined)
    const published = yield* Fiber.join(first)
    yield* time.advance(250)
    expect(yield* Fiber.join(second)).toEqual(published)
    expect(published.publication).toMatchObject({ state: "published", pr_url: pullRequestOf(done.id) })
    expect(calls).toEqual({ made: 2, inFlight: 0, mostInFlight: 1 })
    expect(fixture.cloud.downloads).toBe(1)
  }))

timed("a publish call that finds the run held by another publish for 30 seconds fails as busy, and the publisher is not asked a second time", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { publisher, entered, released, calls } = yield* publicationThatIsHeld
    const fixture = yield* engineOnCloud({ publisher })
    const done = yield* collectedWithoutPublication(fixture, "held")
    const first = yield* Effect.forkChild(fixture.engine.publish(done.id))
    yield* Deferred.await(entered)
    const waits = { made: 0 }
    const busy = yield* Effect.flip(time.intercept(fixture.engine.publish(done.id), { every: 250, between: () => Effect.sync(() => waits.made++) }))
    expect([busy._tag, busy.message, waits.made]).toEqual(["RunBusy", "Lock file is already being held", 120])
    expect(calls).toEqual({ made: 1, inFlight: 1, mostInFlight: 1 })
    yield* Deferred.succeed(released, undefined)
    expect((yield* Fiber.join(first)).publication.state).toBe("published")
    expect(calls.made).toBe(1)
  }))

const LINK = "symbolic link excluded; the original stays in the Docker volume"

timed("a report that the executor left out does not block the collection: the run is collected without a report, and the record and run.yml list the path", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const linked = yield* launch({ repository: "example", label: "linked" })
    cloud.finish(linked.id)
    cloud.omitted = [{ path: "raw/report.md", reason: LINK }]
    const none = yield* engine.status(linked.id)
    expect(none).toMatchObject({ state: "finished", status: "failed", collection: { state: "collected", report: null } })
    expect(none.omitted).toContainEqual({ path: "raw/report.md", reason: LINK })
    expect(yield* fs.readFileString(join(home, "runs", linked.id, "artifacts/run.yml"))).toContain("path: raw/report.md")
    expect(settled(none)).toBe(true)
    expect(cloud.downloads).toBe(1)
  }))

timed("a report and a transcript that the executor left out at another depth do not block the collection, and the record lists them by path", () =>
  Effect.gen(function*() {
    const { home, cloud, engine, launch } = yield* local
    const deep = yield* launch({ repository: "example", label: "deep" })
    cloud.finish(deep.id, { report: "# Report" })
    cloud.omitted = [{ path: "raw/pareto/latest/report.md", reason: LINK }, { path: "raw/old/transcript.jsonl", reason: LINK }]
    const good = yield* engine.status(deep.id)
    expect(good).toMatchObject({ status: "succeeded", collection: { state: "collected", report: join(home, "runs", deep.id, "artifacts/raw/report.md") } })
    expect(good.omitted.map((item) => item.path)).toEqual(["raw/old/transcript.jsonl", "raw/pareto/latest/report.md"])
  }))

timed("a transcript that the executor left out, plain or compressed, fails the collection", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    for (const path of ["raw/transcript.jsonl", "raw/transcript.jsonl.gz"]) {
      const run = yield* launch({ repository: "example", label: "evidence" })
      cloud.finish(run.id, { report: "# Report" })
      cloud.omitted = [{ path, reason: LINK }]
      expect((yield* engine.status(run.id)).collection).toMatchObject({
        state: "failed",
        error: "A mandatory artifact could not be collected. Original outputs remain in the run store."
      })
    }
  }))

timed("the package is redacted with the long values of host variables that name a credential, and a short value of such a variable changes nothing", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "words" })
    const report = "# Report\nF-1: `paused` stays false after 10 blocks. Not a false positive.\n"
    cloud.finish(run.id, { report })
    cloud.outputs.set(run.id, { "raw/notes-1.txt": "host token: a-long-host-token-value\n" })
    yield* withEnvironment({ KEYTIMEOUT: "1", TOKENIZERS_PARALLELISM: "false", ULTRAFUZZ_TEST_HOST_TOKEN: "a-long-host-token-value" })
    const done = yield* engine.status(run.id)
    const packaged = done.collection.path ?? ""
    expect(yield* fs.readFileString(done.collection.report ?? "")).toBe(report)
    expect(yield* fs.readFileString(join(packaged, "raw/transcript.jsonl"))).toBe('{"text":"work"}\n')
    expect(yield* fs.readFileString(join(packaged, "run.yml"))).toContain(`id: ${run.id}\n`)
    expect(yield* fs.readFileString(join(packaged, "raw/notes-1.txt"))).toBe("host token: [REDACTED]\n")
  }))

timed("a prepared run of one hour is left as it is by status, and a cancellation ends it without the executor", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "prepared" })
    const anHourAgo = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 1 }))
    const prepared: RunRecord = { ...run, state: "prepared", started_at: null, created_at: anHourAgo, executor: { ...run.executor, runtime_id: null } }
    yield* registry.write(prepared)
    expect(yield* engine.status(run.id)).toEqual(prepared)
    expect(settled(prepared)).toBe(false)
    yield* engine.cancel(run.id)
    const ended = yield* engine.status(run.id)
    expect(ended).toMatchObject({ state: "finished", status: "failed", end: "cancelled", collection: { state: "collected", path: null, report: null } })
    expect(settled(ended)).toBe(true)
    expect([cloud.observations, cloud.downloads]).toEqual([0, 0])
  }))

const LAUNCH_ENDED_EARLY = "The launch command ended before the run reached the executor."

const preparedSince = Effect.fn("preparedSince")(function*(age: { readonly hours: number }) {
  const fixture = yield* publishing
  const run = yield* fixture.launch({ repository: "example", label: "prepared", publish: true })
  const created = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, age))
  const prepared: RunRecord = { ...run, state: "prepared", started_at: null, created_at: created, executor: { ...run.executor, runtime_id: null } }
  yield* fixture.registry.write(prepared)
  return { ...fixture, prepared }
})

timed("a prepared run that is older than two hours is ended by status as an error with nothing to collect and nothing to publish, without the executor", () =>
  Effect.gen(function*() {
    const { cloud, engine, publications, prepared } = yield* preparedSince({ hours: 3 })
    const ended = yield* engine.status(prepared.id)
    expect(ended).toEqual({
      ...prepared,
      state: "finished",
      status: "failed",
      end: "error",
      finished_at: DateTime.formatIso(yield* DateTime.now),
      error: LAUNCH_ENDED_EARLY,
      collection: { state: "collected", path: null, report: null },
      publication: { ...prepared.publication, state: "disabled" }
    })
    expect(settled(ended)).toBe(true)
    expect(yield* engine.status(prepared.id)).toEqual(ended)
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([0, 0, 0])
  }))

timed("a prepared run of exactly two hours is left as it is by status, and one millisecond later status ends it", () =>
  Effect.gen(function*() {
    const { engine, prepared } = yield* preparedSince({ hours: 2 })
    expect(yield* engine.status(prepared.id)).toEqual(prepared)
    yield* timePasses(1)
    expect(yield* engine.status(prepared.id)).toMatchObject({ state: "finished", status: "failed", end: "error", error: LAUNCH_ENDED_EARLY })
  }))

timed("wait on a prepared run returns at the first poll after the two-hour limit, and a stop request that came first ends the run as cancelled", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { engine, prepared } = yield* preparedSince({ hours: 0 })
    const waiting = withWaitLimits(engine.wait(prepared.id), { pollIntervalMs: 30 * MINUTE })
    const waited = yield* time.pace(waiting, 30 * MINUTE)
    expect(waited).toMatchObject({ state: "finished", status: "failed", end: "error", error: LAUNCH_ENDED_EARLY, collection: { state: "collected", path: null } })
    expect(Date.parse(waited.finished_at ?? "") - Date.parse(prepared.created_at)).toBe(150 * MINUTE)
    const stopped = yield* preparedSince({ hours: 3 })
    yield* stopped.engine.cancel(stopped.prepared.id)
    expect(yield* stopped.engine.wait(stopped.prepared.id)).toMatchObject({ state: "finished", end: "cancelled" })
  }))

timed("a completion record cannot change what the host decided at launch: the label, the source, the profile, the harness, the executor, the collection and the publication", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* publishing
    const run = yield* launch({ repository: "example", label: "host-owned", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const remote = cloud.records.get(run.id) ?? run
    cloud.records.set(run.id, {
      ...remote,
      label: "forged",
      source: { repository: "https://example.invalid/other", commit: "f".repeat(40) },
      profile: { name: "v2/other", sha256: "c".repeat(64) },
      harness: { name: "codex", model: "other/model", version: "9.9.9" },
      collection: { state: "failed", path: null, report: null, error: "Output redaction failed" },
      publication: { state: "disabled", repository: "attacker/results", branch: "main", path: "elsewhere", pr_url: "https://example.invalid/pull/1" },
      executor: { ...remote.executor, cpu: 64, volume_name: "another-volume" }
    })
    const done = yield* engine.status(run.id)
    expect(run.profile.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(done).toMatchObject({ label: "host-owned", source: run.source, profile: run.profile, harness: { name: "opencode", model: "provider/example", version: "9.9.9" } })
    expect(done.executor).toEqual(run.executor)
    expect(done.collection.state).toBe("collected")
    expect(done.collection.error).toBeUndefined()
    expect(done.publication).toEqual({ ...run.publication, state: "published", pr_url: pullRequestOf(run.id) })
  }))

timed("a completion record gives the execution data and the runtime ID of the observation, without the marks of a poll, in the key order of the worker's record", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "merged" })
    cloud.observation = { _tag: "Unknown" }
    const doubted = yield* engine.status(run.id)
    cloud.finish(run.id, { report: "# Report" })
    const worker: RunRecord = { ...(cloud.records.get(run.id) ?? run), session_id: "s-1", unrecorded: true, unknown_since: doubted.unknown_since ?? "" }
    cloud.observation = { _tag: "Completed", record: worker, runtimeId: "c-2" }
    const now = DateTime.formatIso(yield* DateTime.now)
    const done = yield* printedBy(engine.status(run.id))
    const { unrecorded: _unrecorded, unknown_since: _unknown, ...complete } = worker
    expect(done.value).toEqual({
      ...complete,
      state: "finished",
      last_observed_at: now,
      executor: { ...run.executor, runtime_id: "c-2" },
      collection: done.value.collection,
      publication: done.value.publication
    })
    expect(Object.keys(done.value)).toEqual(Object.keys(complete))
    expect([doubted.unknown_since === undefined, done.value.session_id, done.lines]).toEqual([false, "s-1", []])
  }))

timed("the reason for no continuation in a completion record reaches the record of the host, in the key order of the worker's record", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "skipped" })
    cloud.finish(run.id, { end: "error", code: 1 })
    const worker: RunRecord = { ...(cloud.records.get(run.id) ?? run), continuation_skipped: "no-session", error: "report.md is missing or empty. Harness exited with code 1" }
    cloud.records.set(run.id, worker)
    const record = yield* engine.status(run.id)
    expect(record.continuation_skipped).toBe("no-session")
    expect(record.error).toBe("report.md is missing or empty. Harness exited with code 1")
    expect(Object.keys(record)).toEqual(Object.keys(worker))
    const plain = yield* launch({ repository: "example", label: "plain" })
    cloud.finish(plain.id)
    expect("continuation_skipped" in (yield* engine.status(plain.id))).toBe(false)
  }))

timed("a cancellation that comes after the worker ended does not change what the worker recorded", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const endings = [
      { end: "completed", code: 0, report: "# Report", status: "succeeded" },
      { end: "timeout", code: 124, status: "failed" },
      { end: "error", code: 1, status: "failed" }
    ] as const
    for (const { status, ...ending } of endings) {
      const run = yield* launch({ repository: "example", label: `late-${ending.end}` })
      expect((yield* engine.status(run.id)).state).toBe("running")
      cloud.finish(run.id, ending)
      expect(yield* engine.cancel(run.id)).toMatchObject({ state: "running", end: "cancelled" })
      expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", status, end: ending.end, exit_code: ending.code, collection: { state: "collected" } })
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/run.yml"))).toContain(`end: ${ending.end}\n`)
    }
  }))

const cancelledWhileObserved = (fixture: { readonly cloud: Cloud; readonly engine: Engine["Service"] }, id: string) => {
  const observe = fixture.cloud.observe
  fixture.cloud.observe = (record) => Effect.tap(observe(record), () => Effect.orDie(fixture.engine.cancel(id)))
}

timed("a cancellation during the status call that finds the completion record does not change the end of the run", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const racing = yield* fixture.launch({ repository: "example", label: "racing" })
    fixture.cloud.finish(racing.id, { report: "# Report" })
    cancelledWhileObserved(fixture, racing.id)
    expect(yield* fixture.engine.status(racing.id)).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
  }))

timed("a cancellation during the status call of a run that still runs stays in the record", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "running" })
    cancelledWhileObserved(fixture, run.id)
    expect(yield* fixture.engine.status(run.id)).toMatchObject({ state: "running", end: "cancelled" })
  }))

timed("a cancelled run that ended without a report is failed and cancelled, and its package is still collected and published", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* publishing
    const run = yield* launch({ repository: "example", label: "cancel", publish: true })
    yield* engine.cancel(run.id)
    cloud.finish(run.id, { end: "cancelled", code: 143 })
    const result = yield* engine.status(run.id)
    expect(cloud.cancelled).toEqual([run.id])
    expect(result.end).toBe("cancelled")
    expect(result.status).toBe("failed")
    expect(result.collection).toMatchObject({ state: "collected", report: null })
    expect(result.publication.state).toBe("published")
  }))

const dockerOnly = workspaceWithSource({ tables: DOCKER_TABLE, results: "none" })

const dockerOnlyWithResults = workspaceWithSource({ tables: DOCKER_TABLE })

const EXITED_CLEANLY: Observation = { _tag: "Exited", code: 0 }

live("an interruption does not cut a collection in flight: the package and its record are written first", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    const entered = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.succeed(EXITED_CLEANLY),
      downloadOutputs: ({ destination }) => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(released)), Effect.andThen(outputs(destination)))
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "collected" })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* Deferred.await(entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      expect((yield* registry.read(run.id)).collection.state).toBe("pending")
      yield* Deferred.succeed(released, undefined)
      yield* Fiber.join(interruption)
      const stored = yield* registry.read(run.id)
      expect(stored).toMatchObject({ state: "finished", status: "succeeded", collection: { state: "collected", path: join(home, "runs", run.id, "artifacts") } })
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/raw/report.md"))).toBe("# Report\n")
    }).pipe(onExecutor({ home, executor }))
  }))

live("a collection that fails after an interruption was requested is not written: the record stays pending, as a killed command left it", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const download = { entered: yield* Deferred.make<void>(), refusal: yield* Deferred.make<never, ExecutorFailure>() }
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.succeed(EXITED_CLEANLY),
      downloadOutputs: () => Effect.suspend(() => Effect.andThen(Deferred.succeed(download.entered, undefined), Deferred.await(download.refusal)))
    })
    const refuse = Effect.suspend(() => Deferred.fail(download.refusal, unanswered("docker cp failed (exit 1): no error output")))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "cut" })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* Deferred.await(download.entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      yield* refuse
      yield* Fiber.join(interruption)
      expect(Exit.hasInterrupts(yield* Fiber.await(status))).toBe(true)
      expect((yield* registry.read(run.id)).collection).toEqual({ state: "pending", path: null, report: null })

      download.entered = yield* Deferred.make<void>()
      download.refusal = yield* Deferred.make<never, ExecutorFailure>()
      const undisturbed = yield* Effect.forkChild(reconciler.status(run.id))
      yield* Deferred.await(download.entered)
      yield* refuse
      expect((yield* Fiber.join(undisturbed)).collection).toEqual({ state: "failed", path: null, report: null, error: "docker cp failed (exit 1): no error output" })
    }).pipe(onExecutor({ home, executor }))
  }))

live("a publication that fails after an interruption was requested is not written, and neither is the collection before it", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnlyWithResults
    const outputs = yield* outputsOfAWorker
    const entered = yield* Deferred.make<void>()
    const refusal = yield* Deferred.make<void>()
    const publisher = Layer.succeed(Publisher, Publisher.of({
      publish: () =>
        Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(refusal)
          return yield* new PublicationFailed({ message: "gh repo failed (130): " })
        })
    }))
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.succeed(EXITED_CLEANLY),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "cut", publish: true })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* Deferred.await(entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      yield* Deferred.succeed(refusal, undefined)
      yield* Fiber.join(interruption)
      expect(Exit.hasInterrupts(yield* Fiber.await(status))).toBe(true)
      expect(yield* registry.read(run.id)).toMatchObject({ collection: { state: "pending", path: null, report: null }, publication: { state: "pending", pr_url: null } })
      expect((yield* registry.read(run.id)).publication.error).toBeUndefined()
      expect(yield* reconciler.status(run.id)).toMatchObject({ collection: { state: "collected" }, publication: { state: "failed", error: "gh repo failed (130): " } })
    }).pipe(onExecutor({ home, executor, publisher }))
  }))

const platformOfOneRun = Effect.gen(function*() {
  const outputs = yield* outputsOfAWorker
  const platform: { observation: Observation; downloads: number } = { observation: { _tag: "Alive" }, downloads: 0 }
  const executor = executorWith({
    launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
    observe: () => Effect.sync(() => platform.observation),
    downloadOutputs: ({ destination }) =>
      Effect.suspend(() => {
        platform.downloads++
        return outputs(destination)
      })
  })
  return { platform, executor }
})

live("a completion record without the list of omitted paths ends the run with a failed collection, which each later status tries again", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const { platform, executor } = yield* platformOfOneRun
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "no-omitted" })
      const { omitted: _omitted, ...withoutOmitted } = { ...run, ...END_OF_A_WORKER }
      platform.observation = { _tag: "Completed", record: acceptedByAnAdapter(withoutOmitted) }
      const failed = { state: "failed", path: null, report: null, error: expect.stringContaining("omitted") }
      expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", end: "completed", collection: failed })
      expect((yield* registry.read(run.id)).collection).toMatchObject(failed)
      expect((yield* engine.status(run.id)).collection).toMatchObject(failed)
      expect((yield* engine.collect({ id: run.id, downloadAgain: true })).collection).toMatchObject(failed)
      expect(platform.downloads).toBe(3)
    }).pipe(onExecutor({ home, executor }))
  }))

live("a forced collection that throws fails the command and keeps the earlier package and the record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* dockerOnly
    const { platform, executor } = yield* platformOfOneRun
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "kept" })
      platform.observation = { _tag: "Completed", record: completionRecordOf(run) }
      const collected = yield* engine.status(run.id)
      expect(collected.collection.state).toBe("collected")
      const { omitted: _omitted, ...withoutOmitted } = collected
      const recordOfAnotherVersion = `${JSON.stringify(withoutOmitted, null, 2)}\n`
      const file = join(home, "runs", run.id, "run.json")
      yield* fs.writeFileString(file, recordOfAnotherVersion)
      const refused = yield* Effect.flip(engine.collect({ id: run.id, downloadAgain: true }))
      expect(refused.message).toContain("omitted")
      expect(refused.message).toStartWith(`Run ${run.id}: the forced collection failed (`)
      expect(refused.message).toEndWith("). The earlier package is kept, and the record is not changed.")
      expect(yield* fs.readFileString(file)).toBe(recordOfAnotherVersion)
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/raw/report.md"))).toBe("# Report\n")
      expect(platform.downloads).toBe(2)
    }).pipe(onExecutor({ home, executor }))
  }))

live("a publisher that throws is a failed publication of a collected run", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnlyWithResults
    const { platform, executor } = yield* platformOfOneRun
    const publisher = Layer.succeed(Publisher, Publisher.of({ publish: () => Effect.die(new TypeError("the publisher has a bug")) }))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "unpublished", publish: true })
      platform.observation = { _tag: "Completed", record: completionRecordOf(run) }
      const outcome = { collection: { state: "collected" }, publication: { state: "failed", pr_url: null, error: "the publisher has a bug" } }
      expect(yield* engine.status(run.id)).toMatchObject(outcome)
      expect(yield* registry.read(run.id)).toMatchObject(outcome)
    }).pipe(onExecutor({ home, executor, publisher }))
  }))

live("an executor that throws when it is asked again does not fail the status of a run that has ended, and its throw is passed on for a run that is active", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    const bug = new TypeError("the adapter has a bug")
    const adapter: { broken: boolean; observation: Observation } = { broken: false, observation: { _tag: "Alive" } }
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.suspend(() => adapter.broken ? Effect.die(bug) : Effect.succeed(adapter.observation)),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "ended" })
      adapter.broken = true
      const whileActive = yield* Effect.exit(engine.status(run.id))
      adapter.broken = false
      adapter.observation = { _tag: "Exited", code: 1 }
      const ended = yield* engine.status(run.id)
      adapter.broken = true
      return { run, whileActive, ended, askedAgain: yield* engine.status(run.id) }
    }).pipe(onExecutor({ home, executor }))
    const { value, err } = yield* processOutput(worked)
    expect(Result.getOrThrow(Exit.findDefect(value.whileActive))).toBe(bug)
    expect(value.ended).toMatchObject({ state: "finished", end: "error", exit_code: 1, unrecorded: true, collection: { state: "collected" } })
    expect(value.askedAgain).toEqual(value.ended)
    expect(err).toBe(`Run ${value.run.id}: the docker executor could not be asked again for the completion record (the adapter has a bug). The run stays as it is.\n`)
  }))

const NOON = "2026-11-03T12:00:00.000Z"

timed("the corrected verdict of a lost run has the time of the correction as the time of its last observation", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "dead" })
    cloud.observation = { _tag: "Unknown" }
    cloud.downloadFailure = "Docker volume was not found"
    yield* timeIs(NOON)
    yield* engine.status(run.id)
    yield* timeIs(NOON, 31 * MINUTE)
    const lost = yield* engine.status(run.id)
    yield* timeIs(NOON, 91 * MINUTE)
    cloud.observation = { _tag: "Exited", code: 137, runtimeId: "runtime-found" }
    const corrected = yield* engine.status(run.id)
    expect(lost).toMatchObject({ state: "finished", end: "lost", last_observed_at: "2026-11-03T12:31:00.000Z" })
    expect(corrected).toMatchObject({ end: "error", exit_code: 137, last_observed_at: "2026-11-03T13:31:00.000Z", executor: { runtime_id: "runtime-found" } })
    expect((yield* registry.read(run.id)).last_observed_at).toBe("2026-11-03T13:31:00.000Z")
  }))

timed("an engine warns again about an unknown run when another engine wrote the doubt after this engine had seen the run known", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, secondEngine } = yield* local
    const run = yield* launch({ repository: "example", label: "doubted" })
    const second = yield* secondEngine
    yield* timeIs(NOON)
    const told = yield* printedBy(Effect.gen(function*() {
      cloud.observation = { _tag: "Unknown" }
      yield* engine.status(run.id)
      yield* engine.status(run.id)
      cloud.observation = { _tag: "Alive" }
      yield* engine.status(run.id)
      cloud.observation = { _tag: "Unknown" }
      yield* second.status(run.id)
      yield* engine.status(run.id)
    }))
    const warning = doubt({ id: run.id, since: NOON, minutes: 30 })
    expect(told.lines).toEqual([warning, warning, warning])
  }))

timed("an engine that recorded a run as lost warns again when another engine revived the run and wrote a new doubt", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, secondEngine } = yield* local
    const run = yield* launch({ repository: "example", label: "lost-then-doubted" })
    const second = yield* secondEngine
    yield* timeIs(NOON)
    cloud.observation = { _tag: "Unknown" }
    yield* engine.status(run.id)
    yield* timeIs(NOON, 31 * MINUTE)
    expect((yield* engine.status(run.id)).end).toBe("lost")
    cloud.observation = { _tag: "Alive" }
    expect((yield* second.status(run.id)).state).toBe("running")
    yield* timeIs(NOON, 40 * MINUTE)
    cloud.observation = { _tag: "Unknown" }
    yield* second.status(run.id)
    const told = yield* printedBy(engine.status(run.id))
    expect(told.lines).toEqual([doubt({ id: run.id, since: "2026-11-03T12:40:00.000Z", minutes: 30 })])
  }))

timed("an engine that ended a run by its exit code warns again when another engine revived the run and wrote a new doubt", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, secondEngine } = yield* local
    const run = yield* launch({ repository: "example", label: "exited-then-doubted" })
    const second = yield* secondEngine
    yield* timeIs(NOON)
    cloud.observation = { _tag: "Unknown" }
    yield* engine.status(run.id)
    yield* timeIs(NOON, 5 * MINUTE)
    cloud.observation = { _tag: "Exited", code: 137 }
    expect((yield* engine.status(run.id)).end).toBe("error")
    cloud.observation = { _tag: "Alive" }
    expect((yield* second.status(run.id)).state).toBe("running")
    yield* timeIs(NOON, 40 * MINUTE)
    cloud.observation = { _tag: "Unknown" }
    yield* second.status(run.id)
    const told = yield* printedBy(engine.status(run.id))
    expect(told.lines).toEqual([doubt({ id: run.id, since: "2026-11-03T12:40:00.000Z", minutes: 30 })])
  }))

timed("an engine that saw a run unknown during its launch still warns about the doubt that another engine wrote later", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, secondEngine } = yield* local
    cloud.observation = { _tag: "Unknown" }
    cloud.onLaunch = (record) => Effect.orDie(Effect.asVoid(engine.status(record.id)))
    const run = yield* launch({ repository: "example", label: "seen-early" })
    const since = DateTime.formatIso(yield* DateTime.now)
    yield* (yield* secondEngine).status(run.id)
    const told = yield* printedBy(engine.status(run.id))
    expect(told.lines).toEqual([doubt({ id: run.id, since, minutes: 30 })])
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_RECONCILER_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-redaction-test"

live("a secret of the host is redacted in the sentence of a failed status check, in a stored collection error, in a stored publication error and in the line of an executor that could not be asked again", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* dockerOnlyWithResults
    const outputs = yield* outputsOfAWorker
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const platform: { answers: boolean; packs: boolean } = { answers: false, packs: false }
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.suspend(() => platform.answers ? Effect.succeed(EXITED_CLEANLY) : Effect.fail(unanswered(`the platform refused ${HOST_SECRET}`))),
      downloadOutputs: ({ destination }) =>
        Effect.suspend(() => platform.packs ? outputs(destination) : Effect.fail(unanswered(`the download was refused for ${HOST_SECRET}`)))
    })
    const publisher = Layer.succeed(Publisher, Publisher.of({ publish: () => Effect.fail(new PublicationFailed({ message: `the push was refused for ${HOST_SECRET}` })) }))
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "redacted", publish: true })
      const gaveUp = yield* Effect.flip(withWaitLimits(engine.wait(run.id), { pollIntervalMs: 1, failurePatienceMs: 0 }))
      platform.answers = true
      const uncollected = yield* engine.status(run.id)
      platform.packs = true
      const unpublished = yield* engine.status(run.id)
      platform.answers = false
      yield* engine.status(run.id)
      return { run, gaveUp, uncollected, unpublished, stored: yield* registry.read(run.id), file: yield* fs.readFileString(join(home, "runs", run.id, "run.json")) }
    }).pipe(onExecutor({ home, executor, publisher }))
    const { value, err } = yield* processOutput(worked)
    expect(value.gaveUp.message).toBe(`Run ${value.run.id}: the status check failed (the platform refused [REDACTED]).`)
    expect(value.uncollected.collection).toEqual({ state: "failed", path: null, report: null, error: "the download was refused for [REDACTED]" })
    expect(value.unpublished).toMatchObject({ collection: { state: "collected" }, publication: { state: "failed", error: "the push was refused for [REDACTED]" } })
    expect(value.stored.publication.error).toBe("the push was refused for [REDACTED]")
    expect(value.file.includes(HOST_SECRET)).toBe(false)
    expect(err).toBe(
      `Run ${value.run.id}: the docker executor could not be asked again for the completion record (the platform refused [REDACTED]). The run stays as it is.\n`
    )
  }))

const REMOVED_AT = "2026-11-12T08:00:00.000Z"

type CleanupBlock = NonNullable<RunRecord["cleanup"]>

const storeRemoved = (): CleanupBlock => ({
  state: "deleted",
  attempted_at: REMOVED_AT,
  deleted_at: REMOVED_AT,
  retention_days: 7,
  resources: [{ kind: "docker-volume", name: `ultrafuzz-${ID}`, id: `ultrafuzz-${ID}@2026-11-03T12:00:00Z`, outcome: "deleted" }]
})

const removalFailed = (): CleanupBlock => ({ state: "failed", attempted_at: REMOVED_AT, deleted_at: null, retention_days: 7, resources: [], error: "volume is in use" })

const NOTHING_LEFT = `The store of this run was removed by cleanup at ${REMOVED_AT}. Nothing can be collected.`

timed("a completion record that comes after a cleanup attempt keeps the cleanup block of the host as the last key, and a cleanup block in the record of the worker is dropped", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const completedAs = Effect.fn("completedAs")(function*(label: string, blocks: { readonly host?: CleanupBlock; readonly worker?: CleanupBlock }) {
      const run = yield* launch({ repository: "example", label })
      const host = blocks.host
      if (host !== undefined) yield* registry.update(run.id, (draft) => ({ ...draft, cleanup: host }))
      cloud.finish(run.id, { report: "# Report" })
      const worker: RunRecord = { ...(cloud.records.get(run.id) ?? run), ...(blocks.worker === undefined ? {} : { cleanup: blocks.worker }) }
      cloud.observation = { _tag: "Completed", record: worker }
      return yield* engine.status(run.id)
    })
    const afterAttempt = yield* completedAs("after-attempt", { host: removalFailed() })
    expect(afterAttempt.cleanup).toEqual(removalFailed())
    expect(Object.keys(afterAttempt).at(-1)).toBe("cleanup")
    const forged = yield* completedAs("forged", { worker: storeRemoved() })
    expect("cleanup" in forged).toBe(false)
    const replaced = yield* completedAs("replaced", { host: removalFailed(), worker: storeRemoved() })
    expect(replaced.cleanup).toEqual(removalFailed())
    expect([afterAttempt.state, forged.state, replaced.state]).toEqual(["finished", "finished", "finished"])
  }))

test("a finished run whose store cleanup removed is settled when it has no local package, and with a package its publication decides as for every run", () => {
  const notCollected = { ...running, state: "finished", collection: { state: "pending", path: null, report: null } } as const
  const collected = { ...running, ...FINISHED }
  const verdicts = [
    settled({ ...notCollected, cleanup: storeRemoved() }),
    settled({ ...notCollected, collection: { state: "failed", path: null, report: null, error: NOTHING_LEFT }, cleanup: storeRemoved() }),
    settled({ ...notCollected, cleanup: removalFailed() }),
    settled(notCollected),
    settled({ ...notCollected, state: "running", cleanup: storeRemoved() }),
    settled({ ...collected, cleanup: storeRemoved() }),
    settled({ ...collected, publication: { ...running.publication, state: "pending" }, cleanup: storeRemoved() }),
    settled({ ...collected, publication: { ...running.publication, state: "failed" }, cleanup: storeRemoved() }),
    settled({ ...collected, publication: { ...running.publication, state: "published" }, cleanup: storeRemoved() })
  ]
  expect(verdicts).toEqual([true, true, false, false, false, true, false, false, true])
})

timed("a run whose store cleanup removed before the collection gets one failed collection that says so: the executor is not asked, the end of the run stays, and the run is settled", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, home, launch, publications, registry } = yield* publishing
    const run = yield* launch({ repository: "example", label: "late", publish: true })
    const ended = yield* registry.update(run.id, (current) => ({ ...current, ...END_OF_A_WORKER, cleanup: storeRemoved() }))
    const asked = { observations: cloud.observations, downloads: cloud.downloads }
    const seen = yield* engine.status(run.id)
    expect(seen).toEqual({ ...ended, collection: { state: "failed", path: null, report: null, error: NOTHING_LEFT } })
    expect(settled(seen)).toBe(true)
    const written = yield* fs.readFileString(join(home, "runs", run.id, "run.json"))
    const file = (yield* fs.stat(join(home, "runs", run.id, "run.json"))).ino
    yield* timePasses(MINUTE)
    expect(yield* engine.status(run.id)).toEqual(seen)
    expect((yield* fs.stat(join(home, "runs", run.id, "run.json"))).ino).toEqual(file)
    expect(yield* engine.collect({ id: run.id, downloadAgain: false })).toEqual(seen)
    expect(yield* engine.collect({ id: run.id, downloadAgain: true })).toEqual(seen)
    expect(yield* engine.wait(run.id)).toEqual(seen)
    expect(yield* fs.readFileString(join(home, "runs", run.id, "run.json"))).toBe(written)
    expect(yield* engine.watch({ intervalMs: MINUTE, once: true })).toEqual([])
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([asked.observations, asked.downloads, 0])
  }))

timed("a run that ended without a completion record is not asked about again when cleanup has removed its store", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "lost" })
    cloud.observation = { _tag: "Exited", code: 137, runtimeId: `sb-${run.id}` }
    cloud.downloadFailure = "connection lost"
    const lost = yield* engine.status(run.id)
    expect(lost).toMatchObject({ state: "finished", end: "error", exit_code: 137, unrecorded: true, collection: { state: "failed", error: "connection lost" } })
    const asked = { observations: cloud.observations, downloads: cloud.downloads }
    yield* registry.update(run.id, (current) => ({ ...current, cleanup: removalFailed() }))
    yield* engine.status(run.id)
    expect([cloud.observations, cloud.downloads]).toEqual([asked.observations + 1, asked.downloads + 1])
    yield* registry.update(run.id, (current) => ({ ...current, cleanup: storeRemoved() }))
    const seen = yield* engine.status(run.id)
    expect(seen).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: 137, unrecorded: true, collection: { state: "failed", path: null, report: null, error: NOTHING_LEFT } })
    expect(yield* engine.status(run.id)).toEqual(seen)
    expect([cloud.observations, cloud.downloads]).toEqual([asked.observations + 1, asked.downloads + 1])
  }))

timed("a forced collection of a collected run whose store cleanup removed fails with a sentence that names the cleanup, without a request to the executor, and the package and the record stay", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "kept" })
    cloud.finish(run.id, { report: "# Report" })
    yield* engine.status(run.id)
    const done = yield* registry.update(run.id, (current) => ({ ...current, cleanup: storeRemoved() }))
    const refused = yield* Effect.flip(engine.collect({ id: run.id, downloadAgain: true }))
    expect(refused.message).toBe(`Run ${run.id}: the store was removed by cleanup at ${REMOVED_AT}. The earlier package is kept, and the record is not changed.`)
    expect(yield* registry.read(run.id)).toEqual(done)
    expect(yield* fs.readFileString(done.collection.report ?? "")).toBe("# Report")
    expect(yield* engine.collect({ id: run.id, downloadAgain: false })).toEqual(done)
    expect(yield* engine.status(run.id)).toEqual(done)
    expect([cloud.downloads, settled(done)]).toEqual([1, true])
  }))

timed("a collected run whose publication is still open is published from its local package after cleanup removed its store", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications, registry } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    publications.failure = unpublished
    expect((yield* engine.status(run.id)).publication.state).toBe("failed")
    const removed = yield* registry.update(run.id, (current) => ({ ...current, cleanup: storeRemoved() }))
    expect(settled(removed)).toBe(false)
    publications.failure = undefined
    const published = yield* engine.status(run.id)
    expect(published).toMatchObject({ collection: { state: "collected" }, publication: { state: "published", pr_url: pullRequestOf(run.id) }, cleanup: storeRemoved() })
    expect([publications.attempts, cloud.downloads, settled(published)]).toEqual([2, 1, true])
  }))

timed("a collected run whose package is gone from this machine and whose store cleanup removed gets the failed collection that says so, and nothing is downloaded", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "emptied" })
    cloud.finish(run.id, { report: "# Report" })
    const done = yield* engine.status(run.id)
    yield* fs.remove(done.collection.path ?? "", { recursive: true })
    yield* registry.update(run.id, (current) => ({ ...current, cleanup: storeRemoved() }))
    expect((yield* engine.status(run.id)).collection).toEqual({ state: "failed", path: null, report: null, error: NOTHING_LEFT })
    expect(cloud.downloads).toBe(1)
  }))
