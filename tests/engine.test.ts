import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Clock, Context, DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Schema } from "effect"
import { parse } from "yaml"
import { Engine, HostEnvironment } from "../src/engine"
import { type CancelAnswer, ExecutorFailure, ExecutorRefused, ExecutorRegistry, type Launched, LaunchNotStarted, LaunchUnconfirmed, type Observation, type Submission } from "../src/executor"
import { GitHubCli } from "../src/github"
import { CommandFailed } from "../src/host-command"
import { Publisher } from "../src/publish"
import { ProfileCatalog } from "../src/profiles"
import { settled, type StatusFailure } from "../src/reconciler"
import { RunBusy, RunRegistry } from "../src/store"
import { checked, type RunRecord, WorkerJob } from "../src/types"
import {
  API_KEY,
  committed,
  completionRecordOf,
  configOf,
  DOCKER_TABLE,
  engineOnCloud,
  executorWith,
  idOf,
  KEY_VARIABLE,
  MINUTE,
  MODAL_TABLE,
  onExecutor,
  outputsOfAWorker,
  printedBy,
  stillRunningAfterAMoment,
  timeIs,
  timePasses,
  unanswered,
  workspaceWithSource
} from "./support/cloud"
import * as it from "./support/effect"
import { engineWith, gitOfThisMachine, withWaitLimits } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import { objectAt, objectIn } from "./support/json"
import { TestTime } from "./support/time"

const timed = it.layer(BunFileSystem.layer)

const live = it.liveLayer(BunFileSystem.layer)

const local = engineOnCloud({ results: "none" })

const publishing = engineOnCloud()

const UNKNOWN_RUN = "20261127-120000-deadbeef"

const notStarted = (cause: string): LaunchNotStarted => new LaunchNotStarted({ cause: new Error(cause) })

const unconfirmed = (cause: string): LaunchUnconfirmed => new LaunchUnconfirmed({ cause: new Error(cause) })

const isWorkerJob = checked(WorkerJob)

const stagedJob = Effect.fn("stagedJob")(function*(home: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  const job: unknown = JSON.parse(yield* fs.readFileString(join(home, "runs", id, "staging/job.json")))
  return isWorkerJob(job) ? job : yield* Effect.die(new Error(`The staged job of run ${id} is no worker job.`))
})

const RunContext = Schema.fromJsonString(Schema.Struct({ timeout_seconds: Schema.Number }))

const promptedTimeout = Effect.fn("promptedTimeout")(function*(home: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  const prompt = yield* fs.readFileString(join(home, "runs", id, "staging/prompt.txt"))
  return Schema.decodeUnknownSync(RunContext)(/\{[\s\S]*?\n\}/.exec(prompt)?.[0]).timeout_seconds
})

timed("a launch returns a running run with an ID of its time, the commit of the source and a pending publication", () =>
  Effect.gen(function*() {
    const { engine, launch } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    expect(run.id).toMatch(/^\d{8}-\d{6}-[a-f0-9]{8}$/)
    expect(run.source.commit).toMatch(/^[a-f0-9]{40}$/)
    expect(run.publication).toMatchObject({ state: "pending", repository: "owner/private-results" })
    expect((yield* engine.status(run.id)).state).toBe("running")
  }))

timed("a launch records every key of the usage as unknown, in the order of a finished record, in the stored record and in the staged job", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "not-counted-yet" })
    const stored = objectIn(yield* fs.readFileString(join(home, "runs", run.id, "run.json")))
    const staged = objectIn(yield* fs.readFileString(join(home, "runs", run.id, "staging/job.json")))
    for (const usage of [run.usage, objectAt(stored, "usage"), objectAt(staged, "record", "usage")]) {
      expect(Object.entries(usage)).toEqual([
        ["input_tokens", null],
        ["uncached_input_tokens", null],
        ["cached_input_tokens", null],
        ["cache_write_input_tokens", null],
        ["output_tokens", null],
        ["reasoning_output_tokens", null],
        ["cost_usd", null],
        ["cost_provenance", "unknown"]
      ])
    }
  }))

timed("the executor is asked to launch a run that the registry has as launching, with the API key beside a staged job that does not hold it and a prompt that names the output directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, launch, registry } = yield* local
    const states: Array<string> = []
    cloud.onLaunch = (record) => Effect.orDie(Effect.asVoid(Effect.tap(registry.read(record.id), (stored) => Effect.sync(() => states.push(stored.state)))))
    const run = yield* launch({ repository: "example", label: "handed-over" })
    const staging = join(home, "runs", run.id, "staging")
    expect(states).toEqual(["launching"])
    expect(cloud.submissions.map((submission) => [submission.stagingDirectory, submission.credential])).toEqual([[staging, { variable: "OPENROUTER_API_KEY", value: API_KEY }]])
    expect(yield* fs.readFileString(join(staging, "job.json"))).not.toContain(API_KEY)
    expect(yield* fs.readFileString(join(staging, "prompt.txt"))).toContain("/run-data/outputs/raw")
  }))

timed("a run that was launched without --publish has nothing to publish, also when its repository has a results repository", () =>
  Effect.gen(function*() {
    const unpublished = yield* local
    const kept = yield* unpublished.launch({ repository: "example", label: "local" })
    expect(kept.publication).toMatchObject({ state: "disabled", repository: null, pr_url: null })
    expect(kept.collection).toEqual({ state: "pending", path: null, report: null })
    const { cloud, engine, launch, publications } = yield* publishing
    const quiet = yield* launch({ repository: "example", label: "quiet" })
    expect(quiet.publication).toMatchObject({ state: "disabled", repository: "owner/private-results" })
    cloud.finish(quiet.id, { report: "# Report" })
    expect((yield* engine.status(quiet.id)).publication.state).toBe("disabled")
    expect(publications.attempts).toBe(0)
  }))

timed("a launch with --publish for a repository without a results repository is refused before the executor is asked", () =>
  Effect.gen(function*() {
    const { cloud, launch, requested } = yield* local
    const refused = yield* Effect.flip(launch({ repository: "example", label: "publish", publish: true }))
    expect(refused.message).toBe(
      "--publish needs a results repository. Set results_repository under [repositories.example] in ultrafuzz.toml, or launch without --publish to keep the report on this machine."
    )
    expect([cloud.launches, requested]).toEqual([0, []])
  }))

timed("a run records the executor that it was launched on, with the resources of its table, the time that was asked for and the handles of the platform", () =>
  Effect.gen(function*() {
    const { cloud, modal: modalCloud, launch, requested } = yield* local
    const docker = yield* launch({ repository: "example", label: "docker" })
    expect(docker.executor).toEqual({
      name: "docker",
      cpu: 1,
      memory_mib: 1024,
      timeout_seconds: 3600,
      container_name: `ultrafuzz-${docker.id}`,
      volume_name: `ultrafuzz-${docker.id}`,
      runtime_id: `sb-${docker.id}`
    })
    const modal = yield* launch({ repository: "example", label: "modal", executor: "modal", timeout_seconds: 3600 })
    expect(modal.executor).toEqual({ name: "modal", app: "ultrafuzz-test", cpu: 2, memory_mib: 2048, timeout_seconds: 3600, volume_name: modal.id, runtime_id: `sb-${modal.id}` })
    expect(requested).toEqual(["docker", "modal"])
    expect([cloud.launches, modalCloud.launches]).toEqual([1, 1])
    expect(modalCloud.records.get(modal.id)?.executor.timeout_seconds).toBe(3600)
  }))

timed("each later command of a run goes to the executor that the run was launched on, and to no other", () =>
  Effect.gen(function*() {
    const { cloud, modal: modalCloud, engine, launch } = yield* local
    const docker = yield* launch({ repository: "example", label: "docker" })
    const modal = yield* launch({ repository: "example", label: "modal", executor: "modal", timeout_seconds: 3600 })
    expect((yield* engine.status(modal.id)).state).toBe("running")
    yield* engine.cancel(modal.id)
    modalCloud.finish(modal.id, { report: "# Report" })
    expect((yield* engine.status(modal.id)).collection.state).toBe("collected")
    yield* engine.collect({ id: modal.id, downloadAgain: true })
    expect([modalCloud.observations, modalCloud.cancelled.length, modalCloud.downloads]).toEqual([2, 1, 2])
    expect([cloud.observations, cloud.cancelled.length, cloud.downloads]).toEqual([0, 0, 0])
    cloud.finish(docker.id, { report: "# Report" })
    yield* engine.status(docker.id)
    expect([cloud.observations, cloud.downloads, modalCloud.observations, modalCloud.downloads]).toEqual([1, 1, 2, 2])
  }))

timed("a 24-hour run on Modal is planned with the time that Modal gives it: in the record, in the record of the executor, in the deadline of the job and in the prompt", () =>
  Effect.gen(function*() {
    const { home, modal, launch } = yield* local
    const before = yield* Clock.currentTimeMillis
    const run = yield* launch({ repository: "example", label: "day", executor: "modal", timeout_seconds: 86_400 })
    expect(run.executor.timeout_seconds).toBe(86_100)
    expect(modal.records.get(run.id)?.executor.timeout_seconds).toBe(86_100)
    const job = yield* stagedJob(home, run.id)
    expect(job.record.executor.timeout_seconds).toBe(86_100)
    expect(Date.parse(job.deadline_at)).toBe(before + 86_100_000)
    expect(yield* promptedTimeout(home, run.id)).toBe(86_100 - 1800)
  }))

timed("a 24-hour run on Docker is planned with the full day", () =>
  Effect.gen(function*() {
    const { home, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "day", executor: "docker", timeout_seconds: 86_400 })
    expect(run.executor.timeout_seconds).toBe(86_400)
    expect(yield* promptedTimeout(home, run.id)).toBe(86_400 - 1800)
  }))

const COLLABORATIVE = "v2/property-specification-collaborative"

const RunSettings = Schema.fromJsonString(Schema.Struct({ harness: Schema.String, model: Schema.String, effort: Schema.optionalKey(Schema.String) }))

const promptedSettings = Effect.fn("promptedSettings")(function*(home: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  const prompt = yield* fs.readFileString(join(home, "runs", id, "staging/prompt.txt"))
  return Schema.decodeUnknownSync(RunSettings)(/\{[\s\S]*?\n\}/.exec(prompt)?.[0])
})

timed("the prompt of a run names the harness, the model and the effort that the run was launched with, and no effort when the run has none", () =>
  Effect.gen(function*() {
    const { home, launch } = yield* local
    const chosen = yield* launch({ repository: "example", label: "chosen", harness: "claude-code", model: "claude-chosen", effort: "high", audit_profile: COLLABORATIVE })
    expect(yield* promptedSettings(home, chosen.id)).toEqual({ harness: "claude-code", model: "claude-chosen", effort: "high" })
    const configured = yield* launch({ repository: "example", label: "configured", audit_profile: COLLABORATIVE })
    expect(yield* promptedSettings(home, configured.id)).toEqual({ harness: "opencode", model: "provider/example" })
  }))

const asInitWroteIt = engineOnCloud({ config: "of-init" })

timed("the configuration that init wrote, with a model and a repository added, launches Pareto v2 with OpenCode and the resources of the template on each executor", () =>
  Effect.gen(function*() {
    const { launch } = yield* asInitWroteIt
    const docker = yield* launch({ repository: "example", label: "docker", key_env: KEY_VARIABLE })
    expect(docker.profile.name).toBe("v2/pareto")
    expect(docker.harness).toEqual({ name: "opencode", model: "provider/example", effort: undefined, provider: "openrouter", auth: "api-key" })
    expect(docker.executor).toMatchObject({ name: "docker", cpu: 8, memory_mib: 65_536, timeout_seconds: 21_600 })
    const modal = yield* launch({ repository: "example", label: "modal", key_env: KEY_VARIABLE, executor: "modal" })
    expect(modal.profile.name).toBe("v2/pareto")
    expect(modal.executor).toMatchObject({ name: "modal", app: "ultrafuzz", cpu: 8, memory_mib: 65_536, timeout_seconds: 86_100 })
  }))

const modalOnly = engineOnCloud({ defaults: 'executor="modal"\n', tables: MODAL_TABLE })

timed("an executor without a table in the configuration is refused by launch and by recover, before an executor is asked", () =>
  Effect.gen(function*() {
    const { cloud, modal, engine, launch, requested } = yield* modalOnly
    const sentence = "Executor docker is not configured. Add a [docker] table to ultrafuzz.toml."
    expect((yield* Effect.flip(launch({ repository: "example", label: "none", executor: "docker" }))).message).toBe(sentence)
    expect((yield* Effect.flip(engine.recover({ executor: "docker" }))).message).toBe(sentence)
    expect([cloud.launches + modal.launches, requested]).toEqual([0, []])
  }))

timed("a launch and a recovery without an executor name use the default executor of the configuration, with the time of its table", () =>
  Effect.gen(function*() {
    const { engine, launch, requested } = yield* modalOnly
    const run = yield* launch({ repository: "example", label: "default" })
    expect(run.executor.name).toBe("modal")
    expect(run.executor.timeout_seconds).toBe(7200)
    yield* engine.recover()
    expect(requested).toEqual(["modal"])
  }))

timed("a run ID as properties stages the collected report of that run as an input, with its digest and its source run, and launches no other run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* publishing
    const specification = yield* launch({ repository: "example", label: "properties" })
    expect((yield* engine.status(specification.id)).collection.state).toBe("pending")
    cloud.finish(specification.id, { report: "P-001: supply is conserved." })
    const run = yield* launch({ repository: "example", label: "fuzz", audit_profile: "v2/stateful-fuzzing", properties: specification.id })
    expect(cloud.launches).toBe(2)
    expect(run.inputs[0]?.source_run).toBe(specification.id)
    expect(run.inputs[0]?.sha256).toHaveLength(64)
    expect(yield* fs.readFileString(join(home, "runs", run.id, "staging/reference/properties"))).toContain("P-001")
  }))

timed("a launch of a profile that requires properties without them, or for a harness that the profile does not support, is refused before the executor is asked", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, launch, requested } = yield* local
    const withoutProperties = yield* Effect.flip(launch({ repository: "example", label: "no-input", audit_profile: "v2/stateful-fuzzing" }))
    expect(withoutProperties.message).toBe("v2/stateful-fuzzing requires --properties <file | run-id>.")
    const forOneHarness = { name: "v2/pareto", description: "A copy that lists one harness", harnesses: ["opencode"], available: true }
    yield* fs.writeFileString(join(home, "prompts/v2/pareto/profile.json"), JSON.stringify(forOneHarness))
    const otherHarness = yield* Effect.flip(launch({ repository: "example", label: "pareto", audit_profile: "v2/pareto", harness: "codex" }))
    expect(otherHarness.message).toBe("Profile v2/pareto does not support codex. Supported: opencode")
    expect([cloud.launches, requested]).toEqual([0, []])
  }))

timed("a properties file that holds only white space is refused before the executor is asked to launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, launch } = yield* local
    const empty = join(home, "empty.md")
    yield* fs.writeFileString(empty, " \n")
    const refused = yield* Effect.flip(launch({ repository: "example", label: "empty", audit_profile: "v2/stateful-fuzzing", properties: empty }))
    expect(refused.message).toBe(`Run ${idOf(refused)}: Properties must be a nonempty report file.`)
    expect(cloud.launches).toBe(0)
  }))

timed("a cancellation that arrives while the executor is asked to launch reaches the runtime that the executor accepted, and the run ends as cancelled", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* publishing
    cloud.onLaunch = (record) => Effect.orDie(Effect.asVoid(engine.cancel(record.id)))
    const run = yield* launch({ repository: "example", label: "cancel-submission" })
    expect(run.end).toBe("cancelled")
    expect(cloud.cancelled).toEqual([run.id, run.id])
    cloud.finish(run.id, { report: "# Partial delivery", end: "cancelled", code: 143 })
    const result = yield* engine.status(run.id)
    expect(result.status).toBe("succeeded")
    expect(result.end).toBe("cancelled")
  }))

const seenBy = (engine: Engine["Service"], seen: Array<RunRecord>) => (record: RunRecord) =>
  Effect.orDie(Effect.asVoid(Effect.tap(engine.status(record.id), (found) => Effect.sync(() => seen.push(found)))))

timed("a launch whose preparation takes more than 30 minutes is not ended as lost by a status call during it, although the executor does not know the run", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const seen: Array<RunRecord> = []
    cloud.observation = { _tag: "Unknown" }
    cloud.onPrepare = (record) => Effect.andThen(timePasses(31 * MINUTE), seenBy(engine, seen)(record))
    cloud.onLaunch = seenBy(engine, seen)
    const slowBuild = yield* launch({ repository: "example", label: "slow-build" })
    expect(seen.map((record) => record.state)).toEqual(["prepared", "launching"])
    expect([cloud.observations, cloud.downloads]).toEqual([1, 0])
    expect(slowBuild).toMatchObject({ state: "running", status: "pending", end: null, collection: { state: "pending" } })
  }))

timed("a lost verdict that a status call made during a slow submission does not stay: the launch returns a running run, and the real report is collected later", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, engine, launch } = yield* local
    const seen: Array<RunRecord> = []
    cloud.observation = { _tag: "Unknown" }
    cloud.onLaunch = (record) => Effect.andThen(timePasses(31 * MINUTE), seenBy(engine, seen)(record))
    const slowUpload = yield* launch({ repository: "example", label: "slow-upload" })
    expect(seen).toMatchObject([{ state: "finished", end: "lost", collection: { state: "collected", report: null } }])
    expect(slowUpload).toMatchObject({
      state: "running",
      status: "pending",
      end: null,
      exit_code: null,
      finished_at: null,
      collection: { state: "pending", path: null, report: null },
      executor: { runtime_id: `sb-${slowUpload.id}` }
    })
    expect(slowUpload.error).toBeUndefined()
    cloud.observation = undefined
    cloud.finish(slowUpload.id, { report: "# Report\nThe real one." })
    const done = yield* engine.status(slowUpload.id)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "collected" } })
    expect(yield* fs.readFileString(done.collection.report ?? "")).toContain("The real one.")
    expect(cloud.downloads).toBe(2)
  }))

timed("a collection that is still running when the launch returns does not undo the launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const scope = yield* Effect.scope
    const { cloud, engine, launch, registry } = yield* local
    const downloading = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const polls: Array<Fiber.Fiber<RunRecord, StatusFailure>> = []
    cloud.observation = { _tag: "Unknown" }
    cloud.onDownload = () => Effect.andThen(Deferred.succeed(downloading, undefined), Deferred.await(released))
    cloud.onLaunch = (record) =>
      Effect.gen(function*() {
        yield* timePasses(31 * MINUTE)
        polls.push(yield* Effect.forkIn(engine.status(record.id), scope))
        yield* Deferred.await(downloading)
      })
    const run = yield* launch({ repository: "example", label: "overlap" })
    expect(run.state).toBe("running")
    yield* Deferred.succeed(released, undefined)
    expect((yield* Effect.forEach(polls, Fiber.join, { concurrency: 1 })).map((record) => record.state)).toEqual(["running"])
    expect(yield* registry.read(run.id)).toMatchObject({ state: "running", status: "pending", end: null, collection: { state: "pending" }, executor: { runtime_id: `sb-${run.id}` } })
    cloud.observation = undefined
    cloud.onDownload = () => Effect.void
    cloud.finish(run.id, { report: "# Report\nThe real one." })
    const done = yield* engine.status(run.id)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(yield* fs.readFileString(done.collection.report ?? "")).toContain("The real one.")
  }))

const NOTHING_ON_EXECUTOR = { state: "finished", status: "failed", collection: { state: "collected", path: null, report: null }, publication: { state: "disabled" } }

timed("a launch that fails before it reaches the executor leaves a settled run with nothing to collect and nothing to publish, which no later command changes", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications } = yield* publishing
    cloud.onPrepare = () => Effect.fail(unanswered("The docker command was not found."))
    const failure = yield* Effect.flip(launch({ repository: "example", label: "no-docker", publish: true }))
    const id = idOf(failure)
    expect(failure.message).toBe(`Run ${id}: The docker command was not found.`)
    const records = [
      yield* engine.status(id),
      yield* engine.status(id),
      yield* engine.collect({ id, downloadAgain: false }),
      yield* engine.collect({ id, downloadAgain: true }),
      yield* engine.wait(id)
    ]
    for (const record of records) {
      expect(record).toMatchObject({ ...NOTHING_ON_EXECUTOR, end: "error", error: "The docker command was not found.", started_at: null, publication: { state: "disabled", pr_url: null } })
      expect(record.collection.error).toBeUndefined()
      expect(settled(record)).toBe(true)
    }
    expect([cloud.launches, cloud.observations, cloud.downloads, publications.attempts]).toEqual([0, 0, 0, 0])
  }))

timed("a launch that the executor did not start ends at once as an error, and status, a forced collection and a watch leave the run alone also 30 minutes later", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, publications, registry } = yield* publishing
    cloud.onLaunch = () => Effect.fail(notStarted("docker start failed (exit 125): no such runtime"))
    const failure = yield* Effect.flip(launch({ repository: "example", label: "refused", publish: true }))
    const id = idOf(failure)
    expect(failure.message).toBe(`Run ${id}: docker start failed (exit 125): no such runtime`)
    yield* timePasses(31 * MINUTE)
    for (const record of [yield* registry.read(id), yield* engine.status(id), yield* engine.collect({ id, downloadAgain: true })]) {
      expect(record).toMatchObject({ ...NOTHING_ON_EXECUTOR, end: "error", error: "docker start failed (exit 125): no such runtime" })
      expect(settled(record)).toBe(true)
    }
    expect(yield* engine.watch({ intervalMs: MINUTE })).toEqual([])
    expect([cloud.observations, cloud.downloads, publications.attempts]).toEqual([0, 0, 0])
  }))

timed("a launch that the executor did not start and that was cancelled during the submission ends as cancelled, with the error of the launch", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    cloud.onLaunch = (record) => Effect.andThen(Effect.orDie(engine.cancel(record.id)), Effect.fail(notStarted("upload failed")))
    const stopped = yield* Effect.flip(launch({ repository: "example", label: "stopped" }))
    expect(yield* engine.status(idOf(stopped))).toMatchObject({ state: "finished", end: "cancelled", error: "upload failed", collection: { state: "collected", path: null } })
  }))

timed("a launch that the platform can have accepted stays launching with its error, and the failure says to use status", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    cloud.onLaunch = () => Effect.fail(unconfirmed("connection reset"))
    const unsure = yield* Effect.flip(launch({ repository: "example", label: "unsure" }))
    const id = idOf(unsure)
    expect(unsure.message).toBe(`Run ${id}: connection reset Use status to reconcile a possibly accepted launch.`)
    cloud.observation = { _tag: "Unknown" }
    expect(yield* engine.status(id)).toMatchObject({ state: "launching", end: null, error: "connection reset", collection: { state: "pending" } })
  }))

const lostVerdictDuringLaunch = (fixture: { readonly engine: Engine["Service"]; readonly registry: RunRegistry["Service"] }, verdicts: Array<RunRecord>) =>
(record: RunRecord) =>
  Effect.orDie(Effect.gen(function*() {
    yield* timePasses(31 * MINUTE)
    const lost = yield* fixture.engine.status(record.id)
    verdicts.push(lost)
    yield* fixture.registry.write({ ...lost, unknown_since: lost.finished_at })
  }))

timed("the result of a launch that the executor accepted drops each mark of a lost verdict that a status call made during the launch", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const verdicts: Array<RunRecord> = []
    fixture.cloud.observation = { _tag: "Unknown" }
    fixture.cloud.onLaunch = lostVerdictDuringLaunch(fixture, verdicts)
    const accepted = yield* fixture.launch({ repository: "example", label: "accepted" })
    expect(verdicts).toMatchObject([{ state: "finished", end: "lost", unrecorded: true }])
    expect(accepted).toMatchObject({ state: "running", end: null, executor: { runtime_id: `sb-${accepted.id}` } })
    expect([accepted.error, accepted.unrecorded, accepted.unknown_since]).toEqual([undefined, undefined, undefined])
    expect(yield* fixture.registry.read(accepted.id)).toEqual(accepted)
  }))

timed("the record of a launch that the executor did not start drops each mark of a lost verdict too, and the executor is not asked about the run again", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { cloud, engine, registry } = fixture
    const verdicts: Array<RunRecord> = []
    cloud.observation = { _tag: "Unknown" }
    cloud.onLaunch = (record) => Effect.andThen(lostVerdictDuringLaunch(fixture, verdicts)(record), Effect.fail(notStarted("upload failed")))
    const failure = yield* Effect.flip(fixture.launch({ repository: "example", label: "refused" }))
    const id = idOf(failure)
    const failed = yield* registry.read(id)
    expect(verdicts).toMatchObject([{ state: "finished", end: "lost", unrecorded: true }])
    expect(failed).toMatchObject({ state: "finished", end: "error", error: "upload failed", collection: { state: "collected", path: null, report: null } })
    expect([failed.unrecorded, failed.unknown_since]).toEqual([undefined, undefined])
    expect(settled(failed)).toBe(true)
    const asked = cloud.observations
    expect(yield* engine.status(id)).toEqual(failed)
    expect(cloud.observations).toBe(asked)
  }))

const UNKNOWN: Observation = { _tag: "Unknown" }

const statusHeldInItsLook = Effect.fn("statusHeldInItsLook")(function*(fixture: Effect.Success<typeof local>, launchEnds: Effect.Effect<void, LaunchNotStarted | LaunchUnconfirmed>) {
  const scope = yield* Effect.scope
  const asked = yield* Deferred.make<void>()
  const released = yield* Deferred.make<void>()
  const polls: Array<Fiber.Fiber<RunRecord, StatusFailure>> = []
  fixture.cloud.observe = () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(released)), Effect.as(UNKNOWN))
  fixture.cloud.onLaunch = (record) =>
    Effect.gen(function*() {
      polls.push(yield* Effect.forkIn(fixture.engine.status(record.id), scope))
      yield* Deferred.await(asked)
      yield* launchEnds
    })
  const answered = Effect.andThen(Deferred.succeed(released, undefined), Effect.suspend(() => Effect.forEach(polls, Fiber.join, { concurrency: 1 })))
  return { answered }
})

timed("a status call that is in flight when a launch writes its result does not write the old record back", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { answered } = yield* statusHeldInItsLook(fixture, Effect.void)
    const run = yield* fixture.launch({ repository: "example", label: "in-flight" })
    expect(run).toMatchObject({ state: "running", executor: { runtime_id: `sb-${run.id}` } })
    expect(yield* answered).toMatchObject([{ state: "running", executor: { runtime_id: `sb-${run.id}` } }])
    const stored = yield* fixture.registry.read(run.id)
    expect(stored).toMatchObject({ state: "running", end: null, executor: { runtime_id: `sb-${run.id}` } })
    expect(stored.last_observed_at).not.toBeNull()
  }))

timed("a status call that is in flight when a launch ends as not started returns and leaves the ended record", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { answered } = yield* statusHeldInItsLook(fixture, Effect.fail(notStarted("upload failed: quota")))
    const failure = yield* Effect.flip(fixture.launch({ repository: "example", label: "failed" }))
    expect(yield* answered).toMatchObject([{ state: "finished", end: "error", error: "upload failed: quota" }])
    expect(yield* fixture.registry.read(idOf(failure))).toMatchObject({ state: "finished", end: "error", error: "upload failed: quota", collection: { state: "collected", path: null } })
  }))

timed("a status call that is in flight when a launch ends unconfirmed returns and leaves the launching record with the error", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { answered } = yield* statusHeldInItsLook(fixture, Effect.fail(unconfirmed("connection reset")))
    const open = yield* Effect.flip(fixture.launch({ repository: "example", label: "open" }))
    expect(yield* answered).toMatchObject([{ state: "launching", error: "connection reset" }])
    expect((yield* fixture.registry.read(idOf(open))).error).toBe("connection reset")
  }))

timed("a cancel of a running run that the executor does not know fails and says that nothing was stopped, and the run is not marked", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "elsewhere" })
    cloud.known = false
    const refused = yield* Effect.flip(engine.cancel(run.id))
    expect(refused.message).toBe(`Run ${run.id}: the docker executor does not know this run, so nothing was stopped. Check the credentials and the environment of this command.`)
    expect(yield* registry.read(run.id)).toMatchObject({ state: "running", end: null })
    cloud.known = true
    expect(yield* engine.cancel(run.id)).toMatchObject({ state: "running", end: "cancelled" })
    expect(cloud.cancelled).toEqual([run.id, run.id])
  }))

timed("a cancel of a launching run that has no runtime yet marks the run as cancelled and says nothing, although the executor does not know the run", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const early = yield* launch({ repository: "example", label: "early" })
    cloud.known = false
    yield* registry.write({ ...early, state: "launching", executor: { ...early.executor, runtime_id: null } })
    const cancelled = yield* printedBy(engine.cancel(early.id))
    expect(cancelled.value.end).toBe("cancelled")
    expect(cancelled.lines).toEqual([])
  }))

timed("a cancellation before the run is handed to the executor ends the run with nothing to collect, and the executor is not asked to launch", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    cloud.onPrepare = (record) => Effect.orDie(Effect.asVoid(engine.cancel(record.id)))
    const run = yield* launch({ repository: "example", label: "early-cancel" })
    expect(run).toMatchObject({ state: "finished", status: "failed", end: "cancelled", collection: { state: "collected", path: null } })
    expect(yield* engine.status(run.id)).toEqual(run)
    expect([cloud.launches, cloud.observations, cloud.downloads]).toEqual([0, 0, 0])
  }))

const notFoundIn = (home: string): string => `Run ${UNKNOWN_RUN} was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`

timed("each command for a run ID that the workspace does not have fails with one sentence, also in a workspace without a registry, and makes no directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine } = yield* local
    yield* fs.remove(join(home, "runs"), { recursive: true, force: true })
    const failures = [
      yield* Effect.flip(engine.status(UNKNOWN_RUN)),
      yield* Effect.flip(engine.collect({ id: UNKNOWN_RUN, downloadAgain: false })),
      yield* Effect.flip(engine.collect({ id: UNKNOWN_RUN, downloadAgain: true })),
      yield* Effect.flip(engine.cancel(UNKNOWN_RUN)),
      yield* Effect.flip(engine.wait(UNKNOWN_RUN))
    ]
    expect(failures.map((failure) => failure.message)).toEqual(failures.map(() => notFoundIn(home)))
    expect(yield* fs.readDirectory(home)).not.toContain("runs")
  }))

timed("the failure for an unknown run ID has the tag RunNotFound, and the registry of the other runs gets no directory for it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "known" })
    const failures = [
      yield* Effect.flip(engine.status(UNKNOWN_RUN)),
      yield* Effect.flip(engine.collect({ id: UNKNOWN_RUN, downloadAgain: false })),
      yield* Effect.flip(engine.cancel(UNKNOWN_RUN)),
      yield* Effect.flip(engine.wait(UNKNOWN_RUN))
    ]
    for (const failure of failures) expect(failure).toMatchObject({ message: notFoundIn(home), _tag: "RunNotFound" })
    expect(yield* fs.readDirectory(join(home, "runs"))).toEqual([run.id])
  }))

timed("a wait for a run ID that the workspace does not have fails at once, before the executor is asked", () =>
  Effect.gen(function*() {
    const { cloud, modal, engine, requested } = yield* local
    expect((yield* Effect.flip(engine.wait("20200101-000000-00000000")))._tag).toBe("RunNotFound")
    expect([cloud.observations + modal.observations, requested]).toEqual([0, []])
  }))

timed("a launch whose properties name a run that the workspace does not have fails with the sentence of that run, does not ask the executor to launch, and leaves its own failed record only", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "known" })
    const refused = yield* Effect.flip(launch({ repository: "example", label: "fuzz", audit_profile: "v2/stateful-fuzzing", properties: UNKNOWN_RUN }))
    expect(refused.message).toBe(`Run ${idOf(refused)}: ${notFoundIn(home)}`)
    expect(cloud.launches).toBe(1)
    expect((yield* fs.readDirectory(join(home, "runs"))).sort()).toEqual([run.id, idOf(refused)].sort())
    expect(yield* engine.list).toHaveLength(2)
  }))

const LEFT_OUT = "tracked path left out of the source snapshot: it has the name of a credential store or a cache"

const tracked = Effect.fn("tracked")(function*(source: string, paths: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  for (const path of paths) {
    yield* fs.makeDirectory(join(source, path, ".."), { recursive: true })
    yield* fs.writeFileString(join(source, path), "RPC_URL=http://localhost:8545\n")
  }
  yield* committed(source, "tracked")
})

timed("tracked paths that the source snapshot leaves out are in the record, in the job of the worker and in one line of the launch", () =>
  Effect.gen(function*() {
    const { home, source, launch } = yield* local
    yield* tracked(source, [".npmrc", "packages/a/.env", "packages/a/.cache/fixture.json", "packages/a/index.js"])
    const launched = yield* printedBy(launch({ repository: "example", label: "tracked" }))
    const run = launched.value
    expect(run.omitted).toEqual([".npmrc", "packages/a/.cache", "packages/a/.env"].map((path) => ({ path: `source/${path}`, reason: LEFT_OUT })))
    expect(launched.lines).toEqual([
      `Run ${run.id}: the source snapshot leaves out 3 tracked paths with the name of a credential store or a cache (.npmrc, packages/a/.cache, packages/a/.env). The run record lists them in omitted.`
    ])
    expect((yield* stagedJob(home, run.id)).record.omitted).toEqual(run.omitted)
  }))

timed("a launch of a source that the snapshot takes whole lists no omitted path and writes no line", () =>
  Effect.gen(function*() {
    const { launch } = yield* local
    const launched = yield* printedBy(launch({ repository: "example", label: "plain" }))
    expect(launched.value.omitted).toEqual([])
    expect(launched.lines).toEqual([])
  }))

const PATHS_LEFT_OUT = Array.from({ length: 51 }, (_, index) => `packages/p${String(index + 1).padStart(2, "0")}/.env`)

timed("the record lists each of 50 tracked paths that the snapshot leaves out", () =>
  Effect.gen(function*() {
    const { source, launch } = yield* local
    yield* tracked(source, PATHS_LEFT_OUT.slice(0, 50))
    const run = yield* launch({ repository: "example", label: "fifty" })
    expect(run.omitted).toEqual(PATHS_LEFT_OUT.slice(0, 50).map((path) => ({ path: `source/${path}`, reason: LEFT_OUT })))
  }))

timed("of 51 tracked paths that the snapshot leaves out, the record lists 50 and then one entry with the count of the rest, and the line names the first five", () =>
  Effect.gen(function*() {
    const { source, launch } = yield* local
    yield* tracked(source, PATHS_LEFT_OUT)
    const launched = yield* printedBy(launch({ repository: "example", label: "fifty-one" }))
    const run = launched.value
    expect(run.omitted).toEqual([
      ...PATHS_LEFT_OUT.slice(0, 50).map((path) => ({ path: `source/${path}`, reason: LEFT_OUT })),
      { path: "source", reason: "1 more tracked path was left out of the source snapshot and is not listed" }
    ])
    expect(launched.lines).toEqual([
      `Run ${run.id}: the source snapshot leaves out 51 tracked paths with the name of a credential store or a cache (${PATHS_LEFT_OUT.slice(0, 5).join(", ")}, ...). The run record lists them in omitted.`
    ])
  }))

timed("recover writes the record of a run whose local record is gone, with a pending collection, and the next status collects and publishes the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch } = yield* publishing
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    yield* engine.status(run.id)
    yield* fs.remove(join(home, "runs", run.id), { recursive: true })
    const recovered = yield* engine.recover()
    expect(recovered.runs.map((record) => [record.id, record.collection])).toEqual([[run.id, { state: "pending", path: null, report: null }]])
    const again = yield* engine.status(run.id)
    expect(again.publication.state).toBe("published")
    expect(again.collection.state).toBe("collected")
  }))

const publisherOverGhThatRecords = (asked: Array<string>): Layer.Layer<Publisher> => {
  const refusing = (operation: string) => () =>
    Effect.suspend(() => {
      asked.push(operation)
      return Effect.fail(new CommandFailed({ message: `The test did not expect gh to ${operation}.` }))
    })
  const gh = Layer.succeed(
    GitHubCli,
    GitHubCli.of({
      viewRepository: refusing("view"),
      cloneWithoutCheckout: refusing("clone"),
      pullRequestsNewestFirst: refusing("list"),
      reopenPullRequest: refusing("reopen"),
      createPullRequest: refusing("create")
    })
  )
  return Layer.fresh(Layer.provide(Publisher.layer, Layer.mergeAll(gh, gitOfThisMachine, BunFileSystem.layer)))
}

timed("a recovered run whose stored record names one repository as its source and as its results repository, in two spellings, is collected and not published, and GitHub is asked nothing", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const asked: Array<string> = []
    const { home, cloud, engine, launch } = yield* engineOnCloud({ publisher: publisherOverGhThatRecords(asked) })
    const run = yield* launch({ repository: "example", label: "baseline", publish: true })
    cloud.finish(run.id, { report: "# Report" })
    const stored = cloud.records.get(run.id) ?? run
    const source = "https://github.com/Owner/Private-Results.git"
    cloud.records.set(run.id, { ...stored, source: { ...stored.source, repository: source } })
    yield* fs.remove(join(home, "runs", run.id), { recursive: true })
    const recovered = yield* engine.recover({ id: run.id })
    expect(recovered.runs.map((record) => [record.source.repository, record.publication.repository, record.publication.state])).toEqual([[source, "owner/private-results", "pending"]])
    const sentence =
      `Results repository owner/private-results is the audited repository of this run (${source}). Nothing was published. Set results_repository in ultrafuzz.toml to another private repository and launch again.`
    for (const attempt of ["first", "retry"]) {
      const settledRecord = yield* engine.status(run.id)
      expect([attempt, settledRecord.collection.state, settledRecord.publication.state, settledRecord.publication.error]).toEqual([attempt, "collected", "failed", sentence])
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/raw/report.md"))).toBe("# Report")
    }
    expect(asked).toEqual([])
  }))

timed("recover of one run ID asks the executor for that run only", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine, launch, registry } = yield* local
    const wanted = yield* launch({ repository: "example", label: "wanted" })
    const other = yield* launch({ repository: "example", label: "other" })
    yield* fs.remove(join(home, "runs", wanted.id), { recursive: true })
    yield* fs.remove(join(home, "runs", other.id), { recursive: true })
    expect((yield* engine.recover({ id: wanted.id })).runs.map((record) => record.id)).toEqual([wanted.id])
    expect((yield* registry.read(wanted.id)).id).toBe(wanted.id)
    expect((yield* Effect.flip(registry.read(other.id)))._tag).toBe("RunNotFound")
  }))

timed("recover does not take the collection of the stored record: the recovered run is collected on this machine", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "host-owned" })
    cloud.finish(run.id, { report: "# Report" })
    const remote = cloud.records.get(run.id) ?? run
    cloud.records.set(run.id, { ...remote, collection: { state: "collected", path: "/nowhere/artifacts", report: "/nowhere/artifacts/raw/report.md" } })
    yield* fs.remove(join(home, "runs", run.id), { recursive: true })
    const recovered = yield* engine.recover({ id: run.id })
    expect(recovered.runs.map((record) => record.collection)).toEqual([{ state: "pending", path: null, report: null }])
    expect((yield* registry.read(run.id)).collection).toEqual({ state: "pending", path: null, report: null })
    expect((yield* engine.status(run.id)).collection.path).toBe(join(home, "runs", run.id, "artifacts"))
  }))

timed("recover keeps a local record that exists and rebuilds only the one that is missing", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch, registry } = yield* local
    const kept = yield* launch({ repository: "example", label: "kept" })
    const gone = yield* launch({ repository: "example", label: "gone" })
    cloud.finish(kept.id, { report: "# Report" })
    const collected = yield* engine.status(kept.id)
    expect(collected.collection.state).toBe("collected")
    expect(cloud.records.get(kept.id)?.collection).toEqual({ state: "pending", path: null, report: null })
    yield* fs.remove(join(home, "runs", gone.id), { recursive: true })
    const recovered = yield* engine.recover()
    expect(recovered.runs.map((record) => record.id).sort()).toEqual([kept.id, gone.id].sort())
    expect(recovered.runs.find((record) => record.id === kept.id)).toEqual(collected)
    expect(recovered.conflicts).toEqual([])
    expect(yield* registry.read(kept.id)).toEqual(collected)
    expect((yield* registry.read(gone.id)).collection).toEqual({ state: "pending", path: null, report: null })
  }))

timed("recover of one run ID fails without a write when the local record of that run cannot be read", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine, launch } = yield* local
    const damaged = yield* launch({ repository: "example", label: "damaged" })
    const file = join(home, "runs", damaged.id, "run.json")
    yield* fs.writeFileString(file, '{"schema":')
    expect(Exit.isFailure(yield* Effect.exit(engine.recover({ id: damaged.id })))).toBe(true)
    expect(yield* fs.readFileString(file)).toBe('{"schema":')
  }))

const twoExecutors = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const fixture = yield* local
  const onDocker = yield* fixture.launch({ repository: "example", label: "on-docker" })
  const onModal = yield* fixture.launch({ repository: "example", label: "on-modal", executor: "modal" })
  yield* fs.remove(join(fixture.home, "runs", onDocker.id), { recursive: true })
  yield* fs.remove(join(fixture.home, "runs", onModal.id), { recursive: true })
  return { ...fixture, onDocker, onModal }
})

timed("recover without an executor name and without a run ID asks every configured executor in a fixed order and writes the runs of each", () =>
  Effect.gen(function*() {
    const { engine, registry, onDocker, onModal } = yield* twoExecutors
    const recovered = yield* printedBy(engine.recover())
    expect(recovered.value.runs.map((run) => [run.id, run.executor.name])).toEqual([[onDocker.id, "docker"], [onModal.id, "modal"]])
    expect([recovered.value.failures, recovered.value.conflicts, recovered.lines]).toEqual([[], [], []])
    expect([(yield* registry.read(onDocker.id)).id, (yield* registry.read(onModal.id)).id]).toEqual([onDocker.id, onModal.id])
  }))

timed("an executor that fails as a whole is one recovery failure with one line, the runs of the other executor are written, and the store failures of an executor carry its name", () =>
  Effect.gen(function*() {
    const { cloud, modal, engine, registry, onDocker, onModal } = yield* twoExecutors
    cloud.storeFailures = [{ store: "ultrafuzz-20200101-000000-00000000", reason: "The store has no run record" }]
    modal.listingFailure = "Simulated outage of the platform"
    const recovered = yield* printedBy(engine.recover())
    expect(recovered.value.runs.map((run) => run.id)).toEqual([onDocker.id])
    expect(JSON.stringify(recovered.value.failures)).toBe(JSON.stringify([
      { executor: "docker", store: "ultrafuzz-20200101-000000-00000000", reason: "The store has no run record" },
      { executor: "modal", store: null, reason: "Simulated outage of the platform" }
    ]))
    expect(recovered.lines).toEqual(["The modal executor could not be read: Simulated outage of the platform"])
    expect((yield* registry.read(onDocker.id)).id).toBe(onDocker.id)
    expect((yield* Effect.flip(registry.read(onModal.id)))._tag).toBe("RunNotFound")
  }))

timed("when each of two executors fails as a whole, recover writes one line for each and fails with the failure of the first", () =>
  Effect.gen(function*() {
    const { cloud, modal, engine, registry, onDocker, onModal } = yield* twoExecutors
    cloud.listingFailure = "Docker is away"
    modal.listingFailure = "Modal is away"
    const recovered = yield* printedBy(Effect.flip(engine.recover()))
    expect(recovered.value.message).toBe("Docker is away")
    expect(recovered.lines).toEqual(["The docker executor could not be read: Docker is away", "The modal executor could not be read: Modal is away"])
    expect((yield* Effect.flip(registry.read(onDocker.id)))._tag).toBe("RunNotFound")
    expect((yield* Effect.flip(registry.read(onModal.id)))._tag).toBe("RunNotFound")
  }))

timed("an executor that cannot be loaded is one recovery failure with one line and the other executor is still read, and it fails a recover that names it or a run", () =>
  Effect.gen(function*() {
    const { home, modal, onDocker, onModal } = yield* twoExecutors
    const sentence = "Docker cannot be loaded in this test"
    const executors = ExecutorRegistry.loadedOnceBy((name) => name === "docker" ? Effect.fail(new ExecutorRefused({ message: sentence })) : Effect.succeed(modal.executor))
    const engine = Context.get(yield* Layer.build(engineWith({ home, executors })), Engine)
    const recovered = yield* printedBy(engine.recover())
    expect(recovered.value.runs.map((run) => run.id)).toEqual([onModal.id])
    expect(JSON.stringify(recovered.value.failures)).toBe(JSON.stringify([{ executor: "docker", store: null, reason: sentence }]))
    expect(recovered.lines).toEqual([`The docker executor could not be read: ${sentence}`])
    expect((yield* Effect.flip(engine.recover({ executor: "docker" }))).message).toBe(sentence)
    expect((yield* Effect.flip(engine.recover({ id: onDocker.id }))).message).toBe(sentence)
  }))

timed("recover with an executor name asks only that executor and fails when it fails, and recover of one run ID asks only the default executor", () =>
  Effect.gen(function*() {
    const { cloud, modal, engine, registry, onDocker, onModal } = yield* twoExecutors
    cloud.listingFailure = "The docker executor must not be asked"
    expect((yield* engine.recover({ executor: "modal" })).runs.map((run) => run.id)).toEqual([onModal.id])
    expect((yield* Effect.flip(registry.read(onDocker.id)))._tag).toBe("RunNotFound")
    expect((yield* Effect.flip(engine.recover({ executor: "docker" }))).message).toBe("The docker executor must not be asked")
    cloud.listingFailure = undefined
    modal.listingFailure = "The modal executor must not be asked"
    expect(yield* engine.recover({ id: onModal.id })).toEqual({ runs: [], failures: [], conflicts: [] })
    expect((yield* engine.recover({ id: onDocker.id })).runs.map((run) => run.id)).toEqual([onDocker.id])
  }))

timed("recover keeps a local record that differs from the stored one byte for byte, names the run and the fields as a conflict with one line, and still lists the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine, launch, registry } = yield* local
    const run = yield* launch({ repository: "example", label: "conflict" })
    const file = join(home, "runs", run.id, "run.json")
    expect((yield* engine.recover()).conflicts).toEqual([])
    yield* registry.update(run.id, (current) => ({ ...current, state: "finished", status: "failed", end: "error", harness: { ...current.harness, model: "another/model" } }))
    expect((yield* engine.recover()).conflicts).toEqual([])
    const { cpu, memory_mib, timeout_seconds, runtime_id } = run.executor
    const kept = yield* registry.update(run.id, (current) => ({
      ...current,
      label: "renamed",
      created_at: "2020-01-01T00:00:00.000Z",
      source: { ...current.source, repository: "another", commit: "f".repeat(40) },
      profile: { ...current.profile, sha256: "0".repeat(64) },
      executor: { name: "modal", app: "another-app", cpu, memory_mib, timeout_seconds, runtime_id, volume_name: "another-volume" }
    }))
    const bytes = yield* fs.readFileString(file)
    const recovered = yield* printedBy(engine.recover())
    const fields = ["executor.name", "executor.volume_name", "label", "source.repository", "source.commit", "profile.sha256", "created_at"]
    expect(recovered.value).toEqual({ runs: [kept], failures: [], conflicts: [{ id: run.id, fields }] })
    expect(recovered.lines).toEqual([`Run ${run.id}: the local record differs from the record in the docker store (${fields.join(", ")}). The local record is kept.`])
    expect(yield* fs.readFileString(file)).toBe(bytes)
  }))

timed("a full recover reports a local record that cannot be read as a failure with one line, leaves the file as it is, and writes the next run of the listing", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, engine, launch, registry } = yield* local
    const damaged = yield* launch({ repository: "example", label: "damaged" })
    const gone = yield* launch({ repository: "example", label: "gone" })
    const file = join(home, "runs", damaged.id, "run.json")
    yield* fs.writeFileString(file, '{"schema":')
    yield* fs.remove(join(home, "runs", gone.id), { recursive: true })
    const recovered = yield* printedBy(engine.recover())
    expect(recovered.value.runs.map((run) => run.id)).toEqual([gone.id])
    expect(recovered.value.failures).toEqual([{ executor: "docker", store: damaged.id, reason: "JSON Parse error: Unexpected EOF" }])
    expect(recovered.lines).toEqual([
      `Run ${damaged.id}: the local record cannot be read (JSON Parse error: Unexpected EOF). It stays as it is, and the run is not recovered.`
    ])
    expect(yield* fs.readFileString(file)).toBe('{"schema":')
    expect((yield* registry.read(gone.id)).id).toBe(gone.id)
  }))

const filesUnder = Effect.fn("filesUnder")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const files: Array<readonly [string, number, string]> = []
  for (const name of [...yield* fs.readDirectory(directory, { recursive: true })].sort()) {
    const path = join(directory, name)
    const info = yield* fs.stat(path)
    if (info.type === "File") files.push([name, Option.getOrThrow(info.mtime).getTime(), yield* fs.readFileString(path)])
  }
  return files
})

timed("a second recover gives the same runs, failures, conflicts and lines as the first and writes no file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, cloud, engine, launch, registry } = yield* local
    const damaged = yield* launch({ repository: "example", label: "damaged" })
    const renamed = yield* launch({ repository: "example", label: "conflict" })
    const gone = yield* launch({ repository: "example", label: "gone" })
    yield* fs.writeFileString(join(home, "runs", damaged.id, "run.json"), '{"schema":')
    yield* registry.update(renamed.id, (current) => ({ ...current, label: "renamed" }))
    yield* fs.remove(join(home, "runs", gone.id), { recursive: true })
    cloud.storeFailures = [{ store: "ultrafuzz-20200101-000000-00000000", reason: "The store has no run record" }]
    const first = yield* printedBy(engine.recover())
    const files = yield* filesUnder(join(home, "runs"))
    yield* timePasses(5 * MINUTE)
    const second = yield* printedBy(engine.recover())
    expect(first.value.runs.map((run) => run.label)).toEqual(["renamed", "gone"])
    expect(first.value.failures.map((failure) => failure.store)).toEqual(["ultrafuzz-20200101-000000-00000000", damaged.id])
    expect(first.value.conflicts).toEqual([{ id: renamed.id, fields: ["label"] }])
    expect(first.lines.length).toBe(2)
    expect(second).toEqual(first)
    expect(yield* filesUnder(join(home, "runs"))).toEqual(files)
  }))

timed("a launch whose record a status call ended while it prepared the run does not ask the executor to launch, and returns the ended record", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const seen: Array<RunRecord> = []
    cloud.onPrepare = (record) => Effect.andThen(timePasses(121 * MINUTE), seenBy(engine, seen)(record))
    const run = yield* launch({ repository: "example", label: "ended-meanwhile" })
    expect(seen.map((record) => [record.state, record.end])).toEqual([["finished", "error"]])
    expect(run).toEqual(seen[0] ?? run)
    expect(run.error).toBe("The launch command ended before the run reached the executor.")
    expect(yield* registry.read(run.id)).toEqual(run)
    expect([cloud.launches, cloud.submissions.length, cloud.observations]).toEqual([0, 0, 0])
  }))

timed("a launch that fails after a status call ended its record leaves that record as it is, and fails with its own sentence", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch, registry } = yield* local
    const seen: Array<RunRecord> = []
    cloud.onPrepare = (record) => Effect.andThen(Effect.andThen(timePasses(121 * MINUTE), seenBy(engine, seen)(record)), Effect.fail(unanswered("The image build broke.")))
    const failure = yield* Effect.flip(launch({ repository: "example", label: "ended-then-failed" }))
    const id = idOf(failure)
    expect(failure.message).toBe(`Run ${id}: The image build broke.`)
    expect(seen.map((record) => [record.state, record.end, record.error])).toEqual([["finished", "error", "The launch command ended before the run reached the executor."]])
    expect([yield* registry.read(id)]).toEqual(seen)
    expect(cloud.launches).toBe(0)
  }))

const waitedFast = (engine: Engine["Service"], id: string) =>
  Effect.flatMap(TestTime, (time) => time.pace(withWaitLimits(engine.wait(id), { pollIntervalMs: 1 }), 1))

const STILL_WAITING = { failed: "Still waiting; this command tries again for up to 10 minutes.", busy: "Still waiting; this command tries again for up to 120 minutes." }

const busyLine = (id: string): string => `Run ${id}: another command is working on this run. ${STILL_WAITING.busy}`

const failedLine = (id: string, failure: string): string => `Run ${id}: the status check failed (${failure}). ${STILL_WAITING.failed}`

const busy = (id: string) => Effect.fail(new RunBusy({ id, lock: "operation" }))

const broken = (poll: number) => Effect.die(new Error(`failure ${poll}`))

interface Poll {
  readonly number: number
  readonly id: string
}

interface PollScript {
  readonly run: RunRecord
  readonly minutesApart: number
  readonly answer: (poll: Poll) => Effect.Effect<RunRecord, StatusFailure>
}

const answeredByScript = (fixture: Effect.Success<typeof local>, script: PollScript) => {
  const polls = { made: 0 }
  const endedAtLast: RunRecord = { ...script.run, state: "finished" }
  fixture.statusCalls.answer = (id) =>
    Effect.andThen(
      timePasses(script.minutesApart * MINUTE),
      Effect.suspend(() => {
        polls.made++
        return polls.made > 100 ? Effect.succeed(endedAtLast) : script.answer({ number: polls.made, id })
      })
    )
  return polls
}

timed("a wait keeps polling after failed status checks, reports the row of failures once, and returns the run when it has ended", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "patient" })
    const observe = cloud.observe
    const polls = { made: 0 }
    cloud.observe = (record) =>
      Effect.suspend(() => {
        polls.made++
        if (polls.made <= 2) return Effect.fail(unanswered("14 UNAVAILABLE: connection lost"))
        cloud.finish(run.id, { report: "# Report" })
        return observe(record)
      })
    const waited = yield* printedBy(waitedFast(engine, run.id))
    expect(waited.value).toMatchObject({ state: "finished", status: "succeeded", collection: { state: "collected" } })
    expect(polls.made).toBe(3)
    expect(waited.lines).toEqual([failedLine(run.id, "14 UNAVAILABLE: connection lost")])
  }))

timed("a wait says that another command is working on the run, and returns the run when that command is done", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "busy" })
    answeredByScript(fixture, {
      run,
      minutesApart: 0,
      answer: ({ number, id }) => {
        if (number === 1) return busy(id)
        fixture.cloud.finish(run.id, { report: "# Report" })
        return fixture.reconciler.status(id)
      }
    })
    const waited = yield* printedBy(waitedFast(fixture.engine, run.id))
    expect(waited.value.state).toBe("finished")
    expect(waited.lines).toEqual([busyLine(run.id)])
  }))

timed("a wait for a run that another command holds repeats its line at most once in ten minutes", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "held" })
    const polls = answeredByScript(fixture, {
      run,
      minutesApart: 4,
      answer: ({ number, id }) => {
        if (number <= 8) return busy(id)
        fixture.cloud.finish(run.id, { report: "# Report" })
        return fixture.reconciler.status(id)
      }
    })
    const waited = yield* printedBy(waitedFast(fixture.engine, run.id))
    expect(waited.value.collection.state).toBe("collected")
    expect(polls.made).toBe(9)
    expect(waited.lines).toEqual([busyLine(run.id), busyLine(run.id), busyLine(run.id)])
  }))

timed("a wait gives up after 2 hours in which another command held the run at each poll", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "stuck" })
    const polls = answeredByScript(fixture, { run, minutesApart: 30, answer: ({ id }) => busy(id) })
    expect((yield* Effect.flip(waitedFast(fixture.engine, run.id))).message).toBe(`Run ${run.id}: another command is working on this run.`)
    expect(polls.made).toBe(5)
  }))

timed("a wait gives up after 2 hours in which each poll failed, also when held polls kept the row of other failures short, and reports each new row", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "mixed" })
    const polls = answeredByScript(fixture, { run, minutesApart: 6, answer: ({ number, id }) => number % 2 === 1 ? broken(number) : busy(id) })
    const waited = yield* printedBy(Effect.flip(waitedFast(fixture.engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: the status check failed (failure 21).`)
    expect(polls.made).toBe(21)
    expect(waited.lines.filter((line) => line.includes("the status check failed"))).toEqual(
      Array.from({ length: 10 }, (_, index) => failedLine(run.id, `failure ${2 * index + 1}`))
    )
    expect(waited.lines.filter((line) => line.includes("another command is working on this run"))).toHaveLength(10)
  }))

timed("a wait gives up after 10 minutes of failed status checks in a row, counted from the first failure after a held poll", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "again" })
    const polls = answeredByScript(fixture, { run, minutesApart: 3, answer: ({ number, id }) => number === 2 ? busy(id) : broken(number) })
    const waited = yield* printedBy(Effect.flip(waitedFast(fixture.engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: the status check failed (failure 7).`)
    expect(polls.made).toBe(7)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1"), busyLine(run.id), failedLine(run.id, "failure 3")])
  }))

timed("a status check that works starts the 10 minutes of a wait again, and the next row of failures is reported again", () =>
  Effect.gen(function*() {
    const { cloud, engine, launch } = yield* local
    const run = yield* launch({ repository: "example", label: "lost" })
    const observe = cloud.observe
    const polls = { made: 0 }
    cloud.observe = (record) =>
      Effect.andThen(
        timePasses(4 * MINUTE),
        Effect.suspend(() => {
          polls.made++
          return polls.made === 3 ? observe(record) : Effect.fail(unanswered(`failure ${polls.made}`))
        })
      )
    const waited = yield* printedBy(Effect.flip(waitedFast(engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: the status check failed (failure 7).`)
    expect(polls.made).toBe(7)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1"), failedLine(run.id, "failure 4")])
  }))

interface FailedPoll {
  readonly minutes: number
  readonly plusMs?: number
  readonly held?: boolean
}

const failingAt = Effect.fn("failingAt")(function*(fixture: Effect.Success<typeof local>, failed: ReadonlyArray<FailedPoll>) {
  const run = yield* fixture.launch({ repository: "example", label: "limits" })
  const since = DateTime.formatIso(yield* DateTime.now)
  const polls = answeredByScript(fixture, {
    run,
    minutesApart: 0,
    answer: ({ number, id }) => {
      const poll = failed[number - 1]
      if (poll === undefined) return Effect.succeed({ ...run, state: "finished" })
      return Effect.andThen(timeIs(since, poll.minutes * MINUTE + (poll.plusMs ?? 0)), poll.held ? busy(id) : broken(number))
    }
  })
  return { run, polls }
})

timed("a wait gives up at the poll that fails 10 minutes after the first failure of a row, and not one millisecond before", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { run, polls } = yield* failingAt(fixture, [{ minutes: 0 }, { minutes: 10, plusMs: -1 }, { minutes: 10 }])
    const waited = yield* printedBy(Effect.flip(waitedFast(fixture.engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: the status check failed (failure 3).`)
    expect(polls.made).toBe(3)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1")])
  }))

timed("a wait repeats the line of a held run at the poll 10 minutes after that line, and gives up at the poll 2 hours after the first failed poll and not one millisecond before", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { run, polls } = yield* failingAt(fixture, [
      { minutes: 0 },
      { minutes: 9, held: true },
      { minutes: 19, held: true },
      { minutes: 120, plusMs: -1, held: true },
      { minutes: 120, held: true }
    ])
    const waited = yield* printedBy(Effect.flip(waitedFast(fixture.engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: another command is working on this run.`)
    expect(polls.made).toBe(5)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1"), busyLine(run.id), busyLine(run.id), busyLine(run.id)])
  }))

timed("a wait does not repeat the line of a held run at a poll one millisecond before the 10 minutes", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { run, polls } = yield* failingAt(fixture, [{ minutes: 0 }, { minutes: 9, held: true }, { minutes: 19, plusMs: -1, held: true }])
    const waited = yield* printedBy(waitedFast(fixture.engine, run.id))
    expect(waited.value.state).toBe("finished")
    expect(polls.made).toBe(4)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1"), busyLine(run.id)])
  }))

timed("a wait reports a failure that is no held lock 10 minutes after the line of a held run, as a new row", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const { run, polls } = yield* failingAt(fixture, [{ minutes: 0 }, { minutes: 9, held: true }, { minutes: 19 }])
    const waited = yield* printedBy(waitedFast(fixture.engine, run.id))
    expect(waited.value.state).toBe("finished")
    expect(polls.made).toBe(4)
    expect(waited.lines).toEqual([failedLine(run.id, "failure 1"), busyLine(run.id), failedLine(run.id, "failure 3")])
  }))

timed("a wait tells a busy lock by its tag: a failure of the executor with the code of a held lock ends the wait after 10 minutes, in its own words", () =>
  Effect.gen(function*() {
    const fixture = yield* local
    const run = yield* fixture.launch({ repository: "example", label: "held-by-executor" })
    const heldByExecutor = new ExecutorFailure({ cause: Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }) })
    const polls = answeredByScript(fixture, { run, minutesApart: 6, answer: () => Effect.fail(heldByExecutor) })
    const waited = yield* printedBy(Effect.flip(waitedFast(fixture.engine, run.id)))
    expect(waited.value.message).toBe(`Run ${run.id}: the status check failed (Lock file is already being held).`)
    expect(polls.made).toBe(3)
    expect(waited.lines).toEqual([failedLine(run.id, "Lock file is already being held")])
  }))

const dockerOnly = workspaceWithSource({ tables: DOCKER_TABLE, results: "none" })

const STOP_REQUESTED: CancelAnswer = "stop-requested"

const RUNTIME_UNKNOWN: CancelAnswer = "runtime-unknown"

live("an interruption after the executor accepted a run waits for the last writes of the launch: a cancellation that came during the submission is forwarded first", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const submitted = yield* Deferred.make<Submission>()
    const runtime = yield* Deferred.make<Launched>()
    const forwarding = yield* Deferred.make<void>()
    const forwarded = yield* Deferred.make<void>()
    const cancels = { asked: 0 }
    const executor = executorWith({
      launch: (submission) => Effect.andThen(Deferred.succeed(submitted, submission), Deferred.await(runtime)),
      cancel: () =>
        Effect.suspend(() => {
          cancels.asked++
          if (cancels.asked === 1) return Effect.succeed(RUNTIME_UNKNOWN)
          return Deferred.succeed(forwarding, undefined).pipe(Effect.andThen(Deferred.await(forwarded)), Effect.as(STOP_REQUESTED))
        })
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const accepted = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      const { record } = yield* Deferred.await(submitted)
      yield* engine.cancel(record.id)
      yield* Deferred.succeed(runtime, { runtimeId: "runtime-2" })
      yield* Deferred.await(forwarding)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(accepted))
      expect(yield* stillRunningAfterAMoment(accepted)).toBe(true)
      expect(yield* registry.read(record.id)).toMatchObject({ state: "running", end: "cancelled", executor: { runtime_id: "runtime-2" } })
      yield* Deferred.succeed(forwarded, undefined)
      yield* Fiber.join(interruption)
    }).pipe(onExecutor({ home, executor }))
  }))

live("an interruption while the executor is past the point where the platform has the run waits for the runtime ID, and the record is running with it", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const asked = yield* Deferred.make<void>()
    const platform = { started: false }
    const executor = executorWith({
      launch: () =>
        Effect.uninterruptible(Effect.gen(function*() {
          yield* Deferred.succeed(asked, undefined)
          yield* Effect.sleep(300)
          platform.started = true
          return { runtimeId: "container-started" }
        }))
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      yield* Deferred.await(asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.started).toBe(true)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "accepted", state: "running", end: null, executor: { runtime_id: "container-started" } })
      expect(stored?.error).toBeUndefined()
    }).pipe(onExecutor({ home, executor }))
  }))

timed("a launched run starts at the time when the executor accepted it, not at the time when it was handed to the executor", () =>
  Effect.gen(function*() {
    const { cloud, launch } = yield* local
    yield* timeIs("2026-11-03T12:00:00Z")
    cloud.onLaunch = () => timeIs("2026-11-03T12:00:07Z")
    const launched = yield* launch({ repository: "example", label: "timed" })
    expect([launched.created_at, launched.started_at]).toEqual(["2026-11-03T12:00:00.000Z", "2026-11-03T12:00:07.000Z"])
  }))

live("an interruption while the executor is in the part that it marks as interruptible ends the launch, and the record stays launching for status", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const asked = yield* Deferred.make<void>()
    const answerThatNeverComes = yield* Deferred.make<void>()
    const platform = { started: false }
    const executor = executorWith({
      launch: () =>
        Effect.gen(function*() {
          yield* Deferred.succeed(asked, undefined)
          yield* Effect.interruptible(Deferred.await(answerThatNeverComes))
          platform.started = true
          return { runtimeId: "container-started" }
        })
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "cut" }))
      yield* Deferred.await(asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.started).toBe(false)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "cut", state: "launching", end: null, executor: { runtime_id: null }, collection: { state: "pending" } })
      expect(stored?.error).toBeUndefined()
    }).pipe(onExecutor({ home, executor }))
  }))

live("a launch that the executor settles as not started after an interruption was requested ends the run with the error, before the interruption takes effect", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const asked = yield* Deferred.make<void>()
    const platform = { settled: false }
    const executor = executorWith({
      launch: () =>
        Effect.uninterruptible(Effect.gen(function*() {
          yield* Deferred.succeed(asked, undefined)
          yield* Effect.sleep(300)
          platform.settled = true
          return yield* notStarted("docker start failed (exit 125)")
        }))
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "settled" }))
      yield* Deferred.await(asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.settled).toBe(true)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "settled", state: "finished", end: "error", executor: { runtime_id: null } })
      expect(stored?.error).toBe("docker start failed (exit 125)")
    }).pipe(onExecutor({ home, executor }))
  }))

live("a prompt file of the catalog that is changed after the staging does not change the prompt of the run: the prompt is rendered from the staged copy that the digest covers", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* dockerOnly
    const executors = ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executorWith({ launch: () => Effect.succeed({ runtimeId: "container-1" }) })))
    const built = yield* Layer.build(engineWith({ home, executors }))
    const catalog = Context.get(built, ProfileCatalog)
    const edited: Array<string> = []
    const editedAfterTheStaging = ProfileCatalog.of({
      ...catalog,
      stage: (profile, destination) =>
        Effect.tap(catalog.stage(profile, destination), () => {
          const file = join(profile.directory, "prompt.mdx")
          edited.push(file)
          return Effect.orDie(fs.writeFileString(file, "Changed after the staging.\n"))
        })
    })
    const engines = Layer.provide(Engine.layerOverReconciler, Layer.succeedContext(Context.add(built, ProfileCatalog, editedAfterTheStaging)))
    const launch = Effect.flatMap(Engine, (engine) => engine.launch({ repository: "example", label: "staged" }))
    const run = yield* Effect.provide(launch, engines).pipe(Effect.provideService(HostEnvironment, { [KEY_VARIABLE]: API_KEY }))
    const staging = join(home, "runs", run.id, "staging")
    const staged = yield* fs.readFileString(join(staging, "profile/prompt.mdx"))
    const prompt = yield* fs.readFileString(join(staging, "prompt.txt"))
    expect(edited).toEqual([join(home, "prompts", run.profile.name, "prompt.mdx")])
    expect(yield* fs.readFileString(edited[0] ?? "")).toBe("Changed after the staging.\n")
    expect(staged).not.toContain("Changed after the staging.")
    expect(prompt).toEndWith(`\n\n---\n\n${staged.trim()}\n`)
    expect(prompt).not.toContain("Changed after the staging.")
  }))

live("an engine reads the configuration when it is built, and the API key from the environment at each launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* dockerOnly
    const asked: Array<string> = []
    const keys: Array<string> = []
    const executors = ExecutorRegistry.loadedOnceBy((name) =>
      Effect.succeed(executorWith({
        recoverRecords: () =>
          Effect.sync(() => {
            asked.push(name)
            return { records: [], failures: [] }
          }),
        launch: ({ credential }) =>
          Effect.suspend(() => {
            keys.push(credential.value)
            return Effect.fail(unconfirmed("no platform in this test"))
          })
      }))
    )
    const engines = engineWith({ home, executors })
    const builtBeforeTheEdit = yield* Layer.build(engines)
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), configOf(source, { results: "none" }))
    const refused = yield* Effect.flip(Effect.provide(Effect.flatMap(Engine, (engine) => engine.recover({ executor: "modal" })), builtBeforeTheEdit))
    expect(refused.message).toBe("Executor modal is not configured. Add a [modal] table to ultrafuzz.toml.")
    expect(yield* Effect.provide(Effect.flatMap(Engine, (engine) => engine.recover({ executor: "modal" })), Layer.fresh(engines))).toEqual({ runs: [], failures: [], conflicts: [] })
    expect(asked).toEqual(["modal"])

    const launch = Effect.flatMap(Engine, (engine) => engine.launch({ repository: "example", label: "keys" }))
    const withoutKey = yield* Effect.flip(Effect.provide(launch, builtBeforeTheEdit).pipe(Effect.provideService(HostEnvironment, {})))
    expect(withoutKey.message).toBe(`Set ${KEY_VARIABLE} to an OpenRouter API key.`)
    for (const key of ["first-key-of-the-test", "second-key-of-the-test"]) {
      const failed = yield* Effect.flip(Effect.provide(launch, builtBeforeTheEdit).pipe(Effect.provideService(HostEnvironment, { [KEY_VARIABLE]: key })))
      expect(failed.message).toEndWith(": no platform in this test Use status to reconcile a possibly accepted launch.")
    }
    expect(keys).toEqual(["first-key-of-the-test", "second-key-of-the-test"])
  }))

const ALIVE_WITHOUT_ID: Observation = { _tag: "Alive" }

live("a status call that read a running record without a runtime ID does not write its view over the result of the launch", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const submitted = yield* Deferred.make<string>()
    const runtime = yield* Deferred.make<Launched>()
    const looking = yield* Deferred.make<void>()
    const looked = yield* Deferred.make<void>()
    const looks = { asked: 0 }
    const executor = executorWith({
      launch: ({ record }) => Effect.andThen(Deferred.succeed(submitted, record.id), Deferred.await(runtime)),
      observe: () =>
        Effect.suspend(() => {
          looks.asked++
          const heldInTheSecondLook = looks.asked === 2 ? Effect.andThen(Deferred.succeed(looking, undefined), Deferred.await(looked)) : Effect.void
          return Effect.as(heldInTheSecondLook, ALIVE_WITHOUT_ID)
        })
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "in-flight" }))
      const id = yield* Deferred.await(submitted)
      expect(yield* engine.status(id)).toMatchObject({ state: "running", executor: { runtime_id: null } })
      const heldInItsLook = yield* Effect.forkChild(engine.status(id))
      yield* Deferred.await(looking)
      yield* Deferred.succeed(runtime, { runtimeId: "runtime-1" })
      const launched = yield* Fiber.join(launch)
      expect(launched).toMatchObject({ state: "running", executor: { runtime_id: "runtime-1" } })
      yield* Deferred.succeed(looked, undefined)
      yield* Fiber.join(heldInItsLook)
      expect(yield* registry.read(id)).toMatchObject({ state: "running", started_at: launched.started_at, executor: { runtime_id: "runtime-1" } })
    }).pipe(onExecutor({ home, executor }))
  }))

live("the result of a launch drops the exit code that a status call wrote while the executor was asked", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const submitted = yield* Deferred.make<string>()
    const runtime = yield* Deferred.make<Launched>()
    const exited: Observation = { _tag: "Exited", code: 137 }
    const executor = executorWith({
      launch: ({ record }) => Effect.andThen(Deferred.succeed(submitted, record.id), Deferred.await(runtime)),
      observe: () => Effect.succeed(exited),
      downloadOutputs: () => Effect.fail(unanswered("Docker volume was not found"))
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      const id = yield* Deferred.await(submitted)
      expect(yield* engine.status(id)).toMatchObject({ state: "finished", end: "error", exit_code: 137 })
      yield* Deferred.succeed(runtime, { runtimeId: "runtime-1" })
      expect(yield* Fiber.join(launch)).toMatchObject({ state: "running", end: null, exit_code: null })
      expect((yield* registry.read(id)).exit_code).toBeNull()
    }).pipe(onExecutor({ home, executor }))
  }))

live("a run on Docker gets no Volume ID in its local record, also when the launch names a store ID", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const executor = executorWith({ launch: () => Effect.succeed({ runtimeId: "runtime-1", storeId: "vo-of-another-platform" }) })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "no-store-id" })
      const stored = (yield* registry.read(run.id)).executor
      expect([stored.name, stored.runtime_id, Object.keys(stored).includes("volume_id")]).toEqual(["docker", "runtime-1", false])
    }).pipe(onExecutor({ home, executor }))
  }))

live("a cancel leaves a run as it is when the run finished between the read of the cancel and its write", () =>
  Effect.gen(function*() {
    const { home } = yield* dockerOnly
    const outputs = yield* outputsOfAWorker
    const platform: { observation: Observation } = { observation: { _tag: "Alive" } }
    const stopping = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()
    const executor = executorWith({
      launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
      observe: () => Effect.sync(() => platform.observation),
      downloadOutputs: ({ destination }) => outputs(destination),
      cancel: () => Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(stopped)), Effect.as(STOP_REQUESTED))
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "racing" })
      const cancel = yield* Effect.forkChild(engine.cancel(run.id))
      yield* Deferred.await(stopping)
      platform.observation = { _tag: "Completed", record: completionRecordOf(run) }
      expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", end: "completed" })
      yield* Deferred.succeed(stopped, undefined)
      expect(yield* Fiber.join(cancel)).toMatchObject({ state: "finished", end: "completed", collection: { state: "collected" } })
      expect((yield* registry.read(run.id)).end).toBe("completed")
    }).pipe(onExecutor({ home, executor }))
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_ENGINE_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-redaction-test"

const NAME_THAT_SHOWS_NO_CREDENTIAL = "ULTRAFUZZ_ENGINE_TEST_MODEL_ACCESS"

const MODEL_SECRET = "model-secret-of-the-redaction-test"

const collectedWithWorkerCount = Effect.fn("collectedWithWorkerCount")(function*(outputs: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem
  const { home } = yield* workspaceWithSource({ tables: DOCKER_TABLE, results: "none" })
  yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
  const executor = executorWith({
    launch: () => Effect.succeed({ runtimeId: "runtime-1" }),
    observe: (record) => Effect.succeed<Observation>({ _tag: "Completed", record: { ...completionRecordOf(record), prompt_redactions: 2 }, runtimeId: "runtime-1" }),
    downloadOutputs: ({ destination }) =>
      Effect.gen(function*() {
        yield* fs.makeDirectory(join(destination, "raw"), { recursive: true })
        for (const [path, text] of Object.entries(outputs)) yield* fs.writeFileString(join(destination, path), text)
        return []
      }).pipe(Effect.mapError((cause) => new ExecutorFailure({ cause })))
  })
  return yield* Effect.gen(function*() {
    const engine = yield* Engine
    const run = yield* engine.launch({ repository: "example", label: "counted" })
    yield* fs.writeFileString(join(home, "runs", run.id, "staging/prompt.txt"), `Use ${HOST_SECRET} to read the fork.\n`)
    const record = yield* engine.status(run.id)
    const packaged = parse(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/run.yml")))
    return { record, prompt: packaged.prompt, counted: packaged.prompt_redactions }
  }).pipe(onExecutor({ home, executor }))
})

const OUTPUTS_WITHOUT_PROMPT = { "raw/transcript.jsonl": '{"text":"work"}\n', "raw/report.md": "# Report\n" }

live("the count of the worker for the prompt reaches run.yml through a collection, and it is left out when the outputs have no prompt and the collection takes the prompt of this machine", () =>
  Effect.gen(function*() {
    const ofTheWorker = yield* collectedWithWorkerCount({ ...OUTPUTS_WITHOUT_PROMPT, "prompt.txt": "Use [REDACTED] and forget [REDACTED].\n" })
    expect(ofTheWorker.record).toMatchObject({ collection: { state: "collected" }, prompt_redactions: 2 })
    expect([ofTheWorker.prompt, ofTheWorker.counted]).toEqual(["Use [REDACTED] and forget [REDACTED].\n", 2])
    const ofThisMachine = yield* collectedWithWorkerCount(OUTPUTS_WITHOUT_PROMPT)
    expect(ofThisMachine.record).toMatchObject({ collection: { state: "collected" }, prompt_redactions: 2 })
    expect([ofThisMachine.prompt, ofThisMachine.counted]).toEqual(["Use [REDACTED] to read the fork.\n", 1])
  }))

live("the error of a failed launch is stored and reported without a secret of the host and without the API key, also when the name of its variable does not show a credential", () =>
  Effect.gen(function*() {
    const { home } = yield* workspaceWithSource({ tables: DOCKER_TABLE, results: "none", keyVariable: NAME_THAT_SHOWS_NO_CREDENTIAL })
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const executor = executorWith({ launch: () => Effect.fail(unconfirmed(`refused with ${HOST_SECRET} and ${MODEL_SECRET}`)) })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const failed = yield* Effect.flip(engine.launch({ repository: "example", label: "refused" }))
      const [stored] = yield* engine.list
      expect(failed.message).toBe(`Run ${stored?.id}: refused with [REDACTED] and [REDACTED] Use status to reconcile a possibly accepted launch.`)
      expect(stored?.error).toBe("refused with [REDACTED] and [REDACTED]")
    }).pipe(onExecutor({ home, executor, environment: { [NAME_THAT_SHOWS_NO_CREDENTIAL]: MODEL_SECRET } }))
  }))
