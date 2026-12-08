import { join } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Option, Result } from "effect"
import { Workspace } from "./config"
import { CredentialsNotFound, ExecutorFailure, ExecutorRegistry, NO_RECORDED_VOLUME_ID, type RemovedResource, type StoreIdentity } from "./executor"
import { failInSystemWords, type FileSystemFailure, ifPresent, sortedNamesIn } from "./files"
import { WorkspaceHome } from "./home"
import { neverReachedExecutor, nowIso } from "./reconciler"
import { redactedSentence } from "./redaction"
import { RunRegistry } from "./store"
import { defectAsFailure } from "./thrown"
import { type ExecutorName, isRunId, type RunRecord } from "./types"

const MILLIS_PER_DAY = 86_400_000

const LOCK_IS_BUSY = "another command is working on this run"
const NO_END_TIME = "no end time"
const RUNTIME_STILL_RUNS = "the runtime still runs"
const ACTIVE_AGAIN = "the run is active again"
const ENDED_AGAIN = "the run ended again, and it is not old enough"
const NO_CREDENTIALS = "the credentials of the executor were not found"

type Cleanup = NonNullable<RunRecord["cleanup"]>

type CleanedResource = Cleanup["resources"][number]

interface Attempt {
  readonly store: Pick<StoreIdentity, "kind" | "name" | "id"> | null
  readonly outcome: "would-delete" | "deleted" | "failed" | "absent" | "kept"
  readonly reason?: string
  readonly resources: ReadonlyArray<CleanedResource>
  readonly error?: string
}

export interface CleanedRun extends Attempt {
  readonly id: string
  readonly label: string
  readonly executor: ExecutorName
  readonly finished_at: string | null
  readonly age_days: number | null
  readonly collection: RunRecord["collection"]["state"]
  readonly publication: RunRecord["publication"]["state"]
  readonly report_lost: boolean
}

export interface CleanupResult {
  readonly dry_run: boolean
  readonly executor: ExecutorName | null
  readonly retention_days: number
  readonly cutoff: string
  readonly selected: ReadonlyArray<CleanedRun>
  readonly not_old_enough: number
}

interface Policy {
  readonly now: number
  readonly days: number
}

type Verdict =
  | { readonly _tag: "NoStoreToRemove" }
  | { readonly _tag: "NotOldEnough" }
  | { readonly _tag: "OldEnough" }
  | { readonly _tag: "Kept"; readonly reason: string }

const millisSinceEnd = (record: RunRecord, now: number): number => now - Date.parse(record.finished_at ?? "")

const verdictOf = (record: RunRecord, policy: Policy): Verdict => {
  if (record.state !== "finished" || neverReachedExecutor(record) || record.cleanup?.state === "deleted") return { _tag: "NoStoreToRemove" }
  const sinceEnd = millisSinceEnd(record, policy.now)
  if (Number.isNaN(sinceEnd)) return { _tag: "Kept", reason: NO_END_TIME }
  if (sinceEnd < policy.days * MILLIS_PER_DAY) return { _tag: "NotOldEnough" }
  if (record.executor.name === "modal" && record.executor.volume_id === undefined) return { _tag: "Kept", reason: NO_RECORDED_VOLUME_ID }
  return { _tag: "OldEnough" }
}

const HUNDREDTHS = 100

const ageInDays = (record: RunRecord, now: number): number | null => {
  const sinceEnd = millisSinceEnd(record, now)
  return Number.isNaN(sinceEnd) ? null : Math.floor(sinceEnd / MILLIS_PER_DAY * HUNDREDTHS) / HUNDREDTHS
}

const cleanedRun = (record: RunRecord, seen: { readonly now: number; readonly attempt: Attempt }): CleanedRun => ({
  id: record.id,
  label: record.label,
  executor: record.executor.name,
  finished_at: record.finished_at,
  age_days: ageInDays(record, seen.now),
  collection: record.collection.state,
  publication: record.publication.state,
  report_lost: record.collection.state !== "collected",
  ...seen.attempt
})

const kept = (reason: string): Attempt => ({ store: null, outcome: "kept", reason, resources: [] })

const ABSENT: Attempt = { store: null, outcome: "absent", resources: [] }

const failed = (failure: unknown): Attempt => ({ store: null, outcome: "failed", resources: [], error: redactedSentence(failure) })

const foundNoCredentials = (failure: unknown): boolean => failure instanceof ExecutorFailure && failure.cause instanceof CredentialsNotFound

const changedSinceSelection = (record: RunRecord, verdict: Exclude<Verdict, { readonly _tag: "OldEnough" }>): Attempt => {
  switch (verdict._tag) {
    case "NoStoreToRemove":
      return record.state === "finished" ? ABSENT : kept(ACTIVE_AGAIN)
    case "NotOldEnough":
      return kept(ENDED_AGAIN)
    case "Kept":
      return kept(verdict.reason)
    default:
      return verdict satisfies never
  }
}

const identityOf = ({ id, kind, name }: StoreIdentity): Attempt["store"] => ({ kind, name, id })

const asRecorded = (resource: RemovedResource): CleanedResource => ({
  kind: resource.kind,
  name: resource.name,
  id: resource.id,
  outcome: resource.outcome,
  ...(resource.outcome === "retained" ? { error: redactedSentence(resource.error) } : {})
})

const attemptOf = (store: StoreIdentity, removed: ReadonlyArray<RemovedResource>): Attempt => {
  const identity = identityOf(store)
  const resources = removed.map(asRecorded)
  const retained = removed.flatMap((resource) => resource.outcome === "retained" ? [resource] : [])
  const alive = retained.find((resource) => resource.runtime === "alive")
  if (alive !== undefined) return { store: identity, outcome: "kept", reason: redactedSentence(alive.error), resources }
  const refused = retained[0]
  if (refused !== undefined) return { store: identity, outcome: "failed", resources, error: redactedSentence(refused.error) }
  return { store: identity, outcome: removed.some((resource) => resource.outcome === "deleted") ? "deleted" : "absent", resources }
}

const blockOf = (attempt: Attempt, written: { readonly at: string; readonly days: number }): Cleanup => ({
  state: attempt.outcome === "deleted" ? "deleted" : "failed",
  attempted_at: written.at,
  deleted_at: attempt.outcome === "deleted" ? written.at : null,
  retention_days: written.days,
  resources: [...attempt.resources],
  ...(attempt.error === undefined ? {} : { error: attempt.error })
})

interface CleanupRequest {
  readonly dryRun: boolean
  readonly executor?: ExecutorName | undefined
  readonly attempted?: Set<string> | undefined
  readonly stopRequested?: Effect.Effect<boolean> | undefined
}

export class Retention extends Context.Service<Retention, {
  readonly cleanup: (request: CleanupRequest) => Effect.Effect<CleanupResult, FileSystemFailure>
}>()("ultrafuzz/Retention") {
  static readonly layer = Layer.effect(
    Retention,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const runsDirectory = join(yield* WorkspaceHome, "runs")
      const { days } = (yield* (yield* Workspace).loadConfig).retention
      const registry = yield* RunRegistry
      const executors = yield* ExecutorRegistry

      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const runIdsOldestFirst = Effect.map(
        ifPresent(sortedNamesIn(runsDirectory)),
        (names) => Option.getOrElse(names, () => []).filter((name) => isRunId(name))
      ).pipe(failInSystemWords, files)

      const usableRecord = Effect.fn("Retention.usableRecord")(function*(id: string, attempted?: Set<string>) {
        const read = yield* Effect.result(registry.read(id))
        if (Result.isSuccess(read)) return Option.some(read.success)
        if (read.failure._tag !== "RunNotFound") {
          attempted?.add(id)
          yield* Console.error(`Run ${id}: the record cannot be read (${redactedSentence(read.failure)}). Cleanup does not work on this run.`)
        }
        return Option.none<RunRecord>()
      })

      const written = Effect.fn("Retention.written")(function*(id: string, attempt: Attempt) {
        const block = blockOf(attempt, { at: yield* nowIso, days })
        const write = yield* Effect.result(registry.update(id, (current) => ({ ...current, cleanup: block })))
        if (Result.isSuccess(write)) return attempt
        const unwritten: Attempt = { ...attempt, outcome: "failed", error: `The outcome of the cleanup could not be written to the record (${redactedSentence(write.failure)}).` }
        return unwritten
      })

      const lookBeforeRemoval = Effect.fn("Retention.lookBeforeRemoval")(function*(record: RunRecord) {
        const executor = yield* executors.get(record.executor.name)
        if (record.unrecorded && (yield* executor.observe(record))._tag === "Alive") return { _tag: "Left", attempt: kept(RUNTIME_STILL_RUNS) } as const
        const store = yield* executor.inspectStore(record)
        if (Option.isNone(store)) return { _tag: "Left", attempt: ABSENT } as const
        return { _tag: "Removable", executor, expected: store.value } as const
      })

      const removedUnderLock = Effect.fn("Retention.removedUnderLock")(function*(id: string, policy: Policy) {
        const lock = yield* Effect.result(registry.operation(id))
        if (Result.isFailure(lock)) return lock.failure._tag === "RunBusy" ? kept(LOCK_IS_BUSY) : failed(lock.failure)
        const read = yield* Effect.result(registry.read(id))
        if (Result.isFailure(read)) return failed(read.failure)
        const record = read.success
        const verdict = verdictOf(record, policy)
        if (verdict._tag !== "OldEnough") return changedSinceSelection(record, verdict)
        const looked = yield* Effect.result(defectAsFailure(lookBeforeRemoval(record)))
        if (Result.isFailure(looked)) return foundNoCredentials(looked.failure) ? kept(NO_CREDENTIALS) : yield* written(id, failed(looked.failure))
        if (looked.success._tag === "Left") return looked.success.attempt
        const { executor, expected } = looked.success
        return yield* Effect.uninterruptible(Effect.gen(function*() {
          const removed = yield* Effect.result(defectAsFailure(executor.removeStore({ record, expected })))
          const attempt = Result.isSuccess(removed) ? attemptOf(expected, removed.success) : { ...failed(removed.failure), store: identityOf(expected) }
          return attempt.outcome === "deleted" || attempt.outcome === "failed" ? yield* written(id, attempt) : attempt
        }))
      }, Effect.scoped)

      const lookedAt = Effect.fn("Retention.lookedAt")(function*(record: RunRecord) {
        const looked = yield* lookBeforeRemoval(record)
        if (looked._tag === "Left") return looked.attempt
        const removable: Attempt = { store: identityOf(looked.expected), outcome: "would-delete", resources: [] }
        return removable
      }, (looking) => Effect.catch(defectAsFailure(looking), (failure) => Effect.succeed(foundNoCredentials(failure) ? kept(NO_CREDENTIALS) : failed(failure))))

      const cleanup = Effect.fn("Retention.cleanup")(function*(request: CleanupRequest) {
        const at = yield* DateTime.now
        const policy: Policy = { now: DateTime.toEpochMillis(at), days }
        const selected: Array<CleanedRun> = []
        const counted = { notOldEnough: 0 }
        const withoutCredentials = new Set<ExecutorName>()
        for (const id of yield* runIdsOldestFirst) {
          if (request.attempted?.has(id)) continue
          if (request.stopRequested !== undefined && (yield* request.stopRequested)) break
          const read = yield* usableRecord(id, request.attempted)
          if (Option.isNone(read) || (request.executor !== undefined && read.value.executor.name !== request.executor)) continue
          const record = read.value
          const verdict = verdictOf(record, policy)
          if (verdict._tag === "NoStoreToRemove") continue
          if (verdict._tag === "NotOldEnough") {
            counted.notOldEnough++
            continue
          }
          const { name } = record.executor
          const attempt = verdict._tag === "Kept"
            ? kept(verdict.reason)
            : withoutCredentials.has(name)
            ? kept(NO_CREDENTIALS)
            : yield* (request.dryRun ? lookedAt(record) : removedUnderLock(id, policy))
          if (attempt.reason === NO_CREDENTIALS && !withoutCredentials.has(name)) {
            withoutCredentials.add(name)
            yield* Console.error(`The credentials of the ${name} executor were not found. Cleanup leaves the runs of that executor as they are.`)
          }
          request.attempted?.add(id)
          selected.push(cleanedRun(record, { now: policy.now, attempt }))
        }
        const result: CleanupResult = {
          dry_run: request.dryRun,
          executor: request.executor ?? null,
          retention_days: days,
          cutoff: DateTime.formatIso(DateTime.makeUnsafe(Math.max(0, policy.now - days * MILLIS_PER_DAY))),
          selected,
          not_old_enough: counted.notOldEnough
        }
        return result
      })

      return Retention.of({ cleanup })
    })
  )
}
