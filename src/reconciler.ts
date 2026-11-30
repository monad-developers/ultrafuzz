import { join } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Result, Schema } from "effect"
import { environmentSecrets, redactText } from "./artifacts"
import { type ExecutorFailure, ExecutorRegistry, type Observation, type OmittedOutput, type UnknownExecutor } from "./executor"
import { failInSystemWords, type FileSystemFailure, isFile as isFileOnDisk, isNonemptyFile as isNonemptyFileOnDisk } from "./files"
import { WorkspaceHome } from "./home"
import type { LockFailed } from "./lock"
import { type InvalidRunId, type RunBusy, type RunNotFound, type RunRecordDamaged, RunRegistry, type RunRegistryDamaged } from "./store"
import type { Collection, RunRecord } from "./types"

export const LOST_AFTER_UNKNOWN_MS = 30 * 60_000

const MILLIS_PER_MINUTE = 60_000

const WORKER_TRANSCRIPT = /^raw\/transcript\.jsonl(\.gz)?$/

const NOTHING_COLLECTED: Collection = { state: "pending", path: null, report: null }

const NOTHING_TO_COLLECT: Collection = { state: "collected", path: null, report: null }

export const settled = (record: RunRecord): boolean =>
  record.state === "finished" && record.collection.state === "collected" &&
  (record.publication.state === "disabled" || record.publication.state === "published")

export const redactedSentence = (failure: unknown): string =>
  redactText(failure instanceof Error ? failure.message : String(failure), environmentSecrets()).text

export class ResultsMerged extends Schema.TaggedError<ResultsMerged>()("ResultsMerged", {
  message: Schema.String,
  pr_url: Schema.optional(Schema.String)
}) {}

export class PublicationFailed extends Schema.TaggedError<PublicationFailed>()("PublicationFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class UnforeseenFailure extends Schema.TaggedError<UnforeseenFailure>()("UnforeseenFailure", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export const defectAsFailure = Effect.fn("RunReconciler.defectAsFailure")(<A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(self, (cause) => Effect.fail(new UnforeseenFailure({ cause })))
)

export class Publisher extends Context.Service<Publisher, {
  readonly publish: (request: {
    readonly record: RunRecord
    readonly packageDirectory: string
  }) => Effect.Effect<{ readonly pr_url: string }, ResultsMerged | PublicationFailed>
}>()("ultrafuzz/Publisher") {}

export class PackagingFailed extends Schema.TaggedError<PackagingFailed>()("PackagingFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export class OutputPackage extends Context.Service<OutputPackage, {
  readonly prepare: (request: {
    readonly collected: string
    readonly artifacts: string
    readonly record: RunRecord
    readonly secrets: ReadonlyArray<string>
  }) => Effect.Effect<{ readonly omitted: Array<OmittedOutput> }, PackagingFailed>
}>()("ultrafuzz/OutputPackage") {}

export class MandatoryArtifactMissing extends Schema.TaggedError<MandatoryArtifactMissing>()("MandatoryArtifactMissing", {}) {
  override get message() {
    return "A mandatory artifact could not be collected. Original outputs remain in the run store."
  }
}

export class ForcedCollectionFailed extends Schema.TaggedError<ForcedCollectionFailed>()("ForcedCollectionFailed", {
  id: Schema.String,
  detail: Schema.String
}) {
  override get message() {
    return `Run ${this.id}: the forced collection failed (${this.detail}). The earlier package is kept, and the record is not changed.`
  }
}

export class RunStillActive extends Schema.TaggedError<RunStillActive>()("RunStillActive", {}) {
  override get message() {
    return "Run is still active; use status or wait."
  }
}

export type RegistryFailure = InvalidRunId | RunNotFound | RunRecordDamaged | RunRegistryDamaged | FileSystemFailure | RunBusy | LockFailed

export type StatusFailure = RegistryFailure | ExecutorFailure | UnknownExecutor | ForcedCollectionFailed

export type CollectFailure = StatusFailure | RunStillActive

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

const neverReachedExecutor = (record: RunRecord): boolean => record.collection.state === "collected" && !record.collection.path

const isFinalWithCompletionRecord = (record: RunRecord): boolean => record.state === "finished" && !record.unrecorded

const transcriptWasOmitted = (omitted: ReadonlyArray<OmittedOutput>): boolean => omitted.some((item) => WORKER_TRANSCRIPT.test(item.path))

const mergeCompletionRecord = (merge: { readonly host: RunRecord; readonly worker: RunRecord; readonly runtimeId: string | undefined }): RunRecord => {
  const { host, worker } = merge
  const { unrecorded: _unrecorded, unknown_since: _unknown, ...complete } = worker
  return {
    ...complete,
    label: host.label,
    source: host.source,
    profile: host.profile,
    harness: { ...host.harness, version: worker.harness.version },
    executor: { ...host.executor, runtime_id: merge.runtimeId ?? host.executor.runtime_id },
    publication: host.publication,
    state: "finished"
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

export interface Reconciled {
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

export const reconcile = (state: {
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
  readonly collect: (request: { readonly id: string; readonly downloadAgain: boolean }) => Effect.Effect<RunRecord, CollectFailure>
}>()("ultrafuzz/RunReconciler") {
  static readonly layer = Layer.effect(
    RunReconciler,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const home = yield* WorkspaceHome
      const registry = yield* RunRegistry
      const executors = yield* ExecutorRegistry
      const publisher = yield* Publisher
      const outputPackage = yield* OutputPackage
      const runsWarnedAsUnknown = new Set<string>()

      const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const isFile = (path: string) => files(isFileOnDisk(path))

      const isNonemptyFile = (path: string) => files(isNonemptyFileOnDisk(path))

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
        if (!(yield* isFile(prompt)) && (yield* isFile(place.stagedPrompt))) yield* fs.copyFile(place.stagedPrompt, prompt)
        draft.status = (yield* isNonemptyFile(join(place.collected, "raw/report.md"))) ? "succeeded" : "failed"
        draft.omitted = [...draft.omitted.filter((item) => !omitted.some((next) => next.path === item.path)), ...omitted]
        if (transcriptWasOmitted(omitted)) return yield* new MandatoryArtifactMissing()
        const packaged = yield* outputPackage.prepare({ collected: place.collected, artifacts: place.artifacts, record: draft, secrets: environmentSecrets() })
        draft.omitted = packaged.omitted
        const report = join(place.artifacts, "raw/report.md")
        draft.collection = { state: "collected", path: place.artifacts, report: (yield* isNonemptyFile(report)) ? report : null }
      }, failInSystemWords)

      const mergedPullRequestUrl = (draft: RunRecord, failure: ResultsMerged | PublicationFailed | UnforeseenFailure): string | null =>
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
        const url = mergedPullRequestUrl(draft, attempt.failure)
        const reason = redactedSentence(attempt.failure)
        if (attempt.failure._tag === "ResultsMerged" && url) return yield* closePublicationAsMerged(draft, { url, reason, artifacts })
        draft.publication = { ...draft.publication, state: "failed", error: reason }
      })

      const keepRunThatBecameActive = (draft: RunRecord) => (current: RunRecord): RunRecord =>
        current.state !== "finished"
          ? current
          : { ...current, status: draft.status, omitted: draft.omitted, collection: draft.collection, publication: draft.publication }

      const collectLocked = Effect.fn("RunReconciler.collectLocked")(function*(request: { readonly id: string; readonly downloadAgain: boolean }) {
        const { id, downloadAgain } = request
        const draft = yield* registry.read(id)
        if (draft.state !== "finished" || neverReachedExecutor(draft)) return draft
        const directory = join(home, "runs", id)
        const artifacts = join(directory, "artifacts")
        const publish = draft.publication.state !== "disabled"
        const intactEarlierPackage = draft.collection.state === "collected" && (yield* isFile(join(artifacts, "run.yml")))
        if (!downloadAgain && intactEarlierPackage && (!publish || draft.publication.state === "published")) return draft
        return yield* Effect.uninterruptible(Effect.gen(function*() {
          const place = { collected: join(directory, "collected"), artifacts, stagedPrompt: join(directory, "staging/prompt.txt") }
          const packaged = downloadAgain || !intactEarlierPackage
            ? yield* Effect.result(defectAsFailure(downloadAndPackage(draft, place)))
            : Result.succeed(undefined)
          if (Result.isFailure(packaged)) {
            const detail = redactedSentence(packaged.failure)
            if (downloadAgain && intactEarlierPackage) return yield* new ForcedCollectionFailed({ id, detail })
            draft.collection = { ...draft.collection, state: "failed", error: detail }
          } else if (publish) yield* publishLocalPackage(draft, artifacts)
          return yield* registry.update(id, keepRunThatBecameActive(draft))
        }))
      })

      const collectWhatIsLeft = (id: string) => collectLocked({ id, downloadAgain: false })

      const reconcilePrepared = Effect.fn("RunReconciler.reconcilePrepared")(function*(record: RunRecord) {
        if (record.end !== "cancelled") return record
        const at = yield* nowIso
        return yield* registry.update(record.id, (current) => current.state === "prepared" ? endedWithNothingOnExecutor(current, { end: "cancelled", at }) : current)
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
        if (isFinalWithCompletionRecord(record)) return yield* collectWhatIsLeft(id)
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
        if (observed.state !== "finished") return yield* new RunStillActive()
        return observed
      }, Effect.scoped)

      return RunReconciler.of({ status, collect })
    })
  )
}
