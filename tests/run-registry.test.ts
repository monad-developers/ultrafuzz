import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, ManagedRuntime, PlatformError } from "effect"
import { TestConsole } from "effect/testing"
import lockfile from "proper-lockfile"
import { Workspace } from "../src/config"
import { WorkspaceHome } from "../src/home"
import { RunBusy, RunRegistry } from "../src/store"
import { Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { heldByAnotherProcess } from "./support/lock-holder"
import { listedLastNameFirst } from "./support/listing"
import { registryAt, temporaryDirectory, workspaceAt } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)
const withChildren = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))


const ID = "20261103-120000-aabbccdd"

const record = (id = ID, created_at = "2026-11-03T12:00:00Z"): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/stateful-fuzzing", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "prepared",
  status: "pending",
  end: null,
  exit_code: null,
  created_at,
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  redactions: 0,
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/test/runs/${id}`, pr_url: null }
})

const fromANewerVersion = `{
  "zzz_added_later": [1, 2],
  "id": "${ID}",
  "schema": "ultrafuzz.run.v2",
  "usage": { "cost_provenance": "unknown", "cost_usd": null, "output_tokens": null, "input_tokens": null, "cache_tokens": 7 },
  "label": "test",
  "state": "prepared",
  "executor": {
    "runtime_id": null,
    "name": "docker",
    "volume_name": "ultrafuzz-${ID}",
    "container_name": "ultrafuzz-${ID}",
    "timeout_seconds": 3600,
    "memory_mib": 1024,
    "cpu": 1,
    "gpu": "none"
  },
  "status": "pending",
  "ultrafuzz_version": "0.3.0",
  "source": { "commit": "", "repository": "https://github.com/example/source" },
  "profile": { "sha256": "", "name": "v2/stateful-fuzzing" },
  "harness": { "model": "example/model", "name": "opencode" },
  "end": null,
  "exit_code": null,
  "created_at": "2026-11-03T12:00:00Z",
  "started_at": null,
  "finished_at": null,
  "last_observed_at": null,
  "session_id": null,
  "continuation": null,
  "inputs": [],
  "omitted": [],
  "collection": { "report": null, "path": null, "state": "pending" },
  "publication": { "pr_url": null, "pr_number": 9, "path": "attempts/test/runs/${ID}", "branch": "ultrafuzz/${ID}", "repository": null, "state": "disabled" },
  "added_later": { "n": 1 }
}
`

const mode = Effect.fn("mode")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return ((yield* fs.stat(path)).mode & 0o777).toString(8)
})

const runDirectory = (home: string, id = ID) => join(home, "runs", id)

const entries = Effect.fn("entries")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.readDirectory(directory)).sort()
})

const notFound = (home: string, id = ID) => `Run ${id} was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`

live("a record is written as JSON with two spaces, in the key order of the object, with a final newline", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    expect(yield* fs.readFileString(join(runDirectory(home), "run.json"))).toBe(`${JSON.stringify(record(), null, 2)}\n`)
    expect(yield* runs.read(ID)).toEqual(record())
  }))

live("the helpers for a second workspace work on that workspace inside the runtime of a first workspace", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const first = yield* temporaryDirectory
    const second = join(yield* temporaryDirectory, "second")
    const runtimeOfTheFirst = ManagedRuntime.make(
      Layer.provide(Layer.mergeAll(RunRegistry.layer, Workspace.layer), Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(first)))
    )
    yield* Effect.addFinalizer(() => runtimeOfTheFirst.disposeEffect)
    const inTheSecond = Effect.gen(function*() {
      yield* (yield* workspaceAt(second)).init
      yield* (yield* registryAt(second)).write(record())
    })
    yield* Effect.flatMap(runtimeOfTheFirst.contextEffect, (context) => Effect.provide(inTheSecond, context))
    expect(yield* fs.exists(join(second, "ultrafuzz.toml"))).toBe(true)
    expect(yield* fs.exists(join(runDirectory(second), "run.json"))).toBe(true)
    expect(yield* fs.exists(join(first, "runs"))).toBe(false)
  }))

live("an update keeps the key order of the file and the keys that this version does not know", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* fs.makeDirectory(runDirectory(home), { recursive: true })
    yield* fs.writeFileString(join(runDirectory(home), "run.json"), fromANewerVersion)
    const updated = yield* runs.update(ID, (current) => ({ ...current, state: "running" }))
    expect(updated.state).toBe("running")
    const expected: unknown = JSON.parse(fromANewerVersion.replace('"state": "prepared"', '"state": "running"'))
    expect(yield* fs.readFileString(join(runDirectory(home), "run.json"))).toBe(`${JSON.stringify(expected, null, 2)}\n`)
  }))

live("a record without the first end of a continued harness call is read", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const continued: RunRecord = { ...record(), continuation: { trigger: "missing-report", sent_at: "2026-11-03T13:00:00Z", minutes_left: 30, exit_code: 0, report_after: true } }
    yield* runs.write(continued)
    expect((yield* runs.read(ID)).continuation).toEqual({ trigger: "missing-report", sent_at: "2026-11-03T13:00:00Z", minutes_left: 30, exit_code: 0, report_after: true })
  }))

const onlyTheCheckedProperties = {
  id: ID,
  schema: "ultrafuzz.run.v2",
  state: "finished",
  status: "failed",
  label: "bare",
  created_at: "2026-11-03T12:00:00Z",
  source: { repository: "r" },
  publication: {},
  usage: {},
  executor: { name: "docker", volume_name: "v" },
  collection: { state: "pending" }
}

const stored = Effect.fn("stored")(function*(home: string, value: unknown) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(runDirectory(home), { recursive: true })
  yield* fs.writeFileString(join(runDirectory(home), "run.json"), JSON.stringify(value))
})

live("a record with only the properties that the registry checks is read, listed, written and updated, and it gets no other property", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* stored(home, onlyTheCheckedProperties)
    const read = yield* runs.read(ID)
    expect<unknown>(read).toEqual(onlyTheCheckedProperties)
    expect<unknown>(yield* runs.list).toEqual([onlyTheCheckedProperties])
    yield* runs.write(read)
    expect(yield* fs.readFileString(join(runDirectory(home), "run.json"))).toBe(`${JSON.stringify(onlyTheCheckedProperties, null, 2)}\n`)
    const updated = yield* runs.update(ID, (current) => ({ ...current, label: "renamed" }))
    expect<unknown>(updated).toEqual({ ...onlyTheCheckedProperties, label: "renamed" })
    expect(yield* fs.readFileString(join(runDirectory(home), "run.json"))).toBe(`${JSON.stringify({ ...onlyTheCheckedProperties, label: "renamed" }, null, 2)}\n`)
  }))

live("a property that the registry does not check can have any value", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const unchecked = {
      ...record(),
      ultrafuzz_version: null,
      harness: { name: "another-harness", model: "example/model", effort: 5 },
      end: "killed",
      exit_code: "1",
      inputs: null,
      usage: true,
      publication: "none",
      collection: { state: "pending" },
      executor: { name: "modal", volume_name: ID }
    }
    yield* stored(home, unchecked)
    const read = yield* runs.read(ID)
    expect<unknown>(read).toEqual(unchecked)
    yield* runs.write(read)
    expect<unknown>(yield* runs.update(ID, (current) => current)).toEqual(unchecked)
  }))

live("a record with a fault in a property that the registry checks is refused", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const { schema: _schema, ...withoutSchema } = onlyTheCheckedProperties
    const { label: _label, ...withoutLabel } = onlyTheCheckedProperties
    const { source: _source, ...withoutSource } = onlyTheCheckedProperties
    const { publication: _publication, ...withoutPublication } = onlyTheCheckedProperties
    const { usage: _usage, ...withoutUsage } = onlyTheCheckedProperties
    const { executor: _executor, ...withoutExecutor } = onlyTheCheckedProperties
    const { collection: _collection, ...withoutCollection } = onlyTheCheckedProperties
    const faulty: ReadonlyArray<unknown> = [
      null,
      [],
      "a record",
      { ...onlyTheCheckedProperties, id: "20261103-120000-eeeeeeee" },
      { ...onlyTheCheckedProperties, schema: "ultrafuzz.run.v1" },
      withoutSchema,
      { ...onlyTheCheckedProperties, state: "paused" },
      { ...onlyTheCheckedProperties, status: "unknown" },
      { ...onlyTheCheckedProperties, label: 1 },
      withoutLabel,
      { ...onlyTheCheckedProperties, created_at: null },
      withoutSource,
      { ...onlyTheCheckedProperties, source: null },
      { ...onlyTheCheckedProperties, source: { repository: 1 } },
      withoutPublication,
      { ...onlyTheCheckedProperties, publication: null },
      { ...onlyTheCheckedProperties, publication: "" },
      withoutUsage,
      { ...onlyTheCheckedProperties, usage: 0 },
      { ...onlyTheCheckedProperties, usage: false },
      withoutExecutor,
      { ...onlyTheCheckedProperties, executor: { name: "kubernetes", volume_name: "v" } },
      { ...onlyTheCheckedProperties, executor: { name: "docker", volume_name: 1 } },
      { ...onlyTheCheckedProperties, executor: { name: "docker" } },
      withoutCollection,
      { ...onlyTheCheckedProperties, collection: { state: "skipped" } },
      { ...onlyTheCheckedProperties, collection: {} }
    ]
    const refusals = yield* Effect.forEach(faulty, (value) => Effect.andThen(stored(home, value), Effect.flip(runs.read(ID))), { concurrency: 1 })
    expect(refusals.map((refusal) => refusal.message)).toEqual(faulty.map(() => `Invalid run record: ${ID}`))
  }))

live("the registry and a run directory are open to the owner only, and a record is readable by the owner only", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    expect(yield* mode(join(home, "runs"))).toBe("700")
    expect(yield* mode(runDirectory(home))).toBe("700")
    expect(yield* mode(join(runDirectory(home), "run.json"))).toBe("600")
  }))

live("an operation holds the directory operation.lock, an update holds registry.lock, and only the record is left", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const duringOperation = yield* Effect.scoped(Effect.andThen(runs.operation(ID), entries(runDirectory(home))))
    expect(duringOperation).toEqual(["operation.lock", "run.json"])
    const duringUpdate: Array<string> = []
    yield* runs.update(ID, (current) => {
      duringUpdate.push(...readdirSync(runDirectory(home)).sort())
      return current
    })
    expect(duringUpdate).toEqual(["registry.lock", "run.json"])
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

live("an update of a run whose registry lock is held gives up after about a second, in the words of the lock", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const file = join(runDirectory(home), "registry")
    yield* Effect.acquireRelease(Effect.promise(() => lockfile.lock(file, { realpath: false })), (release) => Effect.promise(() => release()))
    const started = performance.now()
    const error = yield* Effect.flip(runs.update(ID, (current) => ({ ...current, state: "running" })))
    const waited = performance.now() - started
    expect(error.message).toBe("Lock file is already being held")
    expect(waited).toBeGreaterThanOrEqual(900)
    expect(waited).toBeLessThan(5000)
    expect((yield* runs.read(ID)).state).toBe("prepared")
  }))

withChildren("an update gives up after about a second while another process holds the registry lock through the lock library itself, and goes through after the release", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const holder = yield* heldByAnotherProcess(join(runDirectory(home), "registry"))
    const started = performance.now()
    const error = yield* Effect.flip(runs.update(ID, (current) => ({ ...current, state: "running" })))
    const waited = performance.now() - started
    expect(error).toBeInstanceOf(RunBusy)
    expect(error.message).toBe("Lock file is already being held")
    expect(waited).toBeGreaterThanOrEqual(900)
    expect(waited).toBeLessThan(5000)
    expect((yield* runs.read(ID)).state).toBe("prepared")
    expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
    expect((yield* runs.update(ID, (current) => ({ ...current, state: "running" }))).state).toBe("running")
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

withChildren("an update and an operation wait for another process that releases the lock in time", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    for (const name of ["registry", "operation"] as const) {
      const holder = yield* heldByAnotherProcess(join(runDirectory(home), name))
      const waiter = yield* Effect.forkScoped(
        name === "registry" ? runs.update(ID, (current) => ({ ...current, label: "after the wait" })) : Effect.scoped(Effect.andThen(runs.operation(ID), runs.read(ID)))
      )
      yield* Effect.sleep("300 millis")
      expect(waiter.pollUnsafe()).toBeUndefined()
      expect(yield* entries(runDirectory(home))).toEqual([`${name}.lock`, "run.json"])
      expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
      expect((yield* Fiber.join(waiter)).label).toBe("after the wait")
    }
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

live("runs are listed newest first, and of two runs of one time the larger ID first", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const written = [
      record("20261103-120000-00000001", "2026-11-03T12:00:00Z"),
      record("20261105-120000-00000002", "2026-11-05T12:00:00Z"),
      record("20261104-120000-0000000a", "2026-11-04T12:00:00Z"),
      record("20261104-120000-0000000b", "2026-11-04T12:00:00Z"),
      record("20261101-120000-0000000c", "2026-11-06T12:00:00Z")
    ]
    yield* Effect.forEach(written, (run) => runs.write(run), { concurrency: 1 })
    expect((yield* runs.list).map((run) => run.id)).toEqual([
      "20261101-120000-0000000c",
      "20261105-120000-00000002",
      "20261104-120000-0000000b",
      "20261104-120000-0000000a",
      "20261103-120000-00000001"
    ])
  }))

live("a workspace without a registry has no runs", () =>
  Effect.gen(function*() {
    const runs = yield* registryAt(yield* temporaryDirectory)
    expect(yield* runs.list).toEqual([])
  }))

live("the list ignores names that are no run IDs and skips a run directory that has no record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    yield* fs.makeDirectory(join(home, "runs", "20261103-130000-00000000"))
    yield* fs.makeDirectory(join(home, "runs", "notes"))
    yield* fs.writeFileString(join(home, "runs", ".DS_Store"), "")
    expect((yield* runs.list).map((run) => run.id)).toEqual([ID])
  }))

live("a file with the name of a run fails the list", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    yield* fs.writeFileString(join(home, "runs", "20261103-130000-00000000"), "")
    expect((yield* Effect.flip(runs.list)).message).toBe("Invalid run registry directory: 20261103-130000-00000000")
  }))

live("of two entries of the registry that are wrong, the list fails with the one whose name is first, not with the one that the file system lists first", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const first = "20261103-130000-00000000"
    const second = "20261103-140000-00000000"
    yield* fs.makeDirectory(join(home, "runs"))
    yield* fs.writeFileString(join(home, "runs", second), "")
    yield* fs.writeFileString(join(home, "runs", first), "")
    const listed = Effect.provide(RunRegistry.use((runs) => runs.list), Layer.provide(RunRegistry.layer, Layer.mergeAll(listedLastNameFirst, WorkspaceHome.at(home))))
    expect((yield* Effect.flip(listed)).message).toBe(`Invalid run registry directory: ${first}`)
  }))

const listedWithErrorLines = (runs: RunRegistry["Service"]) =>
  Effect.gen(function*() {
    const ids = (yield* runs.list).map((run) => run.id)
    return { ids, lines: (yield* TestConsole.errorLines).map(String) }
  }).pipe(Effect.provide(TestConsole.layer))

const leftOut = (id: string, detail: string): string => `Run ${id}: the record cannot be read (${detail}). The list does not show this run.`

live("a record that is damaged is left out of the list with one line on standard error, and the other records are listed", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const other = "20261103-130000-00000000"
    const third = "20261103-140000-00000000"
    yield* runs.write(record(other))
    yield* runs.write(record(third, "2026-11-03T14:00:00Z"))
    expect(yield* listedWithErrorLines(runs)).toEqual({ ids: [third, other, ID], lines: [] })
    yield* fs.writeFileString(join(runDirectory(home, other), "run.json"), JSON.stringify({ ...record(other), state: "paused" }))
    expect(yield* listedWithErrorLines(runs)).toEqual({ ids: [third, ID], lines: [leftOut(other, `Invalid run record: ${other}`)] })
    yield* fs.writeFileString(join(runDirectory(home, third), "run.json"), '{"schema":')
    expect(yield* listedWithErrorLines(runs)).toEqual({
      ids: [ID],
      lines: [leftOut(other, `Invalid run record: ${other}`), leftOut(third, "JSON Parse error: Unexpected EOF")]
    })
  }))

live("the line for a record that cannot be read does not show a secret of the environment that the parser quotes from the file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    yield* withEnvironment({ ULTRAFUZZ_LIST_TEST_TOKEN: "asecretofthelisttest123" })
    yield* fs.writeFileString(join(runDirectory(home), "run.json"), "asecretofthelisttest123")
    expect((yield* Effect.flip(runs.read(ID))).message).toBe('JSON Parse error: Unexpected identifier "asecretofthelisttest123"')
    expect(yield* listedWithErrorLines(runs)).toEqual({ ids: [], lines: [leftOut(ID, 'JSON Parse error: Unexpected identifier "[REDACTED]"')] })
  }))

live("a record that is a symbolic link is left out of the list with one line on standard error", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const elsewhere = join(yield* temporaryDirectory, "run.json")
    yield* fs.rename(join(runDirectory(home), "run.json"), elsewhere)
    yield* fs.symlink(elsewhere, join(runDirectory(home), "run.json"))
    expect(yield* listedWithErrorLines(runs)).toEqual({ ids: [], lines: [leftOut(ID, `Run record must not be a symlink: ${ID}`)] })
  }))

live("a record that is not JSON is refused in the words of the JSON parser", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    yield* fs.writeFileString(join(runDirectory(home), "run.json"), '{"schema":')
    expect((yield* Effect.flip(runs.read(ID))).message).toBe("JSON Parse error: Unexpected EOF")
  }))

live("a record that starts with a byte order mark is refused in the words of the JSON parser, and an update leaves the file as it is", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const path = join(runDirectory(home), "run.json")
    const marked = `\uFEFF${yield* fs.readFileString(path)}`
    yield* fs.writeFileString(path, marked)
    const refusal = "JSON Parse error: Unrecognized token '\uFEFF'"
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(refusal)
    expect(yield* listedWithErrorLines(runs)).toEqual({ ids: [], lines: [leftOut(ID, refusal)] })
    expect((yield* Effect.flip(runs.update(ID, (current) => ({ ...current, state: "running" })))).message).toBe(refusal)
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(path))).toBe(marked)
  }))

live("a record that is a symbolic link is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const elsewhere = join(yield* temporaryDirectory, "run.json")
    yield* fs.rename(join(runDirectory(home), "run.json"), elsewhere)
    yield* fs.symlink(elsewhere, join(runDirectory(home), "run.json"))
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(`Run record must not be a symlink: ${ID}`)
  }))

live("a registry that is a symbolic link is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const elsewhere = yield* temporaryDirectory
    yield* fs.symlink(elsewhere, join(home, "runs"))
    const refusal = `Run registry path must be a directory, not a symlink: ${join(home, "runs")}`
    expect((yield* Effect.flip(runs.write(record()))).message).toBe(refusal)
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(refusal)
    expect((yield* Effect.flip(runs.list)).message).toBe(refusal)
  }))

live("a run that the registry does not have is not found, in one sentence that names the registry", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(notFound(home))
    yield* fs.makeDirectory(join(home, "runs"))
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(notFound(home))
    yield* fs.makeDirectory(runDirectory(home))
    expect((yield* Effect.flip(runs.read(ID))).message).toBe(notFound(home))
  }))

live("a run ID of another form is refused before the registry is read", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const refused = ["../escape", "20261103-120000-AABBCCDD", "20261103-120000-aabbccdd/..", ""]
    for (const id of refused) {
      expect((yield* Effect.flip(runs.read(id))).message).toBe(`Invalid run ID: ${id}`)
      expect((yield* Effect.flip(runs.update(id, (current) => current))).message).toBe(`Invalid run ID: ${id}`)
      expect((yield* Effect.flip(Effect.scoped(runs.operation(id)))).message).toBe(`Invalid run ID: ${id}`)
      expect((yield* Effect.flip(runs.write({ ...record(), id }))).message).toBe(`Invalid run ID: ${id}`)
    }
    expect(yield* entries(home)).toEqual([])
    // @ts-expect-error: the ID of a record is a string
    const withoutId = yield* Effect.flip(runs.write({ ...record(), id: undefined }))
    expect(withoutId.message).toBe("Invalid run ID: undefined")
  }))

live("an update of a run that the registry does not have fails and leaves an empty run directory", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    expect((yield* Effect.flip(runs.update(ID, (current) => current))).message).toBe(notFound(home))
    expect(yield* entries(runDirectory(home))).toEqual([])
  }))

live("an operation on a run that the registry does not have fails and leaves nothing, and an operation on a new run makes its directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    expect((yield* Effect.flip(Effect.scoped(runs.operation(ID)))).message).toBe(notFound(home))
    expect(yield* fs.exists(join(home, "runs"))).toBe(false)
    const during = yield* Effect.scoped(Effect.andThen(runs.operationOnNewRun(ID), entries(runDirectory(home))))
    expect(during).toEqual(["operation.lock"])
    expect(yield* mode(join(home, "runs"))).toBe("700")
    expect(yield* mode(runDirectory(home))).toBe("700")
    expect(yield* entries(runDirectory(home))).toEqual([])
  }))

live("an update function runs once, and the record that it returns is the one that is written and returned", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const seen: Array<RunRecord> = []
    const next = { ...record(), label: "renamed" }
    const returned = yield* runs.update(ID, (current) => {
      seen.push(current)
      return next
    })
    expect(seen).toEqual([record()])
    expect(returned).toBe(next)
    expect(yield* runs.read(ID)).toEqual(next)
  }))

live("an update function that returns a promise is refused", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    // @ts-expect-error: an update function is synchronous, so that no network call holds the registry lock
    const refusal = yield* Effect.flip(runs.update(ID, async (current) => ({ ...current, state: "running" })))
    expect(refusal.message).toBe(`Invalid run record: ${ID}`)
    expect(yield* runs.read(ID)).toEqual(record())
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

live("an update to a record that is not valid, or that has another ID, is refused and nothing is written", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const renamed = yield* Effect.flip(runs.update(ID, (current) => ({ ...current, id: "20261103-120000-eeeeeeee" })))
    expect(renamed.message).toBe(`Invalid run record: ${ID}`)
    // @ts-expect-error: paused is no state of a run
    const paused = yield* Effect.flip(runs.update(ID, (current) => ({ ...current, state: "paused" })))
    expect(paused.message).toBe(`Invalid run record: ${ID}`)
    expect(yield* runs.read(ID)).toEqual(record())
  }))

live("an update function that throws releases the lock and writes nothing", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const exit = yield* Effect.exit(runs.update(ID, () => {
      throw new Error("the update function failed")
    }))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
    expect((yield* runs.update(ID, (current) => ({ ...current, state: "running" }))).state).toBe("running")
  }))

live("a write replaces the record of a run without reading it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    yield* fs.writeFileString(join(runDirectory(home), "run.json"), '{"schema":')
    yield* runs.write({ ...record(), state: "running" })
    expect((yield* runs.read(ID)).state).toBe("running")
  }))

live("a write whose rename fails removes its temporary file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* fs.makeDirectory(join(runDirectory(home), "run.json"), { recursive: true })
    const exit = yield* Effect.exit(runs.write(record()))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

const refusedBySystem = (refusal: { readonly method: string; readonly code: string; readonly sentence: string }): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: refusal.method,
    cause: Object.assign(new Error(refusal.sentence), { code: refusal.code })
  })

const isTemporaryRecord = (path: string): boolean => /^\.run-.+\.tmp$/.test(basename(path))

live("a temporary file that cannot be removed replaces neither the failure of the write nor a record that was written", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const refusals = { write: true }
    const whoseRemovalIsRefused: FileSystem.FileSystem = {
      ...fs,
      writeFileString: (path, text, options) =>
        refusals.write && isTemporaryRecord(path)
          ? Effect.fail(refusedBySystem({ method: "writeFile", code: "ENOSPC", sentence: "ENOSPC: no space left on device, write" }))
          : fs.writeFileString(path, text, options),
      remove: (path, options) =>
        isTemporaryRecord(path)
          ? Effect.fail(refusedBySystem({ method: "remove", code: "EACCES", sentence: `EACCES: permission denied, rm '${path}'` }))
          : fs.remove(path, options)
    }
    const services = Layer.provide(RunRegistry.layer, Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, whoseRemovalIsRefused), WorkspaceHome.at(home)))
    const runs = yield* Effect.provide(Effect.map(RunRegistry, (registry) => registry), services)
    const failure = yield* Effect.flip(runs.write(record()))
    expect(failure).toMatchObject({ _tag: "FileSystemFailure", message: "ENOSPC: no space left on device, write", code: "ENOSPC" })
    refusals.write = false
    yield* runs.write({ ...record(), state: "running" })
    expect((yield* runs.read(ID)).state).toBe("running")
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

live("an interruption between the write of the temporary file and its rename does not cut the write: the new record is in place", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const plain = yield* registryAt(home)
    yield* plain.write(record())
    const renameReached = yield* Deferred.make<void>()
    const renameAllowed = yield* Deferred.make<void>()
    const whoseRenameWaits: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) => Deferred.succeed(renameReached, undefined).pipe(Effect.andThen(Deferred.await(renameAllowed)), Effect.andThen(fs.rename(from, to)))
    }
    const services = Layer.provide(RunRegistry.layer, Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, whoseRenameWaits), WorkspaceHome.at(home)))
    const runs = yield* Effect.provide(Effect.map(RunRegistry, (registry) => registry), services)
    const writer = yield* Effect.forkChild(runs.write({ ...record(), state: "running" }))
    yield* Deferred.await(renameReached)
    const interruption = yield* Effect.forkChild(Fiber.interrupt(writer))
    yield* Effect.sleep("50 millis")
    expect(writer.pollUnsafe()).toBeUndefined()
    yield* Deferred.succeed(renameAllowed, undefined)
    yield* Fiber.join(interruption)
    expect((yield* plain.read(ID)).state).toBe("running")
    expect(yield* entries(runDirectory(home))).toEqual(["run.json"])
  }))

live("a write of a record without its executor or its collection, or with an executor that is none, is refused", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const { executor: _executor, ...withoutExecutor } = record()
    const { collection: _collection, ...withoutCollection } = record()
    // @ts-expect-error: a run record has an executor
    const first = yield* Effect.flip(runs.write(withoutExecutor))
    // @ts-expect-error: a run record has a collection
    const second = yield* Effect.flip(runs.write(withoutCollection))
    // @ts-expect-error: kubernetes is no executor
    const third = yield* Effect.flip(runs.write({ ...record(), executor: { ...record().executor, name: "kubernetes" } }))
    expect([first.message, second.message, third.message]).toEqual([`Invalid run record: ${ID}`, `Invalid run record: ${ID}`, `Invalid run record: ${ID}`])
    expect(yield* runs.list).toEqual([])
  }))

live("25 updates of one record at the same time are all applied", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const oneMore = runs.update(ID, (current) => ({ ...current, redactions: (current.redactions ?? 0) + 1 }))
    yield* Effect.all(Array.from({ length: 25 }, () => oneMore), { concurrency: "unbounded" })
    expect((yield* runs.read(ID)).redactions).toBe(25)
    expect((yield* runs.list).map((run) => run.id)).toEqual([ID])
  }))

live("an operation on a run leaves its record open for updates, and a second operation on the run waits for the end of the first", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    yield* runs.write(record())
    const order: Array<string> = []
    const noted = (step: string) => Effect.sync(() => order.push(step))
    const entered = yield* Deferred.make<void>()
    const done = yield* Deferred.make<void>()
    const first = yield* Effect.forkChild(Effect.scoped(Effect.gen(function*() {
      yield* runs.operation(ID)
      yield* noted("first")
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(done)
      yield* noted("first done")
    })))
    yield* Deferred.await(entered)
    yield* runs.update(ID, (current) => ({ ...current, state: "running" }))
    const second = yield* Effect.forkChild(Effect.scoped(Effect.andThen(runs.operation(ID), noted("second"))))
    yield* Effect.sleep("50 millis")
    yield* Deferred.succeed(done, undefined)
    yield* Fiber.join(first)
    yield* Fiber.join(second)
    expect(order).toEqual(["first", "first done", "second"])
    expect((yield* runs.read(ID)).state).toBe("running")
  }))

live("a run directory that is a symbolic link is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const runs = yield* registryAt(home)
    const elsewhere = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "runs"))
    yield* fs.symlink(elsewhere, runDirectory(home))
    expect((yield* Effect.flip(runs.write(record()))).message).toBe(`Run registry path must be a directory, not a symlink: ${runDirectory(home)}`)
    expect(yield* fs.readDirectory(elsewhere)).toEqual([])
  }))
