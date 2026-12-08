import { join } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Result, Schema } from "effect"
import { packageOutputs } from "./artifacts"
import { tokenValuesOnHost } from "./codex-login"
import { type Config, variableNamedBy, Workspace } from "./config"
import { type ExecutorFailure, ExecutorRegistry, type Observation, type OmittedOutput, type ExecutorRefused } from "./executor"
import { failInSystemWords, type FileSystemFailure, isFile, isNonemptyFile } from "./files"
import { WorkspaceHome } from "./home"
import type { LockFailed } from "./lock"
import { type PublicationFailed, Publisher, type ResultsMerged } from "./publish"
import { environmentSecrets, redactedSentence } from "./redaction"
import { CREDENTIAL_SOURCES } from "./routes"
import { type RunBusy, type RunNotFound, RunRegistry, type RunRegistryFailure } from "./store"
import { defectAsFailure, type Thrown } from "./thrown"
import { type Collection, isRunBuild, type RunRecord } from "./types"

const LOST_AFTER_UNKNOWN_MS = 30 * 60_000

export const MILLIS_PER_MINUTE = 60_000

const PREPARED_LIMIT_MS = 120 * MILLIS_PER_MINUTE

const LAUNCH_ENDED_EARLY = "The launch command ended before the run reached the executor."

const WORKER_TRANSCRIPT = /^raw\/transcript\.jsonl(\.gz)?$/

export const NOTHING_COLLECTED: Collection = { state: "pending", path: null, report: null }

const NOTHING_TO_COLLECT: Collection = { state: "collected", path: null, report: null }

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

const storeRemovedAt = (record: RunRecord): string | undefined =>
  record.cleanup?.state === "deleted" ? record.cleanup.deleted_at ?? record.cleanup.attempted_at : undefined

const publicationIsClosed = (record: RunRecord): boolean => record.publication.state === "disabled" || record.publication.state === "published"

export const settled = (record: RunRecord): boolean => {
  if (record.state !== "finished") return false
  return record.collection.state === "collected" ? publicationIsClosed(record) : storeRemovedAt(record) !== undefined
}

const credentialVariablesOf = (config: Config): ReadonlyArray<string> =>
  CREDENTIAL_SOURCES.flatMap((source) => {
    const variable = variableNamedBy(config, source)
    return variable === undefined ? [] : [variable]
  })

const interruptionPoint = Effect.interruptible(Effect.void)

class ReconcilerFailure extends Schema.TaggedError<ReconcilerFailure>()("ReconcilerFailure", { message: Schema.String }) {}

export type RegistryFailure = RunRegistryFailure | RunNotFound | FileSystemFailure | RunBusy | LockFailed

export type StatusFailure = RegistryFailure | ExecutorFailure | ExecutorRefused | ReconcilerFailure

export const endedWithNothingOnExecutor = (
  { unrecorded: _unrecorded, unknown_since: _unknown, ...record }: RunRecord,
  ending: { readonly end: "cancelled" | "error"; readonly at: string }
): RunRecord => ({
  ...record,
  state: "finished",
  status: "failed",
  end: ending.end,
  finished_at: ending.at,
  collection: { ...NOTHING_TO_COLLECT },
  publication: { ...record.publication, state: "disabled" }
})

export const neverReachedExecutor = (record: RunRecord): boolean => record.collection.state === "collected" && !record.collection.path

const withPublicationOn = (repository: string) => (current: RunRecord): RunRecord => ({
  ...current,
  publication: { ...current.publication, state: current.publication.state === "disabled" ? "pending" : current.publication.state, repository }
})

const isFinalWithCompletionRecord = (record: RunRecord): boolean => record.state === "finished" && !record.unrecorded

const isFinalWithoutStore = (record: RunRecord): boolean => record.state === "finished" && storeRemovedAt(record) !== undefined

const transcriptWasOmitted = (omitted: ReadonlyArray<OmittedOutput>): boolean => omitted.some((item) => WORKER_TRANSCRIPT.test(item.path))

const withoutWorkerPromptCount = ({ prompt_redactions: _ofTheWorker, ...record }: RunRecord): RunRecord => record

type BuildInRecord = RunRecord["ultrafuzz_build"]

const buildWithWorkerOf = (host: BuildInRecord, reported: BuildInRecord): BuildInRecord => {
  if (!isRunBuild(host)) return host
  const { worker: _reportedBefore, ...launch } = host
  return isRunBuild(reported) && reported.worker !== undefined ? { ...launch, worker: reported.worker } : launch
}

const mergeCompletionRecord = (merge: { readonly host: RunRecord; readonly worker: RunRecord; readonly runtimeId: string | undefined }): RunRecord => {
  const { host, worker } = merge
  const { unrecorded: _unrecorded, unknown_since: _unknown, cleanup: _cleanup, ...complete } = worker
  return {
    ...complete,
    label: host.label,
    source: host.source,
    profile: host.profile,
    harness: { ...host.harness, version: worker.harness.version },
    executor: { ...host.executor, runtime_id: merge.runtimeId ?? host.executor.runtime_id },
    publication: host.publication,
    state: "finished",
    ...(host.ultrafuzz_build === undefined ? {} : { ultrafuzz_build: buildWithWorkerOf(host.ultrafuzz_build, worker.ultrafuzz_build) }),
    ...(host.cleanup === undefined ? {} : { cleanup: host.cleanup })
  }
}

const reviveWronglyEndedRun = ({ error: _error, unrecorded: _unrecorded, ...alive }: RunRecord): RunRecord => ({
  ...alive,
  status: "pending",
  end: alive.end === "cancelled" ? "cancelled" : null,
  exit_code: null,
  finished_at: null,
  collection: { ...NOTHING_COLLECTED }
})

const endedWithoutCompletionRecord = (record: RunRecord, ending: { readonly code: number | undefined; readonly at: string }): RunRecord => {
  const ended: RunRecord = {
    ...record,
    state: "finished",
    status: "failed",
    end: record.end === "cancelled" ? "cancelled" : ending.code === undefined ? "lost" : "error",
    exit_code: ending.code ?? null,
    finished_at: ending.at
  }
  ended.error ??= "Worker exited without a completion record; retained outputs will be collected."
  ended.unrecorded = true
  return ended
}

const millisSince = (iso: string, now: DateTime.Utc): number => DateTime.toEpochMillis(now) - Date.parse(iso)

const withinUnknownGracePeriod = (unknownSince: string, now: DateTime.Utc): boolean => millisSince(unknownSince, now) < LOST_AFTER_UNKNOWN_MS

const handedOverLongerAgoThan = (asked: { readonly limitMs: number; readonly record: RunRecord; readonly now: DateTime.Utc }): boolean =>
  millisSince(asked.record.started_at ?? asked.record.created_at, asked.now) > asked.limitMs

const minutesLeftBeforeLost = (unknownSince: string, now: DateTime.Utc): number =>
  Math.max(1, Math.ceil((LOST_AFTER_UNKNOWN_MS - millisSince(unknownSince, now)) / MILLIS_PER_MINUTE))

const withCollectionReset = (record: RunRecord): RunRecord =>
  record.state === "finished" ? { ...record, collection: { ...NOTHING_COLLECTED } } : record

interface Reconciled {
  readonly record: RunRecord
  readonly notices: ReadonlyArray<string>
  readonly unknownWarning: "written" | "forgotten" | "unchanged"
}

const reconcileUnknown = (state: { readonly record: RunRecord; readonly now: DateTime.Utc; readonly warnedBefore: boolean }): Reconciled => {
  const { now } = state
  const nowIso = DateTime.formatIso(now)
  const { id } = state.record
  const executor = state.record.executor.name
  if (state.record.state === "running") {
    const unknownSince = state.record.unknown_since ?? nowIso
    const record: RunRecord = { ...state.record, unknown_since: unknownSince }
    if (withinUnknownGracePeriod(unknownSince, now)) {
      if (state.record.unknown_since && state.warnedBefore) return { record, notices: [], unknownWarning: "unchanged" }
      const left = minutesLeftBeforeLost(unknownSince, now)
      const warning =
        `Run ${id}: the ${executor} executor does not know this run. Check the credentials and the environment of this command. The run is recorded as lost if the answer stays the same for ${LOST_AFTER_UNKNOWN_MS / MILLIS_PER_MINUTE} minutes. The first such answer was at ${unknownSince}; ${left} ${left === 1 ? "minute is" : "minutes are"} left.`
      return { record, notices: [warning], unknownWarning: "written" }
    }
    return reconcileLost(record, nowIso)
  }
  if (handedOverLongerAgoThan({ limitMs: LOST_AFTER_UNKNOWN_MS, record: state.record, now })) return reconcileLost(state.record, nowIso)
  return { record: state.record, notices: [], unknownWarning: "unchanged" }
}

const reconcileLost = (record: RunRecord, nowIso: string): Reconciled => ({
  record: endedWithoutCompletionRecord(record, { code: undefined, at: nowIso }),
  notices: [
    `Run ${record.id}: the ${record.executor.name} executor has not known this run since ${record.unknown_since ?? record.started_at ?? record.created_at}. The run is recorded as ${record.end === "cancelled" ? "cancelled" : "lost"}.`
  ],
  unknownWarning: "forgotten"
})

const reconcileKnown = (state: {
  readonly record: RunRecord
  readonly observation: Exclude<Observation, { readonly _tag: "Unknown" }>
  readonly now: DateTime.Utc
}): Reconciled => {
  const { observation } = state
  const { unknown_since: _unknown, ...known } = state.record
  const ended = known.state === "finished"
  const { id } = known
  const executor = known.executor.name
  switch (observation._tag) {
    case "Completed":
      return {
        record: mergeCompletionRecord({ host: known, worker: observation.record, runtimeId: observation.runtimeId }),
        notices: ended ? [`Run ${id}: the completion record is there now. The run is collected again.`] : [],
        unknownWarning: "forgotten"
      }
    case "Alive": {
      const alive = ended ? reviveWronglyEndedRun(known) : known
      return {
        record: { ...alive, state: "running", executor: { ...alive.executor, runtime_id: observation.runtimeId ?? alive.executor.runtime_id } },
        notices: ended ? [`Run ${id}: the ${executor} executor knows this run again, and it runs. The record of its end (${known.end}) is dropped.`] : [],
        unknownWarning: "forgotten"
      }
    }
    case "Exited":
      return {
        record: endedWithoutCompletionRecord(known, { code: observation.code, at: DateTime.formatIso(state.now) }),
        notices: [],
        unknownWarning: "forgotten"
      }
    default:
      return observation satisfies never
  }
}

const reconcile = (state: {
  readonly record: RunRecord
  readonly observation: Observation
  readonly now: DateTime.Utc
  readonly warnedBefore: boolean
}): Reconciled => {
  const { observation } = state
  const reconciled = observation._tag === "Unknown" ? reconcileUnknown(state) : reconcileKnown({ record: state.record, observation, now: state.now })
  return { ...reconciled, record: { ...withCollectionReset(reconciled.record), last_observed_at: DateTime.formatIso(state.now) } }
}

export class RunReconciler extends Context.Service<RunReconciler, {
  readonly status: (id: string) => Effect.Effect<RunRecord, StatusFailure>
  readonly collect: (request: { readonly id: string; readonly downloadAgain: boolean }) => Effect.Effect<RunRecord, StatusFailure>
  readonly publish: (request: {
    readonly id: string
    readonly configuredResults: (source: string) => string | undefined
  }) => Effect.Effect<RunRecord, StatusFailure>
}>()("ultrafuzz/RunReconciler") {
  static readonly layer = Layer.effect(
    RunReconciler,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const home = yield* WorkspaceHome
      const registry = yield* RunRegistry
      const executors = yield* ExecutorRegistry
      const publisher = yield* Publisher
      const config = yield* (yield* Workspace).loadConfig
      const credentialVariables = credentialVariablesOf(config)
      const loginFile = config.openai?.auth_file
      const runsWarnedAsUnknown = new Set<string>()

      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const downloadIntoFreshDirectory = Effect.fn("RunReconciler.downloadIntoFreshDirectory")(function*(record: RunRecord, destination: string) {
        yield* fs.remove(destination, { recursive: true, force: true })
        const executor = yield* executors.get(record.executor.name)
        const omitted = yield* executor.downloadOutputs({ record, destination })
        yield* fs.makeDirectory(destination, { recursive: true })
        return omitted
      })

      const downloadAndPackage = Effect.fn("RunReconciler.downloadAndPackage")(function*(
        draft: RunRecord,
        place: { readonly collected: string; readonly artifacts: string; readonly stagedPrompt: string }
      ) {
        const omitted = yield* downloadIntoFreshDirectory(draft, place.collected)
        const prompt = join(place.collected, "prompt.txt")
        const promptOfThisMachine = !(yield* files(isFile(prompt))) && (yield* files(isFile(place.stagedPrompt)))
        if (promptOfThisMachine) yield* fs.copyFile(place.stagedPrompt, prompt)
        draft.status = (yield* files(isNonemptyFile(join(place.collected, "raw/report.md")))) ? "succeeded" : "failed"
        draft.omitted = [...draft.omitted.filter((item) => !omitted.some((next) => next.path === item.path)), ...omitted]
        if (transcriptWasOmitted(omitted)) {
          return yield* new ReconcilerFailure({ message: "A mandatory artifact could not be collected. Original outputs remain in the run store." })
        }
        const tokensOfLogin = loginFile === undefined ? [] : yield* files(tokenValuesOnHost({ named: loginFile, environment: process.env }))
        const secrets = [...environmentSecrets(process.env, credentialVariables), ...tokensOfLogin]
        const record = promptOfThisMachine ? withoutWorkerPromptCount(draft) : draft
        const packaged = yield* files(packageOutputs({ collected: place.collected, artifacts: place.artifacts, record, secrets }))
        draft.omitted = packaged.omitted
        const report = join(place.artifacts, "raw/report.md")
        draft.collection = { state: "collected", path: place.artifacts, report: (yield* files(isNonemptyFile(report))) ? report : null }
      }, failInSystemWords)

      const mergedPullRequestUrl = (draft: RunRecord, failure: ResultsMerged | PublicationFailed | Thrown): string | null =>
        draft.publication.pr_url ?? (failure._tag === "ResultsMerged" ? failure.pr_url ?? null : null)

      const closePublicationAsMerged = Effect.fn("RunReconciler.closePublicationAsMerged")(function*(
        draft: RunRecord,
        merged: { readonly url: string; readonly reason: string; readonly artifacts: string }
      ) {
        draft.publication = { ...draft.publication, state: "published", pr_url: merged.url, error: merged.reason }
        yield* Console.error(
          `Run ${draft.id}: the pull request of this run was merged (${merged.url}), and the new package differs from the merged files. The merged files stay as they are. The new package is on this machine only: ${merged.artifacts}`
        )
      })

      const publishLocalPackage = Effect.fn("RunReconciler.publishLocalPackage")(function*(draft: RunRecord, artifacts: string) {
        const attempt = yield* Effect.result(defectAsFailure(publisher.publish({ record: draft, packageDirectory: artifacts })))
        if (Result.isSuccess(attempt)) {
          const { error: _error, ...publication } = draft.publication
          draft.publication = { ...publication, state: "published", pr_url: attempt.success.pr_url }
          return
        }
        yield* interruptionPoint
        const url = mergedPullRequestUrl(draft, attempt.failure)
        const reason = redactedSentence(attempt.failure)
        if (attempt.failure._tag === "ResultsMerged" && url) return yield* closePublicationAsMerged(draft, { url, reason, artifacts })
        draft.publication = { ...draft.publication, state: "failed", error: reason }
      })

      const keepRunThatBecameActive = (draft: RunRecord) => (current: RunRecord): RunRecord =>
        current.state !== "finished"
          ? current
          : { ...current, status: draft.status, omitted: draft.omitted, collection: draft.collection, publication: draft.publication }

      const closeCollectionWithoutStore = Effect.fn("RunReconciler.closeCollectionWithoutStore")(function*(draft: RunRecord, removedAt: string) {
        const error = `The store of this run was removed by cleanup at ${removedAt}. Nothing can be collected.`
        if (draft.collection.state === "failed" && draft.collection.error === error) return draft
        return yield* registry.update(draft.id, (current) =>
          current.state === "finished" ? { ...current, collection: { state: "failed", path: null, report: null, error } } : current)
      })

      const collectLocked = Effect.fn("RunReconciler.collectLocked")(function*(request: {
        readonly id: string
        readonly downloadAgain: boolean
        readonly publishAgain?: boolean
      }) {
        const { id, downloadAgain } = request
        const draft = yield* registry.read(id)
        if (draft.state !== "finished" || neverReachedExecutor(draft)) return draft
        const directory = join(home, "runs", id)
        const artifacts = join(directory, "artifacts")
        const publish = draft.publication.state !== "disabled"
        const intactEarlierPackage = draft.collection.state === "collected" && (yield* files(isFile(join(artifacts, "run.yml"))))
        const nothingLeftToPublish = !publish || (draft.publication.state === "published" && !request.publishAgain)
        if (!downloadAgain && intactEarlierPackage && nothingLeftToPublish) return draft
        const removedAt = storeRemovedAt(draft)
        if (removedAt !== undefined && !intactEarlierPackage) return yield* closeCollectionWithoutStore(draft, removedAt)
        if (removedAt !== undefined && downloadAgain) {
          return yield* new ReconcilerFailure({
            message: `Run ${id}: the store was removed by cleanup at ${removedAt}. The earlier package is kept, and the record is not changed.`
          })
        }
        return yield* Effect.uninterruptible(Effect.gen(function*() {
          const place = { collected: join(directory, "collected"), artifacts, stagedPrompt: join(directory, "staging/prompt.txt") }
          const packaged = downloadAgain || !intactEarlierPackage
            ? yield* Effect.result(defectAsFailure(downloadAndPackage(draft, place)))
            : Result.succeed(undefined)
          if (Result.isFailure(packaged)) {
            yield* interruptionPoint
            const detail = redactedSentence(packaged.failure)
            if (downloadAgain && intactEarlierPackage) {
              return yield* new ReconcilerFailure({
                message: `Run ${id}: the forced collection failed (${detail}). The earlier package is kept, and the record is not changed.`
              })
            }
            draft.collection = { ...draft.collection, state: "failed", error: detail }
          } else if (publish) yield* publishLocalPackage(draft, artifacts)
          return yield* registry.update(id, keepRunThatBecameActive(draft))
        }))
      })

      const collectWhatIsLeft = (id: string) => collectLocked({ id, downloadAgain: false })

      const reconcilePrepared = Effect.fn("RunReconciler.reconcilePrepared")(function*(record: RunRecord) {
        const now = yield* DateTime.now
        const launchEndedLongAgo = millisSince(record.created_at, now) > PREPARED_LIMIT_MS
        if (record.end !== "cancelled" && !launchEndedLongAgo) return record
        const at = DateTime.formatIso(now)
        return yield* registry.update(record.id, (current) => {
          if (current.state !== "prepared") return current
          if (current.end === "cancelled") return endedWithNothingOnExecutor(current, { end: "cancelled", at })
          return launchEndedLongAgo ? { ...endedWithNothingOnExecutor(current, { end: "error", at }), error: LAUNCH_ENDED_EARLY } : current
        })
      })

      const correctLostVerdict = Effect.fn("RunReconciler.correctLostVerdict")(function*(
        record: RunRecord,
        exited: Extract<Observation, { readonly _tag: "Exited" }>
      ) {
        yield* Console.error(
          `Run ${record.id}: the ${record.executor.name} executor knows this run again. It ended with code ${exited.code} and without a completion record. The record of its end (lost) is corrected.`
        )
        const observedAt = yield* nowIso
        yield* registry.update(record.id, (current) => {
          if (current.state !== "finished" || current.end !== "lost") return current
          const { unknown_since: _unknown, ...known } = current
          return {
            ...known,
            end: "error",
            exit_code: exited.code,
            last_observed_at: observedAt,
            executor: { ...known.executor, runtime_id: exited.runtimeId ?? known.executor.runtime_id }
          }
        })
      })

      const rememberUnknownWarning = (id: string, warning: Reconciled["unknownWarning"]) =>
        Effect.sync(() => {
          if (warning === "written") runsWarnedAsUnknown.add(id)
          if (warning === "forgotten") runsWarnedAsUnknown.delete(id)
        })

      const statusLocked = Effect.fn("RunReconciler.statusLocked")(function*(id: string) {
        const record = yield* registry.read(id)
        if (isFinalWithCompletionRecord(record) || isFinalWithoutStore(record)) return yield* collectWhatIsLeft(id)
        if (record.state === "prepared") return yield* reconcilePrepared(record)
        const readBeforeObservation = { state: record.state, runtime_id: record.executor.runtime_id, error: record.error }
        const ended = record.state === "finished"
        const answer = Effect.flatMap(executors.get(record.executor.name), (executor) => executor.observe(record))
        const asked = ended ? yield* Effect.result(defectAsFailure(answer)) : Result.succeed(yield* answer)
        if (Result.isFailure(asked)) {
          yield* Console.error(
            `Run ${id}: the ${record.executor.name} executor could not be asked again for the completion record (${redactedSentence(asked.failure)}). The run stays as it is.`
          )
          return yield* collectWhatIsLeft(id)
        }
        const observation = asked.success
        if (ended && (observation._tag === "Exited" || observation._tag === "Unknown")) {
          if (record.end === "lost" && observation._tag === "Exited") yield* correctLostVerdict(record, observation)
          return yield* collectWhatIsLeft(id)
        }
        const reconciled = reconcile({ record, observation, now: yield* DateTime.now, warnedBefore: runsWarnedAsUnknown.has(id) })
        yield* rememberUnknownWarning(id, reconciled.unknownWarning)
        yield* Effect.forEach(reconciled.notices, (notice) => Console.error(notice), { concurrency: 1, discard: true })
        const written = { launchWroteDuringObservation: false }
        const stored = yield* registry.update(id, (current) => {
          written.launchWroteDuringObservation = current.state !== readBeforeObservation.state ||
            current.executor.runtime_id !== readBeforeObservation.runtime_id || current.error !== readBeforeObservation.error
          if (written.launchWroteDuringObservation) return { ...current, last_observed_at: reconciled.record.last_observed_at }
          const keepConcurrentCancellation = current.end === "cancelled" && observation._tag !== "Completed"
          return keepConcurrentCancellation ? { ...reconciled.record, end: "cancelled" } : reconciled.record
        })
        if (written.launchWroteDuringObservation || stored.state !== "finished") return stored
        return yield* collectWhatIsLeft(id)
      })

      const status = Effect.fn("RunReconciler.status")(function*(id: string) {
        yield* registry.operation(id)
        return yield* statusLocked(id)
      }, Effect.scoped)

      const collect = Effect.fn("RunReconciler.collect")(function*(request: { readonly id: string; readonly downloadAgain: boolean }) {
        yield* registry.operation(request.id)
        const record = yield* registry.read(request.id)
        if (record.state === "finished") return yield* collectLocked(request)
        const observed = yield* statusLocked(request.id)
        if (observed.state !== "finished") return yield* new ReconcilerFailure({ message: "Run is still active; use status or wait." })
        return observed
      }, Effect.scoped)

      const publish = Effect.fn("RunReconciler.publish")(function*(request: {
        readonly id: string
        readonly configuredResults: (source: string) => string | undefined
      }) {
        const { id } = request
        yield* registry.operation(id)
        const read = yield* registry.read(id)
        const record = read.state === "finished" ? read : yield* statusLocked(id)
        if (record.state !== "finished") return yield* new ReconcilerFailure({ message: `Run ${id} is still active. Publish it when it has ended.` })
        if (neverReachedExecutor(record)) return yield* new ReconcilerFailure({ message: `Run ${id} did not start, so there is nothing to publish.` })
        const observationTriedIt = read.state !== "finished" && record.publication.state !== "disabled" && record.publication.repository !== null
        if (observationTriedIt) return record
        const repository = record.publication.repository ?? request.configuredResults(record.source.repository)
        if (!repository) {
          return yield* new ReconcilerFailure({
            message: `Run ${id} has no results repository. Set results_repository under the repository of this run in ultrafuzz.toml, and run publish again.`
          })
        }
        yield* registry.update(id, withPublicationOn(repository))
        return yield* collectLocked({ id, downloadAgain: false, publishAgain: true })
      }, Effect.scoped)

      return RunReconciler.of({ status, collect, publish })
    })
  )
}
