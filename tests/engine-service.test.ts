import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, setSystemTime, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Result } from "effect"
import {
  afterFailedPoll,
  afterStatus,
  Engine,
  HostEnvironment,
  LaunchFailed,
  LaunchRefused,
  RecoveryRefused,
  statusFailureSentence,
  WaitGaveUp,
  WaitLimits,
  type WatchEvent,
  WatchLimits
} from "../src/engine"
import { type CancelAnswer, type Executor, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, type Observation, storedRunRecord, type Submission } from "../src/executor"
import { PublicationFailed, Publisher } from "../src/publish"
import { ForcedCollectionFailed, RunReconciler } from "../src/reconciler"
import { FirstRetryDelayMs } from "../src/retry"
import { RunBusy, RunRegistry } from "../src/store"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import * as it from "./support/effect"
import { engineWith, executorOf, type FakeExecutor, registryOf, withWaitLimits, withWatchLimits } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import { temporaryDirectory, workspaceAt } from "./support/workspace"

const KEY = "ULTRAFUZZ_ENGINE_SERVICE_TEST_KEY"

const environment = { [KEY]: "a-key-that-is-never-stored" }

const MINUTE = 60_000

const refusing = (operation: string) => async (): Promise<never> => {
  throw new Error(`The test did not expect ${operation}.`)
}

const fake = (answers: Partial<FakeExecutor>): FakeExecutor => ({
  prepare: async () => {},
  launch: refusing("launch"),
  observe: refusing("observe"),
  downloadOutputs: refusing("downloadOutputs"),
  cancel: refusing("cancel"),
  recoverRecords: refusing("recoverRecords"),
  ...answers
})

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    expect(await Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" }).exited).toBe(0)
  })

const config = (source: string, tables: string) =>
  `[defaults]\nharness="opencode"\nmodel="provider/example"\naudit_profile="v2/pareto"\n[openrouter]\nkey_env="${KEY}"\n${tables}[repositories.example]\nurl=${JSON.stringify(source)}\n`

const DOCKER = "[docker]\ncpu=1\nmemory_mib=1024\ntimeout_seconds=3600\n"

const MODAL = "[modal]\napp=\"ultrafuzz-test\"\ncpu=2\nmemory_mib=2048\ntimeout_seconds=7200\n"

const workspaceNamed = Effect.fn("workspaceNamed")(function*(nameOfHome: string) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* temporaryDirectory
  const home = join(root, nameOfHome)
  const source = join(root, "source")
  yield* fs.makeDirectory(source)
  yield* git(source, "init", "-q")
  yield* git(source, "config", "user.name", "Test")
  yield* git(source, "config", "user.email", "test@example.invalid")
  yield* fs.writeFileString(join(source, "contract.sol"), "contract Example {}\n")
  yield* git(source, "add", ".")
  yield* git(source, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
  yield* (yield* workspaceAt(home)).init
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), config(source, DOCKER))
  return { root, home, source }
})

const workspace = workspaceNamed("home")

const outputsOfAWorker = async (destination: string): Promise<Array<{ path: string; reason: string }>> => {
  await mkdir(join(destination, "raw"), { recursive: true })
  await writeFile(join(destination, "prompt.txt"), "Audit this source.")
  await writeFile(join(destination, "raw/transcript.jsonl"), '{"text":"work"}\n')
  await writeFile(join(destination, "raw/report.md"), "# Report\n")
  return []
}

const untilTrue = Effect.fn("untilTrue")(function*(reached: () => boolean) {
  while (!reached()) yield* Effect.sleep(1)
})

const stillRunningAfterAMoment = Effect.fn("stillRunningAfterAMoment")(function*<A, E>(fiber: Fiber.Fiber<A, E>) {
  yield* Effect.sleep(50)
  return fiber.pollUnsafe() === undefined
})

const live = it.liveLayer(BunFileSystem.layer)

live("an interruption does not cut a collection in flight: the package and its record are written first", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const download = { entered: false, release: () => {} }
    const finished: Observation = { _tag: "Exited", code: 0 }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => finished,
      downloadOutputs: async ({ destination }) => {
        download.entered = true
        await new Promise<void>((resolve) => {
          download.release = resolve
        })
        return outputsOfAWorker(destination)
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "collected" })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* untilTrue(() => download.entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      expect((yield* registry.read(run.id)).collection.state).toBe("pending")
      download.release()
      yield* Fiber.join(interruption)
      const stored = yield* registry.read(run.id)
      expect(stored).toMatchObject({ state: "finished", status: "succeeded", collection: { state: "collected", path: join(home, "runs", run.id, "artifacts") } })
      expect(yield* (yield* FileSystem.FileSystem).readFileString(join(home, "runs", run.id, "artifacts/raw/report.md"))).toBe("# Report\n")
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

live("a collection that fails after an interruption was requested is not written: the record stays pending, as a killed command left it", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const download = { entered: false, fail: () => {} }
    const finished: Observation = { _tag: "Exited", code: 0 }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => finished,
      downloadOutputs: async () => {
        download.entered = true
        await new Promise<void>((_resolve, reject) => {
          download.fail = () => reject(new Error("docker cp failed (exit 1): no error output"))
        })
        return []
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "cut" })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* untilTrue(() => download.entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      download.fail()
      yield* Fiber.join(interruption)
      expect(Exit.hasInterrupts(yield* Fiber.await(status))).toBe(true)
      expect((yield* registry.read(run.id)).collection).toEqual({ state: "pending", path: null, report: null })

      download.entered = false
      const undisturbed = yield* Effect.forkChild(reconciler.status(run.id))
      yield* untilTrue(() => download.entered)
      download.fail()
      expect((yield* Fiber.join(undisturbed)).collection).toEqual({ state: "failed", path: null, report: null, error: "docker cp failed (exit 1): no error output" })
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

live("a publication that fails after an interruption was requested is not written, and neither is the collection before it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* workspace
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), `${config(source, DOCKER)}results_repository="owner/private-results"\n`)
    const publication = { entered: false }
    const refusal = yield* Deferred.make<void>()
    const publisher = Layer.succeed(Publisher, Publisher.of({
      publish: () =>
        Effect.gen(function*() {
          publication.entered = true
          yield* Deferred.await(refusal)
          return yield* new PublicationFailed({ cause: new Error("gh repo failed (130): ") })
        })
    }))
    const finished: Observation = { _tag: "Exited", code: 0 }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => finished,
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "cut", publish: true })
      const status = yield* Effect.forkChild(reconciler.status(run.id))
      yield* untilTrue(() => publication.entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(status))
      expect(yield* stillRunningAfterAMoment(status)).toBe(true)
      yield* Deferred.succeed(refusal, undefined)
      yield* Fiber.join(interruption)
      expect(Exit.hasInterrupts(yield* Fiber.await(status))).toBe(true)
      expect(yield* registry.read(run.id)).toMatchObject({ collection: { state: "pending", path: null, report: null }, publication: { state: "pending", pr_url: null } })
      expect((yield* registry.read(run.id)).publication.error).toBeUndefined()
      expect(yield* reconciler.status(run.id)).toMatchObject({ collection: { state: "collected" }, publication: { state: "failed", error: "gh repo failed (130): " } })
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor), publisher })), Effect.provideService(HostEnvironment, environment))
  }))

live("an interruption while the executor is asked to launch leaves the run for status, and one after it accepted waits for the last writes", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const submission = { entered: false, release: (_runtime: string) => {} }
    const forwarded = { entered: false, release: () => {} }
    const submitted: Array<Submission> = []
    const cancels = { asked: 0 }
    const executor = fake({
      launch: async (request) => {
        submitted.push(request)
        submission.entered = true
        return new Promise<string>((resolve) => {
          submission.release = resolve
        })
      },
      cancel: async (): Promise<CancelAnswer> => {
        cancels.asked++
        if (cancels.asked === 1) return "runtime-unknown"
        forwarded.entered = true
        await new Promise<void>((resolve) => {
          forwarded.release = resolve
        })
        return "stop-requested"
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const cut = yield* Effect.forkChild(engine.launch({ repository: "example", label: "cut" }))
      yield* untilTrue(() => submission.entered)
      yield* Fiber.interrupt(cut)
      const [open] = yield* engine.list
      expect(open).toMatchObject({ label: "cut", state: "launching", end: null, collection: { state: "pending" } })
      expect(open?.error).toBeUndefined()

      submission.entered = false
      const accepted = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      yield* untilTrue(() => submission.entered)
      const id = submitted[1]?.record.id ?? ""
      yield* engine.cancel(id)
      submission.release("runtime-2")
      yield* untilTrue(() => forwarded.entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(accepted))
      expect(yield* stillRunningAfterAMoment(accepted)).toBe(true)
      expect(yield* registry.read(id)).toMatchObject({ state: "running", end: "cancelled", executor: { runtime_id: "runtime-2" } })
      forwarded.release()
      yield* Fiber.join(interruption)
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

const executorThatLaunches = (launch: Executor["launch"]): Executor => ({ ...executorOf(fake({})), launch })

live("an interruption while the executor is past the point where the platform has the run waits for the runtime ID, and the record is running with it", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const platform = { asked: false, started: false }
    const executor = executorThatLaunches(() =>
      Effect.uninterruptible(Effect.gen(function*() {
        platform.asked = true
        yield* Effect.sleep(300)
        platform.started = true
        return "container-started"
      })))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      yield* untilTrue(() => platform.asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.started).toBe(true)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "accepted", state: "running", end: null, executor: { runtime_id: "container-started" } })
      expect(stored?.error).toBeUndefined()
    }).pipe(
      Effect.provide(engineWith({ home, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })),
      Effect.provideService(HostEnvironment, environment)
    )
  }))

live("a launched run starts at the time when the executor accepted it, not at the time when it was handed to the executor", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    yield* Effect.acquireRelease(Effect.sync(() => setSystemTime(Date.parse("2026-11-03T12:00:00Z"))), () => Effect.sync(() => setSystemTime()))
    const executor = executorThatLaunches(() =>
      Effect.sync(() => {
        setSystemTime(Date.parse("2026-11-03T12:00:07Z"))
        return "container-started"
      }))
    yield* Effect.gen(function*() {
      const launched = yield* (yield* Engine).launch({ repository: "example", label: "timed" })
      expect([launched.created_at, launched.started_at]).toEqual(["2026-11-03T12:00:00.000Z", "2026-11-03T12:00:07.000Z"])
    }).pipe(
      Effect.provide(engineWith({ home, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })),
      Effect.provideService(HostEnvironment, environment)
    )
  }))

live("an interruption while the executor is in the part that it marks as interruptible ends the launch, and the record stays launching", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const platform = { asked: false, started: false }
    const answerThatNeverComes = yield* Deferred.make<void>()
    const executor = executorThatLaunches(() =>
      Effect.gen(function*() {
        platform.asked = true
        yield* Effect.interruptible(Deferred.await(answerThatNeverComes))
        platform.started = true
        return "container-started"
      }))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "cut" }))
      yield* untilTrue(() => platform.asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.started).toBe(false)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "cut", state: "launching", end: null, executor: { runtime_id: null } })
      expect(stored?.error).toBeUndefined()
    }).pipe(
      Effect.provide(engineWith({ home, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })),
      Effect.provideService(HostEnvironment, environment)
    )
  }))

live("a launch that the executor settles as not started after an interruption was requested leaves the record launching, without the error", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const platform = { asked: false, settled: false }
    const executor = executorThatLaunches(() =>
      Effect.uninterruptible(Effect.gen(function*() {
        platform.asked = true
        yield* Effect.sleep(300)
        platform.settled = true
        return yield* new LaunchNotStarted({ cause: new Error("docker start failed (exit 125)") })
      })))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "settled" }))
      yield* untilTrue(() => platform.asked)
      const exit = yield* Fiber.interrupt(launch).pipe(Effect.andThen(Fiber.await(launch)))
      expect(Exit.hasInterrupts(exit)).toBe(true)
      expect(platform.settled).toBe(true)
      const [stored] = yield* engine.list
      expect(stored).toMatchObject({ label: "settled", state: "launching", end: null, executor: { runtime_id: null } })
      expect(stored?.error).toBeUndefined()
    }).pipe(
      Effect.provide(engineWith({ home, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })),
      Effect.provideService(HostEnvironment, environment)
    )
  }))

live("a launch from a JSON body runs the launch checks on a body of the right shape and refuses another shape with no record", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const executor = fake({ launch: async () => "runtime-1" })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const refused = yield* Effect.flip(engine.launchFromJson({ repository: "example", label: "json", effort: 5 }))
      expect(refused).toBeInstanceOf(LaunchRefused)
      expect(refused.message).toBe("Invalid launch request")
      expect(yield* engine.list).toEqual([])
      const unsupported = yield* Effect.flip(engine.launchFromJson({ repository: "example", label: "json", harness: "other" }))
      expect(unsupported.message).toBe("Unsupported harness")
      const run = yield* engine.launchFromJson({ repository: "example", label: "json", effort: null, unknown_key: 1 })
      expect(run).toMatchObject({ label: "json", state: "running", harness: { name: "opencode", model: "provider/example" }, executor: { runtime_id: "runtime-1" } })
      expect(run.harness.effort).toBeUndefined()
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

live("an engine reads the configuration when it is built, and the API key from the environment at each launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* workspace
    const asked: Array<string> = []
    const keys: Array<string> = []
    const executors = async (name: string) =>
      fake({
        recoverRecords: async () => {
          asked.push(name)
          return []
        },
        launch: async ({ apiKey }) => {
          keys.push(apiKey)
          throw new Error("no platform in this test")
        }
      })
    const engines = engineWith({ home, executors: registryOf(executors) })
    const builtBeforeTheEdit = yield* Layer.build(engines)
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), config(source, DOCKER + MODAL))
    const refused = yield* Effect.flip(Effect.provide(Effect.flatMap(Engine, (engine) => engine.recover({ executor: "modal" })), builtBeforeTheEdit))
    expect(refused).toBeInstanceOf(RecoveryRefused)
    expect(refused.message).toBe("Executor modal is not configured. Add a [modal] table to ultrafuzz.toml.")
    expect(yield* Effect.provide(Effect.flatMap(Engine, (engine) => engine.recover({ executor: "modal" })), Layer.fresh(engines))).toEqual([])
    expect(asked).toEqual(["modal"])

    const launch = Effect.flatMap(Engine, (engine) => engine.launch({ repository: "example", label: "keys" }))
    const withoutKey = yield* Effect.flip(Effect.provide(launch, builtBeforeTheEdit).pipe(Effect.provideService(HostEnvironment, {})))
    expect(withoutKey.message).toBe(`Set ${KEY} to an OpenRouter API key.`)
    for (const key of ["first-key-of-the-test", "second-key-of-the-test"]) {
      const failed = yield* Effect.flip(Effect.provide(launch, builtBeforeTheEdit).pipe(Effect.provideService(HostEnvironment, { [KEY]: key })))
      expect(failed).toBeInstanceOf(LaunchFailed)
      expect(failed).toMatchObject({ detail: "no platform in this test", platformMayHaveAcceptedRun: true })
    }
    expect(keys).toEqual(["first-key-of-the-test", "second-key-of-the-test"])
  }))

const limits = { failurePatienceMs: 10 * MINUTE, busyLockPatienceMs: 120 * MINUTE }

const NONE = { firstFailedPollAt: null, firstNonLockFailureAt: null, rowOfFailuresReported: false, busyLineAt: 0 }

const NOON = Date.parse("2026-11-03T12:00:00Z")

test("a wait reports a row of failed polls once, a busy lock every ten minutes, and gives up by the limit of each kind", () => {
  const first = afterFailedPoll({ before: NONE, poll: { lockBusy: false, at: NOON }, limits })
  expect(first).toEqual({ verdict: "report-row-of-failures", failures: { firstFailedPollAt: NOON, firstNonLockFailureAt: NOON, rowOfFailuresReported: true, busyLineAt: 0 } })
  expect(afterFailedPoll({ before: first.failures, poll: { lockBusy: false, at: NOON + 10 * MINUTE - 1 }, limits }).verdict).toBe("stay-silent")
  expect(afterFailedPoll({ before: first.failures, poll: { lockBusy: false, at: NOON + 10 * MINUTE }, limits }).verdict).toBe("give-up")
  const busy = afterFailedPoll({ before: first.failures, poll: { lockBusy: true, at: NOON + 9 * MINUTE }, limits })
  expect(busy).toEqual({ verdict: "report-busy-lock", failures: { firstFailedPollAt: NOON, firstNonLockFailureAt: null, rowOfFailuresReported: false, busyLineAt: NOON + 9 * MINUTE } })
  expect(afterFailedPoll({ before: busy.failures, poll: { lockBusy: true, at: NOON + 19 * MINUTE - 1 }, limits }).verdict).toBe("stay-silent")
  expect(afterFailedPoll({ before: busy.failures, poll: { lockBusy: true, at: NOON + 19 * MINUTE }, limits }).verdict).toBe("report-busy-lock")
  expect(afterFailedPoll({ before: busy.failures, poll: { lockBusy: false, at: NOON + 19 * MINUTE }, limits }).verdict).toBe("report-row-of-failures")
  expect(afterFailedPoll({ before: busy.failures, poll: { lockBusy: true, at: NOON + 120 * MINUTE - 1 }, limits }).verdict).toBe("report-busy-lock")
  expect(afterFailedPoll({ before: busy.failures, poll: { lockBusy: true, at: NOON + 120 * MINUTE }, limits }).verdict).toBe("give-up")
})

const ID = "20261103-120000-aabbccdd"

const running: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "" },
  profile: { name: "v2/pareto", sha256: "" },
  harness: { name: "opencode", model: "example/model" },
  state: "running",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: "2026-11-03T12:00:01Z",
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

const ended: RunRecord = { ...running, state: "finished", status: "succeeded", end: "completed", exit_code: 0 }

const uncollected: RunRecord = { ...ended, collection: { state: "failed", path: null, report: null, error: "Store is gone" } }

const collected: RunRecord = { ...ended, collection: { state: "collected", path: "/package", report: "/package/raw/report.md" } }

const published: RunRecord = { ...collected, publication: { ...collected.publication, state: "published", pr_url: "https://example.invalid/pull/1" } }

const policy = { now: 1_000_000, firstRetryDelayMs: 2 * MINUTE, maxFailedAttemptsInARow: 3 }

const NO_ATTEMPT = { started: false, failedInARow: 0, retryAt: 0, gaveUp: false }

test("a watch tells what one status call changed, and moves the attempts of a failed step apart until it gives the run up", () => {
  const launching: RunRecord = { ...running, state: "launching" }
  expect(afterStatus({ before: launching, run: running, attempts: NO_ATTEMPT }, policy)).toEqual({
    events: [{ _tag: "Started", run: running }],
    attempts: { ...NO_ATTEMPT, started: true }
  })
  expect(afterStatus({ before: running, run: running, attempts: { ...NO_ATTEMPT, started: true } }, policy).events).toEqual([])
  const settledAtOnce = afterStatus({ before: running, run: published, attempts: { ...NO_ATTEMPT, started: true } }, policy)
  expect(settledAtOnce.events.map((event) => event._tag)).toEqual(["Ended", "Collected", "Published"])
  const first = afterStatus({ before: running, run: uncollected, attempts: { ...NO_ATTEMPT, started: true } }, policy)
  expect(first).toEqual({
    events: [{ _tag: "Ended", run: uncollected }, { _tag: "CollectionFailed", run: uncollected, attempt: 1, attempts: 3 }],
    attempts: { started: true, failedInARow: 1, retryAt: policy.now + 2 * MINUTE, gaveUp: false }
  })
  const second = afterStatus({ before: uncollected, run: uncollected, attempts: first.attempts }, policy)
  expect(second.attempts).toEqual({ started: true, failedInARow: 2, retryAt: policy.now + 4 * MINUTE, gaveUp: false })
  const publication = afterStatus({ before: uncollected, run: collected, attempts: second.attempts }, policy)
  expect(publication).toEqual({
    events: [{ _tag: "Collected", run: collected }, { _tag: "PublicationFailed", run: collected, attempt: 1, attempts: 3 }],
    attempts: { started: true, failedInARow: 1, retryAt: policy.now + 2 * MINUTE, gaveUp: false }
  })
  const third = afterStatus({ before: uncollected, run: uncollected, attempts: second.attempts }, policy)
  expect(third).toEqual({
    events: [{ _tag: "CollectionFailed", run: uncollected, attempt: 3, attempts: 3 }, { _tag: "GaveUpAfterFailedAttempts", run: uncollected, attempt: 3, attempts: 3 }],
    attempts: { started: true, failedInARow: 3, retryAt: policy.now + 8 * MINUTE, gaveUp: true }
  })
  const activeAgain = afterStatus({ before: uncollected, run: running, attempts: second.attempts }, policy)
  expect(activeAgain.attempts).toEqual({ ...second.attempts, failedInARow: 0 })
})

live("a stop request ends the hour-long pause of a watch, and the watch returns the run that it holds", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const alive: Observation = { _tag: "Alive", runtimeId: "runtime-1" }
    const observed = { times: 0 }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => {
        observed.times++
        return alive
      }
    })
    const watched = Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "watched" })
      const stop = yield* Deferred.make<"SIGINT" | "SIGTERM">()
      const watching = yield* Effect.forkChild(engine.watch({ intervalMs: 3_600_000, stopAfterCurrentRun: stop }))
      yield* untilTrue(() => observed.times === 1)
      expect(yield* stillRunningAfterAMoment(watching)).toBe(true)
      yield* Deferred.succeed(stop, "SIGTERM")
      return { run, rows: yield* Fiber.join(watching) }
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(watched)
    expect(value.rows).toMatchObject([{ _tag: "Watched", id: value.run.id, gaveUp: false, run: { state: "running" } }])
    expect([observed.times, err]).toEqual([1, "Runs watched: 1. Not settled: 1. A cycle starts every 3600 seconds.\n"])
  }))

const END_OF_A_WORKER = { state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: "2026-11-03T13:00:00.000Z" } as const

const completionRecordThatAnAdapterAccepts = (stored: unknown): RunRecord => Result.getOrThrow(storedRunRecord(JSON.stringify(stored)))

const platformOfOneRun = () => {
  const platform: { observation: Observation; downloads: number } = { observation: { _tag: "Alive" }, downloads: 0 }
  const executor = fake({
    launch: async () => "runtime-1",
    observe: async () => platform.observation,
    downloadOutputs: async ({ destination }) => {
      platform.downloads++
      return outputsOfAWorker(destination)
    }
  })
  return { platform, executors: registryOf(async () => executor) }
}

live("a completion record without the list of omitted paths ends the run with a failed collection, which each later status tries again", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const { platform, executors } = platformOfOneRun()
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "no-omitted" })
      const { omitted: _omitted, ...withoutOmitted } = { ...run, ...END_OF_A_WORKER }
      platform.observation = { _tag: "Completed", record: completionRecordThatAnAdapterAccepts(withoutOmitted) }
      const failed = { state: "failed", path: null, report: null, error: expect.stringContaining("omitted") }
      expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", end: "completed", collection: failed })
      expect((yield* registry.read(run.id)).collection).toMatchObject(failed)
      expect((yield* engine.status(run.id)).collection).toMatchObject(failed)
      expect((yield* engine.collect({ id: run.id, downloadAgain: true })).collection).toMatchObject(failed)
      expect(platform.downloads).toBe(3)
    }).pipe(Effect.provide(engineWith({ home, executors })), Effect.provideService(HostEnvironment, environment))
  }))

live("a forced collection that throws fails the command and keeps the earlier package and the record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home } = yield* workspace
    const { platform, executors } = platformOfOneRun()
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const run = yield* engine.launch({ repository: "example", label: "kept" })
      platform.observation = { _tag: "Completed", record: completionRecordThatAnAdapterAccepts({ ...run, ...END_OF_A_WORKER }) }
      const collected = yield* engine.status(run.id)
      expect(collected.collection.state).toBe("collected")
      const { omitted: _omitted, ...withoutOmitted } = collected
      const recordOfAnotherVersion = `${JSON.stringify(withoutOmitted, null, 2)}\n`
      const file = join(home, "runs", run.id, "run.json")
      yield* fs.writeFileString(file, recordOfAnotherVersion)
      const refused = yield* Effect.flip(engine.collect({ id: run.id, downloadAgain: true }))
      expect(refused).toBeInstanceOf(ForcedCollectionFailed)
      expect(refused).toMatchObject({ id: run.id, detail: expect.stringContaining("omitted") })
      expect(refused.message).toStartWith(`Run ${run.id}: the forced collection failed (`)
      expect(refused.message).toEndWith("). The earlier package is kept, and the record is not changed.")
      expect(yield* fs.readFileString(file)).toBe(recordOfAnotherVersion)
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/raw/report.md"))).toBe("# Report\n")
      expect(platform.downloads).toBe(2)
    }).pipe(Effect.provide(engineWith({ home, executors })), Effect.provideService(HostEnvironment, environment))
  }))

live("a publisher that throws is a failed publication of a collected run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* workspace
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), `${config(source, DOCKER)}results_repository="owner/private-results"\n`)
    const { platform, executors } = platformOfOneRun()
    const publisher = Layer.succeed(Publisher, Publisher.of({ publish: () => Effect.die(new TypeError("the publisher has a bug")) }))
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "unpublished", publish: true })
      platform.observation = { _tag: "Completed", record: completionRecordThatAnAdapterAccepts({ ...run, ...END_OF_A_WORKER }) }
      const outcome = { collection: { state: "collected" }, publication: { state: "failed", pr_url: null, error: "the publisher has a bug" } }
      expect(yield* engine.status(run.id)).toMatchObject(outcome)
      expect(yield* registry.read(run.id)).toMatchObject(outcome)
    }).pipe(Effect.provide(engineWith({ home, executors, publisher })), Effect.provideService(HostEnvironment, environment))
  }))

const completionRecordOf = (launched: RunRecord): RunRecord => completionRecordThatAnAdapterAccepts({ ...launched, ...END_OF_A_WORKER })

const told = (events: Array<string>) => (event: WatchEvent) =>
  Effect.sync(() => {
    events.push(`${event.run.label} ${event._tag}${"attempt" in event ? ` ${event.attempt}` : ""}`)
  })

const systemTimeOfTheTest = Effect.acquireRelease(
  Effect.sync(() => setSystemTime(NOON)),
  () => Effect.sync(() => setSystemTime())
)

const fourMinutesLater = (): void => {
  setSystemTime(Date.now() + 4 * MINUTE)
}

live("a completion record with the three marks only makes each status call throw: a wait reports it with its patience, and a watch writes one line and works on the other run", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    yield* systemTimeOfTheTest
    const bare = { id: "", asked: 0 }
    const executor = fake({
      launch: async ({ record }) => `runtime-of-${record.label}`,
      observe: async (record): Promise<Observation> => {
        if (record.id !== bare.id) return { _tag: "Completed", record: completionRecordOf(record) }
        bare.asked++
        fourMinutesLater()
        const marks = { schema: record.schema, id: record.id, executor: { name: record.executor.name } }
        return { _tag: "Completed", record: completionRecordThatAnAdapterAccepts(marks) }
      },
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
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
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(worked)
    const { run, other, thrown, gaveUp, rows } = value
    expect(thrown).toBeInstanceOf(TypeError)
    const sentence = `Run ${run.id}: the status check failed (${thrown instanceof Error ? thrown.message : ""}).`
    expect(gaveUp).toBeInstanceOf(WaitGaveUp)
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

live("a completion record without the list of omitted paths is a failed collection for a watch, which tries it again, gives the run up and works on the other run", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const incomplete = { id: "" }
    const executor = fake({
      launch: async ({ record }) => `runtime-of-${record.label}`,
      observe: async (record): Promise<Observation> => {
        if (record.id !== incomplete.id) return { _tag: "Completed", record: completionRecordOf(record) }
        const { omitted: _omitted, ...withoutOmitted } = { ...record, ...END_OF_A_WORKER }
        return { _tag: "Completed", record: completionRecordThatAnAdapterAccepts(withoutOmitted) }
      },
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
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
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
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
    const { home } = yield* workspace
    const unanswered = { id: "" }
    const executor = fake({
      launch: async ({ record }) => `runtime-of-${record.label}`,
      observe: async (record): Promise<Observation> => {
        if (record.id === unanswered.id) throw new Error("the platform gave no answer")
        const { omitted: _omitted, ...withoutOmitted } = { ...record, ...END_OF_A_WORKER }
        return { _tag: "Completed", record: completionRecordThatAnAdapterAccepts(withoutOmitted) }
      },
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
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
      unanswered.id = silent.id
      const rows = yield* engine.watch({ selection: { _tag: "Ids", ids: [incomplete.id] }, intervalMs: 1, onEvent: told(events) })
      return { incomplete, silent, rows, gaveUp: yield* Effect.flip(engine.wait(silent.id)) }
    }).pipe(
      Effect.provide(Layer.merge(engineWith({ home, executors: registryOf(async () => executor) }), limitsOfTheCaller)),
      Effect.provideService(HostEnvironment, environment)
    )
    const { value, err } = yield* processOutput(worked)
    expect(events).toEqual(["incomplete Ended", "incomplete CollectionFailed 1", "incomplete CollectionFailed 2", "incomplete GaveUpAfterFailedAttempts 2"])
    expect(value.rows).toMatchObject([{ _tag: "Watched", id: value.incomplete.id, gaveUp: true, run: { collection: { state: "failed" } } }])
    expect(value.gaveUp).toBeInstanceOf(WaitGaveUp)
    expect(value.gaveUp.message).toBe(`Run ${value.silent.id}: the status check failed (the platform gave no answer).`)
    expect(err).toBe("Runs watched: 1. Not settled: 1. A cycle starts every 0 seconds.\n")
  }))

live("an executor that throws when it is asked again does not fail the status of a run that has ended, and its throw is passed on for a run that is active", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const bug = new TypeError("the adapter has a bug")
    const adapter: { broken: boolean; observation: Observation } = { broken: false, observation: { _tag: "Alive" } }
    const working = executorOf(fake({
      launch: async () => "runtime-1",
      observe: async () => adapter.observation,
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
    }))
    const executors = ExecutorRegistry.loadedOnceBy(() =>
      Effect.succeed({ ...working, observe: (record) => adapter.broken ? Effect.die(bug) : working.observe(record) })
    )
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
    }).pipe(Effect.provide(engineWith({ home, executors })), Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(worked)
    expect(Result.getOrThrow(Exit.findDefect(value.whileActive))).toBe(bug)
    expect(value.ended).toMatchObject({ state: "finished", end: "error", exit_code: 1, unrecorded: true, collection: { state: "collected" } })
    expect(value.askedAgain).toEqual(value.ended)
    expect(err).toBe(`Run ${value.run.id}: the docker executor could not be asked again for the completion record (the adapter has a bug). The run stays as it is.\n`)
  }))

live("a status call that read a running record without a runtime ID does not write its view over the result of the launch", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const submission = { entered: false, id: "", release: (_runtime: string) => {} }
    const secondLook = { asked: 0, entered: false, release: () => {} }
    const aliveWithoutId: Observation = { _tag: "Alive" }
    const executor = fake({
      launch: async ({ record }) => {
        submission.id = record.id
        submission.entered = true
        return new Promise<string>((resolve) => {
          submission.release = resolve
        })
      },
      observe: async () => {
        secondLook.asked++
        if (secondLook.asked === 2) {
          secondLook.entered = true
          await new Promise<void>((resolve) => {
            secondLook.release = resolve
          })
        }
        return aliveWithoutId
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const reconciler = yield* RunReconciler
      const registry = yield* RunRegistry
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "in-flight" }))
      yield* untilTrue(() => submission.entered)
      expect(yield* reconciler.status(submission.id)).toMatchObject({ state: "running", executor: { runtime_id: null } })
      const heldInItsLook = yield* Effect.forkChild(reconciler.status(submission.id))
      yield* untilTrue(() => secondLook.entered)
      submission.release("runtime-1")
      const launched = yield* Fiber.join(launch)
      expect(launched).toMatchObject({ state: "running", executor: { runtime_id: "runtime-1" } })
      secondLook.release()
      yield* Fiber.join(heldInItsLook)
      expect(yield* registry.read(submission.id)).toMatchObject({ state: "running", started_at: launched.started_at, executor: { runtime_id: "runtime-1" } })
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

live("the corrected verdict of a lost run has the time of the correction as the time of its last observation", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    yield* systemTimeOfTheTest
    const platform: { observation: Observation } = { observation: { _tag: "Unknown" } }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => platform.observation,
      downloadOutputs: async () => {
        throw new Error("Docker volume was not found")
      }
    })
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "dead" })
      yield* engine.status(run.id)
      setSystemTime(NOON + 31 * MINUTE)
      const lost = yield* engine.status(run.id)
      setSystemTime(NOON + 91 * MINUTE)
      platform.observation = { _tag: "Exited", code: 137, runtimeId: "runtime-found" }
      const corrected = yield* engine.status(run.id)
      return { lost, corrected, stored: yield* registry.read(run.id) }
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
    const { value } = yield* processOutput(worked)
    expect(value.lost).toMatchObject({ state: "finished", end: "lost", last_observed_at: "2026-11-03T12:31:00.000Z" })
    expect(value.corrected).toMatchObject({ end: "error", exit_code: 137, last_observed_at: "2026-11-03T13:31:00.000Z", executor: { runtime_id: "runtime-found" } })
    expect(value.stored.last_observed_at).toBe("2026-11-03T13:31:00.000Z")
  }))

live("an engine warns again about an unknown run when another engine wrote the doubt after this engine had seen the run known", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    yield* systemTimeOfTheTest
    const platform: { observation: Observation } = { observation: { _tag: "Alive" } }
    const executor = fake({ launch: async () => "runtime-1", observe: async () => platform.observation })
    const engines = engineWith({ home, executors: registryOf(async () => executor) })
    const worked = Effect.gen(function*() {
      const first = yield* Layer.build(engines)
      const second = yield* Layer.build(Layer.fresh(engines))
      const statusBy = (built: typeof first, id: string) => Effect.provide(Effect.flatMap(Engine, (engine) => engine.status(id)), built)
      const run = yield* Effect.provide(Effect.flatMap(Engine, (engine) => engine.launch({ repository: "example", label: "doubted" })), first)
      platform.observation = { _tag: "Unknown" }
      yield* statusBy(first, run.id)
      yield* statusBy(first, run.id)
      platform.observation = { _tag: "Alive" }
      yield* statusBy(first, run.id)
      platform.observation = { _tag: "Unknown" }
      yield* statusBy(second, run.id)
      yield* statusBy(first, run.id)
      return run
    }).pipe(Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(worked)
    const warning =
      `Run ${value.id}: the docker executor does not know this run. Check the credentials and the environment of this command. The run is recorded as lost if the answer stays the same for 30 minutes. The first such answer was at 2026-11-03T12:00:00.000Z; 30 minutes are left.`
    expect(err.split("\n")).toEqual([warning, warning, warning, ""])
  }))

live("the result of a launch drops the exit code that a status call wrote while the executor was asked", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const submission = { entered: false, id: "", release: (_runtime: string) => {} }
    const exited: Observation = { _tag: "Exited", code: 137 }
    const executor = fake({
      launch: async ({ record }) => {
        submission.id = record.id
        submission.entered = true
        return new Promise<string>((resolve) => {
          submission.release = resolve
        })
      },
      observe: async () => exited,
      downloadOutputs: async () => {
        throw new Error("Docker volume was not found")
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const launch = yield* Effect.forkChild(engine.launch({ repository: "example", label: "accepted" }))
      yield* untilTrue(() => submission.entered)
      expect(yield* engine.status(submission.id)).toMatchObject({ state: "finished", end: "error", exit_code: 137 })
      submission.release("runtime-1")
      expect(yield* Fiber.join(launch)).toMatchObject({ state: "running", end: null, exit_code: null })
      expect((yield* registry.read(submission.id)).exit_code).toBeNull()
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

live("a cancel leaves a run as it is when the run finished between the read of the cancel and its write", () =>
  Effect.gen(function*() {
    const { home } = yield* workspace
    const platform: { observation: Observation } = { observation: { _tag: "Alive" } }
    const stop = { entered: false, release: () => {} }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => platform.observation,
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination),
      cancel: async (): Promise<CancelAnswer> => {
        stop.entered = true
        await new Promise<void>((resolve) => {
          stop.release = resolve
        })
        return "stop-requested"
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const registry = yield* RunRegistry
      const run = yield* engine.launch({ repository: "example", label: "racing" })
      const cancel = yield* Effect.forkChild(engine.cancel(run.id))
      yield* untilTrue(() => stop.entered)
      platform.observation = { _tag: "Completed", record: completionRecordOf(run) }
      expect(yield* engine.status(run.id)).toMatchObject({ state: "finished", end: "completed" })
      stop.release()
      expect(yield* Fiber.join(cancel)).toMatchObject({ state: "finished", end: "completed", collection: { state: "collected" } })
      expect((yield* registry.read(run.id)).end).toBe("completed")
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_ENGINE_SERVICE_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-redaction-test"

const NAME_THAT_NO_RULE_TAKES_FOR_A_CREDENTIAL = "ULTRAFUZZ_ENGINE_SERVICE_TEST_MODEL_ACCESS"

const MODEL_SECRET = "model-secret-of-the-redaction-test"

const hostSecretInTheEnvironment = withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })

live("the error of a failed launch is stored and reported without a secret of the host and without the API key, also when the name of its variable does not show a credential", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* workspace
    yield* hostSecretInTheEnvironment
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), config(source, DOCKER).replace(KEY, NAME_THAT_NO_RULE_TAKES_FOR_A_CREDENTIAL))
    const executor = fake({
      launch: async () => {
        throw new Error(`refused with ${HOST_SECRET} and ${MODEL_SECRET}`)
      }
    })
    yield* Effect.gen(function*() {
      const engine = yield* Engine
      const failed = yield* Effect.flip(engine.launch({ repository: "example", label: "refused" }))
      expect(failed).toBeInstanceOf(LaunchFailed)
      const [stored] = yield* engine.list
      expect(failed.message).toBe(`Run ${stored?.id}: refused with [REDACTED] and [REDACTED] Use status to reconcile a possibly accepted launch.`)
      expect(stored?.error).toBe("refused with [REDACTED] and [REDACTED]")
    }).pipe(
      Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })),
      Effect.provideService(HostEnvironment, { [NAME_THAT_NO_RULE_TAKES_FOR_A_CREDENTIAL]: MODEL_SECRET })
    )
  }))

live("a secret of the host is redacted in the sentence of a failed status check, in a stored collection error, in a stored publication error and in the line of an executor that could not be asked again", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, source } = yield* workspace
    yield* hostSecretInTheEnvironment
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), `${config(source, DOCKER)}results_repository="owner/private-results"\n`)
    const platform: { answers: boolean; packs: boolean } = { answers: false, packs: false }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async (): Promise<Observation> => {
        if (!platform.answers) throw new Error(`the platform refused ${HOST_SECRET}`)
        return { _tag: "Exited", code: 0 }
      },
      downloadOutputs: async ({ destination }) => {
        if (!platform.packs) throw new Error(`the download was refused for ${HOST_SECRET}`)
        return outputsOfAWorker(destination)
      }
    })
    const publisher = Layer.succeed(Publisher, Publisher.of({ publish: () => Effect.fail(new PublicationFailed({ cause: new Error(`the push was refused for ${HOST_SECRET}`) })) }))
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
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor), publisher })), Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(worked)
    expect(value.gaveUp).toBeInstanceOf(WaitGaveUp)
    expect(value.gaveUp.message).toBe(`Run ${value.run.id}: the status check failed (the platform refused [REDACTED]).`)
    expect(value.uncollected.collection).toEqual({ state: "failed", path: null, report: null, error: "the download was refused for [REDACTED]" })
    expect(value.unpublished).toMatchObject({ collection: { state: "collected" }, publication: { state: "failed", error: "the push was refused for [REDACTED]" } })
    expect(value.stored.publication.error).toBe("the push was refused for [REDACTED]")
    expect(value.file.includes(HOST_SECRET)).toBe(false)
    expect(err).toBe(
      `Run ${value.run.id}: the docker executor could not be asked again for the completion record (the platform refused [REDACTED]). The run stays as it is.\n`
    )
  }))

live("a watch redacts a secret of the host in the line of a record that cannot be read, in the line of a failed status check and in the error of the run that it gives up", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* hostSecretInTheEnvironment
    const { root, home } = yield* workspaceNamed(HOST_SECRET)
    const noDirectory = "20200101-000000-0badbad0"
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async () => {
        throw new Error(`the platform refused ${HOST_SECRET}`)
      }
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
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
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

const unlessRoot = process.getuid?.() === 0 ? live.skip : live

unlessRoot("a watch redacts a secret of the host in the line of a run list that could not be read", () =>
  Effect.gen(function*() {
    yield* hostSecretInTheEnvironment
    const { root, home } = yield* workspaceNamed(HOST_SECRET)
    const closed = join(home, "runs", "20200101-000000-0badbad1")
    yield* Effect.addFinalizer(() => Effect.promise(() => chmod(closed, 0o700).catch(() => {})))
    const observed = { times: 0 }
    const executor = fake({
      launch: async () => "runtime-1",
      observe: async (): Promise<Observation> => {
        observed.times++
        if (observed.times > 1) return { _tag: "Exited", code: 0 }
        await mkdir(closed, { mode: 0o000 })
        return { _tag: "Alive", runtimeId: "runtime-1" }
      },
      downloadOutputs: async ({ destination }) => outputsOfAWorker(destination)
    })
    const worked = Effect.gen(function*() {
      const engine = yield* Engine
      yield* engine.launch({ repository: "example", label: "listed" })
      return yield* engine.watch({ intervalMs: 1 })
    }).pipe(Effect.provide(engineWith({ home, executors: registryOf(async () => executor) })), Effect.provideService(HostEnvironment, environment))
    const { value, err } = yield* processOutput(worked)
    expect(value).toMatchObject([{ _tag: "Watched", gaveUp: false, run: { state: "finished", collection: { state: "collected" } } }])
    expect(err.split("\n")).toEqual([
      "Runs watched: 1. Not settled: 1. A cycle starts every 0 seconds.",
      `The run list could not be read (EACCES: permission denied, lstat '${root}/[REDACTED]/runs/20200101-000000-0badbad1/run.json'). The watch continues with the runs that it has.`,
      ""
    ])
  }))

test("the sentence of a failed status check tells a busy lock by its tag, and gives every other failure in its own words", () => {
  const id = "20261103-120000-aabbccdd"
  expect(statusFailureSentence(id, new RunBusy({ id, lock: "operation" }))).toBe(`Run ${id}: another command is working on this run.`)
  const lost = new ExecutorFailure({ cause: new Error("14 UNAVAILABLE: connection lost") })
  expect(statusFailureSentence(id, lost)).toBe(`Run ${id}: the status check failed (14 UNAVAILABLE: connection lost).`)
  const heldByExecutor = new ExecutorFailure({ cause: Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" }) })
  expect(statusFailureSentence(id, heldByExecutor)).toBe(`Run ${id}: the status check failed (Lock file is already being held).`)
})
