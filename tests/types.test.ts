import { expect, test } from "bun:test"
import { Schema } from "effect"
import { checked, RunRecord, WorkerJob } from "../src/types"

const isRunRecord = checked(RunRecord)
const isWorkerJob = checked(WorkerJob)

const ID = "20261103-120000-aabbccdd"

const record = (): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/stateful-fuzzing", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "prepared",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: null,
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
})

const finished = (): RunRecord => ({
  ...record(),
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40), scope: "contracts/" },
  harness: { name: "claude-code", version: "2.1.0", model: "example/model", effort: "high" },
  state: "finished",
  status: "succeeded",
  end: "completed",
  exit_code: 0,
  started_at: "2026-11-03T12:01:00Z",
  finished_at: "2026-11-03T13:01:00Z",
  last_observed_at: "2026-11-03T13:02:00Z",
  unknown_since: null,
  unrecorded: false,
  session_id: "session-1",
  continuation: { trigger: "missing-report", sent_at: "2026-11-03T12:50:00Z", minutes_left: 10, exit_code: 0, report_after: true, initial_end: "timeout", initial_exit_code: null },
  inputs: [{ name: "properties", path: "reference/properties/report.md", sha256: "c".repeat(64), source_run: "20261102-120000-1234abcd" }, { name: "notes", path: "reference/notes", sha256: "d".repeat(64) }],
  omitted: [{ path: "raw/link", reason: "symbolic link" }],
  redactions: 2,
  usage: { input_tokens: 10, output_tokens: 20, cost_usd: 0.5, cost_provenance: "harness" },
  executor: { name: "modal", app: "ultrafuzz", environment: "main", cpu: 0.5, memory_mib: 2048, timeout_seconds: 86100, image: "registry/worker:2", volume_name: ID, runtime_id: "sb-1" },
  collection: { state: "failed", path: "/home/runs/artifacts", report: null, error: "A mandatory artifact could not be collected." },
  publication: { state: "failed", repository: "owner/results", branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null, error: "Simulated publication failure" },
  error: "the launch failed"
})

test("a run record with every field and one with only the required fields are both run records", () => {
  expect(isRunRecord(record())).toBe(true)
  expect(isRunRecord(finished())).toBe(true)
})

test("a run record with the version 0.2.0-experimental of an earlier build is a run record", () => {
  expect(isRunRecord({ ...record(), ultrafuzz_version: "0.2.0-experimental" })).toBe(true)
  expect(isRunRecord({ ...finished(), ultrafuzz_version: "0.2.0-experimental" })).toBe(true)
  expect(isRunRecord({ ...record(), ultrafuzz_version: 2 })).toBe(false)
})

test("a run record with the provider and the auth mode of its route and one without them are both run records, and a provider or a mode that no route has is refused", () => {
  const routed = (route: unknown) => ({ ...record(), harness: { ...record().harness, ...Object(route) } })
  expect(isRunRecord(record())).toBe(true)
  expect(Object.keys(record().harness)).toEqual(["name", "model"])
  for (const provider of ["openrouter", "openai", "anthropic"]) {
    for (const auth of ["api-key", "subscription"]) expect([provider, auth, isRunRecord(routed({ provider, auth }))]).toEqual([provider, auth, true])
  }
  expect(isRunRecord(routed({ provider: "openai" }))).toBe(true)
  expect(isRunRecord(routed({ auth: "api-key" }))).toBe(true)
  expect(isRunRecord(routed({ provider: undefined, auth: undefined }))).toBe(true)
  expect(isRunRecord(routed({ provider: "google", auth: "api-key" }))).toBe(false)
  expect(isRunRecord(routed({ provider: "openai", auth: "oauth" }))).toBe(false)
  expect(isRunRecord(routed({ provider: "openai", auth: null }))).toBe(false)
})

test("a key that this version does not know is no fault, at any depth", () => {
  const newer = { ...record(), added_later: { n: 1 }, usage: { ...record().usage, cache_tokens: 7 }, executor: { ...record().executor, gpu: "none" } }
  expect(isRunRecord(newer)).toBe(true)
})

test("a usage with the token split and one with only the four keys of an earlier record are both run records, and a part of the split that is no number is refused", () => {
  const split = { uncached_input_tokens: 4, cached_input_tokens: 5, cache_write_input_tokens: 1, reasoning_output_tokens: 7 }
  const withSplit = (changes: object) => ({ ...finished(), usage: { ...finished().usage, ...split, ...changes } })
  expect(Object.keys(finished().usage)).toEqual(["input_tokens", "output_tokens", "cost_usd", "cost_provenance"])
  expect(isRunRecord(finished())).toBe(true)
  expect(isRunRecord(withSplit({}))).toBe(true)
  expect(isRunRecord(withSplit({ uncached_input_tokens: null, cached_input_tokens: null, cache_write_input_tokens: null, reasoning_output_tokens: null }))).toBe(true)
  for (const key of Object.keys(split)) {
    expect([key, isRunRecord(withSplit({ [key]: "7" }))]).toEqual([key, false])
    expect([key, isRunRecord(withSplit({ [key]: Number.NaN }))]).toEqual([key, false])
  }
})

test("an optional field may hold undefined, as the record of a launch does for a repository without a scope", () => {
  const launched = { ...record(), source: { ...record().source, scope: undefined }, harness: { ...record().harness, effort: undefined, version: undefined }, error: undefined, redactions: undefined }
  expect(isRunRecord(launched)).toBe(true)
})

test("a record can say why a run without a report got no continuation, in one of three words, and a record without the key is a record", () => {
  for (const reason of ["no-session", "cancelled", "insufficient-time"]) expect(isRunRecord({ ...record(), continuation_skipped: reason })).toBe(true)
  for (const other of ["no-report", "", null, true]) expect(isRunRecord({ ...record(), continuation_skipped: other })).toBe(false)
  expect(["continuation_skipped" in record(), isRunRecord(record())]).toEqual([false, true])
})

test("a Modal record with the ID of its Volume and one from before that ID was recorded are both run records, and a Volume ID that is no text is none", () => {
  const modal = finished().executor
  expect(isRunRecord({ ...finished(), executor: { ...modal, volume_id: "vo-0123456789" } })).toBe(true)
  expect("volume_id" in modal).toBe(false)
  expect(isRunRecord({ ...finished(), executor: modal })).toBe(true)
  expect(isRunRecord({ ...finished(), executor: { ...modal, volume_id: 7 } })).toBe(false)
})

const removed = { state: "deleted", attempted_at: "2026-11-12T08:00:00.000Z", deleted_at: "2026-11-12T08:00:00.000Z", retention_days: 7, resources: [{ kind: "modal-volume", name: ID, id: "vo-0123456789", outcome: "deleted" }] }

const notRemoved = {
  state: "failed",
  attempted_at: "2026-11-12T08:00:00.000Z",
  deleted_at: null,
  retention_days: 0.5,
  resources: [
    { kind: "docker-container", name: `ultrafuzz-${ID}`, id: null, outcome: "absent" },
    { kind: "docker-volume", name: `ultrafuzz-${ID}`, id: `ultrafuzz-${ID}@2026-11-03T12:00:00Z`, outcome: "retained", error: "volume is in use" }
  ],
  error: "volume is in use"
}

test("a record with the outcome of a cleanup, removed or failed, is a run record, and a block with a missing or wrong field is none", () => {
  expect(isRunRecord({ ...finished(), cleanup: removed })).toBe(true)
  expect(isRunRecord({ ...finished(), cleanup: notRemoved })).toBe(true)
  expect(isRunRecord({ ...finished(), cleanup: { ...removed, later_key: 1, resources: [{ ...removed.resources[0], later_key: 1 }] } })).toBe(true)
  const { attempted_at: _at, ...withoutTime } = removed
  const wrong: ReadonlyArray<unknown> = [
    "deleted",
    null,
    withoutTime,
    { ...removed, state: "absent" },
    { ...removed, deleted_at: 5 },
    { ...removed, retention_days: "7" },
    { ...removed, retention_days: Number.NaN },
    { ...removed, resources: null },
    { ...removed, resources: [{ ...removed.resources[0], kind: "modal-sandbox" }] },
    { ...removed, resources: [{ ...removed.resources[0], outcome: "kept" }] },
    { ...removed, resources: [{ kind: "modal-volume", name: ID, outcome: "deleted" }] },
    { ...notRemoved, error: 5 }
  ]
  expect(wrong.map((cleanup) => isRunRecord({ ...finished(), cleanup }))).toEqual(wrong.map(() => false))
})

test("the cleanup block is checked in place: the schema changes none of its values and keeps the order of its keys", () => {
  for (const cleanup of [removed, notRemoved]) {
    const value = { ...finished(), cleanup }
    const decoded = Schema.decodeUnknownSync(RunRecord)(value)
    expect<unknown>(decoded).toEqual(value)
    expect(JSON.stringify(Schema.encodeSync(RunRecord)(decoded).cleanup)).toBe(JSON.stringify(cleanup))
  }
})

const SOURCE = { kind: "source" }
const BUILT = { kind: "bundle", commit: "e".repeat(40), tree: "clean" }
const BUILT_FROM_CHANGES = { kind: "bundle", commit: "e".repeat(40), tree: "modified" }
const BUILT_WITHOUT_COMMIT = { kind: "bundle", commit: null }
const WORKER_SHA256 = "f".repeat(64)

test("a record with the build of ultrafuzz, of each kind and with or without the build of the worker, and a record from before the key existed are run records", () => {
  expect(["ultrafuzz_build" in record(), isRunRecord(record()), isRunRecord(finished())]).toEqual([false, true, true])
  for (const command_line of [SOURCE, BUILT, BUILT_FROM_CHANGES, BUILT_WITHOUT_COMMIT]) {
    expect([command_line, isRunRecord({ ...record(), ultrafuzz_build: { command_line, worker_sha256: "" } })]).toEqual([command_line, true])
    for (const worker of [SOURCE, BUILT, BUILT_FROM_CHANGES, BUILT_WITHOUT_COMMIT]) {
      expect([worker, isRunRecord({ ...finished(), ultrafuzz_build: { command_line, worker_sha256: WORKER_SHA256, worker } })]).toEqual([worker, true])
    }
  }
  expect(isRunRecord({ ...record(), ultrafuzz_build: { command_line: { ...BUILT, later_key: 1 }, worker_sha256: "", later_key: 1 } })).toBe(true)
})

test("a build of ultrafuzz with a missing part, with a commit that has no tree state or with a word that is no kind is no part of a run record", () => {
  const launched = { command_line: BUILT, worker_sha256: WORKER_SHA256 }
  const wrong: ReadonlyArray<unknown> = [
    null,
    "e".repeat(40),
    {},
    { command_line: BUILT },
    { worker_sha256: WORKER_SHA256 },
    { ...launched, worker_sha256: null },
    { ...launched, command_line: "source" },
    { ...launched, command_line: {} },
    { ...launched, command_line: { kind: "image" } },
    { ...launched, command_line: { kind: "bundle" } },
    { ...launched, command_line: { kind: "bundle", commit: "e".repeat(40) } },
    { ...launched, command_line: { kind: "bundle", commit: "e".repeat(40), tree: "dirty" } },
    { ...launched, command_line: { kind: "bundle", commit: 7, tree: "clean" } },
    { ...launched, worker: null },
    { ...launched, worker: { kind: "bundle", commit: "e".repeat(40), tree: true } }
  ]
  expect(wrong.map((ultrafuzz_build) => isRunRecord({ ...record(), ultrafuzz_build }))).toEqual(wrong.map(() => false))
})

test("the build of ultrafuzz is checked in place: the schema changes none of its values and keeps the order of its keys", () => {
  for (const worker of [SOURCE, BUILT_FROM_CHANGES, BUILT_WITHOUT_COMMIT]) {
    const ultrafuzz_build = { command_line: BUILT, worker_sha256: WORKER_SHA256, worker }
    const value = { ...finished(), ultrafuzz_build }
    const decoded = Schema.decodeUnknownSync(RunRecord)(value)
    expect<unknown>(decoded).toEqual(value)
    expect(JSON.stringify(Schema.encodeSync(RunRecord)(decoded).ultrafuzz_build)).toBe(JSON.stringify(ultrafuzz_build))
  }
})

test("a value with a wrong or missing field is no run record", () => {
  const { executor: _executor, ...withoutExecutor } = record()
  const { usage: _usage, ...withoutUsage } = record()
  const wrong: ReadonlyArray<unknown> = [
    null,
    "a record",
    [],
    withoutExecutor,
    withoutUsage,
    { ...record(), schema: "ultrafuzz.run.v1" },
    { ...record(), id: "../escape" },
    { ...record(), state: "paused" },
    { ...record(), status: "unknown" },
    { ...record(), end: "killed" },
    { ...record(), exit_code: "0" },
    { ...record(), created_at: 5 },
    { ...record(), started_at: undefined },
    { ...record(), inputs: null },
    { ...record(), omitted: [{ path: "raw/link" }] },
    { ...record(), harness: { name: "cursor", model: "m" } },
    { ...record(), executor: { ...record().executor, name: "kubernetes" } },
    { ...record(), executor: { ...record().executor, container_name: undefined } },
    { ...record(), executor: { ...record().executor, timeout_seconds: Number.NaN } },
    { ...record(), collection: { state: "pending", path: null } },
    { ...record(), collection: { state: "skipped", path: null, report: null } },
    { ...record(), publication: { ...record().publication, state: "merged" } },
    { ...record(), continuation: { trigger: "missing-report" } },
    { ...record(), usage: { ...record().usage, cost_usd: "0.5" } },
    Promise.resolve(record())
  ]
  expect(wrong.map((value) => isRunRecord(value))).toEqual(wrong.map(() => false))
})

test("the run record schema changes no value, so a record that is checked in place is the record that the schema describes", () => {
  for (const value of [record(), finished()]) {
    const decoded = Schema.decodeUnknownSync(RunRecord)(value)
    expect(decoded).toEqual(value)
    expect(Schema.encodeSync(RunRecord)(decoded)).toEqual(value)
  }
})

test("a worker job is a run record with the deadline and the paths of the run", () => {
  const job = { record: finished(), deadline_at: "2026-11-03T18:00:00Z", workspace: "/run-data/workspace", output_dir: "/run-data/outputs", profile_dir: "/run-data/profile", reference_dir: "/run-data/reference", prompt_path: "/run-data/prompt.txt" }
  expect(isWorkerJob(job)).toBe(true)
  expect(isWorkerJob({ ...job, deadline_at: undefined })).toBe(false)
  expect(isWorkerJob({ ...job, record: { ...job.record, state: "paused" } })).toBe(false)
})

test("a schema that changes a value or adds a brand cannot be checked in place", () => {
  // @ts-expect-error: the encoded form of this schema is a string and its type is a number
  const fromText = checked(Schema.FiniteFromString)
  // @ts-expect-error: a brand makes the type differ from the encoded form
  const branded = checked(Schema.String.pipe(Schema.brand("RunId")))
  expect([typeof fromText, typeof branded]).toEqual(["function", "function"])
})
