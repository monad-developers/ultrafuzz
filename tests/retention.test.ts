import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { Deferred, Effect, Fiber, FileSystem, Layer, Option } from "effect"
import { type Executor, ExecutorFailure, ExecutorRegistry, type Observation, type StoreIdentity } from "../src/executor"
import type { CleanedRun } from "../src/retention"
import { RunBusy, RunRegistry } from "../src/store"
import { Subprocess } from "../src/subprocess"
import type { ExecutorName, RunRecord } from "../src/types"
import { executorThatIsNeverAsked, printedBy, stillRunningAfterAMoment, timeIs } from "./support/cloud"
import { workspace, writeRecord } from "./support/commands"
import { CONTAINER_ID, dockerHost, dockerRun, NAME as DOCKER_NAME, RUN as DOCKER_RUN, VOLUME_CREATED_AT } from "./support/docker"
import * as it from "./support/effect"
import { retentionAt } from "./support/engine"
import { ID as MODAL_RUN, modalWorld, record as modalRecord } from "./support/fake-modal"
import { withEnvironment } from "./support/host-tools"
import { heldByAnotherProcess } from "./support/lock-holder"
import { TestTime } from "./support/time"
import { registryAt } from "./support/workspace"

const timed = it.layer(Layer.merge(BunFileSystem.layer, Subprocess.layer))

const live = it.liveLayer(BunFileSystem.layer)

const NOW = "2026-11-20T12:00:00.000Z"
const SECOND = 1000
const HOUR = 3_600_000
const DAY = 24 * HOUR

const ago = (millis: number): string => new Date(Date.parse(NOW) - millis).toISOString()

const first = "20261101-120000-00000001"
const second = "20261102-120000-00000002"
const third = "20261103-120000-00000003"
const fourth = "20261104-120000-00000004"

const COLLECTED = { state: "collected", path: "/packages/run", report: "/packages/run/raw/report.md" } as const

const ended = (id: string, changes: Partial<RunRecord> = {}): RunRecord =>
  dockerRun({
    id,
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    started_at: ago(9 * DAY),
    finished_at: ago(8 * DAY),
    collection: { ...COLLECTED },
    ...changes
  })

const onModal = (id: string, changes: Partial<RunRecord> = {}): RunRecord => ({
  ...ended(id, changes),
  executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: id, runtime_id: `sb-${id}`, volume_id: `vo-${id}` }
})

const storeOf = (record: RunRecord): StoreIdentity =>
  record.executor.name === "modal"
    ? { kind: "modal-volume", name: record.executor.volume_name, id: `vo-${record.id}`, createdAt: null }
    : { kind: "docker-volume", name: record.executor.volume_name, id: `${record.executor.volume_name}@${VOLUME_CREATED_AT}`, createdAt: VOLUME_CREATED_AT }

type Removal = ReturnType<Executor["removeStore"]>

interface Platform {
  executor: Executor
  readonly asked: Array<string>
  readonly lost: Set<string>
  observation: Observation
  removal: ((record: RunRecord) => Removal) | undefined
}

const deletedResources = (record: RunRecord): Effect.Success<Removal> => {
  const { id, kind, name } = storeOf(record)
  return record.executor.name === "docker"
    ? [{ kind: "docker-container", name, id: record.executor.runtime_id, outcome: "deleted" }, { kind, name, id, outcome: "deleted" }]
    : [{ kind, name, id, outcome: "deleted" }]
}

const platform = (): Platform => {
  const made: Platform = {
    asked: [],
    lost: new Set(),
    observation: { _tag: "Unknown" },
    removal: undefined,
    executor: {
      ...executorThatIsNeverAsked,
      observe: (record) =>
        Effect.sync(() => {
          made.asked.push(`observe ${record.id}`)
          return made.observation
        }),
      inspectStore: (record) =>
        Effect.sync(() => {
          made.asked.push(`inspect ${record.id}`)
          return made.lost.has(record.id) ? Option.none() : Option.some(storeOf(record))
        }),
      removeStore: ({ expected, record }) =>
        Effect.suspend(() => {
          made.asked.push(`remove ${record.id} ${expected.id}`)
          if (made.removal !== undefined) return made.removal(record)
          made.lost.add(record.id)
          return Effect.succeed(deletedResources(record))
        })
    }
  }
  return made
}

const registryOf = (platforms: { readonly docker: Platform; readonly modal: Platform }, requested: Array<ExecutorName> = []) =>
  Layer.succeed(
    ExecutorRegistry,
    ExecutorRegistry.of({
      get: (name) =>
        Effect.sync(() => {
          requested.push(name)
          return platforms[name].executor
        })
    })
  )

const workspaceAtThisTime = Effect.fn("workspaceAtThisTime")(function*(records: ReadonlyArray<RunRecord>, retentionTable = "") {
  const fs = yield* FileSystem.FileSystem
  const home = yield* workspace
  const config = join(home, "ultrafuzz.toml")
  yield* fs.writeFileString(config, (yield* fs.readFileString(config)) + retentionTable)
  for (const record of records) yield* writeRecord(home, record)
  const docker = platform()
  const modal = platform()
  const requested: Array<ExecutorName> = []
  const retention = yield* retentionAt({ home, executors: registryOf({ docker, modal }, requested) })
  return { home, docker, modal, requested, retention, registry: yield* registryAt(home) }
})

const workspaceWith = Effect.fn("workspaceWith")(function*(records: ReadonlyArray<RunRecord>, retentionTable = "") {
  yield* timeIs(NOW)
  return yield* workspaceAtThisTime(records, retentionTable)
})

const textOfRecord = (home: string, id: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(join(home, "runs", id, "run.json")))

const outcomes = (selected: ReadonlyArray<CleanedRun>): ReadonlyArray<readonly [string, string]> => selected.map((run) => [run.id, run.outcome] as const)

timed("without a retention table, a run that ended 7 days and 1 second ago loses its store, and a run that ended 6 days and 23 hours ago keeps it", () =>
  Effect.gen(function*() {
    const old = ended(first, { finished_at: ago(7 * DAY + SECOND) })
    const young = ended(second, { finished_at: ago(6 * DAY + 23 * HOUR) })
    const { docker, registry, retention } = yield* workspaceWith([old, young])
    const result = yield* retention.cleanup({ dryRun: false })
    expect(result).toEqual({
      dry_run: false,
      executor: null,
      retention_days: 7,
      cutoff: "2026-11-13T12:00:00.000Z",
      selected: [{
        id: first,
        label: "baseline",
        executor: "docker",
        finished_at: old.finished_at,
        age_days: 7,
        collection: "collected",
        publication: "disabled",
        report_lost: false,
        store: { kind: "docker-volume", name: `ultrafuzz-${first}`, id: `ultrafuzz-${first}@${VOLUME_CREATED_AT}` },
        outcome: "deleted",
        resources: [
          { kind: "docker-container", name: `ultrafuzz-${first}`, id: null, outcome: "deleted" },
          { kind: "docker-volume", name: `ultrafuzz-${first}`, id: `ultrafuzz-${first}@${VOLUME_CREATED_AT}`, outcome: "deleted" }
        ]
      }],
      not_old_enough: 1
    })
    expect(docker.asked).toEqual([`inspect ${first}`, `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`])
    expect((yield* registry.read(second)).cleanup).toBeUndefined()
  }))

timed("a run that ended exactly as long ago as the retention period is old enough, and one millisecond less is not", () =>
  Effect.gen(function*() {
    const { retention } = yield* workspaceWith([ended(first, { finished_at: ago(7 * DAY) }), ended(second, { finished_at: ago(7 * DAY - 1) })])
    const result = yield* retention.cleanup({ dryRun: true })
    expect([outcomes(result.selected), result.not_old_enough]).toEqual([[[first, "would-delete"]], 1])
  }))

timed("the retention period is the number of days in the configuration, and a part of a day is a period", () =>
  Effect.gen(function*() {
    const records = [ended(first, { finished_at: ago(13 * HOUR) }), ended(second, { finished_at: ago(11 * HOUR) })]
    const { registry, retention } = yield* workspaceWith(records, "[retention]\ndays = 0.5\n")
    const result = yield* retention.cleanup({ dryRun: false })
    expect([result.retention_days, result.cutoff, outcomes(result.selected), result.not_old_enough]).toEqual([0.5, "2026-11-20T00:00:00.000Z", [[first, "deleted"]], 1])
    expect((yield* registry.read(first)).cleanup?.retention_days).toBe(0.5)
    const long = yield* workspaceWith([ended(first, { finished_at: ago(29 * DAY) })], "[retention]\ndays = 30\n")
    expect((yield* long.retention.cleanup({ dryRun: false })).selected).toEqual([])
    expect(long.docker.asked).toEqual([])
  }))

timed("a period that reaches back before 1970 keeps every run, and its cutoff is the first moment of 1970", () =>
  Effect.gen(function*() {
    const { docker, retention } = yield* workspaceWith([ended(first, { finished_at: ago(400 * DAY) })], "[retention]\ndays = 1e300\n")
    const result = yield* retention.cleanup({ dryRun: false })
    expect([result.cutoff, result.selected, result.not_old_enough]).toEqual(["1970-01-01T00:00:00.000Z", [], 1])
    expect(docker.asked).toEqual([])
  }))

timed("no executor is loaded and none is asked when no run is old enough", () =>
  Effect.gen(function*() {
    const { docker, modal, requested, retention } = yield* workspaceWith([ended(first, { finished_at: ago(DAY) }), onModal(second, { finished_at: ago(2 * DAY) })])
    for (const dryRun of [true, false]) {
      expect(yield* retention.cleanup({ dryRun })).toMatchObject({ selected: [], not_old_enough: 2 })
    }
    expect([requested, docker.asked, modal.asked]).toEqual([[], [], []])
  }))

timed("a record that cannot be read does not stop the pass: one line names it, and the other runs are handled", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, retention } = yield* workspaceWith([ended(first), ended(second), ended(third)])
    yield* fs.writeFileString(join(home, "runs", second, "run.json"), '{"schema":')
    yield* fs.makeDirectory(join(home, "runs", fourth))
    yield* fs.makeDirectory(join(home, "runs", "not-a-run"))
    const { lines, value } = yield* printedBy(retention.cleanup({ dryRun: false }))
    expect(outcomes(value.selected)).toEqual([[first, "deleted"], [third, "deleted"]])
    expect(lines).toEqual([`Run ${second}: the record cannot be read (JSON Parse error: Unexpected EOF). Cleanup does not work on this run.`])
    expect(yield* fs.readFileString(join(home, "runs", second, "run.json"))).toBe('{"schema":')
  }))

timed("a pass that gets the set of the runs that earlier passes worked on leaves those runs out and adds each run that it works on, whatever the outcome, also a run whose record cannot be read", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, home, retention } = yield* workspaceWith([ended(first), ended(second, { finished_at: null }), ended(third), ended(fourth, { finished_at: ago(DAY) })])
    yield* fs.writeFileString(join(home, "runs", third, "run.json"), '{"schema":')
    const attempted = new Set([first])
    const earlier = yield* printedBy(retention.cleanup({ dryRun: false, attempted }))
    expect([outcomes(earlier.value.selected), earlier.value.not_old_enough, earlier.lines.length, docker.asked]).toEqual([[[second, "kept"]], 1, 1, []])
    expect([...attempted]).toEqual([first, second, third])
    const later = yield* printedBy(retention.cleanup({ dryRun: false, attempted }))
    expect([later.value.selected, later.value.not_old_enough, later.lines]).toEqual([[], 1, []])
    expect(outcomes((yield* retention.cleanup({ dryRun: false })).selected)).toEqual([[first, "deleted"], [second, "kept"]])
  }))

timed("a pass looks at the stop request of its caller before each run: the run in work is completed, and the runs after it are left for the next pass", () =>
  Effect.gen(function*() {
    const { docker, registry, retention } = yield* workspaceWith([ended(first), ended(second), ended(third)])
    const result = yield* retention.cleanup({ dryRun: false, stopRequested: Effect.sync(() => docker.asked.length > 0) })
    expect(outcomes(result.selected)).toEqual([[first, "deleted"]])
    expect(docker.asked).toEqual([`inspect ${first}`, `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`])
    expect([(yield* registry.read(first)).cleanup?.state, (yield* registry.read(second)).cleanup]).toEqual(["deleted", undefined])
  }))

const NOT_ENDED = { status: "pending", end: null, exit_code: null, finished_at: null, collection: { state: "pending", path: null, report: null } } as const

const UNRECORDED = { status: "failed", exit_code: null, unrecorded: true, error: "Worker exited without a completion record; retained outputs will be collected." } as const

type CleanupBlock = NonNullable<RunRecord["cleanup"]>

const deletedBefore = (): CleanupBlock => ({ state: "deleted", attempted_at: ago(DAY), deleted_at: ago(DAY), retention_days: 7, resources: [] })

const failedBefore = (): CleanupBlock => ({ state: "failed", attempted_at: ago(DAY), deleted_at: null, retention_days: 7, resources: [], error: "earlier failure" })

const byState: ReadonlyArray<readonly [title: string, record: RunRecord, outcome: "deleted" | "kept" | undefined, reason?: string]> = [
  ["prepared", ended("20261101-120000-0000000a", { ...NOT_ENDED, state: "prepared", started_at: null }), undefined],
  ["launching", ended("20261101-120000-0000000b", { ...NOT_ENDED, state: "launching" }), undefined],
  ["running", ended("20261101-120000-0000000c", { ...NOT_ENDED, state: "running" }), undefined],
  ["running and unknown to the executor", ended("20261101-120000-0000000d", { ...NOT_ENDED, state: "running", unknown_since: ago(9 * DAY) }), undefined],
  ["running with a stop request", ended("20261101-120000-0000000e", { ...NOT_ENDED, state: "running", end: "cancelled" }), undefined],
  ["ended as completed", ended("20261101-120000-00000010"), "deleted"],
  ["ended as error", ended("20261101-120000-00000011", { status: "failed", end: "error", exit_code: 1 }), "deleted"],
  ["ended as timeout", ended("20261101-120000-00000012", { status: "failed", end: "timeout", exit_code: 124 }), "deleted"],
  ["ended as cancelled", ended("20261101-120000-00000013", { status: "failed", end: "cancelled" }), "deleted"],
  ["ended as lost, without a completion record", ended("20261101-120000-00000014", { ...UNRECORDED, end: "lost", unknown_since: ago(9 * DAY) }), "deleted"],
  ["ended as error, without a completion record", ended("20261101-120000-00000015", { ...UNRECORDED, end: "error", exit_code: 137 }), "deleted"],
  ["ended without an end time", ended("20261101-120000-00000016", { finished_at: null }), "kept", "no end time"],
  ["ended with an end time that is no time", ended("20261101-120000-00000017", { finished_at: "last week" }), "kept", "no end time"],
  ["ended before it reached the executor", ended("20261101-120000-00000018", { status: "failed", end: "error", collection: { state: "collected", path: null, report: null } }), undefined],
  ["ended, with its store removed by an earlier cleanup", ended("20261101-120000-00000019", { cleanup: deletedBefore() }), undefined],
  ["ended, with a failed earlier cleanup", ended("20261101-120000-0000001a", { cleanup: failedBefore() }), "deleted"],
  ["ended on Modal, from before the Volume ID was recorded", { ...onModal("20261101-120000-0000001b"), executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: "20261101-120000-0000001b", runtime_id: null } }, "kept", "launched before store identities were recorded; remove the Volume by hand"]
]

timed("only a run that has ended can lose its store: an active run and a run that the executor does not know are never selected, at any age, and each end of a run is selected", () =>
  Effect.gen(function*() {
    const { docker, modal, registry, retention } = yield* workspaceWith(byState.map(([, record]) => record))
    const expected = byState.flatMap(([title, record, outcome, reason]) => outcome === undefined ? [] : [[title, record.id, outcome, reason] as const])
    const titleOf = (id: string): string => byState.find(([, record]) => record.id === id)?.[0] ?? ""
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((run) => [titleOf(run.id), run.id, run.outcome, run.reason] as const)).toEqual(
      expected.map(([title, id, outcome, reason]) => [title, id, outcome === "deleted" ? "would-delete" as const : outcome, reason] as const)
    )
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [titleOf(run.id), run.id, run.outcome, run.reason] as const)).toEqual(expected)
    expect(pass.not_old_enough).toBe(0)
    expect(modal.asked).toEqual([])
    const removed = expected.flatMap(([, id, outcome]) => outcome === "deleted" ? [id] : [])
    expect(docker.asked.filter((request) => request.startsWith("remove")).map((request) => request.split(" ")[1])).toEqual(removed)
    for (const [title, record, outcome] of byState) {
      const stored = yield* registry.read(record.id)
      expect([title, stored.state, stored.cleanup?.state]).toEqual([title, record.state, outcome === "deleted" ? "deleted" : record.cleanup?.state])
    }
  }))

timed("a run that was not collected or not published loses its store all the same: the dry run marks the report as lost, and nothing is downloaded", () =>
  Effect.gen(function*() {
    const pending = ended(first, { collection: { state: "pending", path: null, report: null } })
    const failed = ended(second, { collection: { state: "failed", path: null, report: null, error: "connection lost" } })
    const unpublished = ended(third, { publication: { ...ended(third).publication, state: "failed", repository: "owner/results", error: "push refused" } })
    const { docker, registry, retention } = yield* workspaceWith([pending, failed, unpublished])
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((run) => [run.id, run.outcome, run.collection, run.publication, run.report_lost])).toEqual([
      [first, "would-delete", "pending", "disabled", true],
      [second, "would-delete", "failed", "disabled", true],
      [third, "would-delete", "collected", "failed", false]
    ])
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.report_lost])).toEqual([[first, "deleted", true], [second, "deleted", true], [third, "deleted", false]])
    expect(docker.asked.filter((request) => !request.startsWith("inspect") && !request.startsWith("remove"))).toEqual([])
    for (const before of [pending, failed, unpublished]) {
      const { cleanup, ...rest } = yield* registry.read(before.id)
      expect(cleanup?.state).toBe("deleted")
      expect(rest).toEqual(before)
    }
  }))

const hashesOf = Effect.fn("hashesOf")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const names = (yield* fs.readDirectory(directory, { recursive: true })).sort()
  const hashes: Array<readonly [string, string]> = []
  for (const name of names) {
    const path = join(directory, name)
    if ((yield* fs.stat(path)).type === "File") hashes.push([name, createHash("sha256").update(yield* fs.readFile(path)).digest("hex")])
  }
  return hashes
})

timed("a cleanup leaves the local package and report as they are, and writes only its own block into the record, as the last key", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, registry, retention } = yield* workspaceWith([])
    const artifacts = join(home, "runs", first, "artifacts")
    const published = { state: "published", repository: "owner/results", branch: `ultrafuzz/${first}`, path: `attempts/baseline/runs/${first}`, pr_url: "https://github.com/owner/results/pull/7" } as const
    const before = ended(first, { collection: { state: "collected", path: artifacts, report: join(artifacts, "raw/report.md") }, publication: published })
    yield* writeRecord(home, before)
    yield* fs.makeDirectory(join(artifacts, "raw/sessions"), { recursive: true })
    yield* fs.writeFileString(join(artifacts, "run.yml"), `id: ${first}\n`)
    yield* fs.writeFileString(join(artifacts, "raw/report.md"), "# Report\nNo findings.\n")
    yield* fs.writeFile(join(artifacts, "raw/sessions/one.json"), new Uint8Array([0, 255, 10, 13]))
    yield* fs.makeDirectory(join(home, "runs", first, "collected"))
    yield* fs.writeFileString(join(home, "runs", first, "collected/prompt.txt"), "Audit this source.")
    const filesBefore = yield* hashesOf(join(home, "runs", first))
    expect((yield* retention.cleanup({ dryRun: false })).selected.map((run) => run.outcome)).toEqual(["deleted"])
    const after = yield* registry.read(first)
    expect(Object.keys(after)).toEqual([...Object.keys(before), "cleanup"])
    expect(after).toEqual({
      ...before,
      cleanup: {
        state: "deleted",
        attempted_at: NOW,
        deleted_at: NOW,
        retention_days: 7,
        resources: [
          { kind: "docker-container", name: `ultrafuzz-${first}`, id: null, outcome: "deleted" },
          { kind: "docker-volume", name: `ultrafuzz-${first}`, id: `ultrafuzz-${first}@${VOLUME_CREATED_AT}`, outcome: "deleted" }
        ]
      }
    })
    const filesAfter = yield* hashesOf(join(home, "runs", first))
    expect(filesAfter.filter(([name]) => name !== "run.json")).toEqual(filesBefore.filter(([name]) => name !== "run.json"))
    expect(filesAfter.map(([name]) => name)).toEqual(filesBefore.map(([name]) => name))
  }))

timed("a dry run asks only for the looks that a pass takes before a removal: it removes nothing, writes no record, takes no lock, and names the runs that the next pass removes", () =>
  Effect.gen(function*() {
    const { docker, home, modal, retention } = yield* workspaceWith([ended(first), onModal(second), ended(third, { ...UNRECORDED, end: "lost" })])
    const before = [yield* textOfRecord(home, first), yield* textOfRecord(home, second), yield* textOfRecord(home, third)]
    const holder = yield* heldByAnotherProcess(join(home, "runs", first, "operation"))
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
    expect(dry.dry_run).toBe(true)
    expect(dry.selected.map((run) => [run.id, run.outcome, run.store, run.resources])).toEqual([
      [first, "would-delete", { kind: "docker-volume", name: `ultrafuzz-${first}`, id: `ultrafuzz-${first}@${VOLUME_CREATED_AT}` }, []],
      [second, "would-delete", { kind: "modal-volume", name: second, id: `vo-${second}` }, []],
      [third, "would-delete", { kind: "docker-volume", name: `ultrafuzz-${third}`, id: `ultrafuzz-${third}@${VOLUME_CREATED_AT}` }, []]
    ])
    expect([docker.asked, modal.asked]).toEqual([[`inspect ${first}`, `observe ${third}`, `inspect ${third}`], [`inspect ${second}`]])
    expect([yield* textOfRecord(home, first), yield* textOfRecord(home, second), yield* textOfRecord(home, third)]).toEqual(before)
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(outcomes(pass.selected)).toEqual(dry.selected.map((run) => [run.id, "deleted"] as const))
  }))

timed("a dry run shows a store that is already gone as absent, and the pass writes nothing for it, so that it is looked at again", () =>
  Effect.gen(function*() {
    const { docker, home, retention } = yield* workspaceWith([ended(first), ended(second)])
    docker.lost.add(first)
    const before = yield* textOfRecord(home, first)
    for (const dryRun of [true, false, false]) {
      const result = yield* retention.cleanup({ dryRun })
      expect(result.selected[0]).toMatchObject({ id: first, outcome: "absent", store: null, resources: [] })
    }
    expect(yield* textOfRecord(home, first)).toBe(before)
    expect(docker.asked.filter((request) => request.endsWith(first))).toEqual([`inspect ${first}`, `inspect ${first}`, `inspect ${first}`])
  }))

timed("a store that is gone when the removal is asked, after the look found it, is absent: nothing is written, and the next pass takes the run again", () =>
  Effect.gen(function*() {
    const { docker, home, modal, retention } = yield* workspaceWith([ended(first), onModal(second)])
    const goneSince = (record: RunRecord): Removal => {
      const { id, kind, name } = storeOf(record)
      return Effect.succeed(
        record.executor.name === "docker"
          ? [{ kind: "docker-container", name, id: null, outcome: "absent" }, { kind, name, id, outcome: "absent" }]
          : [{ kind, name, id, outcome: "absent" }]
      )
    }
    docker.removal = goneSince
    modal.removal = goneSince
    const before = [yield* textOfRecord(home, first), yield* textOfRecord(home, second)]
    for (const _pass of [1, 2]) {
      const result = yield* retention.cleanup({ dryRun: false })
      expect(result.selected.map((run) => [run.id, run.outcome, run.store?.id, run.resources.map((resource) => resource.outcome), run.error])).toEqual([
        [first, "absent", `ultrafuzz-${first}@${VOLUME_CREATED_AT}`, ["absent", "absent"], undefined],
        [second, "absent", `vo-${second}`, ["absent"], undefined]
      ])
    }
    expect([yield* textOfRecord(home, first), yield* textOfRecord(home, second)]).toEqual(before)
    const asked = `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`
    expect(docker.asked).toEqual([`inspect ${first}`, asked, `inspect ${first}`, asked])
    docker.removal = undefined
    modal.removal = undefined
    expect(outcomes((yield* retention.cleanup({ dryRun: false })).selected)).toEqual([[first, "deleted"], [second, "deleted"]])
  }))

timed("without --executor the pass handles the runs of both executors, each with the executor of its own record, and with it only the runs of that executor", () =>
  Effect.gen(function*() {
    const records = [ended(first), onModal(second), ended(third), onModal(fourth)]
    const narrowed = yield* workspaceWith(records)
    const onlyModal = yield* narrowed.retention.cleanup({ dryRun: false, executor: "modal" })
    expect([onlyModal.executor, outcomes(onlyModal.selected)]).toEqual(["modal", [[second, "deleted"], [fourth, "deleted"]]])
    expect([narrowed.requested, narrowed.docker.asked]).toEqual([["modal", "modal"], []])
    const onlyDocker = yield* narrowed.retention.cleanup({ dryRun: true, executor: "docker" })
    expect([onlyDocker.executor, outcomes(onlyDocker.selected)]).toEqual(["docker", [[first, "would-delete"], [third, "would-delete"]]])
    const whole = yield* workspaceWith(records)
    const all = yield* whole.retention.cleanup({ dryRun: false })
    expect(all.selected.map((run) => [run.id, run.executor, run.outcome, run.store?.kind])).toEqual([
      [first, "docker", "deleted", "docker-volume"],
      [second, "modal", "deleted", "modal-volume"],
      [third, "docker", "deleted", "docker-volume"],
      [fourth, "modal", "deleted", "modal-volume"]
    ])
    expect(whole.requested).toEqual(["docker", "modal", "docker", "modal"])
    expect(whole.modal.asked).toEqual([`inspect ${second}`, `remove ${second} vo-${second}`, `inspect ${fourth}`, `remove ${fourth} vo-${fourth}`])
  }))

timed("an executor that cannot be asked fails each of its runs with its sentence and is recorded there, and the runs of the other executor are still handled", () =>
  Effect.gen(function*() {
    yield* timeIs(NOW)
    const home = yield* workspace
    for (const record of [onModal(first), ended(second), onModal(third)]) yield* writeRecord(home, record)
    const docker = platform()
    const executors = Layer.succeed(
      ExecutorRegistry,
      ExecutorRegistry.of({
        get: (name) => name === "docker" ? Effect.succeed(docker.executor) : Effect.fail(new ExecutorFailure({ cause: new Error("Modal credentials were not found.") }))
      })
    )
    const retention = yield* retentionAt({ home, executors })
    const registry = yield* registryAt(home)
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((run) => [run.id, run.outcome, run.error])).toEqual([
      [first, "failed", "Modal credentials were not found."],
      [second, "would-delete", undefined],
      [third, "failed", "Modal credentials were not found."]
    ])
    expect((yield* registry.read(first)).cleanup).toBeUndefined()
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.error])).toEqual([
      [first, "failed", "Modal credentials were not found."],
      [second, "deleted", undefined],
      [third, "failed", "Modal credentials were not found."]
    ])
    expect((yield* registry.read(first)).cleanup).toEqual({ state: "failed", attempted_at: NOW, deleted_at: null, retention_days: 7, resources: [], error: "Modal credentials were not found." })
    expect((yield* registry.read(second)).cleanup?.state).toBe("deleted")
  }))

const unanswered = (words: string) => Effect.fail(new ExecutorFailure({ cause: new Error(words) }))

timed("a removal that fails is recorded with its error and its resources and is tried again by the next pass, which records the removal in its place", () =>
  Effect.gen(function*() {
    const { docker, registry, retention } = yield* workspaceWith([ended(first), ended(second)])
    const store = storeOf(ended(first))
    const container = { kind: "docker-container", name: store.name, id: null, outcome: "deleted" } as const
    const inUse = `docker volume rm failed (exit 1): volume is in use Remove reader containers of the run: docker ps -aq --filter label=ultrafuzz.reader=${first}`
    docker.removal = (record) =>
      record.id === first
        ? Effect.succeed([container, { kind: store.kind, name: store.name, id: store.id, outcome: "retained", error: inUse }])
        : unanswered("Cannot connect to the Docker daemon")
    const failed = yield* retention.cleanup({ dryRun: false })
    expect(failed.selected.map((run) => [run.id, run.outcome, run.error, run.resources.map((resource) => resource.outcome)])).toEqual([
      [first, "failed", inUse, ["deleted", "retained"]],
      [second, "failed", "Cannot connect to the Docker daemon", []]
    ])
    expect(failed.selected[1]?.store).toEqual({ kind: store.kind, name: `ultrafuzz-${second}`, id: `ultrafuzz-${second}@${VOLUME_CREATED_AT}` })
    expect((yield* registry.read(first)).cleanup).toEqual({
      state: "failed",
      attempted_at: NOW,
      deleted_at: null,
      retention_days: 7,
      resources: [container, { kind: store.kind, name: store.name, id: store.id, outcome: "retained", error: inUse }],
      error: inUse
    })
    expect((yield* registry.read(second)).cleanup).toEqual({ state: "failed", attempted_at: NOW, deleted_at: null, retention_days: 7, resources: [], error: "Cannot connect to the Docker daemon" })
    docker.removal = undefined
    yield* timeIs(NOW, HOUR)
    const later = "2026-11-20T13:00:00.000Z"
    expect(outcomes((yield* retention.cleanup({ dryRun: false })).selected)).toEqual([[first, "deleted"], [second, "deleted"]])
    const stored = yield* registry.read(first)
    expect(stored.cleanup).toMatchObject({ state: "deleted", attempted_at: later, deleted_at: later })
    expect(stored.cleanup?.error).toBeUndefined()
    expect(Object.keys(stored).at(-1)).toBe("cleanup")
    const asked = docker.asked.length
    expect((yield* retention.cleanup({ dryRun: false })).selected).toEqual([])
    expect(docker.asked.length).toBe(asked)
  }))

timed("an executor that fails or throws when it is asked for a look fails that run only, and the failure is recorded", () =>
  Effect.gen(function*() {
    const { docker, home, modal, registry } = yield* workspaceWith([ended(first), onModal(second), ended(third)])
    const look = docker.executor.inspectStore
    const failing: Executor = {
      ...docker.executor,
      inspectStore: (record) => record.id === first ? unanswered("docker volume inspect failed (exit 1): driver failed") : look(record)
    }
    const throwing: Executor = { ...modal.executor, inspectStore: () => Effect.die(new Error("the client threw")) }
    const executors = Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: (name) => Effect.succeed(name === "docker" ? failing : throwing) }))
    const retention = yield* retentionAt({ home, executors })
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.error])).toEqual([
      [first, "failed", "docker volume inspect failed (exit 1): driver failed"],
      [second, "failed", "the client threw"],
      [third, "deleted", undefined]
    ])
    expect((yield* registry.read(first)).cleanup).toMatchObject({ state: "failed", error: "docker volume inspect failed (exit 1): driver failed", resources: [] })
    expect((yield* registry.read(second)).cleanup).toMatchObject({ state: "failed", error: "the client threw" })
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_RETENTION_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-redaction-test"

timed("a secret of the host is redacted in the error of a look, of a removal and of each resource, and in the reason of a kept run, before it is returned and stored", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const { docker, home, registry, retention } = yield* workspaceWith([ended(first), ended(second), ended(third), ended(fourth)])
    const look = docker.executor.inspectStore
    docker.executor = { ...docker.executor, inspectStore: (record) => record.id === first ? unanswered(`the daemon refused ${HOST_SECRET}`) : look(record) }
    const { id, kind, name } = storeOf(ended(second))
    docker.removal = (record) => {
      if (record.id === second) return Effect.succeed([{ kind, name, id, outcome: "retained", error: `the volume is held by ${HOST_SECRET}` }])
      if (record.id === third) return unanswered(`the removal was refused for ${HOST_SECRET}`)
      const store = storeOf(record)
      return Effect.succeed([{ kind: store.kind, name: store.name, id: store.id, outcome: "retained", error: `the runtime of ${HOST_SECRET} runs`, runtime: "alive" }])
    }
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.error ?? run.reason, run.resources.map((resource) => resource.error)])).toEqual([
      [first, "failed", "the daemon refused [REDACTED]", []],
      [second, "failed", "the volume is held by [REDACTED]", ["the volume is held by [REDACTED]"]],
      [third, "failed", "the removal was refused for [REDACTED]", []],
      [fourth, "kept", "the runtime of [REDACTED] runs", ["the runtime of [REDACTED] runs"]]
    ])
    expect(JSON.stringify(pass)).not.toContain(HOST_SECRET)
    expect((yield* registry.read(second)).cleanup).toMatchObject({
      state: "failed",
      resources: [{ outcome: "retained", error: "the volume is held by [REDACTED]" }],
      error: "the volume is held by [REDACTED]"
    })
    for (const run of [first, second, third, fourth]) expect(yield* textOfRecord(home, run)).not.toContain(HOST_SECRET)
    const dry = yield* retention.cleanup({ dryRun: true })
    expect([dry.selected[0]?.outcome, dry.selected[0]?.error]).toEqual(["failed", "the daemon refused [REDACTED]"])
  }))

timed("a run whose operation lock another process holds is kept with that reason, nothing is asked about it, and the pass goes on with the next run", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const { docker, home, registry, retention } = yield* workspaceWith([ended(first), ended(second)])
    const holder = yield* heldByAnotherProcess(join(home, "runs", first, "operation"))
    const pass = yield* time.pace(retention.cleanup({ dryRun: false }), 250)
    expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.reason])).toEqual([
      [first, "kept", "another command is working on this run"],
      [second, "deleted", undefined]
    ])
    expect(docker.asked).toEqual([`inspect ${second}`, `remove ${second} ultrafuzz-${second}@${VOLUME_CREATED_AT}`])
    expect((yield* registry.read(first)).cleanup).toBeUndefined()
    expect(outcomes((yield* retention.cleanup({ dryRun: false })).selected)).toEqual([[first, "deleted"]])
  }))

const registryThatChangesUnderTheLock = (change: (record: RunRecord) => RunRecord) =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      RunRegistry,
      Effect.map(RunRegistry, (registry) =>
        RunRegistry.of({
          ...registry,
          operation: (id) => Effect.andThen(registry.operation(id), Effect.asVoid(Effect.orDie(registry.update(id, change))))
        }))
    ),
    RunRegistry.layer
  ))

timed("the rule is applied again to the record that is read under the lock: a run that runs again, a run that ended again later and a store that another pass removed are left", () =>
  Effect.gen(function*() {
    yield* timeIs(NOW)
    const home = yield* workspace
    for (const record of [ended(first, { ...UNRECORDED, end: "lost" }), ended(second), ended(third)]) yield* writeRecord(home, record)
    const docker = platform()
    const changes = new Map<string, (record: RunRecord) => RunRecord>([
      [first, (record) => ({ ...record, ...NOT_ENDED, state: "running" })],
      [second, (record) => ({ ...record, finished_at: ago(HOUR) })],
      [third, (record) => ({ ...record, cleanup: deletedBefore() })]
    ])
    const retention = yield* retentionAt({
      home,
      executors: registryOf({ docker, modal: platform() }),
      registry: registryThatChangesUnderTheLock((record) => changes.get(record.id)?.(record) ?? record)
    })
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.reason])).toEqual([
      [first, "kept", "the run is active again"],
      [second, "kept", "the run ended again, and it is not old enough"],
      [third, "absent", undefined]
    ])
    expect(docker.asked).toEqual([])
    const registry = yield* registryAt(home)
    expect([(yield* registry.read(first)).cleanup, (yield* registry.read(second)).cleanup, (yield* registry.read(third)).cleanup]).toEqual([undefined, undefined, deletedBefore()])
  }))

const registryThatCannotWrite = Layer.provide(
  Layer.effect(RunRegistry, Effect.map(RunRegistry, (registry) => RunRegistry.of({ ...registry, update: (id) => Effect.fail(new RunBusy({ id, lock: "registry" })) }))),
  RunRegistry.layer
)

timed("a removal whose outcome cannot be written to the record is a failed cleanup that says so", () =>
  Effect.gen(function*() {
    yield* timeIs(NOW)
    const home = yield* workspace
    yield* writeRecord(home, ended(first))
    const docker = platform()
    const retention = yield* retentionAt({ home, executors: registryOf({ docker, modal: platform() }), registry: registryThatCannotWrite })
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.error, run.resources.map((resource) => resource.outcome)])).toEqual([
      [first, "failed", "The outcome of the cleanup could not be written to the record (Lock file is already being held).", ["deleted", "deleted"]]
    ])
    expect(docker.asked).toEqual([`inspect ${first}`, `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`])
  }))

timed("a run that ended without a completion record and whose runtime the executor has alive is kept, and its store is not looked at", () =>
  Effect.gen(function*() {
    const lost = ended(first, { ...UNRECORDED, end: "lost" })
    const { docker, home, retention } = yield* workspaceWith([lost, ended(second)])
    docker.observation = { _tag: "Alive", runtimeId: "container-1" }
    const before = yield* textOfRecord(home, first)
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.reason])).toEqual([[first, "kept", "the runtime still runs"], [second, "deleted", undefined]])
    expect(docker.asked).toEqual([`observe ${first}`, `inspect ${second}`, `remove ${second} ultrafuzz-${second}@${VOLUME_CREATED_AT}`])
    expect(yield* textOfRecord(home, first)).toBe(before)
    for (const observation of [{ _tag: "Unknown" }, { _tag: "Exited", code: 137 }] as const) {
      const other = yield* workspaceWith([lost])
      other.docker.observation = observation
      expect(outcomes((yield* other.retention.cleanup({ dryRun: false })).selected)).toEqual([[first, "deleted"]])
      expect(other.docker.asked).toEqual([`observe ${first}`, `inspect ${first}`, `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`])
    }
  }))

timed("a dry run asks about the runtime of a run without a completion record as the pass does: an alive runtime is shown as kept, and the pass that follows keeps the same run", () =>
  Effect.gen(function*() {
    const lost = ended(first, { ...UNRECORDED, end: "lost", collection: { state: "pending", path: null, report: null } })
    const { docker, home, retention } = yield* workspaceWith([lost, ended(second)])
    docker.observation = { _tag: "Alive", runtimeId: "container-1" }
    const before = yield* textOfRecord(home, first)
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((run) => [run.id, run.outcome, run.reason, run.store])).toEqual([
      [first, "kept", "the runtime still runs", null],
      [second, "would-delete", undefined, { kind: "docker-volume", name: `ultrafuzz-${second}`, id: `ultrafuzz-${second}@${VOLUME_CREATED_AT}` }]
    ])
    expect(docker.asked).toEqual([`observe ${first}`, `inspect ${second}`])
    expect(yield* textOfRecord(home, first)).toBe(before)
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(outcomes(pass.selected)).toEqual([[first, "kept"], [second, "deleted"]])
    const unasked = yield* workspaceWith([lost])
    unasked.docker.executor = { ...unasked.docker.executor, observe: () => unanswered("Cannot connect to the Docker daemon") }
    const failed = yield* unasked.retention.cleanup({ dryRun: true })
    expect(failed.selected.map((run) => [run.id, run.outcome, run.error])).toEqual([[first, "failed", "Cannot connect to the Docker daemon"]])
    expect((yield* unasked.registry.read(first)).cleanup).toBeUndefined()
  }))

live("an interruption during the removal does not cut it: the answer of the executor is written to the record first", () =>
  Effect.gen(function*() {
    const { docker, registry, retention } = yield* workspaceAtThisTime([ended(first), ended(second)])
    const entered = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    docker.removal = (record) => Effect.as(Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(released)), deletedResources(record))
    const pass = yield* Effect.forkChild(retention.cleanup({ dryRun: false }))
    yield* Deferred.await(entered)
    const interruption = yield* Effect.forkChild(Fiber.interrupt(pass))
    expect(yield* stillRunningAfterAMoment(pass)).toBe(true)
    expect((yield* registry.read(first)).cleanup).toBeUndefined()
    yield* Deferred.succeed(released, undefined)
    yield* Fiber.join(interruption)
    expect((yield* registry.read(first)).cleanup).toMatchObject({ state: "deleted", deleted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) })
    expect((yield* registry.read(second)).cleanup).toBeUndefined()
    expect(docker.asked).toEqual([`inspect ${first}`, `remove ${first} ultrafuzz-${first}@${VOLUME_CREATED_AT}`])
  }))

const dockerRunOfTheHost = (): RunRecord =>
  dockerRun({
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    finished_at: ago(8 * DAY),
    collection: { ...COLLECTED },
    executor: { name: "docker", cpu: 2, memory_mib: 4096, timeout_seconds: 3600, image: "example/worker:1", container_name: DOCKER_NAME, volume_name: DOCKER_NAME, runtime_id: CONTAINER_ID }
  })

const onRealExecutors = Effect.gen(function*() {
  yield* timeIs(NOW)
  const home = yield* workspace
  const { docker, executor: dockerExecutor } = yield* dockerHost()
  const { executor: modalExecutor, modal } = yield* modalWorld
  const ofDocker = dockerRunOfTheHost()
  docker.ended(ofDocker)
  modal.store(MODAL_RUN)
  const { box } = modal.worker({ exit: 0 })
  const ofModal = modalRecord({
    state: "finished",
    status: "succeeded",
    end: "completed",
    exit_code: 0,
    finished_at: ago(8 * DAY),
    collection: { ...COLLECTED },
    modal: { runtime_id: box.sandboxId, volume_id: modal.volumeIdOf(MODAL_RUN) }
  })
  yield* writeRecord(home, ofDocker)
  yield* writeRecord(home, ofModal)
  const executors = Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: (name) => Effect.succeed(name === "docker" ? dockerExecutor : modalExecutor) }))
  return { home, docker, modal, box, ofDocker, ofModal, retention: yield* retentionAt({ home, executors }), registry: yield* registryAt(home) }
})

timed("on the Docker and the Modal executor, a dry run sends no removal: no docker rm, no docker volume rm and no deletion of a Volume, and the pass after it removes both stores", () =>
  Effect.gen(function*() {
    const { docker, home, modal, registry, retention } = yield* onRealExecutors
    const before = [yield* textOfRecord(home, DOCKER_RUN), yield* textOfRecord(home, MODAL_RUN)]
    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((run) => [run.id, run.outcome, run.store])).toEqual([
      [DOCKER_RUN, "would-delete", { kind: "docker-volume", name: DOCKER_NAME, id: `${DOCKER_NAME}@${VOLUME_CREATED_AT}` }],
      [MODAL_RUN, "would-delete", { kind: "modal-volume", name: MODAL_RUN, id: modal.volumeIdOf(MODAL_RUN) }]
    ])
    expect(docker.verbs()).toEqual(["volume inspect"])
    expect([modal.deletesById, modal.deleted, modal.boxes.length]).toEqual([[], [], 1])
    expect([yield* textOfRecord(home, DOCKER_RUN), yield* textOfRecord(home, MODAL_RUN)]).toEqual(before)
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(outcomes(pass.selected)).toEqual([[DOCKER_RUN, "deleted"], [MODAL_RUN, "deleted"]])
    expect(docker.verbs().slice(1)).toEqual(["volume inspect", "container inspect", "rm", "volume inspect", "volume rm"])
    expect(modal.deletesById).toEqual([{ volumeId: modal.volumeIdOf(MODAL_RUN) }])
    expect([docker.volumes.has(DOCKER_NAME), modal.stores.has(MODAL_RUN)]).toEqual([false, false])
    expect((yield* registry.read(DOCKER_RUN)).cleanup?.resources).toEqual([
      { kind: "docker-container", name: DOCKER_NAME, id: CONTAINER_ID, outcome: "deleted" },
      { kind: "docker-volume", name: DOCKER_NAME, id: `${DOCKER_NAME}@${VOLUME_CREATED_AT}`, outcome: "deleted" }
    ])
    expect((yield* registry.read(MODAL_RUN)).cleanup?.resources).toEqual([{ kind: "modal-volume", name: MODAL_RUN, id: modal.volumeIdOf(MODAL_RUN), outcome: "deleted" }])
    const again = yield* retention.cleanup({ dryRun: false })
    expect(again.selected).toEqual([])
  }))

timed("on the Docker and the Modal executor, a run that has ended and whose runtime still runs is kept with the words of the executor: nothing is removed, nothing is stopped and nothing is written", () =>
  Effect.gen(function*() {
    const { box, docker, home, modal, ofDocker, retention } = yield* onRealExecutors
    docker.holds(ofDocker)
    box.exit = null
    const before = [yield* textOfRecord(home, DOCKER_RUN), yield* textOfRecord(home, MODAL_RUN)]
    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected.map((run) => [run.id, run.outcome, run.reason, run.error])).toEqual([
      [DOCKER_RUN, "kept", "the container still runs", undefined],
      [MODAL_RUN, "kept", "the sandbox still runs", undefined]
    ])
    expect(docker.verbs().filter((verb) => verb === "rm" || verb === "volume rm" || verb === "stop")).toEqual([])
    expect([modal.deletesById, docker.volumes.has(DOCKER_NAME), modal.stores.has(MODAL_RUN), box.exit]).toEqual([[], true, true, null])
    expect([yield* textOfRecord(home, DOCKER_RUN), yield* textOfRecord(home, MODAL_RUN)]).toEqual(before)
  }))

timed("on the Docker and the Modal executor, a store that was made again under the name of the run fails the cleanup of that run with the words of the executor, and the store stays", () =>
  Effect.gen(function*() {
    const { docker, modal, ofModal, registry, retention } = yield* onRealExecutors
    docker.scripts.set("rm", (_command, usual) =>
      Effect.tap(usual, () =>
        Effect.sync(() => {
          docker.volumeFacts.set(DOCKER_NAME, { createdAt: "2026-12-01T08:00:00Z" })
        })))
    modal.volumeIds.set(MODAL_RUN, "vo-made-again")
    const pass = yield* retention.cleanup({ dryRun: false })
    const recorded = ofModal.executor.name === "modal" ? ofModal.executor.volume_id : undefined
    expect(pass.selected.map((run) => [run.id, run.outcome, run.error])).toEqual([
      [DOCKER_RUN, "failed", `Docker volume ${DOCKER_NAME} has the identity ${DOCKER_NAME}@2026-12-01T08:00:00Z, not ${DOCKER_NAME}@${VOLUME_CREATED_AT}. It is left alone.`],
      [MODAL_RUN, "failed", `Modal Volume ${MODAL_RUN} has ID vo-made-again, not ${recorded}. It is left alone.`]
    ])
    expect([docker.volumes.has(DOCKER_NAME), modal.stores.has(MODAL_RUN), modal.deletesById]).toEqual([true, true, []])
    expect((yield* registry.read(DOCKER_RUN)).cleanup).toMatchObject({ state: "failed", deleted_at: null, resources: [{ outcome: "deleted" }, { outcome: "retained" }] })
    expect((yield* registry.read(MODAL_RUN)).cleanup).toMatchObject({ state: "failed", deleted_at: null, resources: [{ outcome: "retained" }] })
  }))

const LATER_MODAL_RUN = "20261130-120000-0badc0de"

const LEFT_WITHOUT_CREDENTIALS = "The credentials of the modal executor were not found. Cleanup leaves the runs of that executor as they are."

timed("without Modal credentials, a dry run and a pass leave every old Modal run with one line on stderr, write nothing to their records, send Modal no request, and the pass still removes the Docker store", () =>
  Effect.gen(function*() {
    const { docker, home, modal, ofModal, registry, retention } = yield* onRealExecutors
    yield* writeRecord(home, { ...ofModal, id: LATER_MODAL_RUN, executor: { ...ofModal.executor, volume_name: LATER_MODAL_RUN } })
    modal.profile = {}
    const before = [yield* textOfRecord(home, MODAL_RUN), yield* textOfRecord(home, LATER_MODAL_RUN)]
    const left = [[MODAL_RUN, "kept", "the credentials of the executor were not found", undefined], [LATER_MODAL_RUN, "kept", "the credentials of the executor were not found", undefined]]
    const dry = yield* printedBy(retention.cleanup({ dryRun: true }))
    expect(dry.value.selected.map((run) => [run.id, run.outcome, run.reason, run.error])).toEqual([[DOCKER_RUN, "would-delete", undefined, undefined], ...left])
    expect(dry.lines).toEqual([LEFT_WITHOUT_CREDENTIALS])
    const pass = yield* printedBy(retention.cleanup({ dryRun: false }))
    expect(pass.value.selected.map((run) => [run.id, run.outcome, run.reason, run.error])).toEqual([[DOCKER_RUN, "deleted", undefined, undefined], ...left])
    expect(pass.lines).toEqual([LEFT_WITHOUT_CREDENTIALS])
    expect([docker.volumes.has(DOCKER_NAME), modal.stores.has(MODAL_RUN), modal.deletesById, modal.volumeRequests, modal.lookups]).toEqual([false, true, [], [], []])
    expect([yield* textOfRecord(home, MODAL_RUN), yield* textOfRecord(home, LATER_MODAL_RUN)]).toEqual(before)
    expect((yield* registry.read(DOCKER_RUN)).cleanup?.state).toBe("deleted")
  }))

timed("a Modal run from before the Volume ID was recorded is kept with the reason, by the dry run and by the pass, and Modal is not asked", () =>
  Effect.gen(function*() {
    yield* timeIs(NOW)
    const home = yield* workspace
    const { executor, modal } = yield* modalWorld
    modal.store(MODAL_RUN)
    yield* writeRecord(home, modalRecord({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: ago(8 * DAY) }))
    const retention = yield* retentionAt({ home, executors: Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed(executor) })) })
    for (const dryRun of [true, false]) {
      expect((yield* retention.cleanup({ dryRun })).selected.map((run) => [run.id, run.outcome, run.reason, run.store])).toEqual([
        [MODAL_RUN, "kept", "launched before store identities were recorded; remove the Volume by hand", null]
      ])
    }
    expect([modal.volumeRequests, modal.deletesById, modal.lookups, modal.stores.has(MODAL_RUN)]).toEqual([[], [], [], true])
    expect((yield* (yield* registryAt(home)).read(MODAL_RUN)).cleanup).toBeUndefined()
  }))
