import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { basename, dirname, join, relative, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath } from "node:url"
import {
  Cause,
  Clock,
  Console,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  type Scope,
  Semaphore,
  Stream
} from "effect"
import { stringify as yaml } from "yaml"
import { BuildOfThisProgram } from "./build"
import { secretValuesOf, TOKENS_MAY_REMAIN, valuesReplacedLive } from "./codex-login"
import {
  digest,
  directoriesThatAreNotSource,
  eachWorkspaceFile,
  EXPORT_CHILD_FLAG,
  type ExportChild,
  exportChildEntry,
  type FileStep,
  workspaceByChild,
  writeByChild
} from "./export-child"
import {
  copyOneFileOrLink,
  directoryHeldOpen,
  existsFollowingLinks,
  failInSystemWords,
  FileSystemFailure,
  ifPresent,
  namedByItsPath,
  namesInAnyOrder,
  notRegularFile,
  readTextWithoutByteOrderMark,
  regularFileHeldOpen,
  removeWholeTree,
  TEMPORARY_FILE_REMOVAL_LIMIT
} from "./files"
import { type HarnessEvent, isAccountingEvent, jsonObjectOfLine, sessionFromEvent, usageFromEvents } from "./harness-adapters"
import {
  asThrownByTheSystem,
  capture,
  type Captured,
  copyDirectory,
  exitedWithZero,
  exportSessions,
  HARNESS_UID,
  harnessCommand,
  type HarnessContext,
  harnessUser,
  LOGIN_FILE_BELOW_ROOT,
  pathExists,
  prepareHarness,
  readTextKeepingBom,
  regularFilesBelow,
  takeBackLoginFile,
  WorkerEnvironment
} from "./harnesses"
import { exactSecretsReplaced, exactSecretsReplacedInFile, redactDirectory, redactText, type WalkStep } from "./redaction"
import { isLoginFile, routeOf } from "./routes"
import { FAILURE_EXIT_CODE, ProcessExit, runMain, Stop } from "./runtime"
import { extractSourceArchive } from "./source-archive"
import { exitCode, type Handle, type PipeError, Subprocess } from "./subprocess"
import { defectAsFailure, parsedJson, sentenceOf } from "./thrown"
import { checked, type Continuation, Harness, type HarnessEnd, isRunBuild, type RunRecord, type WorkerJob } from "./types"

const MINUTE_MS = 60_000

interface WorkerLimitValues {
  readonly stopGrace: Duration.Duration
  readonly syncTimeout: Duration.Duration
  readonly exportYieldInterval: Duration.Duration
  readonly exportWrite: Duration.Duration
  readonly heartbeatInterval: Duration.Duration
  readonly exitAfterGrace: (code: number) => void
}

export const WorkerLimits = Context.Reference<WorkerLimitValues>("ultrafuzz/WorkerLimits", {
  defaultValue: () => ({
    stopGrace: Duration.minutes(5),
    syncTimeout: Duration.seconds(20),
    exportYieldInterval: Duration.millis(200),
    exportWrite: Duration.seconds(20),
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
const LAST_LOG_LINE_LIMIT_MS = 1_000
const SESSION_EXPORT_SHARE_MS = 8 * MINUTE_MS
const SESSION_EXPORT_SHARE_AFTER_STOP_MS = 4 * MINUTE_MS
const EXPORT_SHARE_OF_GRACE = 1 / 2
const REDACTION_SHARE_OF_GRACE = 1 / 10
const EXPORT_TIME_WITHOUT_A_PLAN_MS = MINUTE_MS
const SHORTEST_USEFUL_CONTINUATION_MINUTES = 5
const PROMPT_IN_OUTPUTS = "prompt.txt"
const LOGIN_TAKEN_BACK_WITHIN: Duration.Input = "30 seconds"
const LIVE_LOGS = ["transcript.jsonl", "stderr.log", "worker.log"]
const LIVE_LOGS_REDACTED_AGAIN_WITHIN: Duration.Input = "1 minute"
const NEW_TOKENS_ONLY_OUT_OF_LIVE_LOGS =
  "Token values that the harness wrote into its login file are replaced in raw/transcript.jsonl, raw/stderr.log and raw/worker.log only; the collector does not know them"
const LOGIN_NOT_WHERE_IT_WAS_WRITTEN = "it was not found where it was written, so it may remain in the run store under another name"

const FULL_SCALE_RUN_MS = 60 * MINUTE_MS
const CONTINUATION_WINDOW_MS = 20 * MINUTE_MS
const EXPORT_WINDOW_MS = 10 * MINUTE_MS

interface Deadlines {
  readonly initial: number
  readonly continuation: number
  readonly export: number
}

class WorkerFailure extends Schema.TaggedError<WorkerFailure>()("WorkerFailure", { message: Schema.String }) {}

const failed = (message: string): WorkerFailure => new WorkerFailure({ message })

const THIS_PROGRAM = [process.execPath, fileURLToPath(import.meta.url)] as const
const SYNC = "/usr/bin/sync"

export const deadlines = (run: { readonly start: number; readonly end: number; readonly configuredDuration: number }): Result.Result<Deadlines, WorkerFailure> => {
  const { start, end, configuredDuration } = run
  if (!Number.isFinite(end) || end <= start) return Result.fail(failed("Run deadline is invalid or already expired"))
  if (!Number.isFinite(configuredDuration) || configuredDuration <= 0) return Result.fail(failed("Configured timeout must be positive"))
  const scale = Math.min(1, configuredDuration / FULL_SCALE_RUN_MS)
  return Result.succeed({ initial: end - (CONTINUATION_WINDOW_MS + EXPORT_WINDOW_MS) * scale, continuation: end - EXPORT_WINDOW_MS * scale, export: end })
}

const COMPLETION_RECORD_MAX_BYTES = 1024 * 1024
const LONGEST_ERROR_IN_A_LARGE_RECORD = 4000

const boundRecord = (record: RunRecord): RunRecord => {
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

const CompletionFields = Schema.Struct({
  harness: Schema.Struct({ name: Harness }),
  omitted: Schema.Array(Schema.Unknown)
})

const hasCompletionFields = checked(CompletionFields)
const hasJobFields = checked(Schema.Struct({ output_dir: Schema.String, record: CompletionFields }))

const isTrustedAsRunRecord = (stored: unknown): stored is RunRecord => hasCompletionFields(stored)
const isTrustedAsWorkerJob = (staged: unknown): staged is WorkerJob => hasJobFields(staged)

const stagedJob = Effect.fn("Worker.stagedJob")(function*(root: string) {
  const path = join(root, "job.json")
  const text = yield* readTextKeepingBom(path)
  const staged = yield* parsedJson(text, failed)
  if (!isTrustedAsWorkerJob(staged)) return yield* failed(`Invalid worker job: ${path}`)
  return staged
})

const redactedCopy = (record: RunRecord, secrets: ReadonlyArray<string>): unknown => JSON.parse(redactText(JSON.stringify(record), [...secrets]).text)

const workerIsRoot = (): boolean => process.getuid?.() === 0

const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

const nonemptyReport = Effect.fn("Worker.nonemptyReport")(function*(path: string) {
  const written = Effect.gen(function*() {
    const held = yield* regularFileHeldOpen(path)
    return held.size > 0 && (yield* readTextWithoutByteOrderMark(held.path)).trim().length > 0
  })
  return yield* Effect.orElseSucceed(Effect.scoped(written), () => false)
})

const autoDiscoveredDirectoryNames = new Set([".claude", ".codex", ".opencode", ".agents"])
const autoDiscoveredFileNames = new Set(["CLAUDE.md", "AGENTS.md", "AGENTS.override.md", "opencode.json", "opencode.jsonc", ".mcp.json"])

const removeHarnessAutoDiscoveryInputs: (snapshotRoot: string) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn(
  "Worker.removeHarnessAutoDiscoveryInputs"
)(
  function*(snapshotRoot: string) {
    const fs = yield* FileSystem.FileSystem
    for (const name of yield* namesInAnyOrder(snapshotRoot)) {
      const path = join(snapshotRoot, name)
      const info = yield* fs.lstat(path)
      if (autoDiscoveredDirectoryNames.has(name) || autoDiscoveredFileNames.has(name)) yield* removeWholeTree(path)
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
    for (const name of yield* namesInAnyOrder(path)) yield* giveToHarnessUser(join(path, name))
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
    if (info.type === "Directory") for (const name of yield* namesInAnyOrder(path)) yield* makeReadOnlyForHarness(join(path, name))
  },
  failInSystemWords
)

const typesLeftToTheOpen = new Set<FileSystem.File.Type>(["File", "SymbolicLink", "Directory"])

const openAppendRefusingLinks = Effect.fn("Worker.openAppendRefusingLinks")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const below = join(yield* directoryHeldOpen(dirname(path)), basename(path))
  const opened = Effect.gen(function*() {
    const seen = yield* ifPresent(fs.lstat(below))
    if (Option.isSome(seen) && !typesLeftToTheOpen.has(seen.value.type)) return yield* notRegularFile(path)
    const log = yield* fs.open(below, { flag: "a+", mode: 0o644, noFollow: true })
    if ((yield* log.stat).type !== "File") return yield* notRegularFile(path)
    return log
  })
  return yield* Effect.mapError(failInSystemWords(opened), namedByItsPath(path, below))
})

const HIGH_SURROGATE_MASK = 0xfc00
const HIGH_SURROGATE = 0xd800

const endsWithHighSurrogate = (text: string, length: number): boolean => length > 0 && (text.charCodeAt(length - 1) & HIGH_SURROGATE_MASK) === HIGH_SURROGATE

interface SafeCut {
  readonly ready: string
  readonly held: string
  readonly redactions: Option.Option<number>
}

export const splitAtSafeCut = (pending: string, cut: { readonly secrets: ReadonlyArray<string>; readonly last: boolean }): SafeCut => {
  const secrets = cut.secrets.filter(Boolean)
  const { text, count } = exactSecretsReplaced(pending, secrets)
  const redactions = secrets.length > 0 ? Option.some(count) : Option.none()
  if (cut.last) return { ready: text, held: "", redactions }
  const couldStartASecret = Math.max(0, ...secrets.map((secret) => secret.length - 1))
  const length = Math.max(0, text.length - couldStartASecret)
  const whole = endsWithHighSurrogate(text, length) ? length - 1 : length
  return { ready: text.slice(0, whole), held: text.slice(whole), redactions }
}

interface RedactingSink {
  readonly file: FileSystem.File
  readonly secrets: ReadonlyArray<string>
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
      const arrived = write(splitAtSafeCut(pending.text + decoder.write(chunk), { secrets: sink.secrets, last: false }))
      sink.onChunk(chunk)
      return arrived
    }))
  yield* write(splitAtSafeCut(pending.text + decoder.end(), { secrets: sink.secrets, last: true }))
})

const eventsByLine = (onEvent: (event: HarnessEvent) => void) => {
  const decoder = new StringDecoder("utf8")
  const pending = { text: "" }
  const take = (line: string): void => {
    Option.map(jsonObjectOfLine(line), onEvent)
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

const LAST_LINE_KEPT_CHARACTERS = 16_384
const LAST_LINE_IN_AN_ERROR_CHARACTERS = 500

interface KeptLine {
  readonly text: string
  readonly cut: boolean
}

const NO_LINE: KeptLine = { text: "", cut: false }

const isLine = (kept: KeptLine): boolean => kept.cut || kept.text !== ""

const ROW_OF_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]+/g

const withoutControlCharacters = (line: string): string => line.replace(ROW_OF_CONTROL_CHARACTERS, " ").trim()

const ROW_OF_CONTROLS_BUT_LINE_END = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g

const withLineEndsAsItsOnlyControls = (text: string): string => text.replace(ROW_OF_CONTROLS_BUT_LINE_END, " ")

const lastNonemptyLine = () => {
  const decoder = new StringDecoder("utf8")
  const line = { open: "", cut: false, last: NO_LINE }
  const extend = (text: string): void => {
    const whole = line.open + text
    line.cut ||= whole.length > LAST_LINE_KEPT_CHARACTERS
    line.open = whole.slice(0, LAST_LINE_KEPT_CHARACTERS)
  }
  const close = (): void => {
    const kept = { text: withoutControlCharacters(line.open), cut: line.cut }
    if (isLine(kept)) line.last = kept
    line.open = ""
    line.cut = false
  }
  return {
    chunk: (chunk: Uint8Array): void => {
      const [first = "", ...next] = decoder.write(chunk).split("\n")
      extend(first)
      for (const start of next) {
        close()
        extend(start)
      }
    },
    end: (): KeptLine => {
      extend(decoder.end())
      close()
      return line.last
    }
  }
}

interface InvocationResult {
  readonly code: number | null
  readonly timedOut: boolean
  readonly lastLine: KeptLine
}

const MISSING_REPORT = "report.md is missing or empty"

const missingReport = (lastCall: InvocationResult | undefined, secrets: ReadonlyArray<string>): string => {
  if (lastCall === undefined || lastCall.code === null || lastCall.code === 0) return MISSING_REPORT
  const line = lastCall.lastLine.cut ? "" : redactText(lastCall.lastLine.text, [...secrets]).text
  const length = Math.min(line.length, LAST_LINE_IN_AN_ERROR_CHARACTERS)
  const said = line.slice(0, endsWithHighSurrogate(line, length) ? length - 1 : length)
  return `${MISSING_REPORT}. Harness exited with code ${lastCall.code}${said ? `: ${said}` : ""}`
}

const endOf = (result: InvocationResult): HarnessEnd => result.timedOut ? "timeout" : result.code === 0 ? "completed" : "error"

const counted = (count: number, noun: { readonly one: string; readonly many: string }): string => `${count} ${count === 1 ? noun.one : noun.many}`

const asTheSystemPrintsIt = (failure: unknown): string => String(asThrownByTheSystem(failure))

const errorOutputOf = (captured: Captured): string => captured._tag === "NotRun" ? captured.reason : captured.stderr

const saidInsteadOfAVersion = (captured: Captured): string =>
  withLineEndsAsItsOnlyControls(captured._tag === "NotRun" ? captured.reason : captured.stderr || captured.stdout)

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
  const buildOfTheLaunch = record.ultrafuzz_build
  if (isRunBuild(buildOfTheLaunch)) buildOfTheLaunch.worker = yield* BuildOfThisProgram
  const route = routeOf({ harness: record.harness.name, auth: record.harness.auth })
  const key = Result.isSuccess(route) ? environment[route.success.variable] ?? "" : ""
  const secrets = Result.isSuccess(route) ? secretValuesOf(route.success, key) : [key]
  const replacedLive = Result.isSuccess(route) ? valuesReplacedLive(route.success, key) : [key]
  const writtenByHarness: Array<string> = []
  const raw = join(job.output_dir, "raw")
  const report = join(raw, "report.md")
  yield* failInSystemWords(fs.makeDirectory(raw, { recursive: true }))

  const stop: { requestedAt: number | undefined } = { requestedAt: undefined }
  const running: { harness: Handle | undefined } = { harness: undefined }
  const reached: { plan: Deadlines | undefined; context: HarnessContext | undefined; lastCall: InvocationResult | undefined } = { plan: undefined, context: undefined, lastCall: undefined }
  const groupKills: Array<Fiber.Fiber<void>> = []
  const outputs: { owner: "worker" | "harness" } = { owner: "worker" }
  const exportChild = (): ExportChild => ({ program: THIS_PROGRAM, below: job.output_dir, user: outputs.owner === "harness" ? harnessUser() : {} })
  const writeAsOwner = (steps: ReadonlyArray<FileStep>, until = 0) =>
    Effect.gen(function*() {
      const limit = Duration.max(limits.exportWrite, Duration.millis(until - (yield* Clock.currentTimeMillis)))
      return yield* writeByChild(exportChild(), { steps, limit })
    }).pipe(Effect.provideService(Subprocess, subprocess))
  const events: Array<HarnessEvent> = []
  const baseline = new Map<string, string>()
  const stopRequested = (): boolean => stop.requestedAt !== undefined

  const logBestEffort = Effect.fn("Worker.logBestEffort")(
    function*(message: string) {
      const log = yield* openAppendRefusingLinks(join(raw, "worker.log"))
      yield* log.writeAll(Buffer.from(`${yield* nowIso} ${redactText(message, secrets).text}\n`))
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
        Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.timeoutOption(TEMPORARY_FILE_REMOVAL_LIMIT), Effect.ignore))
      )
    },
    Effect.uninterruptible,
    (written) => oneWriterAtATime.withPermit(written),
    failInSystemWords
  )

  const saveRecord = replaceJsonFile(join(root, "run.json"), () => redactedCopy(record, secrets))

  const selfExitAfterGrace = Effect.gen(function*() {
    yield* Effect.sleep(limits.stopGrace)
    const abandonedWhenLate = yield* Effect.forkDetach(logBestEffort("The grace period ended before the worker finished. The worker exits now."))
    yield* Effect.raceFirst(Fiber.join(abandonedWhenLate), Effect.sleep(LAST_LOG_LINE_LIMIT_MS))
    limits.exitAfterGrace(1)
  })

  const requestStop = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const first = stop.requestedAt === undefined
    if (first) stop.requestedAt = now
    if (first) yield* Effect.forkIn(selfExitAfterGrace, lifetime)
    if (running.harness !== undefined) yield* running.harness.signal("SIGTERM")
  })

  const stopMarkerExists = Effect.orElseSucceed(existsFollowingLinks(join(root, "cancelled")), () => false).pipe(Effect.provideService(FileSystem.FileSystem, fs))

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
    if (startedAt >= cutoff || stopRequested()) return { code: null, timedOut: startedAt >= cutoff, lastLine: NO_LINE } satisfies InvocationResult
    const logsOpenedBeforeSpawn = yield* Effect.all(
      { transcript: openAppendRefusingLinks(join(context.raw, "transcript.jsonl")), errors: openAppendRefusingLinks(join(context.raw, "stderr.log")) },
      { concurrency: 1 }
    )
    const harness = yield* Effect.mapError(
      subprocess.spawn(harnessCommand(context, call.sessionId), { cwd: context.workspace, env: context.env, input: call.prompt, ...harnessUser() }),
      (failure) => failed(failure.reason)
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
      groupKills.push(yield* Effect.forkIn(Effect.andThen(Effect.sleep(KILL_GROUP_AFTER_LEAD_EXIT_MS), harness.signal("SIGKILL")), lifetime))
    }))
    const onRedaction = (count: number): void => {
      record.redactions = (record.redactions ?? 0) + count
    }
    const lines = eventsByLine((event) => {
      record.session_id ??= sessionFromEvent(record.harness.name, event)
      if (isAccountingEvent(event)) events.push(event)
    })
    const said = { output: lastNonemptyLine(), errors: lastNonemptyLine() }
    const eventsAndLastLine = (chunk: Uint8Array): void => {
      lines.chunk(chunk)
      said.output.chunk(chunk)
    }
    yield* Effect.all(
      [
        redactedInto(harness.stdout, { file: logsOpenedBeforeSpawn.transcript, secrets: replacedLive, onRedaction, onChunk: eventsAndLastLine }),
        redactedInto(harness.stderr, { file: logsOpenedBeforeSpawn.errors, secrets: replacedLive, onRedaction, onChunk: said.errors.chunk })
      ],
      { concurrency: "unbounded" }
    ).pipe(Effect.mapError((failure) => failure._tag === "PipeError" ? failed(failure.reason) : failure))
    const ending = yield* harness.closed
    yield* Fiber.join(endGroupAfterLeadExit)
    lines.end()
    const lastOfErrors = said.errors.end()
    return { code: exitCode(ending), timedOut: watched.timedOut, lastLine: isLine(lastOfErrors) ? lastOfErrors : said.output.end() } satisfies InvocationResult
  }, Effect.scoped)

  const firstCallAndOneContinuation = Effect.gen(function*() {
    const plan = yield* Effect.fromResult(deadlines({
      start: yield* Clock.currentTimeMillis,
      end: Date.parse(job.deadline_at),
      configuredDuration: job.record.executor.timeout_seconds * 1000
    }))
    reached.plan = plan
    const beforeFirstCutoff = Effect.map(Clock.currentTimeMillis, (now) => !stopRequested() && now < plan.initial)
    if (yield* pathExists(job.prompt_path)) yield* copyOneFileOrLink(job.prompt_path, join(job.output_dir, PROMPT_IN_OUTPUTS))
    yield* copyDirectory(job.profile_dir, join(raw, "profile"))
    if (stopRequested()) return yield* failed("Cancelled before harness launch")
    if (Result.isFailure(route)) return yield* failed(route.failure)
    if (!key) return yield* failed(`${route.success.variable} is required`)
    record.state = "running"
    record.started_at = yield* nowIso
    record.last_observed_at = yield* nowIso
    yield* saveRecord
    yield* fs.makeDirectory(job.workspace, { recursive: true })
    yield* extractSourceArchive({ archive: join(root, "source.tar.gz"), into: job.workspace, cutoffEpochMs: plan.initial, stopRequested })
    if (!(yield* beforeFirstCutoff)) return yield* failed("Stopped during source preparation")
    yield* removeHarnessAutoDiscoveryInputs(job.workspace)
    const context = yield* prepareHarness({ root, job, route: route.success, credential: key })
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
    outputs.owner = "harness"
    yield* makeReadOnlyForHarness(job.reference_dir)
    yield* fs.chmod(root, 0o755)
    for (const ancestor of [join(root, "state"), dirname(job.workspace)]) if (yield* pathExists(ancestor)) yield* fs.chmod(ancestor, 0o755)
    if (!(yield* beforeFirstCutoff)) return yield* failed("Stopped before harness launch")
    const version = yield* capture({
      command: [context.executable, "--version"],
      cwd: context.workspace,
      env: context.env,
      limitMs: Math.min(VERSION_CHECK_LIMIT_MS, plan.initial - (yield* Clock.currentTimeMillis)),
      runAs: "harness"
    })
    if (version._tag === "NotRun" || !exitedWithZero(version)) return yield* failed(`Harness unavailable: ${saidInsteadOfAVersion(version)}`)
    record.harness.version = version.stdout.trim()
    const prompt = yield* readTextKeepingBom(job.prompt_path)
    yield* writeAsOwner([
      { _tag: "WriteText", path: join(job.output_dir, PROMPT_IN_OUTPUTS), text: prompt },
      { _tag: "WriteText", path: join(raw, "transcript.jsonl"), text: "" },
      { _tag: "WriteText", path: join(raw, "stderr.log"), text: "" }
    ])
    const first = yield* invoke({ context, prompt, cutoff: plan.initial })
    reached.lastCall = first
    record.exit_code = first.code
    record.end = stopRequested() ? "cancelled" : endOf(first)
    const firstCallOutcome = { initial_end: endOf(first), initial_exit_code: first.code }
    const usableMinutes = (plan.continuation - (yield* Clock.currentTimeMillis)) / MINUTE_MS
    const sessionId = record.session_id
    if (yield* nonemptyReport(report)) return
    if (stopRequested() || !sessionId || usableMinutes < SHORTEST_USEFUL_CONTINUATION_MINUTES) {
      record.continuation_skipped = stopRequested() ? "cancelled" : !sessionId ? "no-session" : "insufficient-time"
      return
    }
    const message =
      `Continue. Your run stopped before report.md was written. About ${Math.floor(usableMinutes)} minutes remain. Subagents that were running when you stopped may have been stopped; rerun any whose results you do not have. Finish the task as originally instructed and write report.md before time runs out. report.md must be a regular file with the report text, not a link to another file.`
    const continuation: Continuation = { trigger: "missing-report", sent_at: yield* nowIso, minutes_left: Math.floor(usableMinutes), exit_code: null, report_after: false, ...firstCallOutcome }
    record.continuation = continuation
    yield* writeAsOwner([{ _tag: "WriteText", path: join(raw, "continuation.txt"), text: message }])
    yield* saveRecord
    const second = yield* invoke({ context, prompt: message, cutoff: plan.continuation, sessionId })
    reached.lastCall = second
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

  const loginNotTakenBack = Effect.fn("Worker.loginNotTakenBack")(function*(reason: string) {
    record.omitted.push({ path: LOGIN_FILE_BELOW_ROOT, reason: `Login file in the run store, not in the outputs: ${reason}` })
    yield* logBestEffort(`The login file of the run was not read back: ${reason}`)
  })

  const replaceInLiveLogs = Effect.fn("Worker.replaceInLiveLogs")(function*(values: ReadonlyArray<string>) {
    for (const name of LIVE_LOGS) {
      const belowRawItself = Effect.scoped(Effect.flatMap(directoryHeldOpen(raw), (held) => exactSecretsReplacedInFile({ held, name }, values)))
      const replaced = yield* Effect.result(defectAsFailure(Effect.timeoutOption(belowRawItself, LIVE_LOGS_REDACTED_AGAIN_WITHIN)))
      if (Result.isSuccess(replaced) && Option.isSome(replaced.success)) {
        record.redactions = (record.redactions ?? 0) + replaced.success.value
        continue
      }
      const reason = Result.isFailure(replaced) ? asTheSystemPrintsIt(replaced.failure) : "the time limit was reached"
      record.omitted.push({ path: `raw/${name}`, reason: `${TOKENS_MAY_REMAIN}: ${reason}` })
      yield* logBestEffort(`Token values that the harness wrote into its login file were not replaced in raw/${name}: ${reason}`)
    }
  })

  const takeBackLogin = Effect.gen(function*() {
    if (Result.isFailure(route) || !isLoginFile(route.success)) return
    yield* Fiber.awaitAll(groupKills)
    const taken = yield* Effect.result(defectAsFailure(Effect.timeoutOption(takeBackLoginFile(root), LOGIN_TAKEN_BACK_WITHIN)))
    if (Result.isFailure(taken)) return yield* loginNotTakenBack(`${asTheSystemPrintsIt(taken.failure)}; it may remain in the run store`)
    if (Option.isNone(taken.success)) return yield* loginNotTakenBack("it was not read and removed in time; it may remain in the run store")
    const login = taken.success.value
    if (login._tag === "Read") {
      writtenByHarness.push(...login.tokens.filter((token) => !secrets.includes(token)))
      secrets.push(...writtenByHarness)
      if (writtenByHarness.length > 0) yield* replaceInLiveLogs(writtenByHarness)
    }
    if (login._tag === "Absent" && reached.context !== undefined) yield* loginNotTakenBack(LOGIN_NOT_WHERE_IT_WAS_WRITTEN)
    if (login._tag === "Refused") yield* loginNotTakenBack(login.reason)
  })

  const exportNativeSessions = Effect.fn("Worker.exportNativeSessions")(function*(context: HarnessContext, currentExportDeadline: () => number) {
    const exportStart = yield* Clock.currentTimeMillis
    const currentDeadline = Effect.andThen(
      noticeStopMarker,
      Effect.sync(() => Math.min(currentExportDeadline(), exportStart + (stopRequested() ? SESSION_EXPORT_SHARE_AFTER_STOP_MS : SESSION_EXPORT_SHARE_MS)))
    )
    const copiesATree = (steps: ReadonlyArray<FileStep>): boolean => steps.some((step) => step._tag === "CopyTree")
    const writeInTime = (steps: ReadonlyArray<FileStep>) => copiesATree(steps) ? Effect.flatMap(currentDeadline, (deadline) => writeAsOwner(steps, deadline)) : writeAsOwner(steps)
    const exported = yield* Effect.result(defectAsFailure(exportSessions({ context, currentDeadline, omit: (path, reason) => record.omitted.push({ path, reason }), write: writeInTime })))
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
    const isDue = Effect.andThen(noticeStopMarker, Effect.map(Clock.currentTimeMillis, (now) => now >= currentExportDeadline()))
    const asked = yield* Effect.result(workspaceByChild(exportChild(), {
      path: job.workspace,
      raw,
      baseline,
      stopAt: currentExportDeadline(),
      stop: { isDue, lookEvery: limits.exportYieldInterval, killAfter: Duration.millis(KILL_AFTER_UNHEEDED_TERMINATE_MS) }
    }))
    if (Result.isFailure(asked)) {
      yield* logBestEffort(`Workspace export incomplete; source remains in the run store: ${asTheSystemPrintsIt(asked.failure)}`)
      record.omitted.push({ path: "raw/workspace", reason: "Export incomplete; the workspace stays in the run store" })
      return
    }
    const { stopped, agents } = asked.success
    const copyFailures = { count: asked.success.uncopied, first: asked.success.firstFailure }
    const keptInStore = asked.success.keptInStore
    if (agents !== undefined) {
      yield* logBestEffort(`Export of the agents directory incomplete; it remains in the run store: ${agents.printed}`)
    }
    const entries = counted(copyFailures.count, { one: "entry", many: "entries" })
    if (copyFailures.count > 0) yield* logBestEffort(`Workspace export incomplete; source remains in the run store: ${entries} could not be copied. First error: ${copyFailures.first}`)
    if (copyFailures.count > 0 && !stopped) {
      record.omitted.push({ path: "raw/workspace", reason: `Export incomplete: ${entries} could not be copied; the workspace stays in the run store` })
    }
    if (agents !== undefined) record.omitted.push({ path: "raw/agents", reason: "Export incomplete; the workspace stays in the run store" })
    for (const [directory, count] of keptInStore) {
      record.omitted.push({ path: `raw/workspace/${directory}`, reason: `Generated cache/corpus retained in the run store (${counted(count, { one: "new or changed file", many: "new or changed files" })})` })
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
    const inPrompt = { replaced: 0 }
    const onReplaced = (path: string, count: number): void => {
      if (path === PROMPT_IN_OUTPUTS) inPrompt.replaced += count
    }
    const startsInTime = (yield* Clock.currentTimeMillis) < stopAt
    const finished = startsInTime
      ? yield* Effect.result(resultUnlessPast(stopAt, defectAsFailure(redactDirectory({ root: job.output_dir, secrets, stopBeforeNextFile, onReplaced }))))
      : Result.succeed(Option.none<number>())
    if (inPrompt.replaced > 0) record.prompt_redactions = (record.prompt_redactions ?? 0) + inPrompt.replaced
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
    if (writtenByHarness.length > 0) record.omitted.push({ path: ".", reason: NEW_TOKENS_ONLY_OUT_OF_LIVE_LOGS })
  })

  const flushDockerVolume = ["-f", root]
  const commitModalVolume = [root]

  const syncStore = Effect.gen(function*() {
    for (const args of [flushDockerVolume, commitModalVolume]) {
      const result = yield* capture({ command: [SYNC, ...args], cwd: root, env: {}, limitMs: Duration.toMillis(limits.syncTimeout), runAs: "worker" })
      if (!exitedWithZero(result)) yield* logBestEffort(`Unable to synchronize run output (sync ${args.join(" ")}): ${errorOutputOf(result).trim() || "time limit reached"}`)
    }
  })

  const publishCompletionRecord = Effect.gen(function*() {
    yield* syncStore
    yield* replaceJsonFile(join(root, "complete.json"), () => record)
    yield* syncStore
  })

  const exportRedactAndComplete = Effect.gen(function*() {
    yield* endHeartbeatUnlessOneFailed
    record.usage = usageFromEvents(record.harness, events)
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
    if (!(yield* nonemptyReport(report)) && !record.error) record.error = missingReport(reached.lastCall, secrets)
    yield* redactOutputs(currentExportDeadline)
    const sanitized = redactedCopy(record, secrets)
    if (!isTrustedAsRunRecord(sanitized)) return yield* Effect.die(new Error("The redacted run record is not a run record."))
    Object.assign(record, sanitized)
    boundRecord(record)
    yield* writeAsOwner([
      { _tag: "WriteText", path: join(job.output_dir, "usage.yml"), text: yaml(record.usage) },
      { _tag: "WriteText", path: join(job.output_dir, "run.yml"), text: yaml(record) }
    ])
    yield* saveRecord
    yield* publishCompletionRecord
  })

  yield* Effect.raceFirst(Effect.catchCause(firstCallAndOneContinuation, recordAsFailed), Deferred.await(heartbeatFailure)).pipe(Effect.ensuring(takeBackLogin))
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
      return yield* new ProcessExit({ code: FAILURE_EXIT_CODE })
    })
  )
)

const startedAsExportChild = process.argv.includes(EXPORT_CHILD_FLAG)

if (import.meta.main && startedAsExportChild) runMain(Effect.provide(exportChildEntry, BunFileSystem.layer), { repeatedSignal: "is-ignored" })
if (import.meta.main && !startedAsExportChild) runMain(Effect.provide(workerEntry, WorkerPlatform), { repeatedSignal: "is-ignored" })
