import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { createHash } from "node:crypto"
import { dirname, join, relative, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { Cause, Clock, Console, Context, DateTime, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Layer, Option, Predicate, Result, Schema, type Scope, Semaphore, Stream } from "effect"
import { stringify as yaml } from "yaml"
import { copyOneFileOrLink, failInSystemWords, type FileSystemFailure } from "./files"
import { type HarnessEvent, isAccountingEvent, sessionFromEvent, usageFromEvents } from "./harness-adapters"
import {
  asThrownByTheSystem,
  capture,
  type Captured,
  defectAsFailure,
  exitedWithZero,
  HARNESS_UID,
  pathExists,
  copyDirectory,
  exportSessions,
  harnessCommand,
  type HarnessContext,
  harnessUser,
  prepareHarness,
  readTextAsNodeDoes,
  regularFilesBelow,
  WorkerEnvironment
} from "./harnesses"
import { redactDirectory, redactText } from "./redaction"
import { ProcessExit, runMain, Stop } from "./runtime"
import { extractSourceArchive } from "./source-archive"
import { type Command, exitCode, type Handle, type PipeError, Subprocess } from "./subprocess"
import { checked, type Continuation, Harness, type RunRecord, type WorkerJob } from "./types"

const MINUTE_MS = 60_000

export interface WorkerLimitValues {
  readonly stopGrace: Duration.Duration
  readonly syncTimeout: Duration.Duration
  readonly exportYieldInterval: Duration.Duration
  readonly heartbeatInterval: Duration.Duration
  readonly exitAfterGrace: (code: number) => void
}

export const WorkerLimits = Context.Reference<WorkerLimitValues>("ultrafuzz/WorkerLimits", {
  defaultValue: () => ({
    stopGrace: Duration.minutes(5),
    syncTimeout: Duration.seconds(20),
    exportYieldInterval: Duration.millis(200),
    heartbeatInterval: Duration.seconds(10),
    exitAfterGrace: (code) => {
      process.exit(code)
    }
  })
})

const VERSION_CHECK_LIMIT_MS = 10_000
const STOP_OR_CUTOFF_LOOK_MS = 200
const KILL_AFTER_UNHEEDED_TERMINATE_MS = 5_000
const KILL_GROUP_AFTER_LEAD_EXIT_MS = 1_000
const TEMPORARY_REMOVAL_LIMIT: Duration.Input = "10 seconds"
const SESSION_EXPORT_SHARE_MS = 8 * MINUTE_MS
const SESSION_EXPORT_SHARE_AFTER_STOP_MS = 4 * MINUTE_MS
const EXPORT_SHARE_OF_GRACE = 1 / 2
const REDACTION_SHARE_OF_GRACE = 1 / 10
const EXPORT_TIME_WITHOUT_A_PLAN_MS = MINUTE_MS
const SHORTEST_USEFUL_CONTINUATION_MINUTES = 5

const FULL_SCALE_RUN_MS = 60 * MINUTE_MS
const CONTINUATION_WINDOW_MS = 20 * MINUTE_MS
const EXPORT_WINDOW_MS = 10 * MINUTE_MS

export interface Deadlines {
  readonly initial: number
  readonly continuation: number
  readonly export: number
}

export class DeadlineRefused extends Schema.TaggedError<DeadlineRefused>()("DeadlineRefused", {
  fault: Schema.Literals(["deadline", "configured-timeout"])
}) {
  override get message() {
    return this.fault === "deadline" ? "Run deadline is invalid or already expired" : "Configured timeout must be positive"
  }
}

export const deadlines = (run: { readonly start: number; readonly end: number; readonly configuredDuration: number }): Result.Result<Deadlines, DeadlineRefused> => {
  const { start, end, configuredDuration } = run
  if (!Number.isFinite(end) || end <= start) return Result.fail(new DeadlineRefused({ fault: "deadline" }))
  if (!Number.isFinite(configuredDuration) || configuredDuration <= 0) return Result.fail(new DeadlineRefused({ fault: "configured-timeout" }))
  const scale = Math.min(1, configuredDuration / FULL_SCALE_RUN_MS)
  return Result.succeed({ initial: end - (CONTINUATION_WINDOW_MS + EXPORT_WINDOW_MS) * scale, continuation: end - EXPORT_WINDOW_MS * scale, export: end })
}

const COMPLETION_RECORD_MAX_BYTES = 1024 * 1024
const LONGEST_ERROR_IN_A_LARGE_RECORD = 4000

export const boundRecord = (record: RunRecord): RunRecord => {
  const size = (): number => Buffer.byteLength(JSON.stringify(record, null, 2))
  if (size() <= COMPLETION_RECORD_MAX_BYTES) return record
  if (record.error !== undefined && record.error.length > LONGEST_ERROR_IN_A_LARGE_RECORD) {
    record.error = `${record.error.slice(0, LONGEST_ERROR_IN_A_LARGE_RECORD)} [shortened]`
  }
  const all = record.omitted
  for (let keep = all.length; size() > COMPLETION_RECORD_MAX_BYTES && keep > 0;) {
    keep = Math.floor(keep / 2)
    record.omitted = [...all.slice(0, keep), { path: ".", reason: `${all.length - keep} more omitted entries are not listed; the files stay in the run store` }]
  }
  return record
}

export class LaunchPrevented extends Schema.TaggedError<LaunchPrevented>()("LaunchPrevented", {
  by: Schema.Literals(["stop-before-launch", "missing-key", "stop-or-cutoff-during-source-preparation", "stop-or-cutoff-before-launch"])
}) {
  override get message() {
    switch (this.by) {
      case "stop-before-launch":
        return "Cancelled before harness launch"
      case "missing-key":
        return "OPENROUTER_API_KEY is required"
      case "stop-or-cutoff-during-source-preparation":
        return "Stopped during source preparation"
      case "stop-or-cutoff-before-launch":
        return "Stopped before harness launch"
      default:
        return this.by satisfies never
    }
  }
}

export class HarnessUnavailable extends Schema.TaggedError<HarnessUnavailable>()("HarnessUnavailable", { said: Schema.String }) {
  override get message() {
    return `Harness unavailable: ${this.said}`
  }
}

export class HarnessProcessFailed extends Schema.TaggedError<HarnessProcessFailed>()("HarnessProcessFailed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

export class JobNotJson extends Schema.TaggedError<JobNotJson>()("JobNotJson", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class JobInvalid extends Schema.TaggedError<JobInvalid>()("JobInvalid", { path: Schema.String }) {
  override get message() {
    return `Invalid worker job: ${this.path}`
  }
}

const PropertiesThatACompletionRecordNeeds = Schema.Struct({
  harness: Schema.Struct({ name: Harness }),
  omitted: Schema.Array(Schema.Unknown)
})

const PropertiesThatTheWorkerChecks = Schema.Struct({
  output_dir: Schema.String,
  record: PropertiesThatACompletionRecordNeeds
})

const hasWhatACompletionRecordNeeds = checked(PropertiesThatACompletionRecordNeeds)
const hasWhatTheWorkerChecks = checked(PropertiesThatTheWorkerChecks)

const isTrustedAsRunRecord = (stored: unknown): stored is RunRecord => hasWhatACompletionRecordNeeds(stored)
const isTrustedAsWorkerJob = (staged: unknown): staged is WorkerJob => hasWhatTheWorkerChecks(staged)

const stagedJob = Effect.fn("Worker.stagedJob")(function*(root: string) {
  const path = join(root, "job.json")
  const text = yield* readTextAsNodeDoes(path)
  const staged = yield* Effect.try({ try: (): unknown => JSON.parse(text), catch: (cause) => new JobNotJson({ cause }) })
  if (!isTrustedAsWorkerJob(staged)) return yield* new JobInvalid({ path })
  return staged
})

const redactedCopy = (record: RunRecord, key: string): unknown => JSON.parse(redactText(JSON.stringify(record), [key]).text)

const epochMillisOf = (stamp: string): number => Date.parse(stamp)

const workerIsRoot = (): boolean => process.getuid?.() === 0

const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

export const nonemptyReport = Effect.fn("Worker.nonemptyReport")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const written = Effect.gen(function*() {
    const info = yield* fs.lstat(path)
    return info.type === "File" && Number(info.size) > 0 && (yield* fs.readFileString(path)).trim().length > 0
  })
  return yield* Effect.orElseSucceed(written, () => false)
})

const autoDiscoveredDirectoryNames = new Set([".claude", ".codex", ".opencode", ".agents"])
const autoDiscoveredFileNames = new Set(["CLAUDE.md", "AGENTS.md", "AGENTS.override.md", "opencode.json", "opencode.jsonc", ".mcp.json"])
const directoriesThatAreNotSource = new Set([".git", "node_modules"])

export const removeHarnessAutoDiscoveryInputs: (snapshotRoot: string) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn(
  "Worker.removeHarnessAutoDiscoveryInputs"
)(
  function*(snapshotRoot: string) {
    const fs = yield* FileSystem.FileSystem
    for (const name of yield* fs.readDirectory(snapshotRoot)) {
      const path = join(snapshotRoot, name)
      const info = yield* fs.lstat(path)
      if (autoDiscoveredDirectoryNames.has(name) || autoDiscoveredFileNames.has(name)) yield* fs.remove(path, { recursive: true, force: true })
      else if (info.type === "Directory" && !directoriesThatAreNotSource.has(name)) yield* removeHarnessAutoDiscoveryInputs(path)
    }
  },
  failInSystemWords
)

const OWNER_ACCESS = 0o700

const giveToHarnessUser: (path: string) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Worker.giveToHarnessUser")(
  function*(path: string) {
    const fs = yield* FileSystem.FileSystem
    if (!workerIsRoot() || !(yield* pathExists(path))) return
    const info = yield* fs.lstat(path)
    if (info.type === "SymbolicLink") return
    yield* fs.chown(path, HARNESS_UID, HARNESS_UID)
    if (info.type !== "Directory") return
    yield* fs.chmod(path, info.mode | OWNER_ACCESS)
    for (const name of yield* fs.readDirectory(path)) yield* giveToHarnessUser(join(path, name))
  },
  failInSystemWords
)

const makeReadOnlyForHarness: (path: string) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Worker.makeReadOnlyForHarness")(
  function*(path: string) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* pathExists(path))) return
    const info = yield* fs.lstat(path)
    if (info.type === "SymbolicLink") return
    if (workerIsRoot()) yield* fs.chown(path, 0, 0)
    yield* fs.chmod(path, info.type === "Directory" ? 0o555 : 0o444)
    if (info.type === "Directory") for (const name of yield* fs.readDirectory(path)) yield* makeReadOnlyForHarness(join(path, name))
  },
  failInSystemWords
)

type WalkStep = "continue" | "stop"

const eachWorkspaceFile = <E, R>(walk: {
  readonly root: string
  readonly onUnreadable: (failure: FileSystemFailure) => Effect.Effect<void, E, R>
  readonly visit: (path: string) => Effect.Effect<WalkStep, E, R>
}): Effect.Effect<WalkStep, E, R | FileSystem.FileSystem> => {
  const below: (directory: string) => Effect.Effect<WalkStep, E, R | FileSystem.FileSystem> = Effect.fn("Worker.eachWorkspaceFile")(function*(directory: string) {
    const fs = yield* FileSystem.FileSystem
    const listed = yield* Effect.result(failInSystemWords(fs.readDirectory(directory)))
    if (Result.isFailure(listed)) yield* walk.onUnreadable(listed.failure)
    for (const name of Result.isSuccess(listed) ? listed.success : []) {
      if (directoriesThatAreNotSource.has(name)) continue
      const path = join(directory, name)
      const info = yield* Effect.result(failInSystemWords(fs.lstat(path)))
      if (Result.isFailure(info)) {
        yield* walk.onUnreadable(info.failure)
        continue
      }
      const step = info.success.type === "Directory" ? yield* below(path) : info.success.type === "File" ? yield* walk.visit(path) : "continue"
      if (step === "stop") return "stop"
    }
    return "continue"
  })
  return below(walk.root)
}

const digest = Effect.fn("Worker.digest")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return createHash("sha256").update(yield* fs.readFile(path)).digest("hex")
}, failInSystemWords)

const storeOnlyDirectoryNames = new Set(["corpus", "corpus-replay", "cache", "cache_forge", "out", "artifacts", "crytic-export", "typechain-types", ".venv", "venv", ".tox", "__pycache__", "site-packages"])

const openAppendRefusingLinks = Effect.fn("Worker.openAppendRefusingLinks")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.open(path, { flag: "a", mode: 0o644, noFollow: true })
}, failInSystemWords)

const HIGH_SURROGATE_MASK = 0xfc00
const HIGH_SURROGATE = 0xd800

const endsWithHighSurrogate = (text: string, length: number): boolean => length > 0 && (text.charCodeAt(length - 1) & HIGH_SURROGATE_MASK) === HIGH_SURROGATE

export interface SafeCut {
  readonly ready: string
  readonly held: string
  readonly redactions: Option.Option<number>
}

export const splitAtSafeCut = (pending: string, cut: { readonly key: string; readonly last: boolean }): SafeCut => {
  const pieces = cut.key ? pending.split(cut.key) : [pending]
  const text = pieces.join("[REDACTED]")
  const redactions = cut.key ? Option.some(pieces.length - 1) : Option.none()
  if (cut.last) return { ready: text, held: "", redactions }
  const couldStartTheKey = Math.max(0, cut.key.length - 1)
  const length = Math.max(0, text.length - couldStartTheKey)
  const whole = endsWithHighSurrogate(text, length) ? length - 1 : length
  return { ready: text.slice(0, whole), held: text.slice(whole), redactions }
}

interface RedactingSink {
  readonly file: FileSystem.File
  readonly key: string
  readonly onRedaction: (count: number) => void
  readonly onChunk: (chunk: Uint8Array) => void
}

const redactedInto = Effect.fn("Worker.redactedInto")(function*(output: Stream.Stream<Uint8Array, PipeError>, sink: RedactingSink) {
  const decoder = new StringDecoder("utf8")
  const pending = { text: "" }
  const write = (cut: SafeCut) => {
    pending.text = cut.held
    Option.map(cut.redactions, sink.onRedaction)
    return cut.ready ? failInSystemWords(sink.file.writeAll(Buffer.from(cut.ready))) : Effect.void
  }
  yield* Stream.runForEach(output, (chunk) =>
    Effect.suspend(() => {
      const arrived = write(splitAtSafeCut(pending.text + decoder.write(chunk), { key: sink.key, last: false }))
      sink.onChunk(chunk)
      return arrived
    }))
  yield* write(splitAtSafeCut(pending.text + decoder.end(), { key: sink.key, last: true }))
})

const eventFromLine = (line: string): Option.Option<HarnessEvent> => {
  try {
    const parsed: unknown = JSON.parse(line)
    return Predicate.isObject(parsed) ? Option.some(parsed) : Option.none()
  } catch {
    return Option.none()
  }
}

const eventsByLine = (onEvent: (event: HarnessEvent) => void) => {
  const decoder = new StringDecoder("utf8")
  const pending = { text: "" }
  const take = (line: string): void => {
    Option.map(eventFromLine(line), onEvent)
  }
  return {
    chunk: (chunk: Uint8Array): void => {
      const lines = (pending.text + decoder.write(chunk)).split("\n")
      pending.text = lines.pop() ?? ""
      for (const line of lines) take(line)
    },
    end: (): void => {
      const rest = pending.text + decoder.end()
      if (rest.trim()) take(rest)
    }
  }
}

interface InvocationResult {
  readonly code: number | null
  readonly timedOut: boolean
}

type HarnessEnd = "completed" | "error" | "timeout"

const endOf = (result: InvocationResult): HarnessEnd => result.timedOut ? "timeout" : result.code === 0 ? "completed" : "error"

const counted = (count: number, noun: { readonly one: string; readonly many: string }): string => `${count} ${count === 1 ? noun.one : noun.many}`

const sentenceOf = (thrown: unknown): string => thrown instanceof Error ? thrown.message : String(thrown)

const asTheSystemPrintsIt = (failure: unknown): string => String(asThrownByTheSystem(failure))

const errorOutputOf = (captured: Captured): string => captured._tag === "NotRun" ? captured.reason : captured.stderr

const saidInsteadOfAVersion = (captured: Captured): string => captured._tag === "NotRun" ? captured.reason : captured.stderr || captured.stdout

export const runWorker = Effect.fn("Worker.run")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const limits = yield* WorkerLimits
  const environment = yield* WorkerEnvironment
  const stopSignal = yield* (yield* Stop).claim
  const lifetime: Scope.Scope = yield* Effect.scope
  const graceMs = Duration.toMillis(limits.stopGrace)

  yield* failInSystemWords(fs.writeFileString(join(root, "worker.pid"), String(process.pid), { mode: 0o644 }))
  const job = yield* stagedJob(root)
  const record = job.record
  const key = environment["OPENROUTER_API_KEY"] ?? ""
  const raw = join(job.output_dir, "raw")
  const report = join(raw, "report.md")
  yield* failInSystemWords(fs.makeDirectory(raw, { recursive: true }))

  const stop: { requestedAt: number | undefined } = { requestedAt: undefined }
  const running: { harness: Handle | undefined } = { harness: undefined }
  const reached: { plan: Deadlines | undefined; context: HarnessContext | undefined } = { plan: undefined, context: undefined }
  const events: Array<HarnessEvent> = []
  const baseline = new Map<string, string>()
  const stopRequested = (): boolean => stop.requestedAt !== undefined

  const logBestEffort = Effect.fn("Worker.logBestEffort")(
    function*(message: string) {
      const log = yield* openAppendRefusingLinks(join(raw, "worker.log"))
      yield* log.writeAll(Buffer.from(`${yield* nowIso} ${redactText(message, [key]).text}\n`))
    },
    Effect.scoped,
    (appended) => Effect.ignore(defectAsFailure(appended)),
    (attempted) => Effect.provideService(attempted, FileSystem.FileSystem, fs)
  )

  const oneWriterAtATime = yield* Semaphore.make(1)
  const temporaries = { made: 0 }

  const replaceJsonFile = Effect.fn("Worker.replaceJsonFile")(
    function*(path: string, value: () => unknown) {
      yield* fs.makeDirectory(dirname(path), { recursive: true })
      temporaries.made++
      const temporary = `${path}.${process.pid}.${temporaries.made}.tmp`
      yield* fs.writeFileString(temporary, `${JSON.stringify(value(), null, 2)}\n`, { mode: 0o600 }).pipe(
        Effect.andThen(fs.rename(temporary, path)),
        Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.timeoutOption(TEMPORARY_REMOVAL_LIMIT), Effect.ignore))
      )
    },
    Effect.uninterruptible,
    (written) => oneWriterAtATime.withPermit(written),
    failInSystemWords
  )

  const saveRecord = replaceJsonFile(join(root, "run.json"), () => redactedCopy(record, key))

  const selfExitAfterGrace = Effect.sleep(limits.stopGrace).pipe(
    Effect.andThen(logBestEffort("The grace period ended before the worker finished. The worker exits now.")),
    Effect.andThen(Effect.sync(() => limits.exitAfterGrace(1)))
  )

  const requestStop = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const first = stop.requestedAt === undefined
    if (first) stop.requestedAt = now
    if (first) yield* Effect.forkIn(selfExitAfterGrace, lifetime)
    if (running.harness !== undefined) yield* running.harness.signal("SIGTERM")
  })

  const stopMarkerExists = Effect.orElseSucceed(fs.exists(join(root, "cancelled")), () => false)

  const noticeStopMarker = Effect.gen(function*() {
    if (!stopRequested() && (yield* stopMarkerExists)) yield* requestStop
  })

  yield* Effect.forkScoped(Effect.andThen(Deferred.await(stopSignal), requestStop))
  if (yield* stopMarkerExists) yield* requestStop

  const heartbeatFailure = yield* Deferred.make<never, FileSystemFailure>()
  const heartbeat = Effect.gen(function*() {
    if (yield* stopMarkerExists) yield* requestStop
    record.last_observed_at = yield* nowIso
    yield* saveRecord
  }).pipe(Effect.tapCause((cause) => Deferred.failCause(heartbeatFailure, cause)), Effect.uninterruptible)
  const beating = yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(limits.heartbeatInterval), heartbeat)))
  const endHeartbeatUnlessOneFailed = Effect.gen(function*() {
    yield* Fiber.interrupt(beating)
    if (yield* Deferred.isDone(heartbeatFailure)) return yield* Deferred.await(heartbeatFailure)
  })

  const invoke = Effect.fn("Worker.invoke")(function*(call: {
    readonly context: HarnessContext
    readonly prompt: string
    readonly cutoff: number
    readonly sessionId?: string
  }) {
    const { context, cutoff } = call
    const startedAt = yield* Clock.currentTimeMillis
    if (startedAt >= cutoff || stopRequested()) return { code: null, timedOut: startedAt >= cutoff } satisfies InvocationResult
    const logsOpenedBeforeSpawn = yield* Effect.all(
      { transcript: openAppendRefusingLinks(join(context.raw, "transcript.jsonl")), errors: openAppendRefusingLinks(join(context.raw, "stderr.log")) },
      { concurrency: 1 }
    )
    const harness = yield* Effect.mapError(
      subprocess.spawn(harnessCommand(context, call.sessionId), { cwd: context.workspace, env: context.env, input: call.prompt, ...harnessUser() }),
      (failure) => new HarnessProcessFailed({ reason: failure.reason })
    )
    running.harness = harness
    yield* Effect.addFinalizer((exit) =>
      Effect.suspend(() => {
        running.harness = undefined
        return Exit.isFailure(exit) ? harness.signal("SIGKILL") : Effect.void
      })
    )
    const watched = { timedOut: false }
    const stopping: { since: number | undefined } = { since: undefined }
    const look = Effect.gen(function*() {
      const time = yield* Clock.currentTimeMillis
      if (!stopRequested() && time < cutoff) return
      if (!stopRequested()) watched.timedOut = true
      if (stopping.since === undefined) {
        stopping.since = time
        yield* harness.signal("SIGTERM")
      } else if (time - stopping.since >= KILL_AFTER_UNHEEDED_TERMINATE_MS) yield* harness.signal("SIGKILL")
    })
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(STOP_OR_CUTOFF_LOOK_MS), look)))
    const endGroupAfterLeadExit = yield* Effect.forkScoped(Effect.gen(function*() {
      yield* harness.exited
      yield* harness.signal("SIGTERM")
      yield* Effect.forkIn(Effect.andThen(Effect.sleep(KILL_GROUP_AFTER_LEAD_EXIT_MS), harness.signal("SIGKILL")), lifetime)
    }))
    const onRedaction = (count: number): void => {
      record.redactions = (record.redactions ?? 0) + count
    }
    const lines = eventsByLine((event) => {
      record.session_id ??= sessionFromEvent(record.harness.name, event)
      if (isAccountingEvent(event)) events.push(event)
    })
    yield* Effect.all(
      [
        redactedInto(harness.stdout, { file: logsOpenedBeforeSpawn.transcript, key: context.key, onRedaction, onChunk: lines.chunk }),
        redactedInto(harness.stderr, { file: logsOpenedBeforeSpawn.errors, key: context.key, onRedaction, onChunk: () => {} })
      ],
      { concurrency: "unbounded" }
    ).pipe(Effect.mapError((failure) => failure._tag === "PipeError" ? new HarnessProcessFailed({ reason: failure.reason }) : failure))
    const ending = yield* harness.closed
    yield* Fiber.join(endGroupAfterLeadExit)
    lines.end()
    return { code: exitCode(ending), timedOut: watched.timedOut } satisfies InvocationResult
  }, Effect.scoped)

  const firstCallAndOneContinuation = Effect.gen(function*() {
    const plan = yield* Effect.fromResult(deadlines({
      start: yield* Clock.currentTimeMillis,
      end: epochMillisOf(job.deadline_at),
      configuredDuration: job.record.executor.timeout_seconds * 1000
    }))
    reached.plan = plan
    const beforeFirstCutoff = Effect.map(Clock.currentTimeMillis, (now) => !stopRequested() && now < plan.initial)
    if (yield* pathExists(job.prompt_path)) yield* copyOneFileOrLink(job.prompt_path, join(job.output_dir, "prompt.txt"))
    yield* copyDirectory(job.profile_dir, join(raw, "profile"))
    if (stopRequested()) return yield* new LaunchPrevented({ by: "stop-before-launch" })
    if (!key) return yield* new LaunchPrevented({ by: "missing-key" })
    record.state = "running"
    record.started_at = yield* nowIso
    record.last_observed_at = yield* nowIso
    yield* saveRecord
    yield* fs.makeDirectory(job.workspace, { recursive: true })
    yield* extractSourceArchive({ archive: join(root, "source.tar.gz"), into: job.workspace, cutoffEpochMs: plan.initial, stopRequested })
    if (!(yield* beforeFirstCutoff)) return yield* new LaunchPrevented({ by: "stop-or-cutoff-during-source-preparation" })
    yield* removeHarnessAutoDiscoveryInputs(job.workspace)
    const context = yield* prepareHarness({ root, job, key })
    reached.context = context
    yield* eachWorkspaceFile({
      root: job.workspace,
      onUnreadable: (failure) => Effect.fail(failure),
      visit: (path) => Effect.map(digest(path), (sha256): WalkStep => {
        baseline.set(relative(job.workspace, path), sha256)
        return "continue"
      })
    })
    for (const directory of [job.workspace, context.home, job.output_dir]) yield* giveToHarnessUser(directory)
    yield* makeReadOnlyForHarness(job.reference_dir)
    yield* fs.chmod(root, 0o755)
    for (const ancestor of [join(root, "state"), dirname(job.workspace)]) if (yield* pathExists(ancestor)) yield* fs.chmod(ancestor, 0o755)
    if (!(yield* beforeFirstCutoff)) return yield* new LaunchPrevented({ by: "stop-or-cutoff-before-launch" })
    const version = yield* capture({
      command: [context.executable, "--version"],
      cwd: context.workspace,
      env: context.env,
      limitMs: Math.min(VERSION_CHECK_LIMIT_MS, plan.initial - (yield* Clock.currentTimeMillis)),
      runAs: "harness"
    })
    if (version._tag === "NotRun" || !exitedWithZero(version)) return yield* new HarnessUnavailable({ said: saidInsteadOfAVersion(version) })
    record.harness.version = version.stdout.trim()
    const prompt = yield* readTextAsNodeDoes(job.prompt_path)
    yield* fs.writeFileString(join(job.output_dir, "prompt.txt"), prompt)
    yield* fs.writeFileString(join(raw, "transcript.jsonl"), "")
    yield* fs.writeFileString(join(raw, "stderr.log"), "")
    const first = yield* invoke({ context, prompt, cutoff: plan.initial })
    record.exit_code = first.code
    record.end = stopRequested() ? "cancelled" : endOf(first)
    const firstCallOutcome = { initial_end: endOf(first), initial_exit_code: first.code }
    const usableMinutes = (plan.continuation - (yield* Clock.currentTimeMillis)) / MINUTE_MS
    const sessionId = record.session_id
    if ((yield* nonemptyReport(report)) || !sessionId || stopRequested() || usableMinutes < SHORTEST_USEFUL_CONTINUATION_MINUTES) return
    const message =
      `Continue. Your run stopped before report.md was written. About ${Math.floor(usableMinutes)} minutes remain. Subagents that were running when you stopped may have been stopped; rerun any whose results you do not have. Finish the task as originally instructed and write report.md before time runs out. report.md must be a regular file with the report text, not a link to another file.`
    const continuation: Continuation = { trigger: "missing-report", sent_at: yield* nowIso, minutes_left: Math.floor(usableMinutes), exit_code: null, report_after: false, ...firstCallOutcome }
    record.continuation = continuation
    yield* fs.writeFileString(join(raw, "continuation.txt"), message)
    yield* saveRecord
    const second = yield* invoke({ context, prompt: message, cutoff: plan.continuation, sessionId })
    record.exit_code = second.code
    record.end = stopRequested() ? "cancelled" : endOf(second)
    continuation.exit_code = second.code
    continuation.report_after = yield* nonemptyReport(report)
  }).pipe(failInSystemWords)

  const recordAsFailed = Effect.fn("Worker.recordAsFailed")(function*(cause: Cause.Cause<unknown>) {
    if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt
    const pastFirstCutoff = reached.plan !== undefined && (yield* Clock.currentTimeMillis) >= reached.plan.initial
    record.end = stopRequested() ? "cancelled" : pastFirstCutoff ? "timeout" : "error"
    record.error = sentenceOf(Cause.squash(cause))
    yield* logBestEffort(record.error)
  })

  const exportNativeSessions = Effect.fn("Worker.exportNativeSessions")(function*(context: HarnessContext, currentExportDeadline: () => number) {
    const exportStart = yield* Clock.currentTimeMillis
    const currentDeadline = Effect.andThen(
      noticeStopMarker,
      Effect.sync(() => Math.min(currentExportDeadline(), exportStart + (stopRequested() ? SESSION_EXPORT_SHARE_AFTER_STOP_MS : SESSION_EXPORT_SHARE_MS)))
    )
    const exported = yield* Effect.result(defectAsFailure(exportSessions({ context, currentDeadline, omit: (path, reason) => record.omitted.push({ path, reason }) })))
    if (Result.isSuccess(exported)) record.usage = Option.getOrElse(exported.success, () => record.usage)
    else {
      yield* logBestEffort(`Session export incomplete; native state retained in the run store: ${asTheSystemPrintsIt(exported.failure)}`)
      record.omitted.push({ path: "raw/sessions", reason: "Native export failed; state retained in the run store" })
    }
    if (record.session_id && (yield* regularFilesBelow(join(raw, "sessions"))).length === 0) {
      record.omitted.push({ path: "raw/sessions", reason: "Native session files unavailable; transcript retained" })
    }
  })

  const exportWorkspace = Effect.fn("Worker.exportWorkspace")(function*(currentExportDeadline: () => number) {
    const yieldEveryMs = Duration.toMillis(limits.exportYieldInterval)
    const keptInStore = new Map<string, number>()
    const failed: { count: number; first: string | undefined } = { count: 0, first: undefined }
    const countFailure = (failure: unknown) =>
      Effect.sync(() => {
        failed.count++
        failed.first ??= asTheSystemPrintsIt(failure)
      })
    const yielded = { at: yield* Clock.currentTimeMillis }
    const unchangedSinceBaseline = (name: string, path: string) => {
      const before = baseline.get(name)
      return before === undefined ? Effect.succeed(false) : Effect.map(digest(path), (now) => now === before)
    }
    const copyOne = Effect.fn("Worker.copyOne")(function*(path: string) {
      const name = relative(job.workspace, path)
      const parts = name.split("/")
      const storeOnlyAt = parts.findIndex((part) => storeOnlyDirectoryNames.has(part))
      if (yield* unchangedSinceBaseline(name, path)) return
      if (storeOnlyAt >= 0) {
        const directory = parts.slice(0, storeOnlyAt + 1).join("/")
        keptInStore.set(directory, (keptInStore.get(directory) ?? 0) + 1)
        return
      }
      const destination = join(raw, "workspace", name)
      yield* failInSystemWords(fs.makeDirectory(dirname(destination), { recursive: true }))
      yield* copyOneFileOrLink(path, destination)
    })
    const walked = yield* eachWorkspaceFile({
      root: job.workspace,
      onUnreadable: countFailure,
      visit: (path) =>
        Effect.gen(function*() {
          if ((yield* Clock.currentTimeMillis) - yielded.at >= yieldEveryMs) {
            yield* Effect.yieldNow
            yield* noticeStopMarker
            yielded.at = yield* Clock.currentTimeMillis
          }
          if ((yield* Clock.currentTimeMillis) >= currentExportDeadline()) return "stop"
          yield* Effect.catch(defectAsFailure(copyOne(path)), countFailure)
          return "continue"
        })
    })
    const stopped = walked === "stop"
    const agentsCopied = stopped ? Result.succeed(undefined) : yield* Effect.result(defectAsFailure(copyDirectory(join(job.workspace, "agents"), join(raw, "agents"))))
    if (Result.isFailure(agentsCopied)) {
      yield* logBestEffort(`Export of the agents directory incomplete; it remains in the run store: ${asTheSystemPrintsIt(agentsCopied.failure)}`)
    }
    const entries = counted(failed.count, { one: "entry", many: "entries" })
    if (failed.count > 0) yield* logBestEffort(`Workspace export incomplete; source remains in the run store: ${entries} could not be copied. First error: ${failed.first}`)
    if (failed.count > 0 && !stopped) {
      record.omitted.push({ path: "raw/workspace", reason: `Export incomplete: ${entries} could not be copied; the workspace stays in the run store` })
    }
    if (Result.isFailure(agentsCopied)) record.omitted.push({ path: "raw/agents", reason: "Export incomplete; the workspace stays in the run store" })
    for (const [directory, count] of keptInStore) {
      record.omitted.push({ path: `raw/workspace/${directory}`, reason: `Generated cache/corpus retained in the run store (${count} new or changed ${count === 1 ? "file" : "files"})` })
    }
    if (!stopped) return
    yield* logBestEffort("Workspace export stopped at the time limit.")
    const agentsExist = yield* pathExists(join(job.workspace, "agents"))
    for (const path of ["raw/workspace", ...(agentsExist ? ["raw/agents"] : [])]) {
      record.omitted.push({ path, reason: "Export stopped at the time limit; the workspace stays in the run store" })
    }
  })

  const resultUnlessPast = Effect.fn("Worker.resultUnlessPast")(function*<A, E, R>(cutoff: number, work: Effect.Effect<A, E, R>) {
    const abandonedWhenLate = yield* Effect.forkDetach(work)
    const remaining = Math.max(0, cutoff - (yield* Clock.currentTimeMillis))
    return yield* Effect.raceFirst(Effect.asSome(Fiber.join(abandonedWhenLate)), Effect.as(Effect.sleep(remaining), Option.none<A>()))
  })

  const redactOutputs = Effect.fn("Worker.redactOutputs")(function*(currentExportDeadline: () => number) {
    const stopAt = currentExportDeadline() + graceMs * REDACTION_SHARE_OF_GRACE
    const pass = { cutShort: false }
    const stopBeforeNextFile = Effect.map(Clock.currentTimeMillis, (now) => {
      pass.cutShort ||= now >= stopAt
      return pass.cutShort
    })
    const startsInTime = (yield* Clock.currentTimeMillis) < stopAt
    const finished = startsInTime
      ? yield* Effect.result(resultUnlessPast(stopAt, defectAsFailure(redactDirectory({ root: job.output_dir, secrets: [key], stopBeforeNextFile }))))
      : Result.succeed(Option.none<number>())
    if (Result.isFailure(finished)) {
      record.error = `Output redaction failed: ${asTheSystemPrintsIt(finished.failure)}`
      record.collection = { ...record.collection, state: "failed", error: record.error }
      return
    }
    const redactions = finished.success
    if (Option.isSome(redactions)) record.redactions = (record.redactions ?? 0) + redactions.value
    if (Option.isSome(redactions) && !pass.cutShort) return
    yield* logBestEffort("Output redaction stopped at the time limit.")
    record.omitted.push({ path: ".", reason: "Worker redaction pass stopped at the time limit; the collector redacts again before it packages" })
  })

  const flushDockerVolume: Command = ["sync", "-f", root]
  const commitModalVolume: Command = ["sync", root]

  const syncStore = Effect.gen(function*() {
    for (const command of [flushDockerVolume, commitModalVolume]) {
      const result = yield* capture({
        command,
        cwd: root,
        env: { PATH: environment["PATH"] ?? "/usr/bin:/bin" },
        limitMs: Duration.toMillis(limits.syncTimeout),
        runAs: "worker"
      })
      if (!exitedWithZero(result)) yield* logBestEffort(`Unable to synchronize run output (${command.join(" ")}): ${errorOutputOf(result).trim() || "time limit reached"}`)
    }
  })

  const publishCompletionRecord = Effect.gen(function*() {
    yield* syncStore
    yield* replaceJsonFile(join(root, "complete.json"), () => record)
    yield* syncStore
  })

  const exportRedactAndComplete = Effect.gen(function*() {
    yield* endHeartbeatUnlessOneFailed
    record.usage = usageFromEvents(record.harness.name, events)
    const planned = reached.plan?.export ?? (yield* Clock.currentTimeMillis) + EXPORT_TIME_WITHOUT_A_PLAN_MS
    const currentExportDeadline = (): number =>
      Math.min(planned, stop.requestedAt === undefined ? Number.POSITIVE_INFINITY : stop.requestedAt + graceMs * EXPORT_SHARE_OF_GRACE)
    if (reached.context !== undefined) {
      yield* exportNativeSessions(reached.context, currentExportDeadline)
      yield* exportWorkspace(currentExportDeadline)
    }
    record.state = "finished"
    record.status = (yield* nonemptyReport(report)) ? "succeeded" : "failed"
    if (stopRequested()) record.end = "cancelled"
    record.finished_at = yield* nowIso
    record.last_observed_at = yield* nowIso
    if (!(yield* nonemptyReport(report)) && !record.error) record.error = "report.md is missing or empty"
    yield* redactOutputs(currentExportDeadline)
    const sanitized = redactedCopy(record, key)
    if (!isTrustedAsRunRecord(sanitized)) return yield* Effect.die(new Error("The redacted run record is not a run record."))
    Object.assign(record, sanitized)
    boundRecord(record)
    yield* failInSystemWords(fs.writeFileString(join(job.output_dir, "usage.yml"), yaml(record.usage)))
    yield* failInSystemWords(fs.writeFileString(join(job.output_dir, "run.yml"), yaml(record)))
    yield* saveRecord
    yield* publishCompletionRecord
  })

  yield* Effect.raceFirst(Effect.catchCause(firstCallAndOneContinuation, recordAsFailed), Deferred.await(heartbeatFailure))
  yield* exportRedactAndComplete
  return record
}, Effect.scoped)

const rootArgument = (argv: ReadonlyArray<string>): string => {
  const flag = argv.indexOf("--root")
  return resolve(flag < 0 ? "/run-data" : argv[flag + 1] ?? "/run-data")
}

const WorkerPlatform = Layer.mergeAll(BunFileSystem.layer, Subprocess.layer)

export const workerEntry = Effect.gen(function*() {
  const record = yield* runWorker(rootArgument(process.argv))
  yield* Console.log(JSON.stringify({ id: record.id, status: record.status }))
}).pipe(
  Effect.catchCause((cause) =>
    Effect.gen(function*() {
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
      yield* Console.error(sentenceOf(Cause.squash(cause)))
      return yield* new ProcessExit({ code: 1 })
    })
  )
)

if (import.meta.main) runMain(Effect.provide(workerEntry, WorkerPlatform), { repeatedSignal: "is-ignored" })
