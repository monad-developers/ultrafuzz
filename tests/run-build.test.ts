import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { Effect, FileSystem } from "effect"
import { parse } from "yaml"
import { BuildOfThisProgram, type ProgramBuild } from "../src/build"
import { Engine } from "../src/engine"
import { type Executor, LaunchNotStarted, LaunchUnconfirmed, type Observation, stageRuntime, type Submission } from "../src/executor"
import { RunRegistry } from "../src/store"
import { checked, type RunRecord, WorkerJob } from "../src/types"
import { acceptedByAnAdapter, completionRecordOf, DOCKER_TABLE, END_OF_A_WORKER, executorWith, onExecutor, outputsOfAWorker, workspaceWithSource } from "./support/cloud"
import * as it from "./support/effect"

const live = it.liveLayer(BunFileSystem.layer)

const WORKER_BUNDLE = "the worker bundle of this test\n"

const SHA256_OF_WORKER_BUNDLE = createHash("sha256").update(WORKER_BUNDLE).digest("hex")

const FROM_SOURCE: ProgramBuild = { kind: "source" }

const BUILT: ProgramBuild = { kind: "bundle", commit: "c".repeat(40), tree: "clean" }

const BUILT_FROM_CHANGES: ProgramBuild = { kind: "bundle", commit: "c".repeat(40), tree: "modified" }

const BUILT_WITHOUT_COMMIT: ProgramBuild = { kind: "bundle", commit: null }

const KEYS_OF_A_LAUNCHED_RECORD = [
  "schema",
  "id",
  "label",
  "ultrafuzz_version",
  "source",
  "profile",
  "harness",
  "state",
  "status",
  "end",
  "exit_code",
  "created_at",
  "started_at",
  "finished_at",
  "last_observed_at",
  "session_id",
  "continuation",
  "inputs",
  "omitted",
  "usage",
  "executor",
  "collection",
  "publication",
  "ultrafuzz_build"
]

const KEYS_OF_RUN_YML = [
  "schema",
  "id",
  "label",
  "ultrafuzz_version",
  "source",
  "profile",
  "harness",
  "state",
  "status",
  "end",
  "exit_code",
  "created_at",
  "started_at",
  "finished_at",
  "session_id",
  "continuation",
  "inputs",
  "omitted",
  "executor",
  "ultrafuzz_build",
  "prompt",
  "redactions"
]

const isWorkerJob = checked(WorkerJob)

const storedAsJson = Effect.fn("storedAsJson")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const stored: unknown = JSON.parse(yield* fs.readFileString(file))
  return stored
})

const keysOf = (stored: unknown): ReadonlyArray<string> => Object.keys(Object(stored))

const stagedRecord = Effect.fn("stagedRecord")(function*(home: string, id: string) {
  const job = yield* storedAsJson(join(home, "runs", id, "staging/job.json"))
  return isWorkerJob(job) ? job.record : yield* Effect.die(new Error(`The staged job of run ${id} is no worker job.`))
})

const dockerWorkspace = workspaceWithSource({ tables: DOCKER_TABLE, results: "none" })

const stagingOfThePackage = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const packageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-run-build-test-" })
  yield* fs.makeDirectory(join(packageRoot, "dist"))
  yield* fs.makeDirectory(join(packageRoot, "plugins"))
  yield* fs.writeFileString(join(packageRoot, "dist/worker.js"), WORKER_BUNDLE)
  return ({ stagingDirectory }: Submission) => Effect.orDie(Effect.provide(stageRuntime({ stagingDirectory, packageRoot }), BunFileSystem.layer))
})

const ACCEPTED = { runtimeId: "runtime-1" }

const acceptsAfterStaging = Effect.map(stagingOfThePackage, (stage): Executor["launch"] => (submission) => Effect.as(stage(submission), ACCEPTED))

live("a launch from the source files records that its command line ran from source and the SHA-256 of the worker bundle that the executor staged, in ultrafuzz_build as the last key of the record", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerWorkspace
    const executor = executorWith({ launch: yield* acceptsAfterStaging })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "from-source" })
      expect(SHA256_OF_WORKER_BUNDLE).toMatch(/^[0-9a-f]{64}$/)
      expect(run.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: SHA256_OF_WORKER_BUNDLE })
      expect(keysOf(run.ultrafuzz_build)).toEqual(["command_line", "worker_sha256"])
      const stored = yield* storedAsJson(join(home, "runs", run.id, "run.json"))
      expect(stored).toEqual(run)
      expect(keysOf(stored)).toEqual(KEYS_OF_A_LAUNCHED_RECORD)
      expect(run.ultrafuzz_version).toBe("0.2.0-experimental")
    }).pipe(onExecutor({ home, executor }))
  }))

live("the job that the launch stages has the build of the command line as the last key of its record, with an empty digest: the worker bundle is staged after it", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerWorkspace
    const executor = executorWith({ launch: yield* acceptsAfterStaging })
    yield* Effect.gen(function*() {
      const run = yield* (yield* Engine).launch({ repository: "example", label: "staged" })
      const staged = yield* stagedRecord(home, run.id)
      expect(staged.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: "" })
      expect(keysOf(staged)).toEqual(KEYS_OF_A_LAUNCHED_RECORD)
    }).pipe(onExecutor({ home, executor }))
  }))

live("a launch by a built command line records the commit of its build and whether the tree had uncommitted changes, and a build without a commit as one", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerWorkspace
    const executor = executorWith({ launch: yield* acceptsAfterStaging })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      for (const build of [BUILT, BUILT_FROM_CHANGES, BUILT_WITHOUT_COMMIT]) {
        const run = yield* Effect.provideService(engine.launch({ repository: "example", label: "built" }), BuildOfThisProgram, build)
        expect(run.ultrafuzz_build).toEqual({ command_line: build, worker_sha256: SHA256_OF_WORKER_BUNDLE })
        expect((yield* registry.read(run.id)).ultrafuzz_build).toEqual(run.ultrafuzz_build)
        expect((yield* stagedRecord(home, run.id)).ultrafuzz_build?.command_line).toEqual(build)
      }
    }).pipe(onExecutor({ home, executor }))
  }))

live("the digest of the worker bundle stays empty when the executor staged none and when the launch did not start, and a launch that may have been accepted records the digest of the bundle that was staged", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerWorkspace
    const stage = yield* stagingOfThePackage
    const answers: { launch: Executor["launch"] } = { launch: () => Effect.succeed(ACCEPTED) }
    const executor = executorWith({ launch: (submission) => answers.launch(submission) })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const withoutBundle = yield* engine.launch({ repository: "example", label: "nothing-staged" })
      expect(withoutBundle.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: "" })
      answers.launch = (submission) => Effect.andThen(stage(submission), Effect.fail(new LaunchNotStarted({ cause: new Error("no capacity") })))
      yield* Effect.flip(engine.launch({ repository: "example", label: "not-started" }))
      answers.launch = (submission) => Effect.andThen(stage(submission), Effect.fail(new LaunchUnconfirmed({ cause: new Error("connection lost") })))
      yield* Effect.flip(engine.launch({ repository: "example", label: "unconfirmed" }))
      const stored = new Map((yield* engine.list).map((run) => [run.label, run]))
      expect([stored.get("not-started")?.error, stored.get("not-started")?.ultrafuzz_build?.worker_sha256]).toEqual(["no capacity", ""])
      expect([stored.get("unconfirmed")?.error, stored.get("unconfirmed")?.ultrafuzz_build?.worker_sha256]).toEqual(["connection lost", SHA256_OF_WORKER_BUNDLE])
      expect(keysOf(stored.get("unconfirmed")).slice(-2)).toEqual(["ultrafuzz_build", "error"])
    }).pipe(onExecutor({ home, executor }))
  }))

const completedWith = (changes: (launched: RunRecord) => Partial<RunRecord>) => (record: RunRecord) =>
  Effect.succeed<Observation>({ _tag: "Completed", record: completionRecordOf({ ...record, ...changes(record) }), runtimeId: "runtime-1" })

const asLaunched = (record: RunRecord): RunRecord => record

const asLaunchedBeforeTheKeyExisted = ({ ultrafuzz_build: _added, ...before }: RunRecord): RunRecord => before

const endedRun = Effect.fn("endedRun")(function*(run: { readonly observe: Executor["observe"]; readonly localRecord?: (launched: RunRecord) => RunRecord }) {
  const { home } = yield* dockerWorkspace
  const outputs = yield* outputsOfAWorker
  const executor = executorWith({ launch: yield* acceptsAfterStaging, observe: run.observe, downloadOutputs: ({ destination }) => outputs(destination) })
  return yield* Effect.gen(function*() {
    const engine = yield* Engine
    const launched = yield* engine.launch({ repository: "example", label: "ended" })
    const beforeStatus = yield* (yield* RunRegistry).update(launched.id, run.localRecord ?? asLaunched)
    const ended = yield* engine.status(launched.id)
    return { home, launched, beforeStatus, ended }
  }).pipe(onExecutor({ home, executor }))
})

const packagedRunOf = Effect.fn("packagedRunOf")(function*(home: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  return parse(yield* fs.readFileString(join(home, "runs", id, "artifacts/run.yml")))
})

live("run.yml of the package has the build of ultrafuzz of the record, after the executor", () =>
  Effect.gen(function*() {
    const { home, launched, ended } = yield* endedRun({ observe: completedWith(() => ({})) })
    expect(ended).toMatchObject({ state: "finished", collection: { state: "collected" } })
    const packaged = yield* packagedRunOf(home, launched.id)
    expect(packaged.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: SHA256_OF_WORKER_BUNDLE })
    expect(packaged.ultrafuzz_build).toEqual(ended.ultrafuzz_build)
    expect(keysOf(packaged)).toEqual(KEYS_OF_RUN_YML)
  }))

live("a run whose record has no ultrafuzz_build, as each record from before the key existed, ends without one, in the record and in run.yml", () =>
  Effect.gen(function*() {
    const { home, launched, beforeStatus, ended } = yield* endedRun({ observe: completedWith(() => ({})), localRecord: asLaunchedBeforeTheKeyExisted })
    expect(keysOf(beforeStatus)).toEqual(KEYS_OF_A_LAUNCHED_RECORD.slice(0, -1))
    expect(ended).toMatchObject({ state: "finished", collection: { state: "collected" } })
    expect(keysOf(ended)).not.toContain("ultrafuzz_build")
    expect(keysOf(yield* packagedRunOf(home, launched.id))).toEqual(KEYS_OF_RUN_YML.filter((key) => key !== "ultrafuzz_build"))
  }))

live("the status of an ended run keeps what the launch wrote in ultrafuzz_build, whatever the completion record says there, and takes the build of the worker from the completion record, also for run.yml", () =>
  Effect.gen(function*() {
    const reported = { command_line: BUILT_WITHOUT_COMMIT, worker_sha256: "0".repeat(64), worker: BUILT_FROM_CHANGES }
    const { home, launched, ended } = yield* endedRun({ observe: completedWith(() => ({ ultrafuzz_build: reported })) })
    expect(ended).toMatchObject({ state: "finished", collection: { state: "collected" } })
    expect(ended.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: SHA256_OF_WORKER_BUNDLE, worker: BUILT_FROM_CHANGES })
    expect(keysOf(ended.ultrafuzz_build)).toEqual(["command_line", "worker_sha256", "worker"])
    const stored = yield* storedAsJson(join(home, "runs", launched.id, "run.json"))
    expect(keysOf(stored).slice(0, KEYS_OF_A_LAUNCHED_RECORD.length)).toEqual(KEYS_OF_A_LAUNCHED_RECORD)
    const packaged = yield* packagedRunOf(home, launched.id)
    expect(packaged.ultrafuzz_build).toEqual(ended.ultrafuzz_build)
    expect(keysOf(packaged)).toEqual(KEYS_OF_RUN_YML)
  }))

live("a completion record without the build of the worker, as a worker from before the key existed writes it, leaves the build of the launch as it is", () =>
  Effect.gen(function*() {
    const { launched, ended } = yield* endedRun({ observe: completedWith(() => ({})) })
    expect(ended.ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: SHA256_OF_WORKER_BUNDLE })
    expect(ended.ultrafuzz_build).toEqual(launched.ultrafuzz_build)
    expect(keysOf(ended.ultrafuzz_build)).toEqual(["command_line", "worker_sha256"])
  }))

live("a local ultrafuzz_build in a form that this version does not know stays as it is when the run ends, and a build of the worker in such a form is not taken", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* dockerWorkspace
    const outputs = yield* outputsOfAWorker
    const ofALaterVersion = { built_by: "a later form" }
    const reported: { ultrafuzz_build: unknown } = { ultrafuzz_build: { command_line: BUILT, worker_sha256: "0".repeat(64), worker: BUILT } }
    const executor = executorWith({
      launch: yield* acceptsAfterStaging,
      observe: (record) => Effect.succeed<Observation>({ _tag: "Completed", record: acceptedByAnAdapter({ ...record, ...END_OF_A_WORKER, ...reported }), runtimeId: "runtime-1" }),
      downloadOutputs: ({ destination }) => outputs(destination)
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const later = yield* engine.launch({ repository: "example", label: "later-form" })
      const file = join(home, "runs", later.id, "run.json")
      yield* fs.writeFileString(file, JSON.stringify({ ...Object(yield* storedAsJson(file)), ultrafuzz_build: ofALaterVersion }))
      yield* engine.status(later.id)
      expect(Object(yield* storedAsJson(file)).ultrafuzz_build).toEqual(ofALaterVersion)
      reported.ultrafuzz_build = { command_line: BUILT, worker_sha256: "0".repeat(64), worker: "a later form" }
      const known = yield* engine.launch({ repository: "example", label: "known-form" })
      expect((yield* engine.status(known.id)).ultrafuzz_build).toEqual({ command_line: FROM_SOURCE, worker_sha256: SHA256_OF_WORKER_BUNDLE })
    }).pipe(onExecutor({ home, executor }))
  }))

live("for a local record without ultrafuzz_build the host changes nothing there: a build that the completion record holds stays as that record has it", () =>
  Effect.gen(function*() {
    const reported = { command_line: BUILT, worker_sha256: "0".repeat(64), worker: BUILT }
    const { ended } = yield* endedRun({ observe: completedWith(() => ({ ultrafuzz_build: reported })), localRecord: asLaunchedBeforeTheKeyExisted })
    expect(ended.ultrafuzz_build).toEqual(reported)
  }))
