import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import { Clock, Console, Context, DateTime, Deferred, Effect, Fiber, FileSystem, Layer, Option, Predicate, Result, Schema } from "effect"
import { remembered } from "./automatic-cleanup"
import { BuildOfThisProgram } from "./build"
import { redactedSentence, redactText } from "./redaction"
import { freshLoginText, secretValuesOf } from "./codex-login"
import { gitHubIdentity, variableNamedBy, Workspace } from "./config"
import {
  configuredExecutor,
  type ExecutorFailure,
  executorRecord,
  type ExecutorRefused,
  ExecutorRegistry,
  LaunchNotStarted,
  LaunchUnconfirmed,
  notConfigured,
  type RecoveredRecords,
  RUN_ID_REFUSED,
  RUN_STORE_MOUNT,
  sha256OfStagedWorker,
  withHandlesOf,
  withStoreId
} from "./executor"
import { failInSystemWords, type FileSystemFailure, ifPresent, isNonemptyFile, readTextWithoutByteOrderMark, sortedNamesIn } from "./files"
import { WorkspaceHome } from "./home"
import { ProfileCatalog, type ProfileError } from "./profiles"
import {
  endedWithNothingOnExecutor,
  MILLIS_PER_MINUTE,
  NOTHING_COLLECTED,
  nowIso,
  type RegistryFailure,
  RunReconciler,
  settled,
  type StatusFailure
} from "./reconciler"
import { type CleanedRun, Retention } from "./retention"
import { type Credential, isLoginFile, modelRefusal, type Route, routeOf } from "./routes"
import type { StopSignal } from "./runtime"
import { type InputToStage, stagingOperations } from "./source"
import { RunRegistry, type RunRegistryFailure } from "./store"
import { defectAsFailure } from "./thrown"
import { ENVIRONMENT_VARIABLE_NAME, type ExecutorName, EXECUTORS, isRunId, type LaunchOptions, type RunRecord, VERSION, type WorkerJob } from "./types"

const WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW = 5

export const FirstRetryDelayMs = Context.Reference<number>("ultrafuzz/FirstRetryDelayMs", { defaultValue: () => 2 * MILLIS_PER_MINUTE })

const BUSY_LINE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const PROGRESS_LINE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const LONG_STATUS_CALL_NOTICE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const LISTED_EXCLUDED_PATHS = 50
const NAMED_EXCLUDED_PATHS = 5
const PROMPT_MARGIN_SECONDS = 1800

export const HostEnvironment = Context.Reference<Readonly<Record<string, string | undefined>>>("ultrafuzz/HostEnvironment", {
  defaultValue: () => process.env
})

export interface WaitLimitValues {
  readonly pollIntervalMs: number
  readonly failurePatienceMs: number
  readonly busyLockPatienceMs: number
}

export const WaitLimits = Context.Reference<WaitLimitValues>("ultrafuzz/WaitLimits", {
  defaultValue: () => ({ pollIntervalMs: 5000, failurePatienceMs: 10 * MILLIS_PER_MINUTE, busyLockPatienceMs: 120 * MILLIS_PER_MINUTE })
})

export interface WatchLimitValues {
  readonly statusFailurePatienceMs: number
  readonly maxFailedAttemptsInARow: number
}

export const WatchLimits = Context.Reference<WatchLimitValues>("ultrafuzz/WatchLimits", {
  defaultValue: () => ({ statusFailurePatienceMs: 120 * MILLIS_PER_MINUTE, maxFailedAttemptsInARow: WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW })
})

class EngineFailure extends Schema.TaggedError<EngineFailure>()("EngineFailure", { message: Schema.String }) {}

const failed = (message: string): EngineFailure => new EngineFailure({ message })

const statusFailureSentence = (id: string, failure: { readonly _tag: string; readonly message: string }): string =>
  `Run ${id}: ${failure._tag === "RunBusy" ? "another command is working on this run" : `the status check failed (${redactedSentence(failure)})`}.`

export type WatchEvent =
  | { readonly _tag: "Started" | "Ended" | "Collected" | "Published"; readonly run: RunRecord }
  | { readonly _tag: "CollectionFailed" | "PublicationFailed"; readonly run: RunRecord; readonly attempt: number; readonly attempts: number }
  | { readonly _tag: "GaveUpAfterFailedAttempts"; readonly run: RunRecord; readonly attempt: number; readonly attempts: number }
  | { readonly _tag: "GaveUpAfterFailedStatusChecks"; readonly run: RunRecord; readonly error: string }
  | { readonly _tag: "StoreRemoved" | "StoreRemovalFailed"; readonly run: RunRecord; readonly cleaned: CleanedRun }

export type WatchRow =
  | { readonly _tag: "Watched"; readonly id: string; readonly run: RunRecord; readonly gaveUp: boolean }
  | { readonly _tag: "Unusable"; readonly id: string }

export type WatchSelection =
  | { readonly _tag: "Ids"; readonly ids: ReadonlyArray<string> }
  | { readonly _tag: "Label"; readonly label: string }
  | { readonly _tag: "Unsettled" }

interface WatchOptions {
  readonly selection?: WatchSelection | undefined
  readonly intervalMs: number
  readonly once?: boolean | undefined
  readonly stopAfterCurrentRun?: Deferred.Deferred<StopSignal> | undefined
  readonly onEvent?: ((event: WatchEvent) => Effect.Effect<void>) | undefined
}

interface FailedPolls {
  readonly firstFailedPollAt: number | null
  readonly firstNonLockFailureAt: number | null
  readonly rowOfFailuresReported: boolean
  readonly busyLineAt: number
}

const NO_FAILED_POLL: FailedPolls = { firstFailedPollAt: null, firstNonLockFailureAt: null, rowOfFailuresReported: false, busyLineAt: 0 }

type AfterFailedPoll = "give-up" | "report-busy-lock" | "report-row-of-failures" | "stay-silent"

const afterFailedPoll = (seen: {
  readonly before: FailedPolls
  readonly poll: { readonly lockBusy: boolean; readonly at: number }
  readonly limits: { readonly failurePatienceMs: number; readonly busyLockPatienceMs: number }
}): { readonly failures: FailedPolls; readonly verdict: AfterFailedPoll } => {
  const { before, poll, limits } = seen
  const failures: FailedPolls = {
    firstFailedPollAt: before.firstFailedPollAt ?? poll.at,
    firstNonLockFailureAt: poll.lockBusy ? null : before.firstNonLockFailureAt ?? poll.at,
    rowOfFailuresReported: poll.lockBusy ? false : before.rowOfFailuresReported,
    busyLineAt: before.busyLineAt
  }
  const failedPollsLastedTooLong = poll.at - (failures.firstFailedPollAt ?? poll.at) >= limits.busyLockPatienceMs
  const otherFailuresLastedTooLong = failures.firstNonLockFailureAt !== null && poll.at - failures.firstNonLockFailureAt >= limits.failurePatienceMs
  if (failedPollsLastedTooLong || otherFailuresLastedTooLong) return { failures, verdict: "give-up" }
  if (poll.lockBusy && poll.at - failures.busyLineAt >= BUSY_LINE_EVERY_MS) return { failures: { ...failures, busyLineAt: poll.at }, verdict: "report-busy-lock" }
  if (!poll.lockBusy && !failures.rowOfFailuresReported) return { failures: { ...failures, rowOfFailuresReported: true }, verdict: "report-row-of-failures" }
  return { failures, verdict: "stay-silent" }
}

interface Attempts {
  readonly started: boolean
  readonly failedInARow: number
  readonly retryAt: number
  readonly gaveUp: boolean
}

const afterStatus = (
  seen: { readonly before: RunRecord; readonly run: RunRecord; readonly attempts: Attempts },
  policy: { readonly now: number; readonly firstRetryDelayMs: number; readonly maxFailedAttemptsInARow: number }
): { readonly events: ReadonlyArray<WatchEvent>; readonly attempts: Attempts } => {
  const { before, run } = seen
  const ended = run.state === "finished"
  const endedInThisCall = ended && before.state !== "finished"
  const collected = ended && run.collection.state === "collected"
  const collectedInThisCall = collected && (endedInThisCall || before.collection.state !== "collected")
  const publishedInThisCall = collected && run.publication.state === "published" && before.publication.state !== "published"
  const startedInThisCall = run.state === "running" && !seen.attempts.started
  const events: Array<WatchEvent> = []
  if (startedInThisCall) events.push({ _tag: "Started", run })
  if (endedInThisCall) events.push({ _tag: "Ended", run })
  if (collectedInThisCall) events.push({ _tag: "Collected", run })
  if (publishedInThisCall) events.push({ _tag: "Published", run })
  const started = seen.attempts.started || startedInThisCall
  if (!ended || settled(run)) return { events, attempts: { ...seen.attempts, started, failedInARow: 0 } }
  const failedBefore = collectedInThisCall ? 0 : seen.attempts.failedInARow
  const attempt = failedBefore + 1
  const attempts = policy.maxFailedAttemptsInARow
  const nextAttemptAt = policy.now + policy.firstRetryDelayMs * 2 ** failedBefore
  events.push({ _tag: collected ? "PublicationFailed" : "CollectionFailed", run, attempt, attempts })
  const gaveUp = attempt >= attempts
  if (gaveUp) events.push({ _tag: "GaveUpAfterFailedAttempts", run, attempt, attempts })
  return { events, attempts: { started, failedInARow: attempt, retryAt: nextAttemptAt, gaveUp } }
}

interface Recovery {
  readonly runs: Array<RunRecord>
  readonly failures: Array<{ readonly executor: ExecutorName; readonly store: string | null; readonly reason: string }>
  readonly conflicts: Array<{ readonly id: string; readonly fields: Array<string> }>
}

const WRITTEN_BY_THE_LAUNCH_ONLY = ["executor.name", "executor.volume_name", "label", "source.repository", "source.commit", "profile.sha256", "created_at"]

const valueAt = (record: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) => Predicate.hasProperty(value, key) ? value[key] : undefined, record)

const fieldsThatDiffer = (local: RunRecord, stored: RunRecord): Array<string> =>
  WRITTEN_BY_THE_LAUNCH_ONLY.filter((path) => valueAt(local, path) !== valueAt(stored, path))

const isSameRepository = (address: string, other: string): boolean => {
  const identity = gitHubIdentity(address)
  const otherIdentity = gitHubIdentity(other)
  return identity !== undefined && otherIdentity !== undefined ? identity === otherIdentity : address === other
}

const oldestFirst = (a: RunRecord, b: RunRecord): number => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)

const isLabel = (label: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(label)

const sourceNotConfigured = ({ source }: Route): string =>
  `Credential source ${source.table}.${source.key} is not configured. Add an [${source.table}] table with ${source.key} to ultrafuzz.toml${source.key === "auth_file" ? "" : ", or pass --key-env at launch"}.`

const KEY_VARIABLE_NAMES_NO_LOGIN_FILE =
  "--key-env names an environment variable, and a ChatGPT subscription is read from a file. Set auth_file under [openai] in ultrafuzz.toml and launch without --key-env."

const runIdAt = (now: DateTime.Utc, random: Uint8Array): string => {
  const stamp = DateTime.formatIso(now).replace(/[-:]/g, "")
  return `${stamp.slice(0, 8)}-${stamp.slice(9, 15)}-${Buffer.from(random).toString("hex")}`
}

const withUploadedWorker = (record: RunRecord, sha256: Option.Option<string>): RunRecord =>
  record.ultrafuzz_build === undefined || Option.isNone(sha256) ? record : { ...record, ultrafuzz_build: { ...record.ultrafuzz_build, worker_sha256: sha256.value } }

const excludedSourcePathEntries = (excluded: ReadonlyArray<string>): RunRecord["omitted"] => {
  const reason = "tracked path left out of the source snapshot: it has the name of a credential store or a cache"
  const listed = excluded.slice(0, LISTED_EXCLUDED_PATHS).map((path) => ({ path: `source/${path}`, reason }))
  const rest = excluded.length - LISTED_EXCLUDED_PATHS
  if (rest <= 0) return listed
  const restReason = rest === 1
    ? "1 more tracked path was left out of the source snapshot and is not listed"
    : `${rest} more tracked paths were left out of the source snapshot and are not listed`
  return [...listed, { path: "source", reason: restReason }]
}

const excludedSourcePathsLine = (id: string, excluded: ReadonlyArray<string>): string =>
  `Run ${id}: the source snapshot leaves out ${excluded.length} tracked ${excluded.length === 1 ? "path" : "paths"} with the name of a credential store or a cache (${excluded.slice(0, NAMED_EXCLUDED_PATHS).join(", ")}${excluded.length > NAMED_EXCLUDED_PATHS ? ", ..." : ""}). The run record lists them in omitted.`

interface WatchedRun {
  readonly id: string
  run: RunRecord | null
  failingSince: number | null
  attempts: Attempts
}

const NO_STORE_REMOVED: ReadonlyArray<string> = []

const NO_ATTEMPT: Attempts = { started: false, failedInARow: 0, retryAt: 0, gaveUp: false }

const isOpen = (row: WatchedRun): boolean => row.run !== null && !row.attempts.gaveUp && !settled(row.run)

const rowOf = (row: WatchedRun): WatchRow =>
  row.run === null ? { _tag: "Unusable", id: row.id } : { _tag: "Watched", id: row.id, run: row.run, gaveUp: row.attempts.gaveUp }

export class Engine extends Context.Service<Engine, {
  readonly list: Effect.Effect<Array<RunRecord>, RunRegistryFailure | FileSystemFailure>
  readonly status: (id: string) => Effect.Effect<RunRecord, StatusFailure>
  readonly collect: (request: { readonly id: string; readonly downloadAgain: boolean }) => Effect.Effect<RunRecord, StatusFailure>
  readonly publish: (id: string) => Effect.Effect<RunRecord, StatusFailure>
  readonly wait: (id: string) => Effect.Effect<RunRecord, RegistryFailure | EngineFailure>
  readonly watch: (options: WatchOptions) => Effect.Effect<Array<WatchRow>, RegistryFailure | EngineFailure>
  readonly cancel: (id: string) => Effect.Effect<RunRecord, RegistryFailure | ExecutorFailure | ExecutorRefused | EngineFailure>
  readonly recover: (request?: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined }) => Effect.Effect<Recovery, EngineFailure>
  readonly launch: (request: LaunchOptions, beforeTheRunIsRecorded?: Effect.Effect<void>) => Effect.Effect<RunRecord, EngineFailure | ProfileError | RegistryFailure>
}>()("ultrafuzz/Engine") {
  static readonly layerOverReconciler = Layer.effect(
    Engine,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const absoluteHome = yield* WorkspaceHome
      const config = yield* (yield* Workspace).loadConfig
      const registry = yield* RunRegistry
      const catalog = yield* ProfileCatalog
      const executors = yield* ExecutorRegistry
      const reconciler = yield* RunReconciler
      const retention = yield* Retention
      const sources = yield* stagingOperations
      const runsDirectory = join(absoluteHome, "runs")
      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const usableExecutor = (name: ExecutorName) => {
        const configured = configuredExecutor(config, name)
        return configured ? Result.succeed(configured) : Result.fail(notConfigured(name))
      }

      const configuredResults = (source: string): string | undefined => {
        const configured = new Set(
          Object.values(config.repositories).filter((repository) => isSameRepository(repository.url, source)).map((repository) => repository.results_repository)
        )
        const [only] = configured
        return configured.size === 1 ? only : undefined
      }

      const publish = (id: string) => reconciler.publish({ id, configuredResults })

      const cancel = Effect.fn("Engine.cancel")(function*(id: string) {
        const record = yield* registry.read(id)
        if (record.state === "finished") return record
        const executor = yield* executors.get(record.executor.name)
        const answer = yield* executor.cancel(record)
        if (answer === "runtime-unknown" && record.state === "running") {
          return yield* failed(
            `Run ${id}: the ${record.executor.name} executor does not know this run, so nothing was stopped. Check the credentials and the environment of this command.`
          )
        }
        return yield* registry.update(id, (current) => current.state === "finished" ? current : { ...current, end: "cancelled" })
      })

      const keepLocalRecordOrWrite = Effect.fn("Engine.keepLocalRecordOrWrite")(function*(recovered: RunRecord) {
        yield* registry.operationOnNewRun(recovered.id)
        const local = yield* Effect.result(registry.read(recovered.id))
        if (Result.isSuccess(local)) return { _tag: "Kept" as const, run: local.success, differing: fieldsThatDiffer(local.success, recovered) }
        if (local.failure._tag !== "RunNotFound") return { _tag: "Unreadable" as const, failure: local.failure }
        yield* registry.write(recovered)
        return { _tag: "Written" as const, run: recovered }
      }, Effect.scoped)

      const storedRecords = (executor: ExecutorName, id?: string) =>
        Effect.flatMap(executors.get(executor), (platform) => platform.recoverRecords({ config, id }))

      const writeRecovered = Effect.fn("Engine.writeRecovered")(function*(
        found: RecoveredRecords,
        asked: { readonly executor: ExecutorName; readonly id: string | undefined }
      ) {
        const { executor } = asked
        const recovery: Recovery = { runs: [], failures: found.failures.map((failure) => ({ executor, ...failure, reason: redactedSentence(failure.reason) })), conflicts: [] }
        for (const record of found.records) {
          const outcome = yield* keepLocalRecordOrWrite({ ...record, collection: { ...NOTHING_COLLECTED } })
          if (outcome._tag === "Unreadable") {
            if (asked.id !== undefined) return yield* outcome.failure
            const reason = redactedSentence(outcome.failure)
            recovery.failures.push({ executor, store: record.id, reason })
            yield* Console.error(`Run ${record.id}: the local record cannot be read (${reason}). It stays as it is, and the run is not recovered.`)
            continue
          }
          recovery.runs.push(outcome.run)
          if (outcome._tag === "Written" || outcome.differing.length === 0) continue
          recovery.conflicts.push({ id: record.id, fields: outcome.differing })
          yield* Console.error(
            `Run ${record.id}: the local record differs from the record in the ${executor} store (${outcome.differing.join(", ")}). The local record is kept.`
          )
        }
        return recovery
      })

      const configuredExecutors = EXECUTORS.filter((name) => configuredExecutor(config, name) !== undefined)

      const recoverFromEveryExecutor = Effect.gen(function*() {
        const recovery: Recovery = { runs: [], failures: [], conflicts: [] }
        const unread = []
        for (const executor of configuredExecutors) {
          const found = yield* Effect.result(storedRecords(executor))
          if (Result.isFailure(found)) {
            unread.push(found.failure)
            const reason = redactedSentence(found.failure)
            recovery.failures.push({ executor, store: null, reason })
            yield* Console.error(`The ${executor} executor could not be read: ${reason}`)
            continue
          }
          const written = yield* writeRecovered(found.success, { executor, id: undefined })
          recovery.runs.push(...written.runs)
          recovery.failures.push(...written.failures)
          recovery.conflicts.push(...written.conflicts)
        }
        const [first] = unread
        if (first !== undefined && unread.length === configuredExecutors.length) return yield* first
        return recovery
      })

      const recover = Effect.fn("Engine.recover")(function*(request: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined } = {}) {
        const id = request.id ? request.id : undefined
        if (id !== undefined && !isRunId(id)) return yield* failed(RUN_ID_REFUSED)
        if (id === undefined && request.executor === undefined && configuredExecutors.length > 1) return yield* recoverFromEveryExecutor
        const usable = usableExecutor(request.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* failed(usable.failure)
        const executor = usable.success.name
        return yield* writeRecovered(yield* storedRecords(executor, id), { executor, id })
      }, Effect.mapError((failure) => failed(redactedSentence(failure))))

      const recordExcludedSourcePaths = Effect.fn("Engine.recordExcludedSourcePaths")(function*(draft: RunRecord, excluded: ReadonlyArray<string>) {
        if (excluded.length === 0) return
        draft.omitted.push(...excludedSourcePathEntries(excluded))
        yield* Console.error(excludedSourcePathsLine(draft.id, excluded))
      })

      const reportOfPropertiesRun = Effect.fn("Engine.reportOfPropertiesRun")(function*(id: string) {
        const previous = yield* reconciler.status(id)
        if (previous.state !== "finished") return yield* failed("Properties run is still active")
        const report = previous.collection.report
        if (!report || !(yield* files(isNonemptyFile(report)))) return yield* failed("Properties run has no collected report.md; collect it first.")
        return { name: "properties", path: report, source_run: previous.id }
      })

      const inputsToStage = Effect.fn("Engine.inputsToStage")(function*(options: LaunchOptions, runDirectory: string) {
        const inputs: Array<InputToStage> = []
        if (options.properties) {
          inputs.push(isRunId(options.properties) ? yield* reportOfPropertiesRun(options.properties) : { name: "properties", path: resolve(options.properties) })
        }
        for (const input of options.inputs ?? []) {
          if (!!input.path === !!input.repository) return yield* failed(`Input ${input.name} needs exactly one path or repository`)
          if (input.path) inputs.push({ name: input.name, path: resolve(input.path) })
          else if (input.repository) {
            const dependency = yield* sources.prepareDependency({
              repository: input.repository,
              revision: input.revision,
              destination: join(runDirectory, `dependency-${inputs.length}`)
            })
            inputs.push({ name: input.name, path: dependency.checkout })
          }
        }
        const properties = inputs.find((input) => input.name === "properties")
        if (properties && ((yield* fs.stat(properties.path)).type !== "File" || !(yield* files(readTextWithoutByteOrderMark(properties.path))).trim())) {
          return yield* failed("Properties must be a nonempty report file.")
        }
        return inputs
      })

      const keyOfTheEnvironment = Effect.fn("Engine.keyOfTheEnvironment")(function*(route: Route, options: LaunchOptions) {
        const keyName = options.key_env ?? variableNamedBy(config, route.source)
        if (keyName === undefined) return yield* failed(sourceNotConfigured(route))
        if (!ENVIRONMENT_VARIABLE_NAME.test(keyName)) return yield* failed("Invalid key environment variable name")
        const apiKey = (yield* HostEnvironment)[keyName]
        if (!apiKey) return yield* failed(`Set ${keyName} to ${route.credential}.`)
        return apiKey
      })

      const loginOfThisMachine = Effect.fn("Engine.loginOfThisMachine")(function*(route: Route, options: LaunchOptions) {
        if (options.key_env !== undefined) return yield* failed(KEY_VARIABLE_NAMES_NO_LOGIN_FILE)
        const named = config.openai?.auth_file
        if (named === undefined) return yield* failed(sourceNotConfigured(route))
        const login = freshLoginText({ named, environment: yield* HostEnvironment })
        return yield* Effect.catchTag(files(login), "LoginRefused", (refusal) => Effect.fail(failed(refusal.message)))
      })

      const launch = Effect.fn("Engine.launch")(function*(options: LaunchOptions, beforeTheRunIsRecorded: Effect.Effect<void> = Effect.void) {
        const repository = config.repositories[options.repository]
        if (!repository) return yield* failed(`Unknown repository ${options.repository}; add it to ultrafuzz.toml.`)
        if (!isLabel(options.label)) return yield* failed("--label is required; use letters, digits, dots, underscores or hyphens.")
        const harness = options.harness ?? config.defaults.harness
        const profile = yield* catalog.load(options.audit_profile ?? config.defaults.audit_profile, harness)
        if (profile.requires_properties && !options.properties && !options.inputs?.some((input) => input.name === "properties")) {
          return yield* failed(`${profile.name} requires --properties <file | run-id>.`)
        }
        const usable = usableExecutor(options.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* failed(usable.failure)
        const executor = usable.success
        const publish = options.publish
        if (publish && !repository.results_repository) {
          return yield* failed(
            `--publish needs a results repository. Set results_repository under [repositories.${options.repository}] in ultrafuzz.toml, or launch without --publish to keep the report on this machine.`
          )
        }
        const requestedTimeoutSeconds = options.timeout_seconds ?? executor.settings.timeout_seconds
        if (!Number.isInteger(requestedTimeoutSeconds) || requestedTimeoutSeconds < 3600 || requestedTimeoutSeconds > 24 * 3600) {
          return yield* failed("Timeout must be between 3600 and 86400 seconds, including continuation and export time.")
        }
        const selected = routeOf({ harness, auth: options.auth ?? config.defaults.auth })
        if (Result.isFailure(selected)) return yield* failed(selected.failure)
        const route = selected.success
        const handedOver = isLoginFile(route) ? yield* loginOfThisMachine(route, options) : yield* keyOfTheEnvironment(route, options)
        const credential: Credential = { variable: route.variable, value: handedOver }
        const model = options.model ?? config.defaults.model
        if (!model.trim()) return yield* failed("A model is required")
        const wrongProvider = modelRefusal(route, model)
        if (wrongProvider !== undefined) return yield* failed(wrongProvider)
        const buildOfThisCommandLine = yield* BuildOfThisProgram
        yield* beforeTheRunIsRecorded

        const createdAt = yield* DateTime.now
        const id = runIdAt(createdAt, randomBytes(4))
        const draft: RunRecord = {
          schema: "ultrafuzz.run.v2",
          id,
          label: options.label,
          ultrafuzz_version: VERSION,
          source: { repository: repository.url, commit: "", scope: repository.scope },
          profile: { name: profile.name, sha256: "" },
          harness: { name: harness, model, effort: options.effort ?? config.defaults.effort, provider: route.provider, auth: route.auth },
          state: "prepared",
          status: "pending",
          end: null,
          exit_code: null,
          created_at: DateTime.formatIso(createdAt),
          started_at: null,
          finished_at: null,
          last_observed_at: null,
          session_id: null,
          continuation: null,
          inputs: [],
          omitted: [],
          usage: {
            input_tokens: null,
            uncached_input_tokens: null,
            cached_input_tokens: null,
            cache_write_input_tokens: null,
            output_tokens: null,
            reasoning_output_tokens: null,
            cost_usd: null,
            cost_provenance: "unknown"
          },
          executor: executorRecord({ executor, id, requestedTimeoutSeconds }),
          collection: { ...NOTHING_COLLECTED },
          publication: {
            state: publish ? "pending" : "disabled",
            repository: repository.results_repository ?? null,
            branch: `ultrafuzz/${id}`,
            path: `attempts/${options.label}/runs/${id}`,
            pr_url: null
          },
          ultrafuzz_build: { command_line: buildOfThisCommandLine, worker_sha256: "" }
        }
        yield* registry.write(draft)
        const grantedTimeoutSeconds = draft.executor.timeout_seconds
        const runDirectory = join(runsDirectory, id)
        const stagingDirectory = join(runDirectory, "staging")
        const handOver = { reachedExecutor: false }

        const stage = Effect.gen(function*() {
          yield* fs.makeDirectory(stagingDirectory, { recursive: true })
          const platform = yield* executors.get(executor.name)
          yield* platform.prepare(draft)
          const source = yield* sources.prepareSource({
            repository: repository.url,
            destination: join(runDirectory, "source"),
            revision: options.revision ?? repository.revision
          })
          draft.source.commit = source.commit
          yield* recordExcludedSourcePaths(draft, source.excluded)
          yield* fs.copyFile(source.archive, join(stagingDirectory, "source.tar.gz"))
          const stagedProfile = { ...profile, directory: join(stagingDirectory, "profile") }
          draft.profile.sha256 = yield* catalog.stage(profile, stagedProfile.directory)
          draft.inputs = yield* sources.stageInputs({ inputs: yield* inputsToStage(options, runDirectory), destination: join(stagingDirectory, "reference") })
          const job: WorkerJob = {
            record: draft,
            deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: grantedTimeoutSeconds })),
            workspace: `${RUN_STORE_MOUNT}/workspace`,
            output_dir: `${RUN_STORE_MOUNT}/outputs`,
            profile_dir: `${RUN_STORE_MOUNT}/profile`,
            reference_dir: `${RUN_STORE_MOUNT}/reference`,
            prompt_path: `${RUN_STORE_MOUNT}/prompt.txt`
          }
          const prompt = yield* catalog.renderPrompt(stagedProfile, {
            repository: repository.url,
            commit: source.commit,
            scope: repository.scope,
            workspace: job.workspace,
            output_dir: `${job.output_dir}/raw`,
            reference_dir: job.reference_dir,
            skill_dir: `${job.profile_dir}/skills`,
            timeout_seconds: grantedTimeoutSeconds - PROMPT_MARGIN_SECONDS,
            inputs: draft.inputs,
            harness: draft.harness
          })
          yield* fs.writeFileString(join(stagingDirectory, "prompt.txt"), prompt)
          yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify(job))
          const handedOverAt = yield* nowIso
          const launching = yield* registry.update(id, (current) => {
            if (current.end === "cancelled") return endedWithNothingOnExecutor(draft, { end: "cancelled", at: handedOverAt })
            return current.state === "finished" ? current : { ...draft, state: "launching", started_at: handedOverAt }
          })
          return { platform, launching }
        })

        const submit = Effect.fn("Engine.submit")(function*(staged: Effect.Success<typeof stage>) {
          const launched = yield* staged.platform.launch({ record: staged.launching, stagingDirectory, credential })
          const acceptedAt = yield* nowIso
          const uploaded = yield* files(sha256OfStagedWorker(stagingDirectory))
          const running = yield* registry.update(id, ({ error: _lost, unrecorded: _unrecorded, unknown_since: _unknown, ...current }) =>
            withUploadedWorker({
              ...current,
              state: "running",
              status: "pending",
              end: current.end === "cancelled" ? "cancelled" : null,
              exit_code: null,
              started_at: acceptedAt,
              finished_at: null,
              collection: { ...NOTHING_COLLECTED },
              executor: withHandlesOf(current.executor, launched)
            }, uploaded))
          if (running.end === "cancelled") yield* staged.platform.cancel(running)
          return running
        })

        const recordFailedLaunch = Effect.fn("Engine.recordFailedLaunch")(function*(failure: unknown) {
          const detail = redactText(redactedSentence(failure), secretValuesOf(route, credential.value)).text
          const platformMayHaveAcceptedRun = handOver.reachedExecutor && !(failure instanceof LaunchNotStarted)
          const at = yield* nowIso
          const storeLeft = failure instanceof LaunchUnconfirmed ? failure.storeId : undefined
          const uploaded = platformMayHaveAcceptedRun ? yield* files(sha256OfStagedWorker(stagingDirectory)) : Option.none()
          yield* registry.update(id, (current) => {
            if (!handOver.reachedExecutor && current.state === "finished" && current.end !== "cancelled") return current
            return {
              ...(platformMayHaveAcceptedRun
                ? withUploadedWorker({ ...current, executor: withStoreId(current.executor, storeLeft) }, uploaded)
                : endedWithNothingOnExecutor(current, { end: current.end === "cancelled" ? "cancelled" : "error", at })),
              error: detail
            }
          })
          return yield* failed(`Run ${id}: ${detail}${platformMayHaveAcceptedRun ? " Use status to reconcile a possibly accepted launch." : ""}`)
        })

        const failureRecorded = <A, E, R>(step: Effect.Effect<A, E, R>) =>
          step.pipe(failInSystemWords, Effect.catch(recordFailedLaunch), Effect.catchDefect(recordFailedLaunch))

        const staged = yield* failureRecorded(stage)
        if (staged.launching.state === "finished") return staged.launching
        handOver.reachedExecutor = true
        return yield* Effect.uninterruptible(failureRecorded(submit(staged)))
      })

      const wait = Effect.fn("Engine.wait")(function*(id: string) {
        const limits = yield* WaitLimits
        yield* registry.read(id)
        const polls = { failed: NO_FAILED_POLL }
        while (true) {
          const poll = yield* Effect.result(defectAsFailure(reconciler.status(id)))
          if (Result.isSuccess(poll)) {
            if (poll.success.state === "finished") return poll.success
            polls.failed = NO_FAILED_POLL
          } else {
            const lockBusy = poll.failure._tag === "RunBusy"
            const { failures, verdict } = afterFailedPoll({ before: polls.failed, poll: { lockBusy, at: yield* Clock.currentTimeMillis }, limits })
            polls.failed = failures
            const sentence = statusFailureSentence(id, poll.failure)
            if (verdict === "give-up") return yield* failed(sentence)
            const minutes = Math.round((lockBusy ? limits.busyLockPatienceMs : limits.failurePatienceMs) / MILLIS_PER_MINUTE)
            if (verdict !== "stay-silent") yield* Console.error(`${sentence} Still waiting; this command tries again for up to ${minutes} minutes.`)
          }
          yield* Effect.sleep(limits.pollIntervalMs)
        }
      })

      const longStatusCallNotice = Effect.fn("Engine.longStatusCallNotice")(function*(id: string, since: number) {
        yield* Effect.sleep(LONG_STATUS_CALL_NOTICE_EVERY_MS)
        const minutes = Math.round(((yield* Clock.currentTimeMillis) - since) / MILLIS_PER_MINUTE)
        yield* Console.error(`Run ${id}: the status call has taken ${minutes} minutes.`)
      })

      const statusWithLongCallNotice = Effect.fn("Engine.statusWithLongCallNotice")(function*(id: string) {
        const notice = yield* Effect.forkChild(Effect.forever(longStatusCallNotice(id, yield* Clock.currentTimeMillis)))
        return yield* Effect.ensuring(reconciler.status(id), Fiber.interrupt(notice))
      })

      const watch = Effect.fn("Engine.watch")(function*(options: WatchOptions) {
        const selection = options.selection ?? { _tag: "Unsettled" }
        const { intervalMs } = options
        const { statusFailurePatienceMs, maxFailedAttemptsInARow } = yield* WatchLimits
        const retries = { firstRetryDelayMs: yield* FirstRetryDelayMs, maxFailedAttemptsInARow }
        const stop = options.stopAfterCurrentRun
        const stopRequested = stop === undefined ? Effect.succeed(false) : Deferred.isDone(stop)
        const pauseThatAStopRequestEnds = stop === undefined ? Effect.sleep(intervalMs) : Effect.raceFirst(Effect.sleep(intervalMs), Deferred.await(stop))
        const tell = (events: ReadonlyArray<WatchEvent>) =>
          options.onEvent === undefined ? Effect.void : Effect.forEach(events, options.onEvent, { concurrency: 1, discard: true })
        const rows = new Map<string, WatchedRun>()
        const reportedAsDamaged = new Set<string>()
        const attemptedByThisWatch = new Set<string>()
        const removalNotRecorded = new Set<string>()
        const cycle = { first: true, listFailureReported: false, passFailureReported: false, progressLineAt: 0 }

        const watchUnlessWatched = (found: { readonly id: string; readonly run: RunRecord | null; readonly startedBeforeTheWatch: boolean }): void => {
          const { id, run } = found
          if (!rows.has(id)) rows.set(id, { id, run, failingSince: null, attempts: { ...NO_ATTEMPT, started: found.startedBeforeTheWatch } })
        }

        const usableRecord = Effect.fn("Engine.usableRecord")(function*(id: string, sentenceWhenAbsent?: string) {
          const read = yield* Effect.result(registry.read(id))
          if (Result.isSuccess(read)) return read.success
          const failure = read.failure
          if (failure._tag === "RunNotFound") {
            if (sentenceWhenAbsent !== undefined) yield* Console.error(`Run ${id}: ${sentenceWhenAbsent}.`)
            return null
          }
          const noRetryRepairsIt = failure._tag !== "FileSystemFailure" || failure.code === undefined
          if (!noRetryRepairsIt) return yield* failure
          if (!reportedAsDamaged.has(id)) {
            reportedAsDamaged.add(id)
            yield* Console.error(`Run ${id}: the record cannot be read (${redactedSentence(failure)}). The watch does not work on this run.`)
          }
          return null
        })

        const adoptRegistryChanges = Effect.fn("Engine.adoptRegistryChanges")(function*(row: WatchedRun) {
          const held = row.run
          if (held === null) return
          const run = yield* Effect.orElseSucceed(usableRecord(row.id, "the record was removed. The watch stops work on this run"), () => held)
          const anotherCommandChangedIt = run === null || (settled(run) ? row.attempts.gaveUp : settled(held))
          if (!anotherCommandChangedIt) return
          row.run = run
          row.attempts = { ...row.attempts, gaveUp: false, failedInARow: 0, retryAt: 0 }
        })

        const selected = (run: RunRecord): boolean => selection._tag === "Label" ? run.label === selection.label : !settled(run)

        const selectedRunsOldestFirst = Effect.gen(function*() {
          const names = Option.getOrElse(yield* files(ifPresent(sortedNamesIn(runsDirectory))), () => [])
          const runs: Array<RunRecord> = []
          for (const name of names) {
            const run = isRunId(name) ? yield* usableRecord(name) : null
            if (run !== null && selected(run)) runs.push(run)
          }
          return runs.sort(oldestFirst)
        }).pipe(failInSystemWords)

        const pickUpNewRuns = Effect.gen(function*() {
          const listed = yield* Effect.result(selectedRunsOldestFirst)
          if (Result.isSuccess(listed)) {
            for (const run of listed.success) watchUnlessWatched({ id: run.id, run, startedBeforeTheWatch: cycle.first && run.state === "running" })
            cycle.listFailureReported = false
            return
          }
          if (cycle.first) return yield* listed.failure
          if (!cycle.listFailureReported) {
            yield* Console.error(`The run list could not be read (${redactedSentence(listed.failure)}). The watch continues with the runs that it has.`)
          }
          cycle.listFailureReported = true
        })

        const statusCall = Effect.fn("Engine.statusCall")(function*(row: WatchedRun, before: RunRecord) {
          const checked = yield* Effect.result(defectAsFailure(statusWithLongCallNotice(row.id)))
          const now = yield* Clock.currentTimeMillis
          if (Result.isFailure(checked)) {
            if (row.failingSince === null) {
              row.failingSince = now
              yield* Console.error(`${statusFailureSentence(row.id, checked.failure)} The watch tries again at each cycle.`)
            } else if (now - row.failingSince >= statusFailurePatienceMs) {
              row.attempts = { ...row.attempts, gaveUp: true }
              yield* tell([{ _tag: "GaveUpAfterFailedStatusChecks", run: before, error: redactedSentence(checked.failure) }])
            }
            return
          }
          row.run = checked.success
          row.failingSince = null
          const { events, attempts } = afterStatus({ before, run: checked.success, attempts: row.attempts }, { now, ...retries })
          row.attempts = attempts
          yield* tell(events)
        })

        const refresh = Effect.fn("Engine.refresh")(function*(row: WatchedRun) {
          yield* adoptRegistryChanges(row)
          const before = row.run
          if (before === null || !isOpen(row) || (yield* Clock.currentTimeMillis) < row.attempts.retryAt) return
          yield* statusCall(row, before)
        })

        const statusAfterRemoval = Effect.fn("Engine.statusAfterRemoval")(function*(id: string) {
          const row = rows.get(id)
          const held = row?.run ?? null
          if (row === undefined || held === null || settled(held)) return
          yield* statusCall(row, held)
          if (row.failingSince !== null) removalNotRecorded.add(id)
        })

        const recordAfterRemoval = Effect.fn("Engine.recordAfterRemoval")(function*(id: string) {
          const row = rows.get(id)
          const held = row?.run ?? null
          if (row === undefined || held === null || settled(held)) return
          row.run = (yield* Effect.orElseSucceed(usableRecord(id), () => held)) ?? held
        })

        const storeEvents = Effect.fn("Engine.storeEvents")(function*(cleaned: CleanedRun) {
          if (cleaned.outcome !== "deleted" && cleaned.outcome !== "failed") return
          const removed = cleaned.outcome === "deleted"
          const run = yield* Effect.orElseSucceed(usableRecord(cleaned.id), () => null)
          if (run !== null) return yield* tell([{ _tag: removed ? "StoreRemoved" : "StoreRemovalFailed", run, cleaned }])
          yield* Console.error(`Run ${cleaned.id}: cleanup ${removed ? "removed the store" : "could not remove the store"}, and the record cannot be read now.`)
        })

        const automaticCleanup = Effect.gen(function*() {
          const decision = yield* remembered.pipe(files, Effect.provideService(WorkspaceHome, absoluteHome))
          if (!Option.exists(decision, (known) => known.decision === "accepted")) return NO_STORE_REMOVED
          const pass = yield* retention.cleanup({ dryRun: false, attempted: attemptedByThisWatch, stopRequested })
          yield* Effect.forEach(pass.selected, storeEvents, { concurrency: 1, discard: true })
          cycle.passFailureReported = false
          return pass.selected.flatMap((cleaned) => cleaned.outcome === "deleted" && cleaned.report_lost ? [cleaned.id] : [])
        })

        const removedByThePass = Effect.catch(defectAsFailure(automaticCleanup), (failure) =>
          Effect.suspend(() => {
            const told = cycle.passFailureReported
            cycle.passFailureReported = true
            const line = told ? Effect.void : Console.error(`The cleanup pass of this watch failed (${redactedSentence(failure)}). The watch goes on.`)
            return Effect.as(line, NO_STORE_REMOVED)
          }))

        if (selection._tag === "Ids") {
          for (const id of selection.ids) {
            if (!isRunId(id)) return yield* failed(RUN_ID_REFUSED)
            const run = yield* usableRecord(id, "this workspace has no such run")
            watchUnlessWatched({ id, run, startedBeforeTheWatch: run?.state === "running" })
          }
        }
        while (true) {
          if (selection._tag !== "Ids") yield* pickUpNewRuns
          cycle.first = false
          for (const row of rows.values()) {
            if (yield* stopRequested) break
            yield* refresh(row)
          }
          if (!(yield* stopRequested)) yield* Effect.forEach(yield* removedByThePass, statusAfterRemoval, { concurrency: 1, discard: true })
          for (const row of rows.values()) yield* adoptRegistryChanges(row)
          const left = [...rows.values()].filter(isOpen)
          if (options.once || (yield* stopRequested) || left.length === 0) break
          const now = yield* Clock.currentTimeMillis
          if (now - cycle.progressLineAt >= PROGRESS_LINE_EVERY_MS) {
            cycle.progressLineAt = now
            const failing = left.filter((row) => row.failingSince !== null).length
            yield* Console.error(
              `Runs watched: ${rows.size}. Not settled: ${left.length}.${failing ? ` Failing status checks: ${failing}.` : ""} A cycle starts every ${Math.round(intervalMs / 1000)} seconds.`
            )
          }
          yield* pauseThatAStopRequestEnds
        }
        yield* Effect.forEach(removalNotRecorded, recordAfterRemoval, { concurrency: 1, discard: true })
        return [...rows.values()].map(rowOf)
      })

      return Engine.of({ list: registry.list, status: reconciler.status, collect: reconciler.collect, publish, wait, watch, cancel, recover, launch })
    })
  )

  static readonly layer = Layer.provide(Engine.layerOverReconciler, Layer.merge(RunReconciler.layer, Retention.layer))
}
