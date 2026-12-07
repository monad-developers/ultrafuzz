import type { WatchEvent, WatchRow } from "../engine"
import { settled } from "../reconciler"
import type { CleanedRun, CleanupResult } from "../retention"
import type { ProgramBuild } from "../build"
import { isRunBuild, type RunRecord } from "../types"

const COLUMN_GAP = "  "

const phaseLabel = (run: RunRecord): string => {
  if (run.state === "finished") return `${run.status} (${run.end})`
  return run.end === "cancelled" ? `${run.state} (stop requested)` : run.state
}

export const summaryLine = (run: RunRecord): string => [run.id, run.label, phaseLabel(run)].join(COLUMN_GAP)

const localReportOrWhyThereIsNone = (run: RunRecord): string => {
  if (run.collection.report) return run.collection.report
  if (run.collection.state === "failed") return "collection failed"
  return run.collection.state === "collected" ? "no report" : ""
}

const reportAndPullRequest = (run: RunRecord): ReadonlyArray<string> => [localReportOrWhyThereIsNone(run), run.publication.pr_url ?? ""]

const runIdentity = (run: RunRecord): string => [run.id, run.label, run.source.repository].join(COLUMN_GAP)

export const listLine = (run: RunRecord): string =>
  [runIdentity(run), phaseLabel(run), ...reportAndPullRequest(run)].filter(Boolean).join(COLUMN_GAP)

export const recoveredLine = (run: RunRecord): string => [summaryLine(run), ...reportAndPullRequest(run)].filter(Boolean).join(COLUMN_GAP)

const collectedLine = (run: RunRecord): ReadonlyArray<string> => {
  if (run.collection.report) return [`Report: ${run.collection.report}`]
  if (run.collection.state !== "collected") return []
  return [run.collection.path ? `No report was produced. Collected evidence: ${run.collection.path}` : "The run did not start, so there is nothing to collect."]
}

const notPublishedAgainReason = (publication: RunRecord["publication"]): string | undefined =>
  publication.state === "published" && publication.error ? publication.error : undefined

const cleanupLine = (cleanup: RunRecord["cleanup"]): ReadonlyArray<string> => {
  if (cleanup === undefined) return []
  return [cleanup.state === "deleted" ? `Store removed by cleanup: ${cleanup.deleted_at ?? cleanup.attempted_at}` : `Cleanup failed: ${cleanup.error ?? "unknown error"}`]
}

const routeLine = (harness: Partial<RunRecord["harness"]> | undefined): ReadonlyArray<string> =>
  harness?.provider === undefined || harness.auth === undefined ? [] : [`Model route: ${harness.provider}, ${harness.auth}`]

const SHORT_DIGEST_CHARACTERS = 12

const buildText = (build: ProgramBuild): string => {
  if (build.kind === "source") return "from source"
  if (build.commit === null) return "of an unknown commit"
  const commit = `of commit ${build.commit.slice(0, SHORT_DIGEST_CHARACTERS)}`
  return build.tree === "clean" ? commit : `${commit} with uncommitted changes`
}

const buildLine = (build: unknown): ReadonlyArray<string> => {
  if (!isRunBuild(build)) return []
  const parts = [
    `command line ${buildText(build.command_line)}`,
    ...(build.worker === undefined ? [] : [`worker ${buildText(build.worker)}`]),
    ...(build.worker_sha256 === "" ? [] : [`worker bundle ${build.worker_sha256.slice(0, SHORT_DIGEST_CHARACTERS)}`])
  ]
  return [`Build: ${parts.join(", ")}`]
}

const SMALLEST_AMOUNT_SHOWN = 0.01

const estimateOf = (cost: number): string => cost < SMALLEST_AMOUNT_SHOWN / 2 ? `< $${SMALLEST_AMOUNT_SHOWN}` : `≈ $${cost.toFixed(2)}`

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const TOKEN_SPLIT_KEYS = ["uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "reasoning_output_tokens"] as const

const hasTokenSplit = (usage: RunRecord["usage"]): boolean => TOKEN_SPLIT_KEYS.some((key) => usage[key] !== undefined)

const inThousands = (count: number): string => String(Math.round(count)).replace(/\B(?=(\d{3})+$)/g, ",")

const TENTHS_OF_A_PERCENT = 1000

const cachedShare = (usage: RunRecord["usage"]): string => {
  const { input_tokens: all, cached_input_tokens: cached } = usage
  if (!isCount(all) || !isCount(cached) || all <= 0) return ""
  const tenths = Math.floor(cached * TENTHS_OF_A_PERCENT / all)
  return ` (${Math.floor(tenths / 10)}.${tenths % 10} % cached)`
}

const tokensLine = (usage: RunRecord["usage"]): ReadonlyArray<string> => {
  const counted = [
    ...(isCount(usage.input_tokens) ? [`${inThousands(usage.input_tokens)} input${cachedShare(usage)}`] : []),
    ...(isCount(usage.output_tokens) ? [`${inThousands(usage.output_tokens)} output`] : [])
  ]
  return counted.length === 0 ? [] : [`Tokens: ${counted.join(", ")}`]
}

const SUBSCRIPTION_ESTIMATE = "subscription estimate"

const whoseEstimate = (harness: Partial<RunRecord["harness"]> | undefined): string => {
  if (harness?.auth === "subscription") return SUBSCRIPTION_ESTIMATE
  switch (harness?.name) {
    case "codex":
      return "estimate from list prices"
    case "claude-code":
      return "estimate of Claude Code"
    case "opencode":
      return "estimate of OpenCode"
    default:
      return "estimate"
  }
}

const costLineOfAnEarlierRecord = (run: RunRecord): ReadonlyArray<string> =>
  run.harness?.auth === "subscription" && run.usage.cost_usd ? [`Cost: ${estimateOf(run.usage.cost_usd)} (${SUBSCRIPTION_ESTIMATE})`] : []

const costLine = (run: RunRecord): ReadonlyArray<string> => isCount(run.usage.cost_usd) && run.usage.cost_usd > 0 ? [`Cost: ${estimateOf(run.usage.cost_usd)} (${whoseEstimate(run.harness)})`] : []

const usageLines = (run: RunRecord): ReadonlyArray<string> => hasTokenSplit(run.usage) ? [...tokensLine(run.usage), ...costLine(run)] : []

const detailLines = (run: RunRecord, afterSummary: ReadonlyArray<string>): string => {
  const mergedBefore = notPublishedAgainReason(run.publication)
  return [
    summaryLine(run),
    ...afterSummary,
    ...(run.error ? [`Error: ${run.error}`] : []),
    ...(run.continuation_skipped ? [`Continuation skipped: ${run.continuation_skipped}`] : []),
    ...collectedLine(run),
    ...(run.collection.state === "failed" ? [`Collection failed: ${run.collection.error ?? "unknown error"}`] : []),
    ...(run.publication.pr_url ? [`Results PR: ${run.publication.pr_url}`] : []),
    ...(run.publication.state === "failed" ? [`Publication failed: ${run.publication.error ?? "unknown error"}`] : []),
    ...(mergedBefore === undefined ? [] : [`Not published again: ${mergedBefore}`]),
    ...cleanupLine(run.cleanup)
  ].join("\n")
}

export const runDetailLines = (run: RunRecord): string => detailLines(run, usageLines(run))

export const statusLines = (run: RunRecord): string =>
  detailLines(run, [...routeLine(run.harness), ...(hasTokenSplit(run.usage) ? usageLines(run) : costLineOfAnEarlierRecord(run)), ...buildLine(run.ultrafuzz_build)])

export const outcomeFields = (run: RunRecord) => ({
  id: run.id,
  state: run.state,
  status: run.status,
  end: run.end,
  executor: run.executor.name,
  collection: run.collection.state,
  publication: run.publication.state,
  package_path: run.collection.path,
  report_path: run.collection.report,
  pr_url: run.publication.pr_url
})

export const failsTheCommand = (run: RunRecord): boolean => run.collection.state === "failed" || run.publication.state === "failed"

const watchRunFields = (run: RunRecord) => ({ ...outcomeFields(run), label: run.label, repository: run.source.repository })

const failedStepError = (run: RunRecord): string | null => (run.collection.state === "failed" ? run.collection.error : run.publication.error) ?? null

const collectedText = (run: RunRecord): string => {
  if (run.collection.report) return `collected: ${run.collection.report}`
  return run.collection.path ? `collected, no report. Evidence: ${run.collection.path}` : "did not start, nothing to collect"
}

interface WatchChange {
  readonly type: "started" | "ended" | "collected" | "collection_failed" | "published" | "publication_failed" | "gave_up" | "store_removed" | "store_removal_failed"
  readonly text: string
  readonly detail:
    | { readonly attempt: number; readonly attempts: number; readonly error: string | null }
    | { readonly error: string }
    | { readonly store: CleanedRun["store"]; readonly report_lost: boolean }
    | { readonly store: CleanedRun["store"]; readonly error: string | null }
    | Record<never, never>
}

const storeText = (run: CleanedRun): string => run.store === null ? "the store" : `${run.store.kind} ${run.store.name}`

const REPORT_IS_LOST = "NOT COLLECTED: the report is lost"

const watchChange = (event: WatchEvent): WatchChange => {
  const { run } = event
  switch (event._tag) {
    case "Started":
      return { type: "started", text: "started", detail: {} }
    case "Ended":
      return { type: "ended", text: `ended (${run.end})`, detail: {} }
    case "Collected":
      return { type: "collected", text: collectedText(run), detail: {} }
    case "Published":
      return { type: "published", text: `published: ${run.publication.pr_url}`, detail: {} }
    case "CollectionFailed":
      return {
        type: "collection_failed",
        text: `collection failed (attempt ${event.attempt} of ${event.attempts}): ${run.collection.error ?? "unknown error"}`,
        detail: { attempt: event.attempt, attempts: event.attempts, error: failedStepError(run) }
      }
    case "PublicationFailed":
      return {
        type: "publication_failed",
        text: `publication failed (attempt ${event.attempt} of ${event.attempts}): ${run.publication.error ?? "unknown error"}`,
        detail: { attempt: event.attempt, attempts: event.attempts, error: failedStepError(run) }
      }
    case "GaveUpAfterFailedAttempts":
      return {
        type: "gave_up",
        text: `gave up after ${event.attempt} failed attempts; use collect to try again`,
        detail: { attempt: event.attempt, attempts: event.attempts, error: failedStepError(run) }
      }
    case "GaveUpAfterFailedStatusChecks":
      return {
        type: "gave_up",
        text: `gave up, the status check failed for too long: ${event.error}`,
        detail: event.error ? { error: event.error } : {}
      }
    case "StoreRemoved":
      return {
        type: "store_removed",
        text: `store removed: ${storeText(event.cleaned)}${event.cleaned.report_lost ? `${COLUMN_GAP}${REPORT_IS_LOST}` : ""}`,
        detail: { store: event.cleaned.store, report_lost: event.cleaned.report_lost }
      }
    case "StoreRemovalFailed":
      return {
        type: "store_removal_failed",
        text: `store removal failed: ${event.cleaned.error ?? "unknown error"}`,
        detail: { store: event.cleaned.store, error: event.cleaned.error ?? null }
      }
    default:
      return event satisfies never
  }
}

export const watchEventResult = (event: WatchEvent, at: string) => {
  const change = watchChange(event)
  return {
    command: "watch",
    fields: { type: change.type, at, ...watchRunFields(event.run), ...change.detail },
    text: `${runIdentity(event.run)}${COLUMN_GAP}${change.text}`
  }
}

const isWatchFailure = (row: WatchRow): boolean => row._tag === "Unusable" || row.gaveUp || failsTheCommand(row.run)

const failedStep = (row: Extract<WatchRow, { readonly _tag: "Watched" }>): string => {
  if (row.run.collection.state === "failed") return "collection failed"
  if (row.run.publication.state === "failed") return "publication failed"
  return row.gaveUp ? "status check failed" : ""
}

const watchSummaryLine = (row: WatchRow): string =>
  row._tag === "Unusable"
    ? `${row.id}${COLUMN_GAP}unknown run`
    : [runIdentity(row.run), phaseLabel(row.run), failedStep(row), row.run.collection.report ?? "no report", row.run.publication.pr_url ?? ""]
      .filter(Boolean)
      .join(COLUMN_GAP)

export const watchSummary = (rows: ReadonlyArray<WatchRow>, at: string) => {
  const watched = rows.flatMap((row) => row._tag === "Watched" ? [row] : [])
  const failed = rows.filter(isWatchFailure).length
  const settledRuns = watched.filter((row) => settled(row.run)).length
  const reports = watched.filter((row) => row.run.collection.report).length
  const notSettled = watched.filter((row) => !isWatchFailure(row) && !settled(row.run)).length
  return {
    failed,
    notSettled,
    result: {
      command: "watch",
      fields: {
        type: "summary",
        at,
        total: rows.length,
        reports,
        settled: settledRuns,
        failed,
        not_settled: notSettled,
        runs: watched.map((row) => ({ ...watchRunFields(row.run), settled: settled(row.run), gave_up: row.gaveUp })),
        unknown: rows.flatMap((row) => row._tag === "Unusable" ? [row.id] : [])
      },
      text: rows.length === 0
        ? "No runs to watch."
        : [
          `Summary. Runs: ${rows.length}. With a report: ${reports}. Settled: ${settledRuns}. Watch failures: ${failed}. Not settled: ${notSettled}.`,
          ...rows.map(watchSummaryLine)
        ].join("\n")
    }
  }
}

const cleanedText = (run: CleanedRun): string => {
  switch (run.outcome) {
    case "would-delete":
      return `would delete ${storeText(run)}${run.report_lost ? `${COLUMN_GAP}NOT COLLECTED: the report will be lost` : ""}`
    case "deleted":
      return `deleted ${storeText(run)}${run.report_lost ? `${COLUMN_GAP}${REPORT_IS_LOST}` : ""}`
    case "absent":
      return "absent: the executor has no store of this run"
    case "kept":
      return `kept: ${run.reason ?? "unknown reason"}`
    case "failed":
      return `failed: ${run.error ?? "unknown error"}`
    default:
      return run.outcome satisfies never
  }
}

const cleanedLine = (run: CleanedRun): string => [run.id, run.label, cleanedText(run)].join(COLUMN_GAP)

const countOf = (result: CleanupResult, outcome: CleanedRun["outcome"]): number => result.selected.filter((run) => run.outcome === outcome).length

export const cleanupLines = (result: CleanupResult): string =>
  [
    ...result.selected.map(cleanedLine),
    [
      result.dry_run ? "Dry run: nothing was removed." : "Cleanup.",
      `Retention period in days: ${result.retention_days}.`,
      `Selected: ${result.selected.length}.`,
      result.dry_run ? `Would delete: ${countOf(result, "would-delete")}.` : `Deleted: ${countOf(result, "deleted")}.`,
      `Absent: ${countOf(result, "absent")}.`,
      `Kept: ${countOf(result, "kept")}.`,
      `Failed: ${countOf(result, "failed")}.`,
      `Not old enough: ${result.not_old_enough}.`
    ].join(" ")
  ].join("\n")
