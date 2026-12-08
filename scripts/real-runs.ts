import { Predicate, Result, Schema } from "effect"
import { parse as parseToml } from "smol-toml"
import { gitHubIdentity } from "../src/config"
import { AUTH_MODES, PROVIDERS, type Route, routeOf } from "../src/routes"
import { ExecutorName, EXECUTORS, Harness, HARNESSES, isRunBuild, type RunBuild } from "../src/types"

export const FILE_OF_THE_REAL_RUNS = "evidence/real-runs.json"
export const PAGE_OF_THE_MATRIX = "docs/status.md"
export const PAGE_OF_THE_TARGETS = "docs/examples.md"
export const HEADING_OF_THE_MATRIX = "## Evidence matrix"

const SCHEMA_OF_THE_FILE = "ultrafuzz.real-runs.v1"
const SCHEMA_OF_A_RUN_RECORD = "ultrafuzz.run.v2"
const SCHEMA_OF_THE_STATUS_OUTPUT = "ultrafuzz.status.v2"
const DAY = /^\d{4}-\d{2}-\d{2}$/
const COMMIT = /^[0-9a-f]{40,64}$/
const LENGTH_OF_A_DAY = "2026-01-01".length
const HEADING_OF_A_SECTION = /^## /
const TOML_BLOCK = /```toml\n([\s\S]*?)\n```/

const isADayOfTheCalendar = (text: string): boolean => {
  const time = Date.parse(`${text}T00:00:00Z`)
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text)
}

export const RealRun = Schema.Struct({
  date: Schema.String.check(Schema.isPattern(DAY)).check(Schema.makeFilter(isADayOfTheCalendar)),
  executor: ExecutorName,
  harness: Harness,
  provider: Schema.Literals(PROVIDERS),
  auth: Schema.Literals(AUTH_MODES),
  profile: Schema.String,
  target: Schema.String,
  status: Schema.Literals(["succeeded", "failed"]),
  end: Schema.Literals(["completed", "error", "timeout", "cancelled", "lost"]),
  build_commit: Schema.NullOr(Schema.String.check(Schema.isPattern(COMMIT)))
})
export type RealRun = typeof RealRun.Type

const RealRunsFile = Schema.fromJsonString(Schema.Struct({ schema: Schema.Literal(SCHEMA_OF_THE_FILE), runs: Schema.Array(RealRun) }))

const FieldsTakenFromARunRecord = Schema.Struct({
  schema: Schema.Literal(SCHEMA_OF_A_RUN_RECORD),
  source: Schema.Struct({ repository: Schema.String }),
  profile: Schema.Struct({ name: Schema.String }),
  harness: Schema.Struct({
    name: Harness,
    provider: Schema.optional(Schema.Literals(PROVIDERS)),
    auth: Schema.optional(Schema.Literals(AUTH_MODES))
  }),
  state: Schema.String,
  status: Schema.String,
  end: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  started_at: Schema.NullOr(Schema.String),
  executor: Schema.Struct({ name: ExecutorName }),
  ultrafuzz_build: Schema.optional(Schema.Unknown)
})
type FieldsTakenFromARunRecord = typeof FieldsTakenFromARunRecord.Type

const ExamplesOfThePage = Schema.Struct({ repositories: Schema.Record(Schema.String, Schema.Struct({ url: Schema.String })) })

const everyKeyIsKnown = { onExcessProperty: "error", errors: "all" } as const

const decodedFile = Schema.decodeUnknownResult(RealRunsFile, everyKeyIsKnown)
const decodedRealRun = Schema.decodeUnknownResult(RealRun, everyKeyIsKnown)
const takenFromARunRecord = Schema.decodeUnknownResult(FieldsTakenFromARunRecord)
const decodedExamples = Schema.decodeUnknownResult(ExamplesOfThePage)

export interface ExampleTarget {
  readonly alias: string
  readonly repository: string
}

export interface OfferedProfile {
  readonly name: string
  readonly harnesses: ReadonlyArray<Harness>
  readonly available: boolean
}

export interface Combination {
  readonly executor: ExecutorName
  readonly harness: Harness
  readonly provider: Route["provider"]
  readonly auth: Route["auth"]
  readonly profile: string
}

export interface Offered {
  readonly combinations: ReadonlyArray<Combination>
  readonly targets: ReadonlyArray<ExampleTarget>
}

interface PageAndBlock {
  readonly page: string
  readonly block: string
}

type Level = "run" | "profile" | "executor" | "none"

const NAME_OF_LEVEL: Readonly<Record<Level, string>> = { run: "Real run", profile: "Other profile", executor: "Other executor", none: "None" }

const MEANING_OF_LEVEL: Readonly<Record<Level, string>> = {
  run: "a real run of this combination ended with a report.",
  profile: "no real run of this combination ended with a report. A real run with the same executor, harness and auth mode did, with another profile.",
  executor: "no real run with this harness and this auth mode ended with a report on this executor. One did on another executor.",
  none: "no real run with this harness and this auth mode ended with a report."
}

const LEVELS: ReadonlyArray<Level> = ["run", "profile", "executor", "none"]

export const realRunsIn = (text: string): Result.Result<ReadonlyArray<RealRun>, string> => {
  const decoded = decodedFile(text)
  return Result.isSuccess(decoded) ? Result.succeed(decoded.success.runs) : Result.fail(`${FILE_OF_THE_REAL_RUNS} does not decode: ${decoded.failure.message}`)
}

const inKeyOrder = (run: RealRun): RealRun => ({
  date: run.date,
  executor: run.executor,
  harness: run.harness,
  provider: run.provider,
  auth: run.auth,
  profile: run.profile,
  target: run.target,
  status: run.status,
  end: run.end,
  build_commit: run.build_commit
})

const lineOf = (run: RealRun): string => `    ${JSON.stringify(inKeyOrder(run))}`

export const textOfRealRuns = (runs: ReadonlyArray<RealRun>): string =>
  `{\n  "schema": ${JSON.stringify(SCHEMA_OF_THE_FILE)},\n  "runs": [\n${runs.map(lineOf).join(",\n")}\n  ]\n}\n`

export const exampleTargetsIn = (page: string): ReadonlyArray<ExampleTarget> => {
  const decoded = decodedExamples(parseToml(TOML_BLOCK.exec(page)?.[1] ?? ""))
  return Result.isSuccess(decoded) ? Object.entries(decoded.success.repositories).map(([alias, { url }]) => ({ alias, repository: url })) : []
}

const routesOf = (harness: Harness): ReadonlyArray<Route> =>
  AUTH_MODES.flatMap((auth) => {
    const route = routeOf({ harness, auth })
    return Result.isSuccess(route) ? [route.success] : []
  })

export const combinationsOf = (profiles: ReadonlyArray<OfferedProfile>): ReadonlyArray<Combination> =>
  EXECUTORS.flatMap((executor) =>
    HARNESSES.flatMap((harness) =>
      routesOf(harness).flatMap((route) =>
        profiles
          .filter((profile) => profile.available && profile.harnesses.includes(harness))
          .map((profile) => ({ executor, harness, provider: route.provider, auth: route.auth, profile: profile.name }))
      )
    )
  )

const isOnRoute = (combination: Combination) => (run: RealRun): boolean =>
  run.harness === combination.harness && run.provider === combination.provider && run.auth === combination.auth

const isOf = (combination: Combination) => (run: RealRun): boolean =>
  isOnRoute(combination)(run) && run.executor === combination.executor && run.profile === combination.profile

export const refusalOf = (run: RealRun, offered: Offered): string | undefined => {
  if (!offered.combinations.some((combination) => isOf(combination)(run))) {
    return `No launch accepts the combination of the executor ${run.executor}, the harness ${run.harness} on ${run.provider} with the auth mode ${run.auth}, and the profile ${run.profile}.`
  }
  if (!offered.targets.some((target) => target.alias === run.target)) return `The target ${run.target} is no alias of ${PAGE_OF_THE_TARGETS}.`
  return undefined
}

const routeOfRecord = (harness: FieldsTakenFromARunRecord["harness"]): Result.Result<Route, string> => {
  const offered = routesOf(harness.name)
  const route = harness.auth === undefined ? (offered.length === 1 ? offered[0] : undefined) : offered.find((candidate) => candidate.auth === harness.auth)
  if (route === undefined) {
    return Result.fail(
      harness.auth === undefined
        ? `The record names no auth mode, and the harness ${harness.name} has more than one. A record from before the model routes does not say which provider the run used.`
        : `The harness ${harness.name} does not offer the auth mode ${harness.auth}.`
    )
  }
  if (harness.provider !== undefined && harness.provider !== route.provider) {
    return Result.fail(`The record names the provider ${harness.provider}, and the harness ${harness.name} runs on ${route.provider}.`)
  }
  return Result.succeed(route)
}

const commitOfCleanBundle = (program: RunBuild["command_line"]): string | undefined =>
  program.kind === "bundle" && program.commit !== null && program.tree === "clean" ? program.commit : undefined

const buildCommitOf = (build: unknown): string | null => {
  if (!isRunBuild(build)) return null
  const commit = commitOfCleanBundle(build.command_line)
  if (commit === undefined) return null
  return build.worker === undefined || commitOfCleanBundle(build.worker) === commit ? commit : null
}

const recordIn = (stored: unknown): unknown =>
  Predicate.hasProperty(stored, "schema") && stored.schema === SCHEMA_OF_THE_STATUS_OUTPUT && Predicate.hasProperty(stored, "run") ? stored.run : stored

export const reducedRun = (stored: unknown, targets: ReadonlyArray<ExampleTarget>): Result.Result<RealRun, string> => {
  const taken = takenFromARunRecord(recordIn(stored))
  if (Result.isFailure(taken)) return Result.fail(`This is no run record and no JSON output of status: ${taken.failure.message}`)
  const record = taken.success
  if (record.state !== "finished") return Result.fail(`The run has the state ${record.state}. Add it when it has finished.`)
  const route = routeOfRecord(record.harness)
  if (Result.isFailure(route)) return Result.fail(route.failure)
  const identity = gitHubIdentity(record.source.repository)
  const target = targets.find((example) => identity !== undefined && gitHubIdentity(example.repository) === identity)
  if (target === undefined) {
    return Result.fail(`The repository of the run is no example target of ${PAGE_OF_THE_TARGETS}. The file names a target only by its alias on that page.`)
  }
  const reduced = decodedRealRun({
    date: (record.started_at ?? record.created_at).slice(0, LENGTH_OF_A_DAY),
    executor: record.executor.name,
    harness: record.harness.name,
    provider: route.success.provider,
    auth: route.success.auth,
    profile: record.profile.name,
    target: target.alias,
    status: record.status,
    end: record.end,
    build_commit: buildCommitOf(record.ultrafuzz_build)
  })
  return Result.isSuccess(reduced) ? Result.succeed(reduced.success) : Result.fail(`The record of a finished run does not give a record of the file: ${reduced.failure.message}`)
}

export const isInTheFile = (runs: ReadonlyArray<RealRun>, run: RealRun): boolean => runs.some((other) => lineOf(other) === lineOf(run))

const numberOf = (count: number, noun: string): string => `${count === 0 ? "no" : String(count)} ${noun}${count === 1 ? "" : "s"}`

const inCode = (text: string): string => `\`${text}\``

const sorted = (texts: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(texts)].sort()

const levelOf = (combination: Combination, withReport: ReadonlyArray<RealRun>): Level => {
  const onRoute = withReport.filter(isOnRoute(combination))
  if (onRoute.some(isOf(combination))) return "run"
  if (onRoute.some((run) => run.executor === combination.executor)) return "profile"
  return onRoute.length > 0 ? "executor" : "none"
}

const rowOf = (runs: ReadonlyArray<RealRun>) => (combination: Combination): string => {
  const withReport = runs.filter((run) => run.status === "succeeded")
  const ofThisOne = withReport.filter(isOf(combination))
  const withoutReport = runs.filter(isOf(combination)).length - ofThisOne.length
  const cells = [
    inCode(combination.executor),
    inCode(combination.harness),
    inCode(combination.provider),
    inCode(combination.auth),
    inCode(combination.profile),
    withoutReport === 0 ? String(ofThisOne.length) : `${ofThisOne.length}, and ${withoutReport} without a report`,
    sorted(ofThisOne.map((run) => run.target)).map(inCode).join(", ") || "none",
    sorted(ofThisOne.map((run) => run.date)).at(-1) ?? "none",
    NAME_OF_LEVEL[levelOf(combination, withReport)]
  ]
  return `| ${cells.join(" | ")} |`
}

const sentencesAbout = (runs: ReadonlyArray<RealRun>): string => {
  const days = sorted(runs.map((run) => run.date))
  const first = days[0]
  const last = days.at(-1)
  const withReport = runs.filter((run) => run.status === "succeeded").length
  const withCommit = runs.filter((run) => run.build_commit !== null).length
  const span = first === undefined || last === undefined ? "" : first === last ? `, of ${first}` : `, from ${first} to ${last}`
  const holds = `The file holds ${numberOf(runs.length, "real run")}${span}.`
  if (runs.length === 0) return holds
  return [
    holds,
    "Each is a run on one of the [example targets](examples.md).",
    `${withReport} of ${runs.length} ended with a report: the record has the status \`succeeded\`.`,
    withCommit === 0 ? "No record names the commit of its build." : `${withCommit} of ${runs.length} records name the commit of their build.`
  ].join(" ")
}

const countsBy = (name: (combination: Combination) => string) => (runs: ReadonlyArray<RealRun>, combinations: ReadonlyArray<Combination>): string =>
  [...new Set(combinations.map(name))]
    .map((group) => `${group} ${runs.filter((run) => combinations.some((combination) => name(combination) === group && isOf(combination)(run))).length}`)
    .join(", ")

const countsByExecutor = countsBy((combination) => inCode(combination.executor))

const countsByRoute = countsBy((combination) => `${inCode(combination.harness)} with ${inCode(combination.auth)}`)

export const blockOfTheMatrix = (runs: ReadonlyArray<RealRun>, combinations: ReadonlyArray<Combination>): string => {
  const withReport = runs.filter((run) => run.status === "succeeded")
  return [
    `\`bun run evidence:page\` writes this section from \`${FILE_OF_THE_REAL_RUNS}\`. Do not edit it by hand: \`bun run check\` fails when the section and the file differ. [Development and tests](development.md#the-evidence-matrix) says how to add a run.`,
    "",
    `A real run is a run with a real model on a real executor. ${sentencesAbout(runs)}`,
    "",
    `Real runs with a report for each executor: ${countsByExecutor(withReport, combinations)}. For each harness and auth mode: ${countsByRoute(withReport, combinations)}.`,
    "",
    "The table has one row for each combination of executor, harness, auth mode and profile that a launch accepts. The column \"Evidence\" holds one of four levels:",
    "",
    ...LEVELS.map((level) => `- **${NAME_OF_LEVEL[level]}**: ${MEANING_OF_LEVEL[level]}`),
    "",
    "The table counts real runs only. It does not say what a test covers: see [What the tests cover](#what-the-tests-cover).",
    "",
    "| Executor | Harness | Provider | Auth mode | Profile | Real runs with a report | Targets | Last real run | Evidence |",
    "|---|---|---|---|---|---|---|---|---|",
    ...combinations.map(rowOf(runs))
  ].join("\n")
}

const boundsOfTheBlock = (lines: ReadonlyArray<string>): { readonly start: number; readonly end: number } | undefined => {
  const heading = lines.indexOf(HEADING_OF_THE_MATRIX)
  if (heading < 0) return undefined
  const next = lines.findIndex((line, index) => index > heading && HEADING_OF_A_SECTION.test(line))
  return { start: heading + 1, end: next < 0 ? lines.length : next }
}

export const blockWrittenIn = (page: string): string | undefined => {
  const lines = page.split("\n")
  const bounds = boundsOfTheBlock(lines)
  return bounds === undefined ? undefined : lines.slice(bounds.start, bounds.end).join("\n").trim()
}

export const pageWithBlock = ({ page, block }: PageAndBlock): string | undefined => {
  const lines = page.split("\n")
  const bounds = boundsOfTheBlock(lines)
  return bounds === undefined ? undefined : [...lines.slice(0, bounds.start), "", block, "", ...lines.slice(bounds.end)].join("\n")
}
