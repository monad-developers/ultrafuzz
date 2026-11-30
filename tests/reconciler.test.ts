import { expect, test } from "bun:test"
import { DateTime } from "effect"
import type { Observation } from "../src/executor"
import { endedWithNothingOnExecutor, LOST_AFTER_UNKNOWN_MS, reconcile } from "../src/reconciler"
import type { RunRecord } from "../src/types"

const ID = "20261103-120000-aabbccdd"

const STARTED = "2026-11-03T12:00:01.000Z"

const at = (iso: string): DateTime.Utc => DateTime.makeUnsafe(iso)

const later = (millis: number): DateTime.Utc => DateTime.makeUnsafe(Date.parse(STARTED) + millis)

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

const UNKNOWN: Observation = { _tag: "Unknown" }

const keys = (record: RunRecord): ReadonlyArray<string> => Object.keys(record)

test("a completion record gives the execution data, and the host keeps what it decided at launch, in the key order of the worker's record", () => {
  const worker: RunRecord = {
    ...running,
    label: "forged",
    harness: { name: "codex", model: "other/model", version: "9.9.9" },
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    finished_at: "2026-11-03T13:00:00.000Z",
    session_id: "s-1",
    publication: { ...running.publication, state: "disabled", repository: "attacker/results" },
    collection: { state: "failed", path: null, report: null, error: "Output redaction failed" },
    unrecorded: true,
    unknown_since: STARTED
  }
  const { record, notices, unknownWarning } = reconcile({ record: { ...running, unknown_since: STARTED }, observation: { _tag: "Completed", record: worker, runtimeId: "c-2" }, now: later(60_000), warnedBefore: true })
  expect(record).toEqual({
    ...running,
    harness: { name: "opencode", model: "example/model", version: "9.9.9" },
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    finished_at: "2026-11-03T13:00:00.000Z",
    last_observed_at: "2026-11-03T12:01:01.000Z",
    session_id: "s-1",
    executor: { ...running.executor, runtime_id: "c-2" }
  })
  expect(keys(record)).toEqual(Object.keys(worker).filter((key) => key !== "unrecorded" && key !== "unknown_since"))
  expect([notices, unknownWarning]).toEqual([[], "forgotten"])
})

test("an unknown answer for a running run is a doubt for 30 minutes, with one warning for each process, and then the end as lost", () => {
  const first = reconcile({ record: running, observation: UNKNOWN, now: later(60_000), warnedBefore: false })
  expect(first.record).toEqual({ ...running, last_observed_at: "2026-11-03T12:01:01.000Z", unknown_since: "2026-11-03T12:01:01.000Z" })
  expect(keys(first.record).at(-1)).toBe("unknown_since")
  expect(first.unknownWarning).toBe("written")
  expect(first.notices).toEqual([
    `Run ${ID}: the docker executor does not know this run. Check the credentials and the environment of this command. The run is recorded as lost if the answer stays the same for 30 minutes. The first such answer was at 2026-11-03T12:01:01.000Z; 30 minutes are left.`
  ])
  const again = reconcile({ record: first.record, observation: UNKNOWN, now: later(29 * 60_000 + 30_000), warnedBefore: true })
  expect([again.record.state, again.notices, again.unknownWarning]).toEqual(["running", [], "unchanged"])
  const otherProcess = reconcile({ record: first.record, observation: UNKNOWN, now: later(30 * 60_000 + 30_000), warnedBefore: false })
  expect(otherProcess.notices[0]).toEndWith("The first such answer was at 2026-11-03T12:01:01.000Z; 1 minute is left.")
  const lastMoment = reconcile({ record: first.record, observation: UNKNOWN, now: later(60_000 + LOST_AFTER_UNKNOWN_MS - 1), warnedBefore: true })
  expect(lastMoment.record.state).toBe("running")
  const lost = reconcile({ record: first.record, observation: UNKNOWN, now: later(60_000 + LOST_AFTER_UNKNOWN_MS), warnedBefore: true })
  expect(lost.record).toEqual({
    ...first.record,
    state: "finished",
    status: "failed",
    end: "lost",
    finished_at: "2026-11-03T12:31:01.000Z",
    last_observed_at: "2026-11-03T12:31:01.000Z",
    error: "Worker exited without a completion record; retained outputs will be collected.",
    unrecorded: true
  })
  expect(keys(lost.record).slice(-3)).toEqual(["unknown_since", "error", "unrecorded"])
  expect([lost.notices, lost.unknownWarning]).toEqual([
    [`Run ${ID}: the docker executor has not known this run since 2026-11-03T12:01:01.000Z. The run is recorded as lost.`],
    "forgotten"
  ])
})

test("a launching run that the executor does not know is ended only when the hand-over is more than 30 minutes old", () => {
  const launching: RunRecord = { ...running, state: "launching", executor: { ...running.executor, runtime_id: null } }
  const young = reconcile({ record: launching, observation: UNKNOWN, now: later(LOST_AFTER_UNKNOWN_MS), warnedBefore: false })
  expect(young).toEqual({ record: { ...launching, last_observed_at: "2026-11-03T12:30:01.000Z" }, notices: [], unknownWarning: "unchanged" })
  const old = reconcile({ record: launching, observation: UNKNOWN, now: later(LOST_AFTER_UNKNOWN_MS + 1), warnedBefore: false })
  expect(old.record).toMatchObject({ state: "finished", end: "lost", exit_code: null, unrecorded: true, collection: { state: "pending" } })
  expect(old.record.unknown_since).toBeUndefined()
  expect(old.notices).toEqual([`Run ${ID}: the docker executor has not known this run since ${STARTED}. The run is recorded as lost.`])
  const neverStarted = reconcile({ record: { ...launching, started_at: null }, observation: UNKNOWN, now: at("2026-11-03T12:30:00.001Z"), warnedBefore: false })
  expect(neverStarted.notices).toEqual([`Run ${ID}: the docker executor has not known this run since 2026-11-03T12:00:00.000Z. The run is recorded as lost.`])
})

test("an exit code without a completion record ends the run as an error, and a cancelled run stays cancelled in each such end", () => {
  const exited = reconcile({ record: { ...running, unknown_since: STARTED }, observation: { _tag: "Exited", code: 137, runtimeId: "c-9" }, now: later(1000), warnedBefore: true })
  expect(exited.record).toEqual({
    ...running,
    state: "finished",
    status: "failed",
    end: "error",
    exit_code: 137,
    finished_at: "2026-11-03T12:00:02.000Z",
    last_observed_at: "2026-11-03T12:00:02.000Z",
    error: "Worker exited without a completion record; retained outputs will be collected.",
    unrecorded: true
  })
  expect([exited.notices, exited.unknownWarning]).toEqual([[], "forgotten"])
  const cancelled: RunRecord = { ...running, end: "cancelled", error: "an earlier cause" }
  expect(reconcile({ record: cancelled, observation: { _tag: "Exited", code: 143 }, now: later(1000), warnedBefore: false }).record).toMatchObject({ end: "cancelled", exit_code: 143, error: "an earlier cause" })
  const stopped = reconcile({ record: { ...cancelled, unknown_since: STARTED }, observation: UNKNOWN, now: later(LOST_AFTER_UNKNOWN_MS), warnedBefore: true })
  expect(stopped.record).toMatchObject({ state: "finished", end: "cancelled", exit_code: null })
  expect(stopped.notices).toEqual([`Run ${ID}: the docker executor has not known this run since ${STARTED}. The run is recorded as cancelled.`])
})

test("a runtime that is alive makes a launching run running and drops the end of a run that was ended without a record", () => {
  const launching: RunRecord = { ...running, state: "launching", executor: { ...running.executor, runtime_id: null }, unknown_since: STARTED }
  const alive = reconcile({ record: launching, observation: { _tag: "Alive", runtimeId: "c-3" }, now: later(1000), warnedBefore: true })
  expect(alive.record).toEqual({ ...running, last_observed_at: "2026-11-03T12:00:02.000Z", executor: { ...running.executor, runtime_id: "c-3" } })
  expect(alive.unknownWarning).toBe("forgotten")
  expect(reconcile({ record: running, observation: { _tag: "Alive" }, now: later(1000), warnedBefore: false }).record.executor.runtime_id).toBe("c-1")
  const lost: RunRecord = {
    ...running,
    state: "finished",
    status: "failed",
    end: "lost",
    finished_at: "2026-11-03T12:31:01.000Z",
    collection: { state: "failed", path: null, report: null, error: "Docker volume was not found" },
    unknown_since: STARTED,
    error: "Worker exited without a completion record; retained outputs will be collected.",
    unrecorded: true
  }
  const revived = reconcile({ record: lost, observation: { _tag: "Alive", runtimeId: "c-1" }, now: later(40 * 60_000), warnedBefore: false })
  expect(revived.record).toEqual({ ...running, last_observed_at: "2026-11-03T12:40:01.000Z" })
  expect(revived.notices).toEqual([`Run ${ID}: the docker executor knows this run again, and it runs. The record of its end (lost) is dropped.`])
  const late = reconcile({ record: lost, observation: { _tag: "Completed", record: { ...running, state: "finished", status: "succeeded", end: "completed", exit_code: 0 } }, now: later(40 * 60_000), warnedBefore: false })
  expect(late.record).toMatchObject({ state: "finished", end: "completed", collection: { state: "pending", path: null, report: null }, executor: { runtime_id: "c-1" } })
  expect([late.record.unrecorded, late.record.unknown_since, late.record.error]).toEqual([undefined, undefined, undefined])
  expect(late.notices).toEqual([`Run ${ID}: the completion record is there now. The run is collected again.`])
})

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
