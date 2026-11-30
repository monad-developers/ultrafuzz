import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import { Clock, Console, Context, DateTime, Deferred, Effect, Fiber, FileSystem, Layer, Option, Result, Schema } from "effect"
import { redactText } from "./artifacts"
import { Workspace } from "./config"
import {
  configuredExecutor,
  type ExecutorFailure,
  executorRecord,
  ExecutorRegistry,
  LaunchNotStarted,
  RUN_STORE_MOUNT,
  type UnknownExecutor
} from "./executor"
import { failInSystemWords, ifPresent, isNonemptyFile } from "./files"
import { WorkspaceHome } from "./home"
import { ProfileCatalog, type ProfileError } from "./profiles"
import {
  type CollectFailure,
  defectAsFailure,
  endedWithNothingOnExecutor,
  redactedSentence,
  type RegistryFailure,
  RunReconciler,
  settled,
  type StatusFailure
} from "./reconciler"
import type { StopSignal } from "./runtime"
import { isRunId, RunRegistry } from "./store"
import { EXECUTORS, type ExecutorName, HARNESSES, type InputRecord, type LaunchOptions, type RunRecord, VERSION, type WorkerJob } from "./types"

export const WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW = 5

const MILLIS_PER_MINUTE = 60_000
const BUSY_LINE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const PROGRESS_LINE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const LONG_STATUS_CALL_NOTICE_EVERY_MS = 10 * MILLIS_PER_MINUTE
const LISTED_EXCLUDED_PATHS = 50
const NAMED_EXCLUDED_PATHS = 5
const SECONDS_KEPT_FOR_CONTINUATION_AND_EXPORT = 1800

export const HostEnvironment = Context.Reference<Readonly<Record<string, string | undefined>>>("ultrafuzz/HostEnvironment", {
  defaultValue: () => process.env
})

export class SourceStagingFailed extends Schema.TaggedError<SourceStagingFailed>()("SourceStagingFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export interface InputToStage {
  readonly name: string
  readonly path: string
  readonly source_run?: string
}

export class SourceStaging extends Context.Service<SourceStaging, {
  readonly snapshot: (request: {
    readonly repository: string
    readonly scope: string | undefined
    readonly destination: string
    readonly revision: string | undefined
  }) => Effect.Effect<{ readonly archive: string; readonly commit: string; readonly excluded: ReadonlyArray<string> }, SourceStagingFailed>
  readonly dependency: (request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
  }) => Effect.Effect<{ readonly checkout: string }, SourceStagingFailed>
  readonly stageInputs: (inputs: ReadonlyArray<InputToStage>, destination: string) => Effect.Effect<Array<InputRecord>, SourceStagingFailed>
}>()("ultrafuzz/SourceStaging") {}

export class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", { message: Schema.String }) {}

export class LaunchStepFailed extends Schema.TaggedError<LaunchStepFailed>()("LaunchStepFailed", { message: Schema.String }) {}

export class LaunchFailed extends Schema.TaggedError<LaunchFailed>()("LaunchFailed", {
  id: Schema.String,
  detail: Schema.String,
  platformMayHaveAcceptedRun: Schema.Boolean
}) {
  override get message() {
    return `Run ${this.id}: ${this.detail}${this.platformMayHaveAcceptedRun ? " Use status to reconcile a possibly accepted launch." : ""}`
  }
}

export class CancelFoundNoRuntime extends Schema.TaggedError<CancelFoundNoRuntime>()("CancelFoundNoRuntime", {
  id: Schema.String,
  executor: Schema.String
}) {
  override get message() {
    return `Run ${this.id}: the ${this.executor} executor does not know this run, so nothing was stopped. Check the credentials and the environment of this command.`
  }
}

export class RunIdRefused extends Schema.TaggedError<RunIdRefused>()("RunIdRefused", {}) {
  override get message() {
    return "Invalid run id"
  }
}

export class RecoveryRefused extends Schema.TaggedError<RecoveryRefused>()("RecoveryRefused", { message: Schema.String }) {}

export class WaitGaveUp extends Schema.TaggedError<WaitGaveUp>()("WaitGaveUp", { message: Schema.String }) {}

export const statusFailureSentence = (id: string, failure: { readonly _tag: string; readonly message: string }): string =>
  `Run ${id}: ${failure._tag === "RunBusy" ? "another command is working on this run" : `the status check failed (${redactedSentence(failure)})`}.`

export type WatchEvent =
  | { readonly _tag: "Started" | "Ended" | "Collected" | "Published"; readonly run: RunRecord }
  | { readonly _tag: "CollectionFailed" | "PublicationFailed"; readonly run: RunRecord; readonly attempt: number; readonly attempts: number }
  | { readonly _tag: "GaveUpAfterFailedAttempts"; readonly run: RunRecord; readonly attempt: number; readonly attempts: number }
  | { readonly _tag: "GaveUpAfterFailedStatusChecks"; readonly run: RunRecord; readonly error: string }

export type WatchRow =
  | { readonly _tag: "Watched"; readonly id: string; readonly run: RunRecord; readonly gaveUp: boolean }
  | { readonly _tag: "Unusable"; readonly id: string }

export type WatchSelection =
  | { readonly _tag: "Ids"; readonly ids: ReadonlyArray<string> }
  | { readonly _tag: "Label"; readonly label: string }
  | { readonly _tag: "Unsettled" }

export interface WatchOptions {
  readonly selection?: WatchSelection | undefined
  readonly intervalMs?: number | undefined
  readonly once?: boolean | undefined
  readonly maxFailedAttemptsInARow?: number | undefined
  readonly firstRetryDelayMs?: number | undefined
  readonly statusFailurePatienceMs?: number | undefined
  readonly stopAfterCurrentRun?: Deferred.Deferred<StopSignal> | undefined
  readonly onEvent?: ((event: WatchEvent) => Effect.Effect<void>) | undefined
}

export interface WaitPatience {
  readonly pollIntervalMs?: number | undefined
  readonly failurePatienceMs?: number | undefined
  readonly busyLockPatienceMs?: number | undefined
}

interface FailedPolls {
  readonly firstFailedPollAt: number | null
  readonly firstNonLockFailureAt: number | null
  readonly rowOfFailuresReported: boolean
  readonly busyLineAt: number
}

const NO_FAILED_POLL: FailedPolls = { firstFailedPollAt: null, firstNonLockFailureAt: null, rowOfFailuresReported: false, busyLineAt: 0 }

type AfterFailedPoll = "give-up" | "report-busy-lock" | "report-row-of-failures" | "stay-silent"

export const afterFailedPoll = (seen: {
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

export const afterStatus = (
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

const oldestFirst = (a: RunRecord, b: RunRecord): number => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)

const isLabel = (label: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(label ?? "") && label !== "." && label !== ".."

const namesAnEnvironmentVariable = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)

const runIdAt = (now: DateTime.Utc, random: Uint8Array): string => {
  const stamp = DateTime.formatIso(now).replace(/[-:]/g, "")
  return `${stamp.slice(0, 8)}-${stamp.slice(9, 15)}-${Buffer.from(random).toString("hex")}`
}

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

type ListFailure = Extract<RegistryFailure, { readonly _tag: "RunRecordDamaged" | "RunRegistryDamaged" | "FileSystemFailure" }>

export type LaunchFailure = LaunchRefused | LaunchFailed | ProfileError | RegistryFailure

export type CancelFailure = RegistryFailure | ExecutorFailure | UnknownExecutor | CancelFoundNoRuntime

export type RecoverFailure = RunIdRefused | RecoveryRefused | RegistryFailure | ExecutorFailure | UnknownExecutor

export type WaitFailure = RegistryFailure | WaitGaveUp

export type WatchFailure = RunIdRefused | RegistryFailure

interface WatchedRun {
  readonly id: string
  run: RunRecord | null
  failingSince: number | null
  attempts: Attempts
}

const NO_ATTEMPT: Attempts = { started: false, failedInARow: 0, retryAt: 0, gaveUp: false }

const isOpen = (row: WatchedRun): boolean => row.run !== null && !row.attempts.gaveUp && !settled(row.run)

const rowOf = (row: WatchedRun): WatchRow =>
  row.run === null ? { _tag: "Unusable", id: row.id } : { _tag: "Watched", id: row.id, run: row.run, gaveUp: row.attempts.gaveUp }

export class Engine extends Context.Service<Engine, {
  readonly list: Effect.Effect<Array<RunRecord>, ListFailure>
  readonly status: (id: string) => Effect.Effect<RunRecord, StatusFailure>
  readonly collect: (request: { readonly id: string; readonly downloadAgain: boolean }) => Effect.Effect<RunRecord, CollectFailure>
  readonly wait: (id: string, patience?: WaitPatience) => Effect.Effect<RunRecord, WaitFailure>
  readonly watch: (options?: WatchOptions) => Effect.Effect<Array<WatchRow>, WatchFailure>
  readonly cancel: (id: string) => Effect.Effect<RunRecord, CancelFailure>
  readonly recover: (request?: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined }) => Effect.Effect<Array<RunRecord>, RecoverFailure>
  readonly launch: (options: LaunchOptions) => Effect.Effect<RunRecord, LaunchFailure>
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
      const sources = yield* SourceStaging
      const runsDirectory = join(absoluteHome, "runs")
      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

      const usableExecutor = (name: ExecutorName) => {
        if (!EXECUTORS.includes(name)) return Result.fail(`--executor must be one of ${EXECUTORS.join(", ")}.`)
        const configured = configuredExecutor(config, name)
        return configured ? Result.succeed(configured) : Result.fail(`Executor ${name} is not configured. Add a [${name}] table to ultrafuzz.toml.`)
      }

      const cancel = Effect.fn("Engine.cancel")(function*(id: string) {
        const record = yield* registry.read(id)
        if (record.state === "finished") return record
        const executor = yield* executors.get(record.executor.name)
        const answer = yield* executor.cancel(record)
        if (answer === "runtime-unknown" && record.state === "running") return yield* new CancelFoundNoRuntime({ id, executor: record.executor.name })
        return yield* registry.update(id, (current) => current.state === "finished" ? current : { ...current, end: "cancelled" })
      })

      const keepLocalRecordOrWrite = Effect.fn("Engine.keepLocalRecordOrWrite")(function*(recovered: RunRecord) {
        yield* registry.operationOnNewRun(recovered.id)
        const existing = yield* Effect.catchTag(Effect.asSome(registry.read(recovered.id)), "RunNotFound", () => Effect.succeedNone)
        if (Option.isSome(existing)) return existing.value
        yield* registry.write(recovered)
        return recovered
      }, Effect.scoped)

      const recover = Effect.fn("Engine.recover")(function*(request: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined } = {}) {
        if (request.id && !isRunId(request.id)) return yield* new RunIdRefused()
        const usable = usableExecutor(request.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* new RecoveryRefused({ message: usable.failure })
        const executor = yield* executors.get(usable.success.name)
        const found = yield* executor.recoverRecords({ config, id: request.id })
        return yield* Effect.forEach(
          found,
          (record) => keepLocalRecordOrWrite({ ...record, collection: { state: "pending", path: null, report: null } }),
          { concurrency: 1 }
        )
      })

      const recordExcludedSourcePaths = Effect.fn("Engine.recordExcludedSourcePaths")(function*(draft: RunRecord, excluded: ReadonlyArray<string>) {
        if (excluded.length === 0) return
        draft.omitted.push(...excludedSourcePathEntries(excluded))
        yield* Console.error(excludedSourcePathsLine(draft.id, excluded))
      })

      const reportOfPropertiesRun = Effect.fn("Engine.reportOfPropertiesRun")(function*(id: string) {
        const previous = yield* reconciler.status(id)
        if (previous.state !== "finished") return yield* new LaunchStepFailed({ message: "Properties run is still active" })
        const report = previous.collection.report
        if (!report || !(yield* files(isNonemptyFile(report)))) {
          return yield* new LaunchStepFailed({ message: "Properties run has no collected report.md; collect it first." })
        }
        return { name: "properties", path: report, source_run: previous.id }
      })

      const inputsToStage = Effect.fn("Engine.inputsToStage")(function*(options: LaunchOptions, runDirectory: string) {
        const inputs: Array<InputToStage> = []
        if (options.properties) {
          inputs.push(isRunId(options.properties) ? yield* reportOfPropertiesRun(options.properties) : { name: "properties", path: resolve(options.properties) })
        }
        for (const input of options.inputs ?? []) {
          if (!!input.path === !!input.repository) return yield* new LaunchStepFailed({ message: `Input ${input.name} needs exactly one path or repository` })
          if (input.path) inputs.push({ name: input.name, path: resolve(input.path) })
          else if (input.repository) {
            const dependency = yield* sources.dependency({
              repository: input.repository,
              revision: input.revision,
              destination: join(runDirectory, `dependency-${inputs.length}`)
            })
            inputs.push({ name: input.name, path: dependency.checkout })
          }
        }
        const properties = inputs.find((input) => input.name === "properties")
        if (properties && ((yield* fs.stat(properties.path)).type !== "File" || !(yield* fs.readFileString(properties.path)).trim())) {
          return yield* new LaunchStepFailed({ message: "Properties must be a nonempty report file." })
        }
        return inputs
      })

      const launch = Effect.fn("Engine.launch")(function*(options: LaunchOptions) {
        const refused = (message: string) => new LaunchRefused({ message })
        const repository = config.repositories[options.repository]
        if (!repository) return yield* refused(`Unknown repository ${options.repository}; add it to ultrafuzz.toml.`)
        if (!isLabel(options.label)) return yield* refused("--label is required; use letters, digits, dots, underscores or hyphens.")
        const harness = options.harness ?? config.defaults.harness
        if (!HARNESSES.includes(harness)) return yield* refused("Unsupported harness")
        const profile = yield* catalog.load(options.audit_profile ?? config.defaults.audit_profile, harness)
        if (profile.requires_properties && !options.properties && !options.inputs?.some((input) => input.name === "properties")) {
          return yield* refused(`${profile.name} requires --properties <file | run-id>.`)
        }
        const usable = usableExecutor(options.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* refused(usable.failure)
        const executor = usable.success
        if (options.publish !== undefined && typeof options.publish !== "boolean") return yield* refused("publish must be true or false.")
        if (options.publish && !repository.results_repository) {
          return yield* refused(
            `--publish needs a results repository. Set results_repository under [repositories.${options.repository}] in ultrafuzz.toml, or launch without --publish to keep the report on this machine.`
          )
        }
        const requestedTimeoutSeconds = options.timeout_seconds ?? executor.settings.timeout_seconds
        if (!Number.isInteger(requestedTimeoutSeconds) || requestedTimeoutSeconds < 3600 || requestedTimeoutSeconds > 24 * 3600) {
          return yield* refused("Timeout must be between 3600 and 86400 seconds, including continuation and export time.")
        }
        const keyName = options.key_env ?? config.openrouter.key_env
        if (!namesAnEnvironmentVariable(keyName)) return yield* refused("Invalid key environment variable name")
        const apiKey = (yield* HostEnvironment)[keyName]
        if (!apiKey) return yield* refused(`Set ${keyName} to an OpenRouter API key.`)
        const model = options.model ?? config.defaults.model
        if (!model.trim()) return yield* refused("A model is required")

        const createdAt = yield* DateTime.now
        const id = runIdAt(createdAt, randomBytes(4))
        const draft: RunRecord = {
          schema: "ultrafuzz.run.v2",
          id,
          label: options.label,
          ultrafuzz_version: VERSION,
          source: { repository: repository.url, commit: "", scope: repository.scope },
          profile: { name: profile.name, sha256: "" },
          harness: { name: harness, model, effort: options.effort ?? config.defaults.effort },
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
          usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
          executor: executorRecord({ executor, id, requestedTimeoutSeconds }),
          collection: { state: "pending", path: null, report: null },
          publication: {
            state: options.publish ? "pending" : "disabled",
            repository: repository.results_repository ?? null,
            branch: `ultrafuzz/${id}`,
            path: `attempts/${options.label}/runs/${id}`,
            pr_url: null
          }
        }
        yield* registry.write(draft)
        const grantedTimeoutSeconds = draft.executor.timeout_seconds
        const runDirectory = join(runsDirectory, id)
        const stagingDirectory = join(runDirectory, "staging")
        const handOver = { reachedExecutor: false }

        const stageAndSubmit = Effect.gen(function*() {
          yield* fs.makeDirectory(stagingDirectory, { recursive: true })
          const platform = yield* executors.get(executor.name)
          yield* platform.prepare(draft)
          const source = yield* sources.snapshot({
            repository: repository.url,
            scope: repository.scope,
            destination: join(runDirectory, "source"),
            revision: options.revision ?? repository.revision
          })
          draft.source.commit = source.commit
          yield* recordExcludedSourcePaths(draft, source.excluded)
          yield* fs.copyFile(source.archive, join(stagingDirectory, "source.tar.gz"))
          draft.profile.sha256 = yield* catalog.stage(profile, join(stagingDirectory, "profile"))
          draft.inputs = yield* sources.stageInputs(yield* inputsToStage(options, runDirectory), join(stagingDirectory, "reference"))
          const job: WorkerJob = {
            record: draft,
            deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: grantedTimeoutSeconds })),
            workspace: `${RUN_STORE_MOUNT}/workspace`,
            output_dir: `${RUN_STORE_MOUNT}/outputs`,
            profile_dir: `${RUN_STORE_MOUNT}/profile`,
            reference_dir: `${RUN_STORE_MOUNT}/reference`,
            prompt_path: `${RUN_STORE_MOUNT}/prompt.txt`
          }
          const prompt = yield* catalog.renderPrompt(profile, {
            repository: repository.url,
            commit: source.commit,
            scope: repository.scope,
            workspace: job.workspace,
            output_dir: `${job.output_dir}/raw`,
            reference_dir: job.reference_dir,
            skill_dir: `${job.profile_dir}/skills`,
            timeout_seconds: grantedTimeoutSeconds - SECONDS_KEPT_FOR_CONTINUATION_AND_EXPORT,
            inputs: draft.inputs
          })
          yield* fs.writeFileString(join(stagingDirectory, "prompt.txt"), prompt)
          yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify(job))
          const handedOverAt = yield* nowIso
          const launching = yield* registry.update(id, (current) =>
            current.end === "cancelled"
              ? endedWithNothingOnExecutor(draft, { end: "cancelled", at: handedOverAt })
              : { ...draft, state: "launching", started_at: handedOverAt })
          if (launching.state === "finished") return launching
          handOver.reachedExecutor = true
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              const runtimeId = yield* restore(platform.launch({ record: launching, stagingDirectory, apiKey }))
              const acceptedAt = yield* nowIso
              const running = yield* registry.update(id, ({ error: _lost, unrecorded: _unrecorded, unknown_since: _unknown, ...current }) => ({
                ...current,
                state: "running",
                status: "pending",
                end: current.end === "cancelled" ? "cancelled" : null,
                exit_code: null,
                started_at: acceptedAt,
                finished_at: null,
                collection: { state: "pending", path: null, report: null },
                executor: { ...current.executor, runtime_id: runtimeId }
              }))
              if (running.end === "cancelled") yield* platform.cancel(running)
              return running
            })
          )
        }).pipe(failInSystemWords)

        const recordFailedLaunch = Effect.fn("Engine.recordFailedLaunch")(function*(failure: unknown) {
          const detail = redactText(redactedSentence(failure), [apiKey]).text
          const platformMayHaveAcceptedRun = handOver.reachedExecutor && !(failure instanceof LaunchNotStarted)
          const at = yield* nowIso
          yield* registry.update(id, (current) => ({
            ...(platformMayHaveAcceptedRun ? current : endedWithNothingOnExecutor(current, { end: current.end === "cancelled" ? "cancelled" : "error", at })),
            error: detail
          }))
          return yield* new LaunchFailed({ id, detail, platformMayHaveAcceptedRun })
        })

        return yield* stageAndSubmit.pipe(Effect.catch(recordFailedLaunch), Effect.catchDefect(recordFailedLaunch))
      })

      const wait = Effect.fn("Engine.wait")(function*(id: string, patience: WaitPatience = {}) {
        const pollIntervalMs = patience.pollIntervalMs ?? 5000
        const limits = {
          failurePatienceMs: patience.failurePatienceMs ?? 10 * MILLIS_PER_MINUTE,
          busyLockPatienceMs: patience.busyLockPatienceMs ?? 120 * MILLIS_PER_MINUTE
        }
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
            if (verdict === "give-up") return yield* new WaitGaveUp({ message: sentence })
            const minutes = Math.round((lockBusy ? limits.busyLockPatienceMs : limits.failurePatienceMs) / MILLIS_PER_MINUTE)
            if (verdict !== "stay-silent") yield* Console.error(`${sentence} Still waiting; this command tries again for up to ${minutes} minutes.`)
          }
          yield* Effect.sleep(pollIntervalMs)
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

      const watch = Effect.fn("Engine.watch")(function*(options: WatchOptions = {}) {
        const selection = options.selection ?? { _tag: "Unsettled" }
        const intervalMs = options.intervalMs ?? 60_000
        const statusFailurePatienceMs = options.statusFailurePatienceMs ?? 120 * MILLIS_PER_MINUTE
        const retries = {
          firstRetryDelayMs: options.firstRetryDelayMs ?? 2 * MILLIS_PER_MINUTE,
          maxFailedAttemptsInARow: options.maxFailedAttemptsInARow ?? WATCH_MAX_FAILED_ATTEMPTS_IN_A_ROW
        }
        const stop = options.stopAfterCurrentRun
        const stopRequested = stop === undefined ? Effect.succeed(false) : Deferred.isDone(stop)
        const pauseThatAStopRequestEnds = stop === undefined ? Effect.sleep(intervalMs) : Effect.raceFirst(Effect.sleep(intervalMs), Deferred.await(stop))
        const tell = (events: ReadonlyArray<WatchEvent>) =>
          options.onEvent === undefined ? Effect.void : Effect.forEach(events, options.onEvent, { concurrency: 1, discard: true })
        const rows = new Map<string, WatchedRun>()
        const reportedAsDamaged = new Set<string>()
        const cycle = { first: true, listFailureReported: false, progressLineAt: 0 }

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
          const names = Option.getOrElse(yield* ifPresent(fs.readDirectory(runsDirectory)), () => [])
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

        const refresh = Effect.fn("Engine.refresh")(function*(row: WatchedRun) {
          yield* adoptRegistryChanges(row)
          const before = row.run
          if (before === null || !isOpen(row) || (yield* Clock.currentTimeMillis) < row.attempts.retryAt) return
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

        if (selection._tag === "Ids") {
          for (const id of selection.ids) {
            if (!isRunId(id)) return yield* new RunIdRefused()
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
        return [...rows.values()].map(rowOf)
      })

      return Engine.of({ list: registry.list, status: reconciler.status, collect: reconciler.collect, wait, watch, cancel, recover, launch })
    })
  )

  static readonly layer = Layer.provide(Engine.layerOverReconciler, RunReconciler.layer)
}
