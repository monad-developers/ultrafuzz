import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { Effect, Layer, Result } from "effect"
import { ProfileCatalog } from "../src/profiles"
import {
  blockOfTheMatrix,
  combinationsOf,
  exampleTargetsIn,
  FILE_OF_THE_REAL_RUNS,
  HEADING_OF_THE_MATRIX,
  isInTheFile,
  type Offered,
  PAGE_OF_THE_MATRIX,
  PAGE_OF_THE_TARGETS,
  pageWithBlock,
  type RealRun,
  realRunsIn,
  reducedRun,
  refusalOf,
  textOfRealRuns
} from "./real-runs"

const USAGE = [
  "Usage: bun scripts/evidence.ts add <run.json | -> [--again]",
  "       bun scripts/evidence.ts page"
].join("\n")
const PROFILES = "profiles"
const STANDARD_INPUT = "-"
const SWITCH_FOR_AN_EQUAL_RECORD = "--again"
const REFUSED = 1

const refuse: (sentence: string) => never = (sentence) => {
  process.stderr.write(`${sentence}\n`)
  process.exit(REFUSED)
}

const say = (sentence: string): void => {
  process.stdout.write(`${sentence}\n`)
}

const textOf = (path: string): string => readFileSync(resolve(path), "utf8")

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return refuse("The input is no JSON text.")
  }
}

const offeredByThisTree = async (): Promise<Offered> => {
  const catalog = Layer.provide(ProfileCatalog.at(resolve(PROFILES)), BunFileSystem.layer)
  const profiles = await Effect.runPromise(Effect.provide(ProfileCatalog.use((service) => service.list), catalog))
  return { combinations: combinationsOf(profiles), targets: exampleTargetsIn(textOf(PAGE_OF_THE_TARGETS)) }
}

const runsOfTheFile = (offered: Offered): ReadonlyArray<RealRun> => {
  const runs = realRunsIn(textOf(FILE_OF_THE_REAL_RUNS))
  if (Result.isFailure(runs)) return refuse(runs.failure)
  for (const [index, run] of runs.success.entries()) {
    const refusal = refusalOf(run, offered)
    if (refusal !== undefined) refuse(`Record ${index + 1} of ${FILE_OF_THE_REAL_RUNS}: ${refusal}`)
  }
  return runs.success
}

const pageFor = (runs: ReadonlyArray<RealRun>, offered: Offered): string =>
  pageWithBlock({ page: textOf(PAGE_OF_THE_MATRIX), block: blockOfTheMatrix(runs, offered.combinations) })
    ?? refuse(`${PAGE_OF_THE_MATRIX} has no line "${HEADING_OF_THE_MATRIX}".`)

const add = async (words: ReadonlyArray<string>): Promise<void> => {
  const [source, ...others] = words.filter((word) => word !== SWITCH_FOR_AN_EQUAL_RECORD)
  if (source === undefined || others.length > 0) refuse(USAGE)
  const offered = await offeredByThisTree()
  const runs = runsOfTheFile(offered)
  const reduced = reducedRun(parsed(source === STANDARD_INPUT ? await Bun.stdin.text() : textOf(source)), offered.targets)
  if (Result.isFailure(reduced)) refuse(reduced.failure)
  const run = reduced.success
  const refusal = refusalOf(run, offered)
  if (refusal !== undefined) refuse(refusal)
  if (isInTheFile(runs, run) && !words.includes(SWITCH_FOR_AN_EQUAL_RECORD)) {
    refuse(`${FILE_OF_THE_REAL_RUNS} holds an equal record. The file has no run ID, so it cannot tell a second run from the same run. Give ${SWITCH_FOR_AN_EQUAL_RECORD} to add a second run.`)
  }
  const all = [...runs, run]
  const written = pageFor(all, offered)
  writeFileSync(resolve(FILE_OF_THE_REAL_RUNS), textOfRealRuns(all))
  writeFileSync(resolve(PAGE_OF_THE_MATRIX), written)
  say(`Added record ${all.length} to ${FILE_OF_THE_REAL_RUNS} and wrote the section of ${PAGE_OF_THE_MATRIX}:`)
  say(JSON.stringify(run))
}

const page = async (words: ReadonlyArray<string>): Promise<void> => {
  if (words.length > 0) refuse(USAGE)
  const offered = await offeredByThisTree()
  writeFileSync(resolve(PAGE_OF_THE_MATRIX), pageFor(runsOfTheFile(offered), offered))
  say(`Wrote the section of ${PAGE_OF_THE_MATRIX}.`)
}

const [command, ...words] = process.argv.slice(2)
if (command === "add") await add(words)
else if (command === "page") await page(words)
else refuse(USAGE)
