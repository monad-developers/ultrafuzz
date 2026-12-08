import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Result } from "effect"
import {
  blockOfTheMatrix,
  blockWrittenIn,
  type Combination,
  combinationsOf,
  type ExampleTarget,
  exampleTargetsIn,
  FILE_OF_THE_REAL_RUNS,
  HEADING_OF_THE_MATRIX,
  type Offered,
  PAGE_OF_THE_MATRIX,
  PAGE_OF_THE_TARGETS,
  pageWithBlock,
  type RealRun,
  realRunsIn,
  reducedRun,
  refusalOf,
  textOfRealRuns
} from "../scripts/real-runs"
import { Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import { finishedRecord } from "./support/artifacts"
import { commandLineRun, hostOfCommandTests, workspace, writeRecord } from "./support/commands"
import * as it from "./support/effect"
import { bundledProfiles, catalogAt, temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))
const withCommandLine = it.liveLayer(Layer.merge(hostOfCommandTests, Subprocess.layer))

const ROOT = resolve(import.meta.dir, "..")
const SCRIPT = resolve(import.meta.dir, "../scripts/evidence.ts")
const SLOW = 60_000

const textOf = Effect.fn("textOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(ROOT, path))
})

const offeredByThisTree = Effect.gen(function*() {
  const catalog = yield* catalogAt(bundledProfiles)
  const offered: Offered = { combinations: combinationsOf(yield* catalog.list), targets: exampleTargetsIn(yield* textOf(PAGE_OF_THE_TARGETS)) }
  return offered
})

const runsOfThisTree = Effect.gen(function*() {
  return Result.getOrThrow(realRunsIn(yield* textOf(FILE_OF_THE_REAL_RUNS)))
})

const targets: ReadonlyArray<ExampleTarget> = [
  { alias: "vault", repository: "example/vault" },
  { alias: "pool", repository: "https://github.com/example/pool" }
]

const profiles = [
  { name: "first", harnesses: ["opencode", "codex", "claude-code"] as const, available: true },
  { name: "second", harnesses: ["codex"] as const, available: true },
  { name: "third", harnesses: ["opencode"] as const, available: false }
]

const combinations = combinationsOf(profiles)

const offered: Offered = { combinations, targets }

const realRun = (changed: Partial<RealRun>): RealRun => ({
  date: "2026-11-03",
  executor: "modal",
  harness: "codex",
  provider: "openai",
  auth: "api-key",
  profile: "first",
  target: "vault",
  status: "succeeded",
  end: "completed",
  build_commit: null,
  ...changed
})

const recordOf = (changed: Partial<RunRecord>): RunRecord => ({ ...finishedRecord(), source: { repository: "example/vault", commit: "a".repeat(40) }, ...changed })

const fileWith = (run: object): string => JSON.stringify({ schema: "ultrafuzz.real-runs.v1", runs: [run] })

const refusalIn = <A>(result: Result.Result<A, string>): string => Result.isFailure(result) ? result.failure : ""

const rowsOf = (block: string): ReadonlyArray<string> => block.split("\n").filter((line) => line.startsWith("| `"))

const rowOf = (block: string, combination: Partial<Combination>): string =>
  rowsOf(block).find((row) => Object.values(combination).every((value) => row.includes(` \`${value}\` `))) ?? ""

const COMMIT = "c".repeat(40)
const OTHER_COMMIT = "d".repeat(40)
const cleanBundle = (commit: string) => ({ kind: "bundle", commit, tree: "clean" }) as const

live("the data file of the real runs decodes, and its text is the text that the script writes for its records", () =>
  Effect.gen(function*() {
    const text = yield* textOf(FILE_OF_THE_REAL_RUNS)
    const runs = realRunsIn(text)
    expect(refusalIn(runs)).toBe("")
    expect(textOfRealRuns(Result.getOrThrow(runs))).toBe(text)
  }))

live("each record of the data file names a combination that a launch accepts and a target of the examples page", () =>
  Effect.gen(function*() {
    const offeredHere = yield* offeredByThisTree
    expect(offeredHere.targets.length).toBeGreaterThan(0)
    expect((yield* runsOfThisTree).flatMap((run) => refusalOf(run, offeredHere) ?? [])).toEqual([])
  }))

live("the evidence matrix of the status page is the section that the generator writes for the data file", () =>
  Effect.gen(function*() {
    const page = yield* textOf(PAGE_OF_THE_MATRIX)
    const block = blockOfTheMatrix(yield* runsOfThisTree, (yield* offeredByThisTree).combinations)
    expect(blockWrittenIn(page)).toBe(block)
    expect(pageWithBlock({ page, block })).toBe(page)
  }))

live("the matrix of this tree has a row for each executor with each route of each harness and each bundled profile", () =>
  Effect.gen(function*() {
    const here = (yield* offeredByThisTree).combinations
    const names = (yield* (yield* catalogAt(bundledProfiles)).list).map((profile) => profile.name)
    expect(new Set(here.map((combination) => combination.profile))).toEqual(new Set(names))
    expect(new Set(here.map((combination) => combination.executor))).toEqual(new Set(["docker", "modal"]))
    expect(new Set(here.map((combination) => `${combination.harness} ${combination.provider} ${combination.auth}`))).toEqual(
      new Set(["opencode openrouter api-key", "codex openai api-key", "codex openai subscription", "claude-code anthropic api-key", "claude-code anthropic subscription"])
    )
    expect(new Set(here.map((combination) => JSON.stringify(combination))).size).toBe(here.length)
  }))

live("a profile gives a row only when it is available and only for a harness that it lists", () =>
  Effect.sync(() => {
    const ofModal = combinations.filter((combination) => combination.executor === "modal").map((combination) => `${combination.harness} ${combination.auth} ${combination.profile}`)
    expect(ofModal).toEqual([
      "claude-code api-key first",
      "claude-code subscription first",
      "opencode api-key first",
      "codex api-key first",
      "codex api-key second",
      "codex subscription first",
      "codex subscription second"
    ])
    expect(combinations.filter((combination) => combination.executor === "docker").length).toBe(ofModal.length)
  }))

live("the data file is refused when a record has a key that is no field of a record, a date that is no day, or another schema name", () =>
  Effect.sync(() => {
    expect(refusalIn(realRunsIn(fileWith(realRun({}))))).toBe("")
    expect(refusalIn(realRunsIn(fileWith({ ...realRun({}), model: "vendor/model" })))).toContain("model")
    expect(refusalIn(realRunsIn(fileWith({ ...realRun({}), id: "20261103-120000-aabbccdd" })))).toContain("id")
    expect(refusalIn(realRunsIn(fileWith(realRun({ date: "2026-11" }))))).toContain("date")
    expect(refusalIn(realRunsIn(fileWith(realRun({ date: "2026-13-01" }))))).toContain("date")
    expect(refusalIn(realRunsIn(fileWith(realRun({ date: "2026-02-29" }))))).toContain("date")
    expect(refusalIn(realRunsIn(fileWith(realRun({ date: "2028-02-29" }))))).toBe("")
    expect(refusalIn(realRunsIn(fileWith(realRun({ build_commit: "abc1234" }))))).toContain("build_commit")
    expect(refusalIn(realRunsIn(JSON.stringify({ schema: "ultrafuzz.real-runs.v0", runs: [] })))).toContain("schema")
    expect(refusalIn(realRunsIn(JSON.stringify({ schema: "ultrafuzz.real-runs.v1", runs: [], targets: {} })))).toContain("targets")
    expect(refusalIn(realRunsIn("no JSON"))).toContain("does not decode")
  }))

live("a record is refused when no launch accepts its combination or when its target is no alias of the examples page", () =>
  Effect.sync(() => {
    expect(refusalOf(realRun({}), offered)).toBeUndefined()
    expect(refusalOf(realRun({ harness: "opencode", provider: "openrouter", auth: "subscription" }), offered)).toContain("No launch accepts")
    expect(refusalOf(realRun({ provider: "openrouter" }), offered)).toContain("No launch accepts")
    expect(refusalOf(realRun({ harness: "opencode", provider: "openrouter", profile: "second" }), offered)).toContain("No launch accepts")
    expect(refusalOf(realRun({ harness: "opencode", provider: "openrouter", profile: "third" }), offered)).toContain("No launch accepts")
    expect(refusalOf(realRun({ profile: "unknown" }), offered)).toContain("No launch accepts")
    expect(refusalOf(realRun({ target: "example/vault" }), offered)).toBe("The target example/vault is no alias of docs/examples.md.")
  }))

live("a run record gives the ten fields of the data file and no other, also as the JSON output of status", () =>
  Effect.sync(() => {
    const record = recordOf({
      label: "private-label",
      harness: { name: "codex", model: "private-model", effort: "high", provider: "openai", auth: "subscription" },
      usage: { input_tokens: 10, output_tokens: 20, cost_usd: 12.5, cost_provenance: "private" },
      inputs: [{ name: "properties", path: "/run-data/reference/properties/report.md", sha256: "e".repeat(64), source_run: "20261103-110000-aabbccdd" }]
    })
    const expected: RealRun = {
      date: "2026-11-03",
      executor: "modal",
      harness: "codex",
      provider: "openai",
      auth: "subscription",
      profile: "v2/audit",
      target: "vault",
      status: "succeeded",
      end: "completed",
      build_commit: null
    }
    const reduced = Result.getOrThrow(reducedRun(record, targets))
    expect(reduced).toEqual(expected)
    expect(Object.keys(reduced)).toEqual(Object.keys(expected))
    expect(Result.getOrThrow(reducedRun({ schema: "ultrafuzz.status.v2", id: record.id, state: record.state, run: record }, targets))).toEqual(expected)
    expect(JSON.stringify(reduced)).not.toContain("private")
  }))

withCommandLine("the JSON output that the status command of this tree prints for a collected run gives the record of that run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    const id = finishedRecord().id
    const artifacts = join(home, "runs", id, "artifacts")
    const record = recordOf({
      harness: { name: "claude-code", model: "private-model", provider: "anthropic", auth: "api-key" },
      executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: "container-1" },
      collection: { state: "collected", path: artifacts, report: join(artifacts, "raw/report.md") },
      publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/baseline/runs/${id}`, pr_url: null }
    })
    yield* writeRecord(home, record)
    yield* fs.makeDirectory(join(artifacts, "raw"), { recursive: true })
    yield* fs.writeFileString(join(artifacts, "run.yml"), `id: ${id}\n`)
    yield* fs.writeFileString(join(artifacts, "raw/report.md"), "# Report\n")
    const shown = yield* commandLineRun(["status", id, "--json", "--home", home])
    expect({ code: shown.code, err: shown.err }).toEqual({ code: 0, err: "" })
    const output: unknown = JSON.parse(shown.out)
    expect(Result.getOrThrow(reducedRun(output, targets))).toEqual({
      date: "2026-11-03",
      executor: "docker",
      harness: "claude-code",
      provider: "anthropic",
      auth: "api-key",
      profile: "v2/audit",
      target: "vault",
      status: "succeeded",
      end: "completed",
      build_commit: null
    })
  }))

live("a failed run is reduced with its status and its end, and a run that never started has the day on which it was created", () =>
  Effect.sync(() => {
    const failed = recordOf({ status: "failed", end: "cancelled", started_at: null, created_at: "2026-12-01T23:59:59Z" })
    expect(Result.getOrThrow(reducedRun(failed, targets))).toMatchObject({ date: "2026-12-01", status: "failed", end: "cancelled" })
  }))

live("the target of a run is the alias of the example with the same GitHub repository, however the record writes the address", () =>
  Effect.sync(() => {
    const aliasOf = (repository: string) => Result.getOrThrow(reducedRun(recordOf({ source: { repository, commit: "a".repeat(40) } }), targets)).target
    expect(aliasOf("https://github.com/Example/Vault.git")).toBe("vault")
    expect(aliasOf("example/pool")).toBe("pool")
    expect(aliasOf("git@github.com:example/pool.git")).toBe("pool")
  }))

live("a run is not reduced when it has not finished, when its repository is no example, or when the text is no run record", () =>
  Effect.sync(() => {
    expect(refusalIn(reducedRun(recordOf({ state: "running", status: "pending", end: null }), targets))).toBe("The run has the state running. Add it when it has finished.")
    const elsewhere = refusalIn(reducedRun(recordOf({ source: { repository: "private-owner/private-name", commit: "a".repeat(40) } }), targets))
    expect(elsewhere).toBe("The repository of the run is no example target of docs/examples.md. The file names a target only by its alias on that page.")
    expect(refusalIn(reducedRun(recordOf({ source: { repository: "/home/user/vault", commit: "a".repeat(40) } }), targets))).toBe(elsewhere)
    expect(refusalIn(reducedRun({ schema: "ultrafuzz.error.v2", error: "Run not found" }, targets))).toContain("This is no run record and no JSON output of status")
    expect(refusalIn(reducedRun(recordOf({ status: "pending" }), targets))).toContain("status")
  }))

live("a record from before the model routes gives the one route of its harness, and is refused for a harness with more than one", () =>
  Effect.sync(() => {
    const old = (name: RunRecord["harness"]["name"]) => recordOf({ harness: { name, model: "model" } })
    expect(Result.getOrThrow(reducedRun(old("opencode"), targets))).toMatchObject({ harness: "opencode", provider: "openrouter", auth: "api-key" })
    expect(refusalIn(reducedRun(old("codex"), targets))).toContain("The record names no auth mode, and the harness codex has more than one.")
    expect(refusalIn(reducedRun(old("claude-code"), targets))).toContain("The record names no auth mode, and the harness claude-code has more than one.")
    const throughAnotherProvider = recordOf({ harness: { name: "codex", model: "model", provider: "openrouter", auth: "api-key" } })
    expect(refusalIn(reducedRun(throughAnotherProvider, targets))).toBe("The record names the provider openrouter, and the harness codex runs on openai.")
    const withoutSuchRoute = recordOf({ harness: { name: "opencode", model: "model", provider: "openrouter", auth: "subscription" } })
    expect(refusalIn(reducedRun(withoutSuchRoute, targets))).toBe("The harness opencode does not offer the auth mode subscription.")
  }))

live("the build commit is the commit of a bundle from a clean tree, and it is null when the command line or the worker is of another build", () =>
  Effect.sync(() => {
    const commitOf = (build: RunRecord["ultrafuzz_build"]) => Result.getOrThrow(reducedRun(recordOf({ ultrafuzz_build: build }), targets)).build_commit
    const worker_sha256 = "f".repeat(64)
    expect(commitOf({ command_line: cleanBundle(COMMIT), worker_sha256, worker: cleanBundle(COMMIT) })).toBe(COMMIT)
    expect(commitOf({ command_line: cleanBundle(COMMIT), worker_sha256 })).toBe(COMMIT)
    expect(commitOf({ command_line: cleanBundle(COMMIT), worker_sha256, worker: cleanBundle(OTHER_COMMIT) })).toBeNull()
    expect(commitOf({ command_line: cleanBundle(COMMIT), worker_sha256, worker: { kind: "bundle", commit: COMMIT, tree: "modified" } })).toBeNull()
    expect(commitOf({ command_line: { kind: "bundle", commit: COMMIT, tree: "modified" }, worker_sha256, worker: cleanBundle(COMMIT) })).toBeNull()
    expect(commitOf({ command_line: { kind: "source" }, worker_sha256, worker: cleanBundle(COMMIT) })).toBeNull()
    expect(commitOf({ command_line: { kind: "bundle", commit: null }, worker_sha256 })).toBeNull()
    expect(commitOf(undefined)).toBeNull()
  }))

live("a row counts the real runs of its combination that ended with a report, with their targets and the day of the last one", () =>
  Effect.sync(() => {
    const block = blockOfTheMatrix([
      realRun({ date: "2026-11-05", target: "vault" }),
      realRun({ date: "2026-11-07", target: "pool" }),
      realRun({ date: "2026-11-06", target: "pool" }),
      realRun({ date: "2026-11-09", target: "vault", status: "failed", end: "error" }),
      realRun({ date: "2026-11-08", profile: "second", status: "failed", end: "timeout" })
    ], combinations)
    expect(rowsOf(block).length).toBe(combinations.length)
    expect(rowOf(block, { executor: "modal", harness: "codex", auth: "api-key", profile: "first" })).toBe(
      "| `modal` | `codex` | `openai` | `api-key` | `first` | 3, and 1 without a report | `pool`, `vault` | 2026-11-07 | Real run |"
    )
    expect(rowOf(block, { executor: "modal", harness: "codex", auth: "api-key", profile: "second" })).toBe(
      "| `modal` | `codex` | `openai` | `api-key` | `second` | 0, and 1 without a report | none | none | Other profile |"
    )
    expect(block).toContain("The file holds 5 real runs, from 2026-11-05 to 2026-11-09.")
    expect(block).toContain("3 of 5 ended with a report")
    expect(block).toContain("for each executor: `docker` 0, `modal` 3.")
    expect(block).toContain("`codex` with `api-key` 3, `codex` with `subscription` 0.")
  }))

live("a row without a real run has the level of the nearest real run: another profile, another executor, or none", () =>
  Effect.sync(() => {
    const block = blockOfTheMatrix([realRun({}), realRun({ executor: "docker", harness: "opencode", provider: "openrouter", build_commit: COMMIT })], combinations)
    const levelOf = (combination: Partial<Combination>) => rowOf(block, combination).split(" | ").at(-1)
    expect(levelOf({ executor: "modal", harness: "codex", auth: "api-key", profile: "first" })).toBe("Real run |")
    expect(levelOf({ executor: "modal", harness: "codex", auth: "api-key", profile: "second" })).toBe("Other profile |")
    expect(levelOf({ executor: "docker", harness: "codex", auth: "api-key", profile: "first" })).toBe("Other executor |")
    expect(levelOf({ executor: "docker", harness: "codex", auth: "api-key", profile: "second" })).toBe("Other executor |")
    expect(levelOf({ executor: "modal", harness: "opencode", auth: "api-key", profile: "first" })).toBe("Other executor |")
    expect(levelOf({ executor: "modal", harness: "codex", auth: "subscription", profile: "first" })).toBe("None |")
    expect(levelOf({ executor: "docker", harness: "claude-code", auth: "api-key", profile: "first" })).toBe("None |")
    expect(block).toContain("1 of 2 records name the commit of their build.")
    expect(blockOfTheMatrix([realRun({})], combinations)).toContain("The file holds 1 real run, of 2026-11-03.")
    expect(blockOfTheMatrix([realRun({})], combinations)).toContain("No record names the commit of its build.")
    expect(blockOfTheMatrix([], combinations)).toContain("The file holds no real runs.")
  }))

live("the generator replaces the text between the heading of the matrix and the next heading of that level, and nothing else", () =>
  Effect.sync(() => {
    const page = ["# Page", "", "Before.", "", HEADING_OF_THE_MATRIX, "", "Old text.", "", "### Inside", "", "Old table.", "", "## After", "", "Kept."].join("\n")
    const written = pageWithBlock({ page, block: "New text." })
    expect(written).toBe(["# Page", "", "Before.", "", HEADING_OF_THE_MATRIX, "", "New text.", "", "## After", "", "Kept."].join("\n"))
    expect(blockWrittenIn(written ?? "")).toBe("New text.")
    expect(pageWithBlock({ page: written ?? "", block: "New text." })).toBe(written)
    expect(pageWithBlock({ page: ["# Page", "", HEADING_OF_THE_MATRIX, "", "Old text."].join("\n"), block: "New text." })).toBe(["# Page", "", HEADING_OF_THE_MATRIX, "", "New text.", ""].join("\n"))
    expect(pageWithBlock({ page: "# Page\n\n## Another section\n", block: "New text." })).toBeUndefined()
    expect(blockWrittenIn("# Page\n")).toBeUndefined()
  }))

const treeWith = Effect.fn("treeWith")(function*(runs: ReadonlyArray<RealRun>) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* temporaryDirectory
  const files = {
    [FILE_OF_THE_REAL_RUNS]: textOfRealRuns(runs),
    [PAGE_OF_THE_MATRIX]: ["# Status", "", HEADING_OF_THE_MATRIX, "", "Not written yet.", "", "## Not proven", "", "Kept."].join("\n"),
    [PAGE_OF_THE_TARGETS]: ["# Examples", "", "```toml", "[repositories.vault]", 'url = "example/vault"', 'revision = "main"', "```", ""].join("\n"),
    "profiles/first/profile.json": JSON.stringify({ name: "first", description: "A profile.", harnesses: ["opencode", "codex"], available: true }),
    "run.json": JSON.stringify(recordOf({ label: "private-label", profile: { name: "first", sha256: "b".repeat(64) }, harness: { name: "opencode", model: "private-model" } }))
  }
  for (const [path, text] of Object.entries(files)) {
    yield* fs.makeDirectory(dirname(join(root, path)), { recursive: true })
    yield* fs.writeFileString(join(root, path), text)
  }
  return root
})

const scriptIn = Effect.fn("scriptIn")(function*(root: string, call: { readonly args: ReadonlyArray<string>; readonly input?: string }) {
  const fs = yield* FileSystem.FileSystem
  const result = yield* (yield* Subprocess).run([process.execPath, SCRIPT, ...call.args], { cwd: root, input: call.input ?? "" })
  return {
    code: result.ending._tag === "Exited" ? result.ending.code : -1,
    out: result.stdout,
    err: result.stderr,
    file: yield* fs.readFileString(join(root, FILE_OF_THE_REAL_RUNS)),
    page: yield* fs.readFileString(join(root, PAGE_OF_THE_MATRIX))
  }
})

const added: RealRun = {
  date: "2026-11-03",
  executor: "modal",
  harness: "opencode",
  provider: "openrouter",
  auth: "api-key",
  profile: "first",
  target: "vault",
  status: "succeeded",
  end: "completed",
  build_commit: null
}

live("the add command appends the reduced record of a run and writes the section of the page, and refuses an equal record until it is told that the run is another one", () =>
  Effect.gen(function*() {
    const root = yield* treeWith([])
    const first = yield* scriptIn(root, { args: ["add", "run.json"] })
    expect(first.err).toBe("")
    expect(first.code).toBe(0)
    expect(first.file).toBe(textOfRealRuns([added]))
    expect(first.file).not.toContain("private")
    expect(first.page).toContain("| `modal` | `opencode` | `openrouter` | `api-key` | `first` | 1 | `vault` | 2026-11-03 | Real run |")
    expect(first.page).toContain("## Not proven\n\nKept.")
    expect(first.page).not.toContain("Not written yet.")
    const again = yield* scriptIn(root, { args: ["add", "run.json"] })
    expect(again.code).toBe(1)
    expect(again.err).toContain("holds an equal record")
    expect(again.file).toBe(first.file)
    expect(again.page).toBe(first.page)
    const second = yield* scriptIn(root, { args: ["add", "run.json", "--again"] })
    expect(second.code).toBe(0)
    expect(second.file).toBe(textOfRealRuns([added, added]))
    expect(second.page).toContain("| `modal` | `opencode` | `openrouter` | `api-key` | `first` | 2 | `vault` | 2026-11-03 | Real run |")
  }), SLOW)

live("the add command reads the JSON output of status from the standard input", () =>
  Effect.gen(function*() {
    const root = yield* treeWith([])
    const run = recordOf({ profile: { name: "first", sha256: "b".repeat(64) }, harness: { name: "codex", model: "private-model", provider: "openai", auth: "api-key" } })
    const result = yield* scriptIn(root, { args: ["add", "-"], input: JSON.stringify({ schema: "ultrafuzz.status.v2", run }) })
    expect(result.err).toBe("")
    expect(result.file).toBe(textOfRealRuns([{ ...added, harness: "codex", provider: "openai" }]))
  }), SLOW)

live("the add command changes no file when the run is refused: a profile that no launch accepts, a run that has not finished, a text that is no JSON", () =>
  Effect.gen(function*() {
    const root = yield* treeWith([added])
    const before = yield* scriptIn(root, { args: ["page"] })
    expect(before.code).toBe(0)
    const refusedWith = Effect.fn("refusedWith")(function*(input: string) {
      const result = yield* scriptIn(root, { args: ["add", "-"], input })
      expect({ code: result.code, out: result.out, file: result.file, page: result.page }).toEqual({ code: 1, out: "", file: before.file, page: before.page })
      return result.err
    })
    expect(yield* refusedWith(JSON.stringify(recordOf({})))).toContain("No launch accepts the combination")
    expect(yield* refusedWith(JSON.stringify(recordOf({ state: "running", status: "pending", end: null })))).toBe("The run has the state running. Add it when it has finished.\n")
    expect(yield* refusedWith("not JSON")).toBe("The input is no JSON text.\n")
    expect((yield* scriptIn(root, { args: [] })).code).toBe(1)
    expect((yield* scriptIn(root, { args: ["add"] })).err).toContain("Usage:")
  }), SLOW)

live("the page command refuses a data file with a record that no launch accepts, and a page without the heading of the matrix", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const unknown = yield* scriptIn(yield* treeWith([{ ...added, profile: "gone" }]), { args: ["page"] })
    expect(unknown.code).toBe(1)
    expect(unknown.err).toContain("Record 1 of evidence/real-runs.json: No launch accepts the combination")
    expect(unknown.page).toContain("Not written yet.")
    const root = yield* treeWith([added])
    yield* fs.writeFileString(join(root, PAGE_OF_THE_MATRIX), "# Status\n")
    const withoutHeading = yield* scriptIn(root, { args: ["page"] })
    expect(withoutHeading.code).toBe(1)
    expect(withoutHeading.err).toBe('docs/status.md has no line "## Evidence matrix".\n')
    expect(withoutHeading.page).toBe("# Status\n")
    const notAdded = yield* scriptIn(root, { args: ["add", "run.json", "--again"] })
    expect(notAdded.code).toBe(1)
    expect(notAdded.file).toBe(textOfRealRuns([added]))
  }), SLOW)
