import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Clock, Deferred, Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect"
import { FirstRetryDelayMs, HostEnvironment } from "../src/engine"
import { CredentialsNotFound, type Executor, ExecutorFailure, ExecutorRegistry, type Observation, type StoreIdentity } from "../src/executor"
import { signalExitCode, type StopSignal } from "../src/runtime"
import { exitCode, Subprocess } from "../src/subprocess"
import type { ExecutorName, RunRecord } from "../src/types"
import { executorWith, MODAL_TABLE } from "./support/cloud"
import {
  commandLineRun,
  executorThat,
  hostOfCommandTests,
  KEY_VARIABLE,
  publicationFails,
  publisherThat,
  refusal,
  refusalAsJson,
  STORE_FAILURE,
  workspace,
  writeRecord
} from "./support/commands"
import * as it from "./support/effect"
import { fixtureGit } from "./support/git"
import { withEnvironment } from "./support/host-tools"
import { memberAt, objectAt, objectIn } from "./support/json"
import { heldByAnotherProcess } from "./support/lock-holder"
import { mergedResultsDiffer } from "./support/publication"
import { stopOn } from "./support/stop"
import { TestTime } from "./support/time"
import { registryAt } from "./support/workspace"

const host = Layer.merge(hostOfCommandTests, Subprocess.layer)
const live = it.liveLayer(host)
const timed = it.layer(host)

const id = "20261103-120000-aabbccdd"
const second = "20261103-130000-11223344"
const third = "20261103-140000-55667788"
const unknown = "20200101-000000-00000000"
const repository = "https://github.com/example/source"
const otherRepository = "https://github.com/example/other"
const pullRequest = "https://github.com/owner/results/pull/7"

const cli = (home: string, ...args: ReadonlyArray<string>) => commandLineRun([...args, "--home", home])

const packageOf = (home: string, run = id): string => join(home, "runs", run, "artifacts")

const reportOf = (home: string, run = id): string => join(packageOf(home, run), "raw/report.md")

const linesOf = (out: string) => out.trimEnd().split("\n").map((line) => objectIn(line))

const finished = (home: string, changes: Partial<RunRecord> = {}): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id,
  label: "baseline",
  ultrafuzz_version: "0.2.0",
  source: { repository, commit: "a".repeat(40) },
  profile: { name: "v2/pareto", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "finished",
  status: "succeeded",
  end: "completed",
  exit_code: 0,
  created_at: "2026-11-03T12:00:00Z",
  started_at: "2026-11-03T12:00:01Z",
  finished_at: "2026-11-03T13:00:00Z",
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: "container-1" },
  collection: { state: "collected", path: packageOf(home), report: reportOf(home) },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/baseline/runs/${id}`, pr_url: null },
  ...changes
})

const settledRun = Effect.fn("settledRun")(function*(home: string, changes: Partial<RunRecord> = {}) {
  const fs = yield* FileSystem.FileSystem
  const record = finished(home, changes)
  yield* writeRecord(home, record)
  yield* fs.makeDirectory(join(packageOf(home), "raw"), { recursive: true })
  yield* fs.writeFileString(join(packageOf(home), "run.yml"), `id: ${id}\n`)
  yield* fs.writeFileString(reportOf(home), "# Report\n")
  return record
})

const NOT_ENDED = { status: "pending", end: null, exit_code: null, finished_at: null, collection: { state: "pending", path: null, report: null } } as const

const FAILED_BEFORE = { state: "failed", path: null, report: null, error: "earlier failure" } as const

const publicationTo = (state: "pending" | "published" | "failed", more: { readonly pr_url?: string; readonly error?: string } = {}): RunRecord["publication"] => ({
  state,
  repository: "owner/results",
  branch: `ultrafuzz/${id}`,
  path: `attempts/baseline/runs/${id}`,
  pr_url: null,
  ...more
})

const runningRuns = Effect.fn("runningRuns")(function*(home: string) {
  const running = { ...NOT_ENDED, state: "running", label: "nightly" } as const
  yield* writeRecord(home, { ...finished(home), ...running, id: second, created_at: "2026-11-03T13:00:00Z" })
  yield* writeRecord(home, { ...finished(home), ...running, id: third, created_at: "2026-11-03T14:00:00Z", source: { repository: otherRepository, commit: "c".repeat(40) } })
})

const downloaded = (destination: string, report?: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(join(destination, "raw/profile"), { recursive: true })
    yield* fs.writeFileString(join(destination, "prompt.txt"), "Audit this source.")
    yield* fs.writeFileString(join(destination, "raw/transcript.jsonl"), '{"text":"work"}\n')
    yield* fs.writeFileString(join(destination, "raw/profile/prompt.mdx"), "Audit.")
    if (report !== undefined) yield* fs.writeFileString(join(destination, "raw/report.md"), report)
    return []
  }).pipe(Effect.orDie, Effect.provide(BunFileSystem.layer))

const ALIVE: Observation = { _tag: "Alive", runtimeId: "container-1" }

const completed = (record: RunRecord): Observation => ({
  _tag: "Completed",
  record: { ...record, state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: "2026-11-03T15:00:00Z" }
})

const endedRuns = (seen: { readonly withoutReport?: ReadonlyArray<string>; readonly observed?: (record: RunRecord) => Effect.Effect<unknown> } = {}) =>
  executorThat({
    observe: (record) => Effect.as(seen.observed?.(record) ?? Effect.void, completed(record)),
    downloadOutputs: ({ record, destination }) => downloaded(destination, seen.withoutReport?.includes(record.id) ? undefined : "# Report\n")
  })

const endedRunsWithoutStore = executorThat({ observe: (record) => Effect.succeed(completed(record)) })

const connectionLost = Effect.fail(new ExecutorFailure({ cause: new Error("connection lost") }))

live("status, wait, collect and list show where the local report is", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const record = yield* settledRun(home)
    const report = reportOf(home)
    for (const command of ["status", "wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${report}\n` })
      const json = objectIn((yield* cli(home, command, id, "--json")).out)
      expect(json).toMatchObject({
        schema: `ultrafuzz.${command}.v2`,
        id,
        executor: "docker",
        collection: "collected",
        publication: "disabled",
        package_path: packageOf(home),
        report_path: report,
        pr_url: null
      })
      expect(memberAt(json, "run", "collection", "report")).toBe(report)
    }
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  ${report}\n`)
    expect(memberAt(JSON.parse((yield* cli(home, "list", "--json")).out), "runs", 0, "collection")).toEqual(record.collection)
  }))

const openaiRoute = { provider: "openai", auth: "api-key" } as const

live("status shows the provider and the auth mode of a run whose record holds them, in one line after the summary, and wait, collect and list do not", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const record = yield* settledRun(home, { harness: { name: "codex", model: "gpt-example", ...openaiRoute } })
    const report = reportOf(home)
    expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nModel route: openai, api-key\nReport: ${report}\n` })
    for (const command of ["wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${report}\n` })
    }
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  ${report}\n`)
    for (const command of ["status", "wait", "collect"]) {
      const json = objectIn((yield* cli(home, command, id, "--json")).out)
      expect(Object.keys(json)).toEqual(["schema", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "run"])
      expect(memberAt(json, "run", "harness")).toEqual(record.harness)
    }
  }))

live("status shows no route line for a run whose record has no provider or no auth mode, and a failed run shows the route before its error", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home)
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n`)
    yield* writeRecord(home, { ...finished(home), harness: { name: "codex", model: "gpt-example", provider: "openai" } })
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n`)
    const { harness: _absent, ...withoutHarness } = finished(home)
    yield* (yield* FileSystem.FileSystem).writeFileString(join(home, "runs", id, "run.json"), JSON.stringify(withoutHarness))
    expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n` })
    yield* writeRecord(home, { ...finished(home), harness: { name: "claude-code", model: "sonnet", provider: "anthropic", auth: "subscription" }, error: "the harness said no" })
    expect((yield* cli(home, "status", id)).out).toBe(
      `${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nError: the harness said no\nReport: ${reportOf(home)}\n`
    )
  }))

const CLAUDE_USAGE = { input_tokens: 6, output_tokens: 3, cost_usd: 1.234, cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate" }

const subscribed = { name: "claude-code", model: "sonnet", provider: "anthropic", auth: "subscription" } as const

live("status shows the cost of a subscription run as an estimate, in one line after the route, and wait, collect, list and the JSON output do not change", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const record = yield* settledRun(home, { harness: subscribed, usage: CLAUDE_USAGE })
    const report = reportOf(home)
    expect(yield* cli(home, "status", id)).toEqual({
      code: 0,
      err: "",
      out: `${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nCost: ≈ $1.23 (subscription estimate)\nReport: ${report}\n`
    })
    for (const command of ["wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${report}\n` })
    }
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  ${report}\n`)
    for (const command of ["status", "wait", "collect"]) {
      const json = objectIn((yield* cli(home, command, id, "--json")).out)
      expect(Object.keys(json)).toEqual(["schema", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "run"])
      expect(memberAt(json, "run", "usage")).toEqual(record.usage)
    }
  }))

live("status shows no cost line for a subscription run without a cost, for a run with an API key and for a record without a route, and never a cost of zero", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const report = reportOf(home)
    const withoutCost = `${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nReport: ${report}\n`
    yield* settledRun(home, { harness: subscribed, usage: { ...CLAUDE_USAGE, cost_usd: null } })
    expect((yield* cli(home, "status", id)).out).toBe(withoutCost)
    yield* writeRecord(home, finished(home, { harness: subscribed, usage: { ...CLAUDE_USAGE, cost_usd: 0 } }))
    expect((yield* cli(home, "status", id)).out).toBe(withoutCost)
    yield* writeRecord(home, finished(home, { harness: { ...subscribed, auth: "api-key" }, usage: CLAUDE_USAGE }))
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nModel route: anthropic, api-key\nReport: ${report}\n`)
    yield* writeRecord(home, finished(home, { usage: CLAUDE_USAGE }))
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nReport: ${report}\n`)
    yield* writeRecord(home, finished(home, { harness: subscribed, usage: { ...CLAUDE_USAGE, cost_usd: 0.005 } }))
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nCost: ≈ $0.01 (subscription estimate)\nReport: ${report}\n`)
    yield* writeRecord(home, finished(home, { harness: subscribed, usage: { ...CLAUDE_USAGE, cost_usd: 0.004 } }))
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nCost: < $0.01 (subscription estimate)\nReport: ${report}\n`)
  }))

live("status shows a Codex run on a ChatGPT subscription with its route and no cost line, as it shows a Claude subscription run that has no estimate", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const report = reportOf(home)
    const usage = { input_tokens: 1000, output_tokens: 100, cost_usd: null, cost_provenance: "ChatGPT subscription; no charge per token; token counts from the native rollouts." }
    const record = yield* settledRun(home, { harness: { name: "codex", model: "gpt-example", provider: "openai", auth: "subscription" }, usage })
    expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nModel route: openai, subscription\nReport: ${report}\n` })
    expect(memberAt(JSON.parse((yield* cli(home, "status", id, "--json")).out), "run", "usage")).toEqual(record.usage)
  }))

const COMMIT = "0123456789abcdef0123456789abcdef01234567"

const OTHER_COMMIT = "89abcdef0123456789abcdef0123456789abcdef"

const WORKER_SHA256 = "fedcba9876543210".repeat(4)

const BUILT = { kind: "bundle", commit: COMMIT, tree: "clean" } as const

live("status shows the build of ultrafuzz of a run in one line after the route and the cost, with twelve characters of each commit and of the digest, and wait, collect and list do not", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const ultrafuzz_build = { command_line: BUILT, worker_sha256: WORKER_SHA256, worker: BUILT }
    yield* settledRun(home, { harness: subscribed, usage: CLAUDE_USAGE, ultrafuzz_build })
    const report = reportOf(home)
    expect(yield* cli(home, "status", id)).toEqual({
      code: 0,
      err: "",
      out:
        `${id}  baseline  succeeded (completed)\nModel route: anthropic, subscription\nCost: ≈ $1.23 (subscription estimate)\nBuild: command line of commit 0123456789ab, worker of commit 0123456789ab, worker bundle fedcba987654\nReport: ${report}\n`
    })
    for (const command of ["wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${report}\n` })
    }
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  ${report}\n`)
  }))

live("the JSON output of status, wait and collect has the build of ultrafuzz in full inside the run, as its last key, and no field of its own for it", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const ultrafuzz_build = { command_line: BUILT, worker_sha256: WORKER_SHA256, worker: { kind: "source" } } as const
    const record = yield* settledRun(home, { ultrafuzz_build })
    for (const command of ["status", "wait", "collect"]) {
      const json = objectIn((yield* cli(home, command, id, "--json")).out)
      expect(Object.keys(json)).toEqual(["schema", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "run"])
      expect(memberAt(json, "run", "ultrafuzz_build")).toEqual(ultrafuzz_build)
      expect(Object.keys(objectAt(json, "run"))).toEqual(Object.keys(record))
      expect(Object.keys(objectAt(json, "run")).slice(-2)).toEqual(["publication", "ultrafuzz_build"])
      expect(Object.keys(objectAt(json, "run", "ultrafuzz_build"))).toEqual(["command_line", "worker_sha256", "worker"])
    }
  }))

live("the build line says when a program ran from source, when its tree had uncommitted changes and when its commit is unknown, and it shows a worker of another build than the command line", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home)
    const lineFor = Effect.fn("lineFor")(function*(ultrafuzz_build: RunRecord["ultrafuzz_build"]) {
      yield* writeRecord(home, finished(home, { ultrafuzz_build }))
      return (yield* cli(home, "status", id)).out.split("\n")[1]
    })
    const modified = { kind: "bundle", commit: COMMIT, tree: "modified" } as const
    expect(yield* lineFor({ command_line: { kind: "source" }, worker_sha256: WORKER_SHA256 })).toBe("Build: command line from source, worker bundle fedcba987654")
    expect(yield* lineFor({ command_line: modified, worker_sha256: WORKER_SHA256, worker: { kind: "source" } })).toBe(
      "Build: command line of commit 0123456789ab with uncommitted changes, worker from source, worker bundle fedcba987654"
    )
    expect(yield* lineFor({ command_line: { kind: "bundle", commit: null }, worker_sha256: WORKER_SHA256, worker: { kind: "bundle", commit: OTHER_COMMIT, tree: "clean" } })).toBe(
      "Build: command line of an unknown commit, worker of commit 89abcdef0123, worker bundle fedcba987654"
    )
    expect(yield* lineFor({ command_line: BUILT, worker_sha256: WORKER_SHA256, worker: modified })).toBe(
      "Build: command line of commit 0123456789ab, worker of commit 0123456789ab with uncommitted changes, worker bundle fedcba987654"
    )
    expect(yield* lineFor({ command_line: BUILT, worker_sha256: "" })).toBe("Build: command line of commit 0123456789ab")
  }))

live("status shows no build line for a record from before the key existed and for a value there that is no build, and the JSON output has each run as it is stored", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home)
    const withoutLine = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n`
    expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: withoutLine })
    expect(Object.keys(objectAt(JSON.parse((yield* cli(home, "status", id, "--json")).out), "run"))).not.toContain("ultrafuzz_build")
    for (const ofALaterVersion of ["a later form", { command_line: BUILT }, { command_line: { kind: "image" }, worker_sha256: WORKER_SHA256 }]) {
      yield* fs.writeFileString(join(home, "runs", id, "run.json"), JSON.stringify({ ...finished(home), ultrafuzz_build: ofALaterVersion }))
      expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: withoutLine })
      expect(memberAt(JSON.parse((yield* cli(home, "status", id, "--json")).out), "run", "ultrafuzz_build")).toEqual(ofALaterVersion)
    }
  }))

const VERSION_OF_AN_EARLIER_BUILD = "0.2.0-experimental"

live("a record with the version 0.2.0-experimental of an earlier build is read by status, wait, collect and list, and an update of the record keeps that version", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home, { ultrafuzz_version: VERSION_OF_AN_EARLIER_BUILD })
    const text = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n`
    for (const command of ["status", "wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: text })
      expect(memberAt(objectIn((yield* cli(home, command, id, "--json")).out), "run", "ultrafuzz_version")).toBe(VERSION_OF_AN_EARLIER_BUILD)
    }
    expect(yield* cli(home, "list")).toEqual({ code: 0, err: "", out: `${id}  baseline  ${repository}  succeeded (completed)  ${reportOf(home)}\n` })
    yield* writeRecord(home, finished(home, { ultrafuzz_version: VERSION_OF_AN_EARLIER_BUILD, collection: FAILED_BEFORE }))
    const waited = objectIn((yield* cli(home, "wait", id, "--json")).out)
    expect(memberAt(waited, "run", "collection", "error")).toBe(STORE_FAILURE)
    const stored = objectIn(yield* fs.readFileString(join(home, "runs", id, "run.json")))
    expect(memberAt(stored, "collection", "error")).toBe(STORE_FAILURE)
    expect(memberAt(stored, "ultrafuzz_version")).toBe(VERSION_OF_AN_EARLIER_BUILD)
  }))

live("launch takes the auth mode from --auth: a word that is no mode is refused by the command line, and a mode that the harness does not offer by the launch, before a run is recorded", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const launched = { count: 0 }
    const counted = executorThat({ launch: () => Effect.sync(() => ({ runtimeId: `container-${++launched.count}` })) })
    const launch = (...flags: ReadonlyArray<string>) =>
      cli(home, "launch", "example", "--label", "one", ...flags).pipe(Effect.provide(counted), Effect.provideService(HostEnvironment, { [KEY_VARIABLE]: "key-of-the-test" }))
    expect(yield* launch("--auth", "oauth")).toEqual(refusal("--auth must be one of api-key, subscription."))
    expect(yield* launch("--auth", "")).toEqual(refusal("--auth must be one of api-key, subscription."))
    expect(yield* launch("--auth", "subscription")).toEqual(refusal("The harness opencode does not offer the auth mode subscription. It offers: api-key."))
    expect(yield* launch("--auth", "subscription", "--harness", "codex", "--model", "gpt-example")).toEqual(
      refusal("Credential source openai.auth_file is not configured. Add an [openai] table with auth_file to ultrafuzz.toml.")
    )
    expect(yield* launch("--auth", "subscription", "--harness", "claude-code", "--model", "sonnet")).toEqual(
      refusal("Credential source anthropic.token_env is not configured. Add an [anthropic] table with token_env to ultrafuzz.toml, or pass --key-env at launch.")
    )
    expect(yield* launch("--auth", "subscription", "--harness", "claude-code", "--model", "sonnet", "--key-env", "UNSET_TOKEN_VARIABLE")).toEqual(
      refusal("Set UNSET_TOKEN_VARIABLE to a token from claude setup-token.")
    )
    expect(yield* launch("--harness", "codex", "--model", "gpt-example")).toEqual(
      refusal("Credential source openai.key_env is not configured. Add an [openai] table with key_env to ultrafuzz.toml, or pass --key-env at launch.")
    )
    expect(yield* launch("--harness", "codex")).toEqual(
      refusal(
        "Credential source openai.key_env is not configured. Add an [openai] table with key_env to ultrafuzz.toml, or pass --key-env at launch."
      )
    )
    expect(yield* launch("--harness", "codex", "--key-env", KEY_VARIABLE)).toEqual(
      refusal(
        "Model example/model is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness codex runs OpenAI models: give the model ID as the OpenAI API names it."
      )
    )
    expect(yield* launch("--auth", "api-key", "--model", "gpt-example")).toEqual(
      refusal(
        "Model gpt-example is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code."
      )
    )
    expect([launched.count, (yield* (yield* registryAt(home)).list).length]).toEqual([0, 0])
  }))

live("a collected run without a report says so and names the evidence, and its report path is null", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { status: "failed", collection: { state: "collected", path: packageOf(home), report: null } })
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  failed (completed)\nNo report was produced. Collected evidence: ${packageOf(home)}\n`)
    expect(objectIn((yield* cli(home, "status", id, "--json")).out).report_path).toBeNull()
  }))

live("a collection that failed is tried again, and when it fails again wait and collect fail and status does not", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { collection: FAILED_BEFORE }))
    const waited = yield* cli(home, "wait", id, "--json")
    const json = objectIn(waited.out)
    expect(json).toMatchObject({ collection: "failed", report_path: null, package_path: null })
    expect(memberAt(json, "run", "collection", "error")).toBe(STORE_FAILURE)
    expect(waited.code).toBe(1)
    const text = `${id}  baseline  succeeded (completed)\nCollection failed: ${STORE_FAILURE}\n`
    expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: text })
    yield* writeRecord(home, finished(home, { collection: FAILED_BEFORE }))
    expect(yield* cli(home, "collect", id)).toEqual({ code: 1, err: "", out: text })
  }))

live("collect downloads again only with --force, and the new package takes the place of the earlier one", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home)
    const downloads = { count: 0 }
    const store = executorThat({
      downloadOutputs: ({ destination }) => Effect.suspend(() => downloaded(destination, `# Report\nDownload ${++downloads.count}.\n`))
    })
    expect((yield* Effect.provide(cli(home, "collect", id), store)).code).toBe(0)
    expect(downloads.count).toBe(0)
    const forced = yield* Effect.provide(cli(home, "collect", id, "--force", "--json"), store)
    expect(forced.code).toBe(0)
    expect(downloads.count).toBe(1)
    expect(JSON.parse(forced.out)).toMatchObject({ schema: "ultrafuzz.collect.v2", collection: "collected", report_path: reportOf(home) })
    expect(yield* fs.readFileString(reportOf(home))).toContain("Download 1.")
  }))

live("a forced collection that fails fails the command, and the earlier package and the record stay", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home)
    expect(yield* cli(home, "collect", id, "--force")).toEqual(
      refusal(`Run ${id}: the forced collection failed (${STORE_FAILURE}). The earlier package is kept, and the record is not changed.`)
    )
    for (const command of ["status", "collect", "wait"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n` })
    }
    expect(yield* fs.readFileString(reportOf(home))).toBe("# Report\n")
  }))

live("a run ID that the workspace does not have is refused with one sentence, and no command leaves a directory for it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    const sentence = `Run ${unknown} was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`
    for (const command of ["status", "collect", "publish", "cancel", "wait"]) {
      expect(yield* cli(home, command, unknown)).toEqual(refusal(sentence))
      expect(yield* cli(home, command, unknown, "--json")).toEqual(refusalAsJson(sentence))
    }
    expect(yield* cli(home, "collect", unknown, "--force")).toEqual(refusal(sentence))
    expect(yield* Effect.orElseSucceed(fs.readDirectory(join(home, "runs")), () => [])).toEqual([])
    expect((yield* cli(home, "list")).out).toBe("No runs yet.\n")
    yield* settledRun(home)
    expect(yield* cli(home, "status", unknown)).toEqual(refusal(sentence))
    expect(yield* fs.readDirectory(join(home, "runs"))).toEqual([id])
  }))

live("list names the repository of each run, between the label and the state, then the report and the pull request", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest }) })
    yield* runningRuns(home)
    expect(yield* cli(home, "list")).toEqual({
      code: 0,
      err: "",
      out: [
        `${third}  nightly  ${otherRepository}  running`,
        `${second}  nightly  ${repository}  running`,
        `${id}  baseline  ${repository}  succeeded (completed)  ${reportOf(home)}  ${pullRequest}`,
        ""
      ].join("\n")
    })
  }))

live("recover prints each run that the executor holds without its repository: the ID, the label, the state, then the report", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const known = yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest }) })
    const onlyOnTheExecutor = { ...known, id: second, label: "nightly" }
    const found = yield* cli(home, "recover").pipe(Effect.provide(executorThat({ recoverRecords: () => Effect.succeed({ records: [known, onlyOnTheExecutor], failures: [] }) })))
    expect(found).toEqual({
      code: 0,
      err: "",
      out: `${id}  baseline  succeeded (completed)  ${reportOf(home)}  ${pullRequest}\n${second}  nightly  succeeded (completed)  ${pullRequest}\n`
    })
  }))

live("list shows the runs that it can read and names each record that it cannot read in one line on standard error, with exit code 0", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    const record = yield* settledRun(home)
    yield* runningRuns(home)
    yield* fs.writeFileString(join(home, "runs", second, "run.json"), '{"schema":')
    yield* fs.writeFileString(join(home, "runs", third, "run.json"), JSON.stringify({ ...record, id: third, state: "paused" }))
    const err = [
      `Run ${second}: the record cannot be read (JSON Parse error: Unexpected EOF). The list does not show this run.\n`,
      `Run ${third}: the record cannot be read (Invalid run record: ${third}). The list does not show this run.\n`
    ].join("")
    expect(yield* cli(home, "list")).toEqual({ code: 0, err, out: `${id}  baseline  ${repository}  succeeded (completed)  ${reportOf(home)}\n` })
    expect(yield* cli(home, "list", "--json")).toEqual({ code: 0, err, out: `${JSON.stringify({ schema: "ultrafuzz.list.v2", runs: [record] })}\n` })
    yield* fs.writeFileString(join(home, "runs", id, "run.json"), "")
    const all = `Run ${id}: the record cannot be read (JSON Parse error: Unexpected EOF). The list does not show this run.\n${err}`
    expect(yield* cli(home, "list")).toEqual({ code: 0, err: all, out: "No runs yet.\n" })
    expect(yield* cli(home, "list", "--json")).toEqual({ code: 0, err: all, out: '{"schema":"ultrafuzz.list.v2","runs":[]}\n' })
  }))

const stoppable = executorThat({ cancel: () => Effect.succeed("stop-requested"), observe: () => Effect.succeed(ALIVE) })

live("cancel of a run that runs records the stop request, and list, status and watch show it until the run ends", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "running" }))
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  running\n`)
    expect(yield* cli(home, "cancel", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  running (stop requested)\n` })
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  running (stop requested)\n`)
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  running (stop requested)\n`)
    expect((yield* cli(home, "watch", id, "--once")).out).toContain(`${id}  baseline  ${repository}  running (stop requested)  no report\n`)
    expect(JSON.parse((yield* cli(home, "status", id, "--json")).out)).toMatchObject({ state: "running", status: "pending", end: "cancelled" })
  }).pipe(Effect.provide(stoppable)))

live("cancel of a run that was not handed to the executor records the stop request, and the next status ends the run as cancelled", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "prepared", started_at: null }))
    expect((yield* cli(home, "cancel", id)).out).toBe(`${id}  baseline  prepared (stop requested)\n`)
    expect((yield* cli(home, "status", id)).out).toStartWith(`${id}  baseline  failed (cancelled)\n`)
  }).pipe(Effect.provide(stoppable)))

live("cancel fails when the executor does not know a run that runs, and the record has no stop request", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "running" }))
    expect(yield* cli(home, "cancel", id)).toEqual(
      refusal(`Run ${id}: the docker executor does not know this run, so nothing was stopped. Check the credentials and the environment of this command.`)
    )
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  running\n`)
  }).pipe(Effect.provide(executorThat({ cancel: () => Effect.succeed("runtime-unknown") }))))

live("a failed publication fails wait and collect and not status, and each of them tries the publication again", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("pending") })
    const attempts = { count: 0 }
    const failing = publisherThat(() =>
      Effect.suspend(() => {
        attempts.count++
        return publicationFails("Simulated publication failure")
      })
    )
    const text = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nPublication failed: Simulated publication failure\n`
    for (const command of ["wait", "collect"]) expect(yield* Effect.provide(cli(home, command, id), failing)).toEqual({ code: 1, err: "", out: text })
    const json = yield* Effect.provide(cli(home, "wait", id, "--json"), failing)
    expect(json.code).toBe(1)
    expect(JSON.parse(json.out)).toMatchObject({ collection: "collected", publication: "failed", report_path: reportOf(home), pr_url: null })
    expect(yield* Effect.provide(cli(home, "status", id), failing)).toEqual({ code: 0, err: "", out: text })
    expect(attempts.count).toBe(4)
    const published = yield* Effect.provide(cli(home, "collect", id), publisherThat(() => Effect.succeed({ pr_url: pullRequest })))
    expect(published).toEqual({ code: 0, err: "", out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nResults PR: ${pullRequest}\n` })
  }))

live("wait and collect do not publish a run whose publication is disabled", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home)
    for (const command of ["wait", "collect"]) {
      const local = yield* cli(home, command, id, "--json")
      expect(local.code).toBe(0)
      expect(objectIn(local.out).publication).toBe("disabled")
    }
  }))

live("a run whose pull request was merged before a later collection stays published, and status, wait and collect say why it was not published again", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const reason = `Results for ${id} were already merged; these artifacts differ. Preserve the merged result and publish a new run.`
    const summary = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nResults PR: ${pullRequest}\n`
    yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest, error: reason }) })
    for (const command of ["status", "wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: `${summary}Not published again: ${reason}\n` })
    }
    yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest }) })
    expect((yield* cli(home, "status", id)).out).toBe(summary)
  }))

live("a later publication that failed is shown as a failure next to the pull request of the earlier one", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("failed", { pr_url: pullRequest, error: "push failed" }) })
    for (const command of ["status", "wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({
        code: command === "status" ? 0 : 1,
        err: "",
        out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nResults PR: ${pullRequest}\nPublication failed: push failed\n`
      })
    }
  }).pipe(Effect.provide(publisherThat(() => publicationFails("push failed")))))

const NEVER_PUBLISHED: RunRecord["publication"] = { ...publicationTo("pending"), state: "disabled" }

const FIELDS_OF_A_RUN_LINE = ["schema", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "run"]

live("publish publishes a collected run that was launched without --publish, and prints the run as collect does, under its own schema", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: NEVER_PUBLISHED })
    const attempts = { count: 0 }
    const publisher = publisherThat(() => Effect.sync(() => ({ pr_url: `${pullRequest}?attempt=${++attempts.count}` })))
    const published = `${pullRequest}?attempt=1`
    expect(yield* Effect.provide(cli(home, "publish", id), publisher)).toEqual({
      code: 0,
      err: "",
      out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nResults PR: ${published}\n`
    })
    expect((yield* (yield* registryAt(home)).read(id)).publication).toEqual({ ...NEVER_PUBLISHED, state: "published", pr_url: published })
    const again = yield* Effect.provide(cli(home, "publish", id, "--json"), publisher)
    expect([again.code, again.err, attempts.count]).toEqual([0, "", 2])
    const json = objectIn(again.out)
    expect(Object.keys(json)).toEqual(FIELDS_OF_A_RUN_LINE)
    expect(json).toEqual({
      schema: "ultrafuzz.publish.v2",
      id,
      state: "finished",
      status: "succeeded",
      end: "completed",
      executor: "docker",
      collection: "collected",
      publication: "published",
      package_path: packageOf(home),
      report_path: reportOf(home),
      pr_url: `${pullRequest}?attempt=2`,
      run: JSON.parse(JSON.stringify(yield* (yield* registryAt(home)).read(id)))
    })
    const collected = objectIn((yield* Effect.provide(cli(home, "collect", id, "--json"), publisher)).out)
    expect<unknown>({ ...collected, schema: "ultrafuzz.publish.v2" }).toEqual(json)
    expect(attempts.count).toBe(2)
  }))

live("publish fails with code 1 after its result line when the publication fails, and the next status publishes the run", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: NEVER_PUBLISHED })
    const failing = publisherThat(() => publicationFails("Simulated publication failure"))
    const summary = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\n`
    expect(yield* Effect.provide(cli(home, "publish", id), failing)).toEqual({ code: 1, err: "", out: `${summary}Publication failed: Simulated publication failure\n` })
    const json = yield* Effect.provide(cli(home, "publish", id, "--json"), failing)
    expect([json.code, json.err]).toEqual([1, ""])
    expect(JSON.parse(json.out)).toMatchObject({ schema: "ultrafuzz.publish.v2", collection: "collected", publication: "failed", pr_url: null })
    expect(memberAt(JSON.parse(json.out), "run", "publication")).toEqual({ ...NEVER_PUBLISHED, state: "failed", error: "Simulated publication failure" })
    expect(yield* Effect.provide(cli(home, "status", id), publisherThat(() => Effect.succeed({ pr_url: pullRequest })))).toEqual({
      code: 0,
      err: "",
      out: `${summary}Results PR: ${pullRequest}\n`
    })
  }))

live("publish fails with code 1 after its result line when the run cannot be collected, and the publication is left pending", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { collection: FAILED_BEFORE, publication: NEVER_PUBLISHED }))
    expect(yield* cli(home, "publish", id)).toEqual({ code: 1, err: "", out: `${id}  baseline  succeeded (completed)\nCollection failed: ${STORE_FAILURE}\n` })
    expect((yield* (yield* registryAt(home)).read(id)).publication).toEqual({ ...NEVER_PUBLISHED, state: "pending" })
  }))

live("publish refuses a run that is active, a run that did not start and a run without a results repository: one line, code 1, and the publication of the record stays", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const notStarted = { status: "failed", end: "error", started_at: null, collection: { state: "collected", path: null, report: null } } as const
    for (const [sentence, record] of [
      [`Run ${id} is still active. Publish it when it has ended.`, finished(home, { ...NOT_ENDED, state: "running", publication: NEVER_PUBLISHED })],
      [`Run ${id} did not start, so there is nothing to publish.`, finished(home, { ...notStarted, publication: NEVER_PUBLISHED })],
      [`Run ${id} has no results repository. Set results_repository under the repository of this run in ultrafuzz.toml, and run publish again.`, finished(home)]
    ] as const) {
      yield* writeRecord(home, record)
      expect(yield* cli(home, "publish", id)).toEqual(refusal(sentence))
      expect(yield* cli(home, "publish", id, "--json")).toEqual(refusalAsJson(sentence))
      expect([sentence, (yield* (yield* registryAt(home)).read(id)).publication]).toEqual([sentence, record.publication])
    }
  }).pipe(Effect.provide(executorThat({ observe: () => Effect.succeed(ALIVE) }))))

live("publish takes one run ID and no option of its own", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: NEVER_PUBLISHED })
    for (const [sentence, ...args] of [
      ["Invalid run ID: not-an-id", "publish", "not-an-id"],
      ["Missing required argument: id", "publish"],
      ["Unrecognized flag: --force in command ultrafuzz publish", "publish", id, "--force"],
      ["Unrecognized flag: --publish in command ultrafuzz publish", "publish", id, "--publish"],
      [`Unexpected positional argument: "${second}"`, "publish", id, second]
    ] as const) {
      expect([args.join(" "), yield* cli(home, ...args)]).toEqual([args.join(" "), refusal(sentence)])
      expect([args.join(" "), yield* cli(home, ...args, "--json")]).toEqual([args.join(" "), refusalAsJson(sentence)])
    }
    expect((yield* (yield* registryAt(home)).read(id)).publication).toEqual(NEVER_PUBLISHED)
  }))

const USAGE_KEYS = ["input_tokens", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "cost_usd", "cost_provenance"]

const CODEX_SPLIT = {
  input_tokens: 6_000_000,
  uncached_input_tokens: 400_000,
  cached_input_tokens: 4_000_000,
  cache_write_input_tokens: 1_600_000,
  output_tokens: 300_000,
  reasoning_output_tokens: 90_000
}

const CLAUDE_SPLIT = {
  input_tokens: 860_150,
  uncached_input_tokens: 150,
  cached_input_tokens: 800_000,
  cache_write_input_tokens: 60_000,
  output_tokens: 10_000,
  reasoning_output_tokens: 4000
}

const ROUTES_WITH_USAGE = [
  {
    title: "Codex with an API key",
    harness: { name: "codex", model: "gpt-5.6-luna", provider: "openai", auth: "api-key" },
    usage: { ...CODEX_SPLIT, cost_usd: 0.92, cost_provenance: "made-up estimate from list prices" },
    route: "Model route: openai, api-key",
    lines: "Tokens: 6,000,000 input (66.6 % cached), 300,000 output\nCost: ≈ $0.92 (estimate from list prices)\n"
  },
  {
    title: "Codex on a ChatGPT subscription",
    harness: { name: "codex", model: "gpt-5.6-luna", provider: "openai", auth: "subscription" },
    usage: { ...CODEX_SPLIT, cost_usd: null, cost_provenance: "made-up sentence of a subscription" },
    route: "Model route: openai, subscription",
    lines: "Tokens: 6,000,000 input (66.6 % cached), 300,000 output\n"
  },
  {
    title: "Claude Code with an API key",
    harness: { name: "claude-code", model: "claude-example", provider: "anthropic", auth: "api-key" },
    usage: { ...CLAUDE_SPLIT, cost_usd: 2.75, cost_provenance: "made-up estimate of the harness" },
    route: "Model route: anthropic, api-key",
    lines: "Tokens: 860,150 input (93.0 % cached), 10,000 output\nCost: ≈ $2.75 (estimate of Claude Code)\n"
  },
  {
    title: "Claude Code on a Claude subscription",
    harness: { name: "claude-code", model: "claude-example", provider: "anthropic", auth: "subscription" },
    usage: { ...CLAUDE_SPLIT, cost_usd: 2.75, cost_provenance: "made-up estimate that is no charge" },
    route: "Model route: anthropic, subscription",
    lines: "Tokens: 860,150 input (93.0 % cached), 10,000 output\nCost: ≈ $2.75 (subscription estimate)\n"
  },
  {
    title: "OpenCode on OpenRouter",
    harness: { name: "opencode", model: "vendor/model", provider: "openrouter", auth: "api-key" },
    usage: {
      input_tokens: 22_600,
      uncached_input_tokens: 7500,
      cached_input_tokens: 15_000,
      cache_write_input_tokens: 100,
      output_tokens: 550,
      reasoning_output_tokens: 100,
      cost_usd: 0.87,
      cost_provenance: "made-up figure of the harness"
    },
    route: "Model route: openrouter, api-key",
    lines: "Tokens: 22,600 input (66.3 % cached), 550 output\nCost: ≈ $0.87 (estimate of OpenCode)\n"
  }
] as const

for (const route of ROUTES_WITH_USAGE) {
  live(`status, wait, collect and publish show the tokens with their cached share and the cost of a run of ${route.title} in the same lines, list stays one line, and the JSON output has the eight usage keys`, () =>
    Effect.gen(function*() {
      const home = yield* workspace
      const record = yield* settledRun(home, { harness: route.harness, usage: route.usage, publication: NEVER_PUBLISHED })
      const report = reportOf(home)
      const summary = `${id}  baseline  succeeded (completed)\n`
      expect(yield* cli(home, "status", id)).toEqual({ code: 0, err: "", out: `${summary}${route.route}\n${route.lines}Report: ${report}\n` })
      for (const command of ["wait", "collect"]) {
        expect([command, yield* cli(home, command, id)]).toEqual([command, { code: 0, err: "", out: `${summary}${route.lines}Report: ${report}\n` }])
      }
      expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  ${report}\n`)
      for (const command of ["status", "wait", "collect"]) {
        const json = objectIn((yield* cli(home, command, id, "--json")).out)
        expect(Object.keys(json)).toEqual(FIELDS_OF_A_RUN_LINE)
        expect(memberAt(json, "run", "usage")).toEqual(record.usage)
        expect(Object.keys(objectAt(json, "run", "usage"))).toEqual(USAGE_KEYS)
      }
      expect(Object.keys(objectAt(JSON.parse((yield* cli(home, "list", "--json")).out), "runs", 0, "usage"))).toEqual(USAGE_KEYS)
      expect(yield* cli(home, "publish", id)).toEqual({ code: 0, err: "", out: `${summary}${route.lines}Report: ${report}\nResults PR: ${pullRequest}\n` })
      const published = objectIn((yield* cli(home, "publish", id, "--json")).out)
      expect([Object.keys(published), memberAt(published, "run", "usage")]).toEqual([FIELDS_OF_A_RUN_LINE, record.usage])
    }).pipe(Effect.provide(publisherThat(() => Effect.succeed({ pr_url: pullRequest })))))
}

live("cancel shows the same usage lines for a record that has counts, and no usage line for a run whose counts are all unknown, as every run is before it ends", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const [codex] = ROUTES_WITH_USAGE
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "running", harness: codex.harness, usage: codex.usage }))
    expect(yield* cli(home, "cancel", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  running (stop requested)\n${codex.lines}` })
    const notCounted = {
      input_tokens: null,
      uncached_input_tokens: null,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: null,
      reasoning_output_tokens: null,
      cost_usd: null,
      cost_provenance: "unknown"
    }
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "running", harness: codex.harness, usage: notCounted }))
    expect(yield* cli(home, "cancel", id)).toEqual({ code: 0, err: "", out: `${id}  baseline  running (stop requested)\n` })
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  running (stop requested)\n${codex.route}\n`)
    expect(Object.keys(objectAt(JSON.parse((yield* cli(home, "cancel", id, "--json")).out), "run", "usage"))).toEqual(USAGE_KEYS)
  }).pipe(Effect.provide(stoppable)))

live("the tokens line shows the counts that the record has, the cached share is cut to a tenth of a percent, and a cost line needs a cost above zero", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const report = reportOf(home)
    const [, , , , openCode] = ROUTES_WITH_USAGE
    yield* settledRun(home)
    const linesFor = Effect.fn("linesFor")(function*(changes: Partial<RunRecord["usage"]>) {
      yield* writeRecord(home, finished(home, { harness: openCode.harness, usage: { ...openCode.usage, ...changes } }))
      return (yield* cli(home, "wait", id)).out.replace(`${id}  baseline  succeeded (completed)\n`, "").replace(`Report: ${report}\n`, "")
    })
    const cost = "Cost: ≈ $0.87 (estimate of OpenCode)\n"
    expect(yield* linesFor({ input_tokens: 1000, cached_input_tokens: null })).toBe(`Tokens: 1,000 input, 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: null })).toBe(`Tokens: 550 output\n${cost}`)
    expect(yield* linesFor({ output_tokens: null })).toBe(`Tokens: 22,600 input (66.3 % cached)\n${cost}`)
    expect(yield* linesFor({ input_tokens: null, output_tokens: null })).toBe(cost)
    expect(yield* linesFor({ input_tokens: 999, cached_input_tokens: 0 })).toBe(`Tokens: 999 input (0.0 % cached), 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: 1000, cached_input_tokens: 1000 })).toBe(`Tokens: 1,000 input (100.0 % cached), 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: 10_000, cached_input_tokens: 9999 })).toBe(`Tokens: 10,000 input (99.9 % cached), 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: 100, cached_input_tokens: 57 })).toBe(`Tokens: 100 input (57.0 % cached), 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: 0, cached_input_tokens: 0 })).toBe(`Tokens: 0 input, 550 output\n${cost}`)
    expect(yield* linesFor({ input_tokens: 1_234_567_890, cached_input_tokens: 1_234_567_890, output_tokens: 12_345_678 })).toBe(
      `Tokens: 1,234,567,890 input (100.0 % cached), 12,345,678 output\n${cost}`
    )
    const tokens = "Tokens: 22,600 input (66.3 % cached), 550 output\n"
    expect(yield* linesFor({ cost_usd: null })).toBe(tokens)
    expect(yield* linesFor({ cost_usd: 0 })).toBe(tokens)
    expect(yield* linesFor({ cost_usd: 0.004 })).toBe(`${tokens}Cost: < $0.01 (estimate of OpenCode)\n`)
    expect(yield* linesFor({ cost_usd: 1234.5 })).toBe(`${tokens}Cost: ≈ $1234.50 (estimate of OpenCode)\n`)
    yield* writeRecord(home, finished(home, { usage: openCode.usage }))
    expect((yield* cli(home, "status", id)).out).toBe(`${id}  baseline  succeeded (completed)\n${openCode.lines}Report: ${report}\n`)
  }))

live("a record with only the four usage keys of an earlier commit prints as before in every command, also when it holds tokens and a cost", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const report = reportOf(home)
    const earlier = { input_tokens: 6_000_000, output_tokens: 300_000, cost_usd: 2.75, cost_provenance: "made-up sentence of an earlier commit" }
    const summary = `${id}  baseline  succeeded (completed)\n`
    yield* settledRun(home)
    for (const route of ROUTES_WITH_USAGE) {
      const record = finished(home, { harness: route.harness, usage: earlier })
      yield* writeRecord(home, record)
      const costOfASubscription = route.harness.auth === "subscription" ? "Cost: ≈ $2.75 (subscription estimate)\n" : ""
      expect([route.title, (yield* cli(home, "status", id)).out]).toEqual([route.title, `${summary}${route.route}\n${costOfASubscription}Report: ${report}\n`])
      for (const command of ["wait", "collect"]) {
        expect([route.title, command, (yield* cli(home, command, id)).out]).toEqual([route.title, command, `${summary}Report: ${report}\n`])
      }
      const usage = objectAt(JSON.parse((yield* cli(home, "status", id, "--json")).out), "run", "usage")
      expect<unknown>([usage, Object.keys(usage)]).toEqual([earlier, ["input_tokens", "output_tokens", "cost_usd", "cost_provenance"]])
      expect(objectIn(yield* (yield* FileSystem.FileSystem).readFileString(join(home, "runs", id, "run.json"))).usage).toEqual(earlier)
    }
  }))

live("publish of a run without a recorded results repository uses the one that ultrafuzz.toml has for the repository of the run", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const record = yield* settledRun(home)
    yield* changedConfig(home, (config) => `${config}results_repository = "owner/results"\n`)
    const published = yield* cli(home, "publish", id, "--json")
    expect([published.code, published.err]).toEqual([0, ""])
    expect(memberAt(JSON.parse(published.out), "run", "publication")).toEqual({ ...record.publication, state: "published", repository: "owner/results", pr_url: pullRequest })
  }).pipe(Effect.provide(publisherThat(() => Effect.succeed({ pr_url: pullRequest })))))

live("publish of a run whose pull request was merged with other files does not fail: the run stays published, and the reason is on standard error and in the result", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest }) })
    const merged = mergedResultsDiffer({ id })
    expect(yield* cli(home, "publish", id)).toEqual({
      code: 0,
      err: `Run ${id}: the pull request of this run was merged (${pullRequest}), and the new package differs from the merged files. The merged files stay as they are. The new package is on this machine only: ${packageOf(home)}\n`,
      out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nResults PR: ${pullRequest}\nNot published again: ${merged.message}\n`
    })
    expect(JSON.parse((yield* cli(home, "publish", id, "--json")).out)).toMatchObject({ publication: "published", pr_url: pullRequest, run: { publication: { error: merged.message } } })
  }).pipe(Effect.provide(publisherThat(() => Effect.fail(mergedResultsDiffer({ id }))))))

timed("publish fails with one line when another command holds the run for 30 seconds, and the publisher is not asked", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const home = yield* workspace
    yield* settledRun(home, { publication: NEVER_PUBLISHED })
    const holder = yield* heldByAnotherProcess(join(home, "runs", id, "operation"))
    const waits = { made: 0 }
    const busy = yield* time.intercept(cli(home, "publish", id), { every: 250, between: () => Effect.sync(() => waits.made++) })
    expect([busy, waits.made]).toEqual([refusal("Lock file is already being held"), 120])
    expect(yield* holder.release).toEqual({ _tag: "Exited", code: 0 })
    expect((yield* (yield* registryAt(home)).read(id)).publication).toEqual(NEVER_PUBLISHED)
  }))

const ENTRY = resolve(import.meta.dir, "../src/cli.ts")

live("the real command line ends a command that an open request holds, with its output whole", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const subprocess = yield* Subprocess
    const home = yield* workspace
    const text = "long error text ".repeat(20_000)
    yield* settledRun(home, { error: text })
    const hold = join(home, "hold.ts")
    yield* fs.writeFileString(hold, "setTimeout(() => process.exit(99), 15_000);\n")
    const command = (...args: ReadonlyArray<string>) => [process.execPath, "--preload", hold, ENTRY, ...args, "--home", home] as const
    const intoAPipe = (...args: ReadonlyArray<string>) =>
      subprocess.run(["bash", "-c", '"$@" | cat; exit "${PIPESTATUS[0]}"', "bash", ...command(...args)]).pipe(
        Effect.map((done) => ({ code: exitCode(done.ending), out: done.stdout }))
      )
    const list = yield* intoAPipe("list", "--json")
    expect(list.code).toBe(0)
    expect(list.out.length).toBeGreaterThan(300_000)
    expect(JSON.parse(list.out)).toMatchObject({ schema: "ultrafuzz.list.v2", runs: [{ id, error: text }] })
    expect(exitCode((yield* subprocess.run(command("status", unknown))).ending)).toBe(1)
    for (const [args, expected] of [
      [["watch", "--once"], "No runs to watch.\n"],
      [["watch", id, "--once"], "Summary. Runs: 1. With a report: 1. Settled: 1. Watch failures: 0. Not settled: 0.\n"],
      [["wait", id], `${id}  baseline  succeeded (completed)\n`]
    ] as const) {
      const printed = yield* intoAPipe(...args)
      expect(printed.code).toBe(0)
      expect(printed.out).toStartWith(expected)
      if (args[0] === "wait") expect(printed.out.length).toBeGreaterThan(300_000)
    }
  }), 60_000)

live("status and wait show in one line why a run without a report got no continuation, and the JSON line has no new field beside the record", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const withoutReport = { status: "failed", error: "report.md is missing or empty", collection: { state: "collected", path: packageOf(home), report: null } } as const
    yield* settledRun(home, withoutReport)
    const fieldsBefore = Object.keys(objectIn((yield* cli(home, "status", id, "--json")).out))
    yield* settledRun(home, { ...withoutReport, continuation_skipped: "no-session" })
    for (const command of ["status", "wait"]) {
      expect(yield* cli(home, command, id)).toEqual({
        code: 0,
        err: "",
        out: `${id}  baseline  failed (completed)\nError: report.md is missing or empty\nContinuation skipped: no-session\nNo report was produced. Collected evidence: ${packageOf(home)}\n`
      })
    }
    const line = objectIn((yield* cli(home, "status", id, "--json")).out)
    expect(Object.keys(line)).toEqual(fieldsBefore)
    expect(memberAt(line, "run", "continuation_skipped")).toBe("no-session")
  }))

live("a run that failed before it started shows its cause and does not fail status, wait or collect", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(
      home,
      finished(home, { status: "failed", end: "error", started_at: null, error: "The docker command was not found.", collection: { state: "collected", path: null, report: null } })
    )
    for (const command of ["status", "wait", "collect"]) {
      expect(yield* cli(home, command, id)).toEqual({
        code: 0,
        err: "",
        out: `${id}  baseline  failed (error)\nError: The docker command was not found.\nThe run did not start, so there is nothing to collect.\n`
      })
    }
    expect(JSON.parse((yield* cli(home, "collect", id, "--force", "--json")).out)).toMatchObject({ collection: "collected", package_path: null, report_path: null })
  }))

const summaryOfTheNightlyRuns = (home: string): ReadonlyArray<string> => [
  "Summary. Runs: 2. With a report: 1. Settled: 2. Watch failures: 0. Not settled: 0.",
  `${second}  nightly  ${repository}  succeeded (completed)  ${reportOf(home, second)}`,
  `${third}  nightly  ${otherRepository}  failed (completed)  no report`,
  ""
]

live("watch prints one line for each change, and then a summary with the report of each run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home)
    yield* runningRuns(home)
    const report = reportOf(home, second)
    expect(yield* cli(home, "watch")).toEqual({
      code: 0,
      err: "",
      out: [
        `${second}  nightly  ${repository}  ended (completed)`,
        `${second}  nightly  ${repository}  collected: ${report}`,
        `${third}  nightly  ${otherRepository}  ended (completed)`,
        `${third}  nightly  ${otherRepository}  collected, no report. Evidence: ${packageOf(home, third)}`,
        ...summaryOfTheNightlyRuns(home)
      ].join("\n")
    })
    expect(yield* fs.readFileString(report)).toBe("# Report\n")
  }).pipe(Effect.provide(endedRuns({ withoutReport: [third] }))))

live("watch takes the runs that are not settled, or the runs of a label, or the given runs in the given order", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home)
    yield* runningRuns(home)
    yield* cli(home, "watch")
    expect(yield* cli(home, "watch")).toEqual({ code: 0, err: "", out: "No runs to watch.\n" })
    expect(yield* cli(home, "watch", "--label", "nightly")).toEqual({ code: 0, err: "", out: summaryOfTheNightlyRuns(home).join("\n") })
    expect((yield* cli(home, "watch", third, id)).out).toBe([
      "Summary. Runs: 2. With a report: 1. Settled: 2. Watch failures: 0. Not settled: 0.",
      `${third}  nightly  ${otherRepository}  failed (completed)  no report`,
      `${id}  baseline  ${repository}  succeeded (completed)  ${reportOf(home)}`,
      ""
    ].join("\n"))
  }).pipe(Effect.provide(endedRuns({ withoutReport: [third] }))))

live("with --json, watch prints one line for each change and a summary line, each with the time and the fields of the run", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* runningRuns(home)
    const report = reportOf(home, second)
    const json = yield* cli(home, "watch", "--json")
    expect([json.code, json.err]).toEqual([0, ""])
    const lines = linesOf(json.out)
    expect(lines.map((line) => [line.schema, line.type, line.id])).toEqual([
      ["ultrafuzz.watch.v2", "ended", second],
      ["ultrafuzz.watch.v2", "collected", second],
      ["ultrafuzz.watch.v2", "ended", third],
      ["ultrafuzz.watch.v2", "collected", third],
      ["ultrafuzz.watch.v2", "summary", undefined]
    ])
    const now = yield* Clock.currentTimeMillis
    expect(lines.every((line) => Predicate.isString(line.at) && Math.abs(Date.parse(line.at) - now) < 60_000)).toBe(true)
    expect(lines[1]).toEqual({
      schema: "ultrafuzz.watch.v2",
      type: "collected",
      at: lines[1]?.at,
      id: second,
      state: "finished",
      status: "succeeded",
      end: "completed",
      executor: "docker",
      collection: "collected",
      publication: "disabled",
      package_path: packageOf(home, second),
      report_path: report,
      pr_url: null,
      label: "nightly",
      repository
    })
    expect(lines[4]).toMatchObject({
      total: 2,
      reports: 1,
      settled: 2,
      failed: 0,
      not_settled: 0,
      unknown: [],
      runs: [
        { id: second, label: "nightly", repository, status: "succeeded", collection: "collected", report_path: report, settled: true, gave_up: false },
        { id: third, label: "nightly", repository: otherRepository, status: "failed", collection: "collected", package_path: packageOf(home, third), report_path: null, settled: true, gave_up: false }
      ]
    })
    expect(JSON.parse((yield* cli(home, "watch", "--json")).out)).toEqual({
      schema: "ultrafuzz.watch.v2",
      type: "summary",
      at: expect.any(String),
      total: 0,
      reports: 0,
      settled: 0,
      failed: 0,
      not_settled: 0,
      runs: [],
      unknown: []
    })
  }).pipe(Effect.provide(endedRuns({ withoutReport: [third] }))))

live("watch fails for a collection that failed", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* runningRuns(home)
    expect(yield* cli(home, "watch", "--once")).toEqual({
      code: 1,
      err: "",
      out: [
        `${second}  nightly  ${repository}  ended (completed)`,
        `${second}  nightly  ${repository}  collection failed (attempt 1 of 5): ${STORE_FAILURE}`,
        `${third}  nightly  ${otherRepository}  ended (completed)`,
        `${third}  nightly  ${otherRepository}  collection failed (attempt 1 of 5): ${STORE_FAILURE}`,
        "Summary. Runs: 2. With a report: 0. Settled: 0. Watch failures: 2. Not settled: 0.",
        `${second}  nightly  ${repository}  succeeded (completed)  collection failed  no report`,
        `${third}  nightly  ${otherRepository}  succeeded (completed)  collection failed  no report`,
        ""
      ].join("\n")
    })
    const again = yield* cli(home, "watch", second, "--once", "--json")
    expect(again.code).toBe(1)
    const lines = linesOf(again.out)
    expect(lines.every((line) => line.schema === "ultrafuzz.watch.v2")).toBe(true)
    expect(lines).toMatchObject([
      { type: "collection_failed", id: second, collection: "failed", attempt: 1, attempts: 5, error: STORE_FAILURE, report_path: null },
      { type: "summary", total: 1, reports: 0, settled: 0, failed: 1, not_settled: 0, runs: [{ id: second, settled: false, gave_up: false }] }
    ])
  }).pipe(Effect.provide(endedRunsWithoutStore)))

live("watch fails for a publication that failed, and a later watch that publishes the run names the pull request", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("pending") })
    const report = reportOf(home)
    const failing = publisherThat(() => publicationFails("Simulated publication failure"))
    expect(yield* Effect.provide(cli(home, "watch", id, "--once"), failing)).toEqual({
      code: 1,
      err: "",
      out: [
        `${id}  baseline  ${repository}  publication failed (attempt 1 of 5): Simulated publication failure`,
        "Summary. Runs: 1. With a report: 1. Settled: 0. Watch failures: 1. Not settled: 0.",
        `${id}  baseline  ${repository}  succeeded (completed)  publication failed  ${report}`,
        ""
      ].join("\n")
    })
    expect(linesOf((yield* Effect.provide(cli(home, "watch", id, "--once", "--json"), failing)).out)).toMatchObject([
      { type: "publication_failed", id, collection: "collected", publication: "failed", attempt: 1, attempts: 5, error: "Simulated publication failure", report_path: report },
      { type: "summary", reports: 1, settled: 0, failed: 1 }
    ])
    expect(yield* Effect.provide(cli(home, "watch", id), publisherThat(() => Effect.succeed({ pr_url: pullRequest })))).toEqual({
      code: 0,
      err: "",
      out: [
        `${id}  baseline  ${repository}  published: ${pullRequest}`,
        "Summary. Runs: 1. With a report: 1. Settled: 1. Watch failures: 0. Not settled: 0.",
        `${id}  baseline  ${repository}  succeeded (completed)  ${report}  ${pullRequest}`,
        ""
      ].join("\n")
    })
  }))

live("watch fails for an ID that the workspace does not have, and an ID that is given twice is one run", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home, { publication: publicationTo("published", { pr_url: pullRequest }) })
    expect(yield* cli(home, "watch", unknown, id, unknown)).toEqual({
      code: 1,
      err: `Run ${unknown}: this workspace has no such run.\n`,
      out: [
        "Summary. Runs: 2. With a report: 1. Settled: 1. Watch failures: 1. Not settled: 0.",
        `${unknown}  unknown run`,
        `${id}  baseline  ${repository}  succeeded (completed)  ${reportOf(home)}  ${pullRequest}`,
        ""
      ].join("\n")
    })
    const json = yield* cli(home, "watch", unknown, "--json")
    expect([json.code, JSON.parse(json.out)]).toEqual([
      1,
      { schema: "ultrafuzz.watch.v2", type: "summary", at: expect.any(String), total: 1, reports: 0, settled: 0, failed: 1, not_settled: 0, runs: [], unknown: [unknown] }
    ])
  }))

live("watch does not fail for a run that is still active, also when its status check failed", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* runningRuns(home)
    expect(yield* cli(home, "watch", "--once")).toEqual({
      code: 0,
      err: `Run ${third}: the status check failed (connection lost). The watch tries again at each cycle.\n`,
      out: [
        "Summary. Runs: 2. With a report: 0. Settled: 0. Watch failures: 0. Not settled: 2.",
        `${second}  nightly  ${repository}  running  no report`,
        `${third}  nightly  ${otherRepository}  running  no report`,
        ""
      ].join("\n")
    })
  }).pipe(Effect.provide(executorThat({ observe: (record) => record.id === third ? connectionLost : Effect.succeed<Observation>({ _tag: "Alive" }) }))))

live("watch checks its arguments before it works on a run, and an option of one command is not an option of another", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* runningRuns(home)
    for (const [sentence, ...args] of [
      ["Invalid run ID: not-an-id", "watch", "not-an-id"],
      ["watch takes run IDs or --label, not both.", "watch", second, "--label", "nightly"],
      ["--interval must be between 5 and 86400 seconds.", "watch", "--interval", "4"],
      ["--interval must be between 5 and 86400 seconds.", "watch", "--interval", "86401"],
      ["--interval must be a positive integer.", "watch", "--interval", "soon"],
      ["Unrecognized flag: --force in command ultrafuzz watch\n\n  Did you mean this?\n    --once", "watch", "--force"],
      ["Unrecognized flag: --once in command ultrafuzz status", "status", second, "--once"],
      ["Unrecognized flag: --publish in command ultrafuzz status", "status", second, "--publish"],
      ["Unrecognized flag: --force in command ultrafuzz status", "status", second, "--force"],
      ["Unrecognized flag: --interval in command ultrafuzz list", "list", "--interval", "60"],
      ["Unrecognized flag: --executor in command ultrafuzz list", "list", "--executor", "docker"],
      [`Unexpected positional argument: "${third}"`, "status", second, third]
    ] as const) expect([args.join(" "), yield* cli(home, ...args)]).toEqual([args.join(" "), refusal(sentence)])
    for (const command of ["status", "collect", "watch"]) {
      expect((yield* cli(home, command, second, "--revision", "main")).err).toStartWith(`Error: Unrecognized flag: --revision in command ultrafuzz ${command}\n`)
    }
    expect(yield* cli(home, "watch", "--interval", "4", "--json")).toEqual(refusalAsJson("--interval must be between 5 and 86400 seconds."))
  }).pipe(Effect.provide(endedRuns({ observed: () => Effect.die(new Error("No run may be refreshed")) }))))

const stoppedDuringARefresh = (signal: StopSignal) =>
  Effect.map(Deferred.make<StopSignal>(), (received) => Layer.fresh(Layer.merge(endedRuns({ observed: () => Deferred.succeed(received, signal) }), stopOn(received))))

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  live(`${signal} stops watch after the run that is being refreshed: it prints the summary and ends with ${signalExitCode(signal)} when a run is left, and with 0 when none is`, () =>
    Effect.gen(function*() {
      const home = yield* workspace
      yield* runningRuns(home)
      const report = reportOf(home, second)
      expect(yield* Effect.provide(cli(home, "watch", "--interval", "3600"), yield* stoppedDuringARefresh(signal))).toEqual({
        code: signalExitCode(signal),
        err: "",
        out: [
          `${second}  nightly  ${repository}  ended (completed)`,
          `${second}  nightly  ${repository}  collected: ${report}`,
          "Summary. Runs: 2. With a report: 1. Settled: 1. Watch failures: 0. Not settled: 1.",
          `${second}  nightly  ${repository}  succeeded (completed)  ${report}`,
          `${third}  nightly  ${otherRepository}  running  no report`,
          ""
        ].join("\n")
      })
      expect((yield* Effect.provide(cli(home, "watch", third), yield* stoppedDuringARefresh(signal))).code).toBe(0)
    }))
}

timed("watch pauses for the interval between two cycles, and gives a run up after 5 failed attempts in a row", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const home = yield* workspace
    yield* runningRuns(home)
    const pauses: Array<number> = []
    const watched = (every: number, ...args: ReadonlyArray<string>) =>
      time.intercept(cli(home, "watch", second, ...args), { every, between: (_cycle, ms) => Effect.sync(() => pauses.push(ms)) })
    const row = `${second}  nightly  ${repository}`
    expect(yield* watched(60_000)).toEqual({
      code: 1,
      err: "Runs watched: 1. Not settled: 1. A cycle starts every 60 seconds.\n",
      out: [
        `${row}  ended (completed)`,
        ...[1, 2, 3, 4, 5].map((attempt) => `${row}  collection failed (attempt ${attempt} of 5): ${STORE_FAILURE}`),
        `${row}  gave up after 5 failed attempts; use collect to try again`,
        "Summary. Runs: 1. With a report: 0. Settled: 0. Watch failures: 1. Not settled: 0.",
        `${row}  succeeded (completed)  collection failed  no report`,
        ""
      ].join("\n")
    })
    expect(pauses.splice(0)).toEqual(Array(4).fill(60_000))
    const lines = linesOf((yield* watched(3_600_000, "--interval", "3600", "--json")).out)
    expect(pauses).toEqual(Array(4).fill(3_600_000))
    expect(lines.slice(5)).toMatchObject([
      { type: "gave_up", id: second, attempt: 5, attempts: 5, error: STORE_FAILURE },
      { type: "summary", total: 1, settled: 0, failed: 1, not_settled: 0, runs: [{ id: second, settled: false, gave_up: true }] }
    ])
  }).pipe(Effect.provide(endedRunsWithoutStore), Effect.provideService(FirstRetryDelayMs, 0)))

timed("watch gives a run up when its status check has failed for too long", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const home = yield* workspace
    yield* runningRuns(home)
    const watched = (...args: ReadonlyArray<string>) => time.intercept(cli(home, "watch", third, ...args), { every: 60_000, between: () => time.advance("3 hours") })
    const stuck = yield* watched()
    expect([stuck.code, stuck.out]).toEqual([
      1,
      [
        `${third}  nightly  ${otherRepository}  gave up, the status check failed for too long: connection lost`,
        "Summary. Runs: 1. With a report: 0. Settled: 0. Watch failures: 1. Not settled: 0.",
        `${third}  nightly  ${otherRepository}  running  status check failed  no report`,
        ""
      ].join("\n")
    ])
    expect(linesOf((yield* watched("--json")).out)[0]).toMatchObject({ type: "gave_up", id: third, state: "running", error: "connection lost" })
  }).pipe(Effect.provide(executorThat({ observe: () => connectionLost }))))

live("watch names a run that started and a run that never started", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const pending = { ...NOT_ENDED, label: "nightly" } as const
    yield* writeRecord(home, { ...finished(home), ...pending, id: second, state: "launching" })
    yield* writeRecord(home, { ...finished(home), ...pending, id: third, state: "prepared", end: "cancelled", started_at: null })
    expect(yield* cli(home, "watch", "--once")).toEqual({
      code: 0,
      err: "",
      out: [
        `${second}  nightly  ${repository}  started`,
        `${third}  nightly  ${repository}  ended (cancelled)`,
        `${third}  nightly  ${repository}  did not start, nothing to collect`,
        "Summary. Runs: 2. With a report: 0. Settled: 1. Watch failures: 0. Not settled: 1.",
        `${second}  nightly  ${repository}  running  no report`,
        `${third}  nightly  ${repository}  failed (cancelled)  no report`,
        ""
      ].join("\n")
    })
  }).pipe(Effect.provide(executorThat({ observe: () => Effect.succeed<Observation>({ _tag: "Alive" }) }))))

const WITH_KEY = { [KEY_VARIABLE]: "not-a-real-key" }

const configOf = (home: string): string => join(home, "ultrafuzz.toml")

const changedConfig = Effect.fn("changedConfig")(function*(home: string, change: (config: string) => string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(configOf(home), change(yield* fs.readFileString(configOf(home))))
})

const LaunchLine = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

live("launch --revision audits the named commit, and without it the head of the default branch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    const source = join(home, "source-repository")
    yield* fs.makeDirectory(source)
    const git = (...args: ReadonlyArray<string>) => Effect.map(fixtureGit(args, source), (stdout) => stdout.trim())
    const committed = Effect.fn("committed")(function*(contract: string) {
      yield* fs.writeFileString(join(source, "contract.sol"), `contract ${contract} {}\n`)
      yield* git("add", ".")
      yield* git("commit", "-qm", contract)
      return yield* git("rev-parse", "HEAD")
    })
    yield* git("init", "-q", "--initial-branch=main")
    const old = yield* committed("Old")
    const head = yield* committed("New")
    yield* changedConfig(home, (config) => config.replace(`"${repository}"`, JSON.stringify(source)))
    const auditedCommit = Effect.fn("auditedCommit")(function*(...flags: ReadonlyArray<string>) {
      const launched = yield* cli(home, "launch", "example", "--label", "pinned", ...flags, "--json")
      expect(launched.code).toBe(0)
      return (yield* (yield* registryAt(home)).read(Schema.decodeUnknownSync(LaunchLine)(launched.out).id)).source.commit
    })
    expect(yield* auditedCommit("--revision", old)).toBe(old)
    expect(yield* auditedCommit()).toBe(head)
    expect((yield* cli(home, "launch", "example", "--label", "bad", "--revision=--upload-pack=x")).err).toContain("Invalid repository revision")
  }).pipe(Effect.provide(executorThat({ launch: () => Effect.succeed({ runtimeId: "container-1" }) })), Effect.provideService(HostEnvironment, WITH_KEY)))

live("each documented launch rule refuses the launch with its own text, before a run is recorded, and the same repository named twice is not a conflict", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* changedConfig(home, (config) => `${config}[repositories.other]\nurl = "${otherRepository}"\n`)
    yield* fs.writeFileString(join(home, "object.json"), "{}\n")
    const properties = join(home, "properties.md")
    yield* fs.writeFileString(properties, "P-001\n")
    const launches = { count: 0 }
    const counted = executorThat({ launch: () => Effect.sync(() => ({ runtimeId: `container-${++launches.count}` })) })
    const refusedWith = (environment: Readonly<Record<string, string>>) =>
      Effect.fn("refused")(function*(sentence: string, ...args: ReadonlyArray<string>) {
        const outcome = yield* cli(home, "launch", ...args).pipe(Effect.provide(counted), Effect.provideService(HostEnvironment, environment))
        expect([args.join(" "), outcome]).toEqual([args.join(" "), refusal(sentence)])
      })
    const withoutKey = refusedWith({})
    const refused = refusedWith(WITH_KEY)
    const one = ["example", "--label", "one"] as const
    yield* withoutKey(`Set ${KEY_VARIABLE} to an OpenRouter API key.`, ...one)
    yield* withoutKey("Set OTHER_ULTRAFUZZ_TEST_KEY to an OpenRouter API key.", ...one, "--key-env", "OTHER_ULTRAFUZZ_TEST_KEY")
    yield* withoutKey("Invalid key environment variable name", ...one, "--key-env", "NOT A NAME")
    for (const bad of ["bad label", "a/b", "..", ".", "-leading", "x".repeat(121)]) {
      yield* refused("--label is required; use letters, digits, dots, underscores or hyphens.", "example", `--label=${bad}`)
    }
    yield* refused("launch requires a repository alias and --label.", "example")
    yield* refused("launch requires a repository alias and --label.", "--label", "one")
    yield* refused("Unknown repository missing; add it to ultrafuzz.toml.", "missing", "--label", "one")
    for (const seconds of ["100", "3599", "86401", "90000"]) {
      yield* refused("Timeout must be between 3600 and 86400 seconds, including continuation and export time.", ...one, "--timeout", seconds)
    }
    yield* refused("--timeout must be a positive integer.", ...one, "--timeout", "1.5")
    yield* refused("A model is required", ...one, "--model", "  ")
    yield* refused("--harness must be one of claude-code, opencode, codex.", ...one, "--harness", "cursor")
    yield* refused("--executor must be one of docker, modal.", ...one, "--executor", "kubernetes")
    yield* refused("Executor modal is not configured. Add a [modal] table to ultrafuzz.toml.", ...one, "--executor", "modal")
    yield* refused(
      "--publish needs a results repository. Set results_repository under [repositories.example] in ultrafuzz.toml, or launch without --publish to keep the report on this machine.",
      ...one,
      "--publish"
    )
    yield* refused("Specify the repository once.", "example", "--repository", "other", "--label", "one")
    yield* refused("Input names must be unique.", ...one, "--input", "notes=./a.md", "--input", "notes=./b.md")
    yield* refused(
      "Supply properties using either --properties or a named input, not both.",
      ...one,
      "--profile",
      "v2/stateful-fuzzing",
      "--properties",
      properties,
      "--input",
      `properties=${properties}`
    )
    yield* refused("--inputs must name a JSON file containing an array.", ...one, "--inputs", join(home, "object.json"))
    yield* refused("v2/stateful-fuzzing requires --properties <file | run-id>.", ...one, "--profile", "v2/stateful-fuzzing")
    yield* changedConfig(home, (config) => config.replace('"example/model"', '""'))
    yield* refused("A model is required", ...one)
    yield* refused("A model is required", "example", "--repository", "example", "--label", "one")
    expect(yield* Effect.orElseSucceed(fs.readDirectory(join(home, "runs")), () => [])).toEqual([])
    expect(launches.count).toBe(0)
  }))

live("a launch in a workspace whose results repository is an audited repository is refused before the executor is asked and before a run is recorded, as is list", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* changedConfig(home, (config) => `${config}results_repository = "Example/Source"\n`)
    const asked: Array<string> = []
    const called = (operation: string) => Effect.sync(() => {
      asked.push(operation)
    })
    const recording = executorThat({ prepare: () => called("prepare"), launch: () => Effect.as(called("launch"), { runtimeId: "container-1" }) })
    const sentence =
      `Config repositories.example.results_repository is Example/Source, the audited repository of repositories.example (${repository}). Set it to a private repository that no repository in ultrafuzz.toml audits.`
    const run = (...args: ReadonlyArray<string>) => cli(home, ...args).pipe(Effect.provide(recording), Effect.provideService(HostEnvironment, WITH_KEY))
    expect(yield* run("launch", "example", "--label", "one", "--publish")).toEqual(refusal(sentence))
    expect(yield* run("launch", "example", "--label", "one")).toEqual(refusal(sentence))
    expect(yield* run("launch", "example", "--label", "one", "--publish", "--json")).toEqual(refusalAsJson(sentence))
    expect(yield* run("list")).toEqual(refusal(sentence))
    expect(yield* Effect.orElseSucceed(fs.readDirectory(join(home, "runs")), () => [])).toEqual([])
    expect(asked).toEqual([])
  }))

live("an executor that is not configured is refused by launch as a JSON error line, and by recover", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const sentence = "Executor modal is not configured. Add a [modal] table to ultrafuzz.toml."
    expect(yield* cli(home, "launch", "example", "--label", "one", "--executor", "modal", "--json")).toEqual(refusalAsJson(sentence))
    expect(yield* cli(home, "recover", "--executor", "modal")).toEqual(refusal(sentence))
    expect((yield* cli(home, "list")).out).toBe("No runs yet.\n")
  }).pipe(Effect.provideService(HostEnvironment, WITH_KEY)))

const STORE_WITHOUT_RECORD = { store: `ultrafuzz-${third}`, reason: "The store has no run record" }

const storesOfTwoRuns = (home: string) =>
  executorThat({
    recoverRecords: () =>
      Effect.succeed({
        records: [
          finished(home, { source: { repository, commit: "f".repeat(40) } }),
          { ...finished(home), ...NOT_ENDED, id: second, state: "running" }
        ],
        failures: [STORE_WITHOUT_RECORD]
      })
  })

live("recover prints the runs on standard output and one line for each conflict on standard error, exits with code 0, and its JSON line has runs, failures and conflicts in that order", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const kept = yield* settledRun(home)
    const conflict = `Run ${id}: the local record differs from the record in the docker store (source.commit). The local record is kept.\n`
    const recovered = yield* Effect.provide(cli(home, "recover", "--json"), storesOfTwoRuns(home))
    expect([recovered.code, recovered.err]).toEqual([0, conflict])
    const json = objectIn(recovered.out)
    expect(Object.keys(json)).toEqual(["schema", "runs", "failures", "conflicts"])
    expect(json).toEqual({
      schema: "ultrafuzz.recover.v2",
      runs: [kept, { ...finished(home), ...NOT_ENDED, id: second, state: "running" }],
      failures: [{ executor: "docker", ...STORE_WITHOUT_RECORD }],
      conflicts: [{ id, fields: ["source.commit"] }]
    })
    expect(Object.keys(objectAt(json, "failures", 0))).toEqual(["executor", "store", "reason"])
    expect(yield* Effect.provide(cli(home, "recover"), storesOfTwoRuns(home))).toEqual({
      code: 0,
      err: conflict,
      out: `${id}  baseline  succeeded (completed)  ${reportOf(home)}\n${second}  baseline  running\n`
    })
  }))

live("recover without a run, a failure or a conflict prints one line, and its JSON line has the three empty lists", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli(home, "recover")).toEqual({ code: 0, err: "", out: "No recoverable runs found.\n" })
    expect(yield* cli(home, "recover", "--json")).toEqual({ code: 0, err: "", out: '{"schema":"ultrafuzz.recover.v2","runs":[],"failures":[],"conflicts":[]}\n' })
  }).pipe(Effect.provide(executorThat({ recoverRecords: () => Effect.succeed({ records: [], failures: [] }) }))))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_COMMANDS_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-recover-test"

const refusedStore = { store: `ultrafuzz-${id}`, reason: `Error response from daemon: access denied for ${HOST_SECRET}` }

live("recover replaces a secret of the host in the reason that an executor gives for a store that it could not use, before the reason is in the JSON line", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const home = yield* workspace
    const recovered = yield* cli(home, "recover", "--json")
    expect([recovered.code, recovered.err]).toEqual([0, ""])
    expect(recovered.out).toBe(
      `{"schema":"ultrafuzz.recover.v2","runs":[],"failures":[{"executor":"docker","store":"ultrafuzz-${id}","reason":"Error response from daemon: access denied for [REDACTED]"}],"conflicts":[]}\n`
    )
  }).pipe(Effect.provide(executorThat({ recoverRecords: () => Effect.succeed({ records: [], failures: [refusedStore] }) }))))

live("recover in a workspace with one executor fails with the sentence of that executor when it cannot be read, with and without its name, and writes no record", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli(home, "recover")).toEqual(refusal(STORE_FAILURE))
    expect(yield* cli(home, "recover", "--json")).toEqual(refusalAsJson(STORE_FAILURE))
    expect(yield* cli(home, "recover", "--executor", "docker")).toEqual(refusal(STORE_FAILURE))
    expect(yield* cli(home, "recover", id)).toEqual(refusal(STORE_FAILURE))
    expect((yield* cli(home, "list")).out).toBe("No runs yet.\n")
  }))

const awaySentence = (name: ExecutorName): string => `The ${name} platform is away`

const awayLine = (name: ExecutorName): string => `The ${name} executor could not be read: ${awaySentence(name)}\n`

const twoExecutorsOfWhich = (home: string, away: ReadonlyArray<ExecutorName>) =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.succeed(executorWith({
      recoverRecords: () =>
        away.includes(name)
          ? Effect.fail(new ExecutorFailure({ cause: new Error(awaySentence(name)) }))
          : Effect.succeed({ records: [{ ...finished(home), ...NOT_ENDED, id: second, state: "running" }], failures: [] })
    }))
  )

live("recover in a workspace with two executors reports the one that cannot be read as a failure with one line, writes the runs of the other and exits with code 0", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* changedConfig(home, (config) => config + MODAL_TABLE)
    const modalAway = twoExecutorsOfWhich(home, ["modal"])
    expect(yield* Effect.provide(cli(home, "recover"), modalAway)).toEqual({ code: 0, err: awayLine("modal"), out: `${second}  baseline  running\n` })
    const recovered = yield* Effect.provide(cli(home, "recover", "--json"), modalAway)
    expect([recovered.code, recovered.err]).toEqual([0, awayLine("modal")])
    expect(JSON.parse(recovered.out)).toEqual({
      schema: "ultrafuzz.recover.v2",
      runs: [{ ...finished(home), ...NOT_ENDED, id: second, state: "running" }],
      failures: [{ executor: "modal", store: null, reason: awaySentence("modal") }],
      conflicts: []
    })
  }))

live("recover in a workspace with two executors writes one line for each when neither can be read, fails with the sentence of the first and writes no record", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* changedConfig(home, (config) => config + MODAL_TABLE)
    const bothAway = twoExecutorsOfWhich(home, ["docker", "modal"])
    const lines = awayLine("docker") + awayLine("modal")
    expect(yield* Effect.provide(cli(home, "recover"), bothAway)).toEqual({ code: 1, err: `${lines}Error: ${awaySentence("docker")}\n`, out: "" })
    expect(yield* Effect.provide(cli(home, "recover", "--json"), bothAway)).toEqual({ ...refusalAsJson(awaySentence("docker")), err: lines })
    expect((yield* cli(home, "list")).out).toBe("No runs yet.\n")
  }))

const LOGIN_REFUSED = "docker volume ls failed (exit 1): login with [REDACTED] was refused"

const loginRefusedOn = (name: string) => Effect.fail(new ExecutorFailure({ cause: new Error(`${name}: ${LOGIN_REFUSED.replace("[REDACTED]", HOST_SECRET)}`) }))

live("recover that fails as a whole command replaces a secret of the host in the sentence of the executor, in the error line and in the JSON error line, with one executor, with its name and with a run ID", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const home = yield* workspace
    const sentence = `only: ${LOGIN_REFUSED}`
    expect(yield* cli(home, "recover")).toEqual(refusal(sentence))
    expect(yield* cli(home, "recover", "--json")).toEqual(refusalAsJson(sentence))
    expect(yield* cli(home, "recover", "--executor", "docker")).toEqual(refusal(sentence))
    expect(yield* cli(home, "recover", id)).toEqual(refusal(sentence))
    expect(yield* cli(home, "recover", id, "--json")).toEqual(refusalAsJson(sentence))
    expect((yield* cli(home, "list")).out).toBe("No runs yet.\n")
  }).pipe(Effect.provide(executorThat({ recoverRecords: () => loginRefusedOn("only") }))))

live("recover with two executors that both cannot be read replaces a secret of the host in the line of each and in the sentence of the command", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const home = yield* workspace
    yield* changedConfig(home, (config) => config + MODAL_TABLE)
    const bothRefuse = ExecutorRegistry.loadedOnceBy((name) => Effect.succeed(executorWith({ recoverRecords: () => loginRefusedOn(name) })))
    const lines = `The docker executor could not be read: docker: ${LOGIN_REFUSED}\nThe modal executor could not be read: modal: ${LOGIN_REFUSED}\n`
    expect(yield* Effect.provide(cli(home, "recover"), bothRefuse)).toEqual({ code: 1, err: `${lines}Error: docker: ${LOGIN_REFUSED}\n`, out: "" })
    expect(yield* Effect.provide(cli(home, "recover", "--json"), bothRefuse)).toEqual({ ...refusalAsJson(`docker: ${LOGIN_REFUSED}`), err: lines })
  }))

live("wait on a run whose launch ended long ago, before the run reached the executor, returns with code 0 and says why the run did not start", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "prepared", started_at: null }))
    expect(yield* cli(home, "wait", id)).toEqual({
      code: 0,
      err: "",
      out: `${id}  baseline  failed (error)\nError: The launch command ended before the run reached the executor.\nThe run did not start, so there is nothing to collect.\n`
    })
    expect(JSON.parse((yield* cli(home, "status", id, "--json")).out)).toMatchObject({ state: "finished", status: "failed", end: "error", collection: "collected", package_path: null })
  }))

live("collect refuses a run that still runs", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { ...NOT_ENDED, state: "running" }))
    expect(yield* cli(home, "collect", id)).toEqual(refusal("Run is still active; use status or wait."))
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  running\n`)
  }).pipe(Effect.provide(executorThat({ observe: () => Effect.succeed(ALIVE) }))))

live("list marks a run whose collection failed and a run that was collected without a report", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, finished(home, { collection: { state: "failed", path: null, report: null, error: STORE_FAILURE } }))
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  collection failed\n`)
    yield* writeRecord(home, finished(home, { status: "failed", collection: { state: "collected", path: packageOf(home), report: null } }))
    expect((yield* cli(home, "list")).out).toBe(`${id}  baseline  ${repository}  failed (completed)  no report\n`)
  }))

const ProfilesLine = Schema.fromJsonString(Schema.Struct({
  profiles: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, harnesses: Schema.Array(Schema.String) }))
}))

live("profiles prints each profile with its harnesses and its description", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const { profiles } = Schema.decodeUnknownSync(ProfilesLine)((yield* cli(home, "profiles", "--json")).out)
    expect(profiles.map((profile) => profile.name)).toEqual(["v2/pareto", "v2/property-specification-collaborative", "v2/stateful-fuzzing"])
    const text = (yield* cli(home, "profiles")).out
    for (const profile of profiles) {
      expect(profile.description.length).toBeGreaterThan(20)
      expect(text).toContain(`${profile.name}  ${profile.harnesses.join(", ")}\n  ${profile.description}\n`)
    }
  }))

const fourth = "20261103-150000-99aabbcc"

const volumeOf = (run: string): StoreIdentity => ({ kind: "docker-volume", name: `ultrafuzz-${run}`, id: `ultrafuzz-${run}@2026-11-03T12:00:00Z`, createdAt: "2026-11-03T12:00:00Z" })

const oldRun = (home: string, changes: Partial<RunRecord> & { readonly id: string }): RunRecord => ({
  ...finished(home),
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${changes.id}`, volume_name: `ultrafuzz-${changes.id}`, runtime_id: "container-1" },
  ...changes
})

const NOT_COLLECTED = { state: "pending", path: null, report: null } as const

const storesThat = (answers: Partial<Pick<Executor, "inspectStore" | "removeStore">> = {}) => {
  const asked: Array<string> = []
  const usual: Pick<Executor, "inspectStore" | "removeStore"> = {
    inspectStore: (record) => Effect.succeed(Option.some(volumeOf(record.id))),
    removeStore: ({ expected, record }) =>
      Effect.succeed([
        { kind: "docker-container", name: expected.name, id: record.executor.runtime_id, outcome: "deleted" },
        { kind: expected.kind, name: expected.name, id: expected.id, outcome: "deleted" }
      ])
  }
  const answering = { ...usual, ...answers }
  return {
    asked,
    layer: executorThat({
      inspectStore: (record) => Effect.suspend(() => {
        asked.push(`inspect ${record.id}`)
        return answering.inspectStore(record)
      }),
      removeStore: (removal) => Effect.suspend(() => {
        asked.push(`remove ${removal.record.id}`)
        return answering.removeStore(removal)
      })
    })
  }
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const endedJustNow = Effect.map(Clock.currentTimeMillis, (now) => new Date(now).toISOString())

live("cleanup prints one line for each run that is old enough and then the counts, and it marks a run whose report is lost", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, oldRun(home, { id }))
    yield* writeRecord(home, oldRun(home, { id: second, label: "nightly", collection: NOT_COLLECTED }))
    yield* writeRecord(home, oldRun(home, { id: third, finished_at: yield* endedJustNow }))
    yield* writeRecord(home, oldRun(home, { id: fourth, ...NOT_ENDED, state: "running" }))
    const stores = storesThat()
    const dry = yield* Effect.provide(cli(home, "cleanup", "--dry-run"), stores.layer)
    expect(dry).toEqual({
      code: 0,
      err: "",
      out: [
        `${id}  baseline  would delete docker-volume ultrafuzz-${id}`,
        `${second}  nightly  would delete docker-volume ultrafuzz-${second}  NOT COLLECTED: the report will be lost`,
        "Dry run: nothing was removed. Retention period in days: 7. Selected: 2. Would delete: 2. Absent: 0. Kept: 0. Failed: 0. Not old enough: 1.",
        ""
      ].join("\n")
    })
    expect(stores.asked).toEqual([`inspect ${id}`, `inspect ${second}`])
    const registry = yield* registryAt(home)
    expect([(yield* registry.read(id)).cleanup, (yield* registry.read(second)).cleanup]).toEqual([undefined, undefined])
    const pass = yield* Effect.provide(cli(home, "cleanup"), stores.layer)
    expect(pass).toEqual({
      code: 0,
      err: "",
      out: [
        `${id}  baseline  deleted docker-volume ultrafuzz-${id}`,
        `${second}  nightly  deleted docker-volume ultrafuzz-${second}  NOT COLLECTED: the report is lost`,
        "Cleanup. Retention period in days: 7. Selected: 2. Deleted: 2. Absent: 0. Kept: 0. Failed: 0. Not old enough: 1.",
        ""
      ].join("\n")
    })
    expect([(yield* registry.read(id)).cleanup?.state, (yield* registry.read(second)).cleanup?.state, (yield* registry.read(third)).cleanup]).toEqual(["deleted", "deleted", undefined])
    expect(yield* Effect.provide(cli(home, "cleanup"), stores.layer)).toEqual({
      code: 0,
      err: "",
      out: "Cleanup. Retention period in days: 7. Selected: 0. Deleted: 0. Absent: 0. Kept: 0. Failed: 0. Not old enough: 1.\n"
    })
  }))

live("with --json, cleanup prints one line with the schema ultrafuzz.cleanup.v2, the period, the cutoff and each selected run with its store, its outcome and its resources", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), `${yield* fs.readFileString(join(home, "ultrafuzz.toml"))}[retention]\ndays = 2.5\n`)
    yield* writeRecord(home, oldRun(home, { id, collection: NOT_COLLECTED }))
    yield* writeRecord(home, oldRun(home, { id: third, finished_at: yield* endedJustNow }))
    const store = { kind: "docker-volume", name: `ultrafuzz-${id}`, id: `ultrafuzz-${id}@2026-11-03T12:00:00Z` }
    const run = { id, label: "baseline", executor: "docker", finished_at: "2026-11-03T13:00:00Z", collection: "pending", publication: "disabled", report_lost: true }
    const dry = yield* Effect.provide(cli(home, "cleanup", "--dry-run", "--json"), storesThat().layer)
    expect([dry.code, dry.err, dry.out.trimEnd().split("\n").length]).toEqual([0, "", 1])
    const looked = objectIn(dry.out)
    expect(Object.keys(looked)).toEqual(["schema", "dry_run", "executor", "retention_days", "cutoff", "selected", "not_old_enough"])
    expect(looked).toEqual({
      schema: "ultrafuzz.cleanup.v2",
      dry_run: true,
      executor: null,
      retention_days: 2.5,
      cutoff: expect.stringMatching(ISO_TIME),
      selected: [{ ...run, age_days: expect.any(Number), store, outcome: "would-delete", resources: [] }],
      not_old_enough: 1
    })
    expect(Object.keys(objectAt(looked, "selected", 0))).toEqual(["id", "label", "executor", "finished_at", "age_days", "collection", "publication", "report_lost", "store", "outcome", "resources"])
    expect(memberAt(looked, "selected", 0, "age_days")).toBeGreaterThan(28)
    const removed = JSON.parse((yield* Effect.provide(cli(home, "cleanup", "--executor", "docker", "--json"), storesThat().layer)).out)
    expect(removed).toMatchObject({
      schema: "ultrafuzz.cleanup.v2",
      dry_run: false,
      executor: "docker",
      selected: [{
        ...run,
        store,
        outcome: "deleted",
        resources: [{ kind: "docker-container", name: store.name, id: "container-1", outcome: "deleted" }, { ...store, outcome: "deleted" }]
      }]
    })
  }))

live("cleanup --executor works only on the runs of that executor, also for an executor that the configuration has no table for, and an unknown executor name is refused", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, oldRun(home, { id }))
    yield* writeRecord(home, {
      ...oldRun(home, { id: second }),
      executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: second, runtime_id: "sb-1", volume_id: "vo-1" }
    })
    const stores = storesThat()
    expect(yield* Effect.provide(cli(home, "cleanup", "--executor", "kubernetes"), stores.layer)).toEqual(refusal("--executor must be one of docker, modal."))
    expect(yield* Effect.provide(cli(home, "cleanup", "--executor", "kubernetes", "--json"), stores.layer)).toEqual(refusalAsJson("--executor must be one of docker, modal."))
    expect(stores.asked).toEqual([])
    const onModal = yield* Effect.provide(cli(home, "cleanup", "--executor", "modal"), stores.layer)
    expect(onModal.out).toStartWith(`${second}  baseline  deleted docker-volume ultrafuzz-${second}\nCleanup. Retention period in days: 7. Selected: 1. Deleted: 1.`)
    expect(stores.asked).toEqual([`inspect ${second}`, `remove ${second}`])
    const onDocker = yield* Effect.provide(cli(home, "cleanup", "--executor=docker", "--dry-run"), stores.layer)
    expect(onDocker.out).toStartWith(`${id}  baseline  would delete docker-volume ultrafuzz-${id}\nDry run: nothing was removed.`)
  }))

const CleanupLine = Schema.fromJsonString(Schema.Struct({ selected: Schema.Array(Schema.Struct({ outcome: Schema.String })) }))

live("cleanup ends with code 1 only when the removal of a selected run failed: a store that is gone and a run that is kept do not fail it", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* settledRun(home)
    yield* writeRecord(home, oldRun(home, { id: second, finished_at: null }))
    yield* writeRecord(home, oldRun(home, { id: third }))
    const lastIsGone: Executor["inspectStore"] = (record) => Effect.succeed(record.id === third ? Option.none() : Option.some(volumeOf(record.id)))
    expect(yield* Effect.provide(cli(home, "cleanup", "--dry-run"), storesThat({ inspectStore: lastIsGone }).layer)).toEqual({
      code: 0,
      err: "",
      out: [
        `${id}  baseline  would delete docker-volume ultrafuzz-${id}`,
        `${second}  baseline  kept: no end time`,
        `${third}  baseline  absent: the executor has no store of this run`,
        "Dry run: nothing was removed. Retention period in days: 7. Selected: 3. Would delete: 1. Absent: 1. Kept: 1. Failed: 0. Not old enough: 0.",
        ""
      ].join("\n")
    })
    const refusing = storesThat({
      inspectStore: lastIsGone,
      removeStore: ({ expected }) => Effect.succeed([{ kind: expected.kind, name: expected.name, id: expected.id, outcome: "retained", error: "volume is in use" }])
    })
    expect(yield* Effect.provide(cli(home, "cleanup"), refusing.layer)).toEqual({
      code: 1,
      err: "",
      out: [
        `${id}  baseline  failed: volume is in use`,
        `${second}  baseline  kept: no end time`,
        `${third}  baseline  absent: the executor has no store of this run`,
        "Cleanup. Retention period in days: 7. Selected: 3. Deleted: 0. Absent: 1. Kept: 1. Failed: 1. Not old enough: 0.",
        ""
      ].join("\n")
    })
    const asJson = yield* Effect.provide(cli(home, "cleanup", "--json"), refusing.layer)
    expect([asJson.code, Schema.decodeUnknownSync(CleanupLine)(asJson.out).selected.map((run) => run.outcome)]).toEqual([1, ["failed", "kept", "absent"]])
    expect(yield* cli(home, "status", id)).toEqual({
      code: 0,
      err: "",
      out: `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nCleanup failed: volume is in use\n`
    })
    const unreachable = yield* cli(home, "cleanup", "--dry-run")
    expect([unreachable.code, unreachable.out.split("\n")[0]]).toEqual([1, `${id}  baseline  failed: ${STORE_FAILURE}`])
    expect((yield* Effect.provide(cli(home, "cleanup"), storesThat({ inspectStore: lastIsGone }).layer)).code).toBe(0)
  }))

live("cleanup without Modal credentials leaves the Modal runs with one line on stderr, removes the Docker store and ends with code 0", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const onModal = (run: string): RunRecord => ({
      ...oldRun(home, { id: run }),
      executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: run, runtime_id: "sb-1", volume_id: "vo-1" }
    })
    yield* writeRecord(home, onModal(id))
    yield* writeRecord(home, oldRun(home, { id: second }))
    yield* writeRecord(home, onModal(third))
    const withoutCredentials = Effect.fail(new ExecutorFailure({ cause: new CredentialsNotFound({ message: "Modal credentials were not found." }) }))
    const stores = storesThat({ inspectStore: (record) => record.executor.name === "modal" ? withoutCredentials : Effect.succeed(Option.some(volumeOf(record.id))) })
    const pass = yield* Effect.provide(cli(home, "cleanup"), stores.layer)
    expect(pass).toEqual({
      code: 0,
      err: "The credentials of the modal executor were not found. Cleanup leaves the runs of that executor as they are.\n",
      out: [
        `${id}  baseline  kept: the credentials of the executor were not found`,
        `${second}  baseline  deleted docker-volume ultrafuzz-${second}`,
        `${third}  baseline  kept: the credentials of the executor were not found`,
        "Cleanup. Retention period in days: 7. Selected: 3. Deleted: 1. Absent: 0. Kept: 2. Failed: 0. Not old enough: 0.",
        ""
      ].join("\n")
    })
    expect(stores.asked).toEqual([`inspect ${id}`, `inspect ${second}`, `remove ${second}`])
    const registry = yield* registryAt(home)
    expect([(yield* registry.read(id)).cleanup, (yield* registry.read(second)).cleanup?.state, (yield* registry.read(third)).cleanup]).toEqual([undefined, "deleted", undefined])
  }))

const ENVELOPE_OF_A_RUN = ["schema", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "run"]

live("after cleanup removed the store of a run that was not collected, status says so once and asks no executor, collect and wait fail, and watch and recover leave the run alone", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* writeRecord(home, oldRun(home, { id, collection: NOT_COLLECTED }))
    expect((yield* Effect.provide(cli(home, "cleanup"), storesThat().layer)).code).toBe(0)
    const removedAt = (yield* (yield* registryAt(home)).read(id)).cleanup?.deleted_at ?? ""
    expect(removedAt).toMatch(ISO_TIME)
    const text = [
      `${id}  baseline  succeeded (completed)`,
      `Collection failed: The store of this run was removed by cleanup at ${removedAt}. Nothing can be collected.`,
      `Store removed by cleanup: ${removedAt}`,
      ""
    ].join("\n")
    const asked: Array<string> = []
    const noted = (operation: string) => Effect.andThen(Effect.sync(() => asked.push(operation)), connectionLost)
    const executor = executorThat({ observe: () => noted("observe"), downloadOutputs: () => noted("download"), recoverRecords: () => Effect.as(Effect.sync(() => asked.push("recover")), { records: [], failures: [] }) })
    const run = (...args: ReadonlyArray<string>) => Effect.provide(cli(home, ...args), executor)
    expect(yield* run("status", id)).toEqual({ code: 0, err: "", out: text })
    const record = yield* fs.readFileString(join(home, "runs", id, "run.json"))
    expect(yield* run("status", id)).toEqual({ code: 0, err: "", out: text })
    expect(yield* run("collect", id)).toEqual({ code: 1, err: "", out: text })
    expect(yield* run("collect", id, "--force")).toEqual({ code: 1, err: "", out: text })
    expect(yield* run("wait", id)).toEqual({ code: 1, err: "", out: text })
    expect(yield* run("watch", "--once")).toEqual({ code: 0, err: "", out: "No runs to watch.\n" })
    expect((yield* run("list")).out).toBe(`${id}  baseline  ${repository}  succeeded (completed)  collection failed\n`)
    expect(asked).toEqual([])
    expect(yield* run("recover", id)).toEqual({ code: 0, err: "", out: "No recoverable runs found.\n" })
    expect(yield* fs.readFileString(join(home, "runs", id, "run.json"))).toBe(record)
    const json = objectIn((yield* run("status", id, "--json")).out)
    expect(Object.keys(json)).toEqual(ENVELOPE_OF_A_RUN)
    expect(json).toMatchObject({ schema: "ultrafuzz.status.v2", state: "finished", status: "succeeded", end: "completed", collection: "failed", run: { cleanup: { state: "deleted", deleted_at: removedAt } } })
  }))

live("after cleanup removed the store of a collected run, the report stays where it was, status and collect show the removal, and a forced collection is refused with a sentence that names the cleanup", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* settledRun(home)
    expect((yield* Effect.provide(cli(home, "cleanup"), storesThat().layer)).out).toStartWith(`${id}  baseline  deleted docker-volume ultrafuzz-${id}\n`)
    const removedAt = (yield* (yield* registryAt(home)).read(id)).cleanup?.deleted_at ?? ""
    const text = `${id}  baseline  succeeded (completed)\nReport: ${reportOf(home)}\nStore removed by cleanup: ${removedAt}\n`
    for (const command of ["status", "collect", "wait"]) expect(yield* cli(home, command, id)).toEqual({ code: 0, err: "", out: text })
    expect(yield* cli(home, "collect", id, "--force")).toEqual(
      refusal(`Run ${id}: the store was removed by cleanup at ${removedAt}. The earlier package is kept, and the record is not changed.`)
    )
    expect(yield* fs.readFileString(reportOf(home))).toBe("# Report\n")
    expect(yield* cli(home, "watch", "--once")).toEqual({ code: 0, err: "", out: "No runs to watch.\n" })
    expect(Object.keys(objectIn((yield* cli(home, "collect", id, "--json")).out))).toEqual(ENVELOPE_OF_A_RUN)
  }))

const decided = (home: string, decision: "accepted" | "declined") =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.writeFileString(
      join(home, "automatic-cleanup.json"),
      JSON.stringify({ schema: "ultrafuzz.automatic-cleanup.v2", decision, decided_at: "2026-11-01T00:00:00.000Z", timer: null })
    ))

const IN_USE: Executor["removeStore"] = ({ expected }) => Effect.succeed([{ kind: expected.kind, name: expected.name, id: expected.id, outcome: "retained", error: "volume is in use" }])

const FIELDS_OF_A_WATCH_EVENT = ["schema", "type", "at", "id", "state", "status", "end", "executor", "collection", "publication", "package_path", "report_path", "pr_url", "label", "repository"]

live("watch removes nothing without an accepted decision, and with one it prints a line for each removed store and each failed removal, as text and as JSON, which change neither its summary nor its exit code", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* writeRecord(home, oldRun(home, { id }))
    yield* writeRecord(home, oldRun(home, { id: second, label: "nightly" }))
    const stores = storesThat({ removeStore: (removal) => removal.record.id === second ? IN_USE(removal) : Effect.succeed([{ kind: "docker-volume", name: removal.expected.name, id: removal.expected.id, outcome: "deleted" }]) })
    const watch = (...flags: ReadonlyArray<string>) => Effect.provide(cli(home, "watch", "--once", ...flags), stores.layer)
    const nothingToWatch = { code: 0, err: "", out: "No runs to watch.\n" }
    expect(yield* watch()).toEqual(nothingToWatch)
    yield* decided(home, "declined")
    expect(yield* watch()).toEqual(nothingToWatch)
    expect(stores.asked).toEqual([])
    yield* decided(home, "accepted")
    expect(yield* watch()).toEqual({
      code: 0,
      err: "",
      out: [
        `${id}  baseline  ${repository}  store removed: docker-volume ultrafuzz-${id}`,
        `${second}  nightly  ${repository}  store removal failed: volume is in use`,
        "No runs to watch.",
        ""
      ].join("\n")
    })
    expect(stores.asked).toEqual([`inspect ${id}`, `remove ${id}`, `inspect ${second}`, `remove ${second}`])
    yield* writeRecord(home, oldRun(home, { id: third, collection: NOT_COLLECTED }))
    const json = yield* watch("--label", "of-no-run", "--json")
    const [failed, removed, summary] = linesOf(json.out)
    const store = { kind: "docker-volume", name: `ultrafuzz-${third}`, id: `ultrafuzz-${third}@2026-11-03T12:00:00Z` }
    expect([json.code, json.err]).toEqual([0, ""])
    expect(failed).toEqual({
      schema: "ultrafuzz.watch.v2",
      type: "store_removal_failed",
      at: expect.stringMatching(ISO_TIME),
      id: second,
      state: "finished",
      status: "succeeded",
      end: "completed",
      executor: "docker",
      collection: "collected",
      publication: "disabled",
      package_path: packageOf(home),
      report_path: reportOf(home),
      pr_url: null,
      label: "nightly",
      repository,
      store: { kind: "docker-volume", name: `ultrafuzz-${second}`, id: `ultrafuzz-${second}@2026-11-03T12:00:00Z` },
      error: "volume is in use"
    })
    expect(removed).toMatchObject({ schema: "ultrafuzz.watch.v2", type: "store_removed", at: expect.stringMatching(ISO_TIME), id: third, collection: "pending", store, report_lost: true })
    expect([Object.keys(removed ?? {}), Object.keys(failed ?? {})]).toEqual([[...FIELDS_OF_A_WATCH_EVENT, "store", "report_lost"], [...FIELDS_OF_A_WATCH_EVENT, "store", "error"]])
    expect(summary).toMatchObject({ type: "summary", total: 0, settled: 0, failed: 0, not_settled: 0, runs: [] })
    expect((yield* Effect.provide(cli(home, "watch", third, "--once"), stores.layer)).out).toBe([
      `${second}  nightly  ${repository}  store removal failed: volume is in use`,
      "Summary. Runs: 1. With a report: 0. Settled: 1. Watch failures: 0. Not settled: 0.",
      `${third}  baseline  ${repository}  succeeded (completed)  no report`,
      ""
    ].join("\n"))
  }))

timed("a watch whose cleanup pass removes the store of a run that it did not collect records the failed collection in the same cycle: the summary counts the run as settled and as a watch failure, no count is negative, and the code is 1", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const home = yield* workspace
    yield* decided(home, "accepted")
    yield* writeRecord(home, oldRun(home, { id, collection: NOT_COLLECTED }))
    const stores = storesThat()
    const pauses = { taken: 0 }
    const watch = (...args: ReadonlyArray<string>) =>
      time.intercept(Effect.provide(cli(home, "watch", ...args), stores.layer), { every: 60_000, between: () => Effect.sync(() => pauses.taken++) })
    const row = `${id}  baseline  ${repository}`
    const summary = ["Summary. Runs: 1. With a report: 0. Settled: 1. Watch failures: 1. Not settled: 0.", `${row}  succeeded (completed)  collection failed  no report`, ""]
    expect(yield* watch(id)).toEqual({
      code: 1,
      err: "",
      out: [
        `${row}  collection failed (attempt 1 of 5): ${STORE_FAILURE}`,
        `${row}  store removed: docker-volume ultrafuzz-${id}  NOT COLLECTED: the report is lost`,
        ...summary
      ].join("\n")
    })
    expect(pauses.taken).toBe(0)
    const registry = yield* registryAt(home)
    const removedAt = (yield* registry.read(id)).cleanup?.deleted_at ?? ""
    expect(removedAt).toMatch(ISO_TIME)
    expect((yield* registry.read(id)).collection).toEqual({
      state: "failed",
      path: null,
      report: null,
      error: `The store of this run was removed by cleanup at ${removedAt}. Nothing can be collected.`
    })
    expect(yield* watch(id, "--once")).toEqual({ code: 1, err: "", out: summary.join("\n") })
    yield* writeRecord(home, oldRun(home, { id: second, label: "nightly", collection: NOT_COLLECTED }))
    const once = yield* watch(second, "--once", "--json")
    expect([once.code, once.err]).toEqual([1, ""])
    expect(linesOf(once.out).map((line) => line.type)).toEqual(["collection_failed", "store_removed", "summary"])
    expect(linesOf(once.out).at(-1)).toMatchObject({
      type: "summary",
      total: 1,
      reports: 0,
      settled: 1,
      failed: 1,
      not_settled: 0,
      runs: [{ id: second, collection: "failed", settled: true, gave_up: false }],
      unknown: []
    })
    expect(stores.asked).toEqual([`inspect ${id}`, `remove ${id}`, `inspect ${second}`, `remove ${second}`])
  }).pipe(Effect.provideService(FirstRetryDelayMs, 0)))

live("watch without Modal credentials leaves the old Modal runs with one line on stderr, removes the Docker store and ends with code 0", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    yield* decided(home, "accepted")
    yield* writeRecord(home, {
      ...oldRun(home, { id }),
      executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, volume_name: id, runtime_id: "sb-1", volume_id: "vo-1" }
    })
    yield* writeRecord(home, oldRun(home, { id: second }))
    const withoutCredentials = Effect.fail(new ExecutorFailure({ cause: new CredentialsNotFound({ message: "Modal credentials were not found." }) }))
    const stores = storesThat({ inspectStore: (record) => record.executor.name === "modal" ? withoutCredentials : Effect.succeed(Option.some(volumeOf(record.id))) })
    expect(yield* Effect.provide(cli(home, "watch", "--once"), stores.layer)).toEqual({
      code: 0,
      err: "The credentials of the modal executor were not found. Cleanup leaves the runs of that executor as they are.\n",
      out: `${second}  baseline  ${repository}  store removed: docker-volume ultrafuzz-${second}\nNo runs to watch.\n`
    })
    expect(stores.asked).toEqual([`inspect ${id}`, `inspect ${second}`, `remove ${second}`])
    const registry = yield* registryAt(home)
    expect([(yield* registry.read(id)).cleanup, (yield* registry.read(second)).cleanup?.state]).toEqual([undefined, "deleted"])
  }))
