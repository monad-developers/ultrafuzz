import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { Console, Effect, Fiber, FileSystem, Schema } from "effect"
import lockfile from "proper-lockfile"
import {
  failure,
  fromPromise,
  initWorkspace,
  LegacyFailure,
  listProfiles,
  listRuns,
  loadConfig,
  loadProfile,
  readRun,
  renderPrompt,
  stageProfile,
  stageRuntime,
  startingJob,
  storedRecord,
  toPromise,
  updateRun,
  validateRunId,
  withRunOperation,
  withRunOperationOnNewRun,
  writeRun
} from "../src/legacy"
import type { RunRecord } from "../src/types"
import { processOutput } from "./support/capture"
import * as it from "./support/effect"
import { bundledProfiles, temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const ID = "20261103-120000-aabbccdd"

const record: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "" },
  profile: { name: "v2/stateful-fuzzing", sha256: "" },
  harness: { name: "opencode", model: "example/model" },
  state: "prepared",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: `ultrafuzz-${ID}`, volume_name: `ultrafuzz-${ID}`, runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null }
}

const rejection = (call: () => Promise<unknown>) =>
  Effect.promise(() => call().then(() => new Error("The call did not reject."), (error: unknown) => error))

const shape = (error: unknown) => ({
  plain: error instanceof Error && error.constructor === Error,
  message: error instanceof Error ? error.message : String(error),
  code: Reflect.get(Object(error), "code")
})

class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { id: Schema.String }) {
  override get message() {
    return `Run ${this.id} does not exist.`
  }
}

test("Promise code gets the value of an Effect, or a rejection with the failure itself", async () => {
  expect(await toPromise(Effect.succeed(42))).toBe(42)
  const failure: unknown = await toPromise(Effect.fail(new RunNotFound({ id: "r1" }))).then(() => "resolved", (error: unknown) => error)
  expect(failure).toBeInstanceOf(RunNotFound)
  await expect(toPromise(Effect.fail(new RunNotFound({ id: "r1" })))).rejects.toThrow("Run r1 does not exist.")
  const defect = new TypeError("a bug")
  expect(await toPromise(Effect.die(defect)).then(() => "resolved", (error: unknown) => error)).toBe(defect)
})

it.live("an Effect that Promise code runs prints through the process streams, where the old tests look", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(fromPromise(() => toPromise(Effect.andThen(Console.log("to stdout"), Console.error("to stderr")))))
    expect(seen).toMatchObject({ out: "to stdout\n", err: "to stderr\n" })
  }))

it.live("a log line of an Effect that Promise code runs goes to stderr, so it cannot corrupt the output on stdout", () =>
  Effect.gen(function*() {
    const logged = Effect.andThen(Effect.logInfo("a stray log line"), Effect.logWarning("a stray warning"))
    const seen = yield* processOutput(fromPromise(() => toPromise(logged)))
    expect(seen.out).toBe("")
    expect(seen.err).toMatch(/^\[\d\d:\d\d:\d\d\.\d{3}\] INFO \(#\d+\): a stray log line\n\[\d\d:\d\d:\d\d\.\d{3}\] WARN \(#\d+\): a stray warning\n$/)
  }))

it.effect("Effect code gets the value of Promise code, or a failure with the sentence and the cause of the rejection", () =>
  Effect.gen(function*() {
    expect(yield* fromPromise(async () => "value")).toBe("value")
    const rejection = Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" })
    const failure = yield* Effect.flip(fromPromise(() => Promise.reject(rejection)))
    expect(failure).toBeInstanceOf(LegacyFailure)
    expect(failure.message).toBe("Lock file is already being held")
    expect(failure.cause).toBe(rejection)
    expect((yield* Effect.flip(fromPromise(() => Promise.reject("only text")))).message).toBe("only text")
  }))

it.live("Promise code gets a signal that aborts when the Effect is interrupted", () =>
  Effect.gen(function*() {
    const seen: Array<AbortSignal> = []
    const fiber = yield* Effect.forkChild(fromPromise((signal) => {
      seen.push(signal)
      return new Promise<never>(() => {})
    }))
    yield* Effect.sleep("20 millis")
    yield* Fiber.interrupt(fiber)
    expect(seen.map((signal) => signal.aborted)).toEqual([true])
  }))

live("Promise code sees a run that the registry does not have as a plain error with the code ENOENT", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    const sentence = `Run ${ID} was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`
    const absent = { plain: true, message: sentence, code: "ENOENT" }
    expect(shape(yield* rejection(() => readRun(home, ID)))).toEqual(absent)
    expect(shape(yield* rejection(() => updateRun(home, ID, (current) => current)))).toEqual(absent)
    expect(shape(yield* rejection(() => withRunOperation(home, "20261103-120000-00000000", async () => "done")))).toMatchObject({ plain: true, code: "ENOENT" })
    expect(yield* Effect.promise(() => listRuns(home))).toEqual([])
  }))

live("Promise code sees a held lock as a plain error with the code ELOCKED and the words of the lock", () =>
  Effect.gen(function*() {
    const home = yield* temporaryDirectory
    yield* Effect.promise(() => writeRun(home, record))
    const file = join(home, "runs", ID, "registry")
    yield* Effect.acquireRelease(Effect.promise(() => lockfile.lock(file, { realpath: false })), (release) => Effect.promise(() => release()))
    const busy = yield* rejection(() => updateRun(home, ID, (current) => current))
    expect(shape(busy)).toEqual({ plain: true, message: "Lock file is already being held", code: "ELOCKED" })
  }))

live("Promise code sees a damaged record and a bad run ID as errors without a code", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    yield* Effect.promise(() => writeRun(home, record))
    yield* fs.writeFileString(join(home, "runs", ID, "run.json"), '{"schema":')
    expect(shape(yield* rejection(() => readRun(home, ID)))).toMatchObject({ message: "JSON Parse error: Unexpected EOF", code: undefined })
    yield* fs.writeFileString(join(home, "runs", ID, "run.json"), "{}")
    expect(shape(yield* rejection(() => readRun(home, ID)))).toMatchObject({ message: `Invalid run record: ${ID}`, code: undefined })
    expect(shape(yield* rejection(() => readRun(home, "../escape")))).toMatchObject({ message: "Invalid run ID: ../escape", code: undefined })
    expect(() => validateRunId("../escape")).toThrow("Invalid run ID: ../escape")
    expect(validateRunId(ID)).toBeUndefined()
  }))

live("Promise code sees a failure of the file system as the error of the system itself, with its code", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    yield* fs.makeDirectory(join(home, "runs", ID), { recursive: true })
    yield* fs.makeDirectory(join(home, "runs", ID, "run.json"))
    const failure = yield* rejection(() => readRun(home, ID))
    expect(shape(failure)).toEqual({ plain: true, message: "EISDIR: illegal operation on a directory, read", code: "EISDIR" })
  }))

live("an operation of Promise code runs under the operation lock and rejects with the error of the operation itself", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    yield* Effect.promise(() => writeRun(home, record))
    const directory = join(home, "runs", ID)
    const during = yield* Effect.promise(() => withRunOperation(home, ID, async () => readdirSync(directory).sort()))
    expect(during).toEqual(["operation.lock", "run.json"])
    const thrown = Object.assign(new Error("the operation failed"), { code: "ELOCKED" })
    expect(yield* rejection(() => withRunOperation(home, ID, () => Promise.reject(thrown)))).toBe(thrown)
    expect((yield* fs.readDirectory(directory)).sort()).toEqual(["run.json"])
    const other = "20261103-130000-00000000"
    const inside = yield* Effect.promise(() => withRunOperationOnNewRun(home, other, async () => "made"))
    expect(inside).toBe("made")
    expect(yield* fs.readDirectory(join(home, "runs", other))).toEqual([])
  }))

live("Promise code reads the profiles of a workspace from its prompts directory, and sees a refusal as an error with the sentence", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* temporaryDirectory
    const directory = join(home, "prompts", "test", "profile")
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(join(directory, "profile.json"), JSON.stringify({ name: "test/profile", description: "Test profile", harnesses: ["opencode"], available: true }))
    yield* fs.writeFileString(join(directory, "prompt.mdx"), "Review.")
    const profile = yield* Effect.promise(() => loadProfile(home, "test/profile", "opencode"))
    expect(yield* Effect.promise(() => listProfiles(home))).toEqual([profile])
    expect(profile).toEqual({ name: "test/profile", description: "Test profile", harnesses: ["opencode"], available: true, requires_properties: false, directory })
    expect(yield* Effect.promise(() => stageProfile(home, profile, join(home, "staged")))).toMatch(/^[a-f0-9]{64}$/)
    const context = { repository: "r", commit: "c", workspace: "/w", output_dir: "/o", reference_dir: "/r", skill_dir: "/s", timeout_seconds: 3600, inputs: [] }
    expect(yield* Effect.promise(() => renderPrompt(home, profile, context))).toEndWith("\n---\n\nReview.\n")
    expect(shape(yield* rejection(() => loadProfile(home, "test/profile", "codex")))).toMatchObject({ message: "Profile test/profile does not support codex. Supported: opencode", code: undefined })
    expect(shape(yield* rejection(() => loadProfile(home, "test")))).toEqual({
      plain: true,
      message: `ENOENT: no such file or directory, open '${join(home, "prompts", "test", "profile.json")}'`,
      code: "ENOENT"
    })
  }))

live("Promise code makes a workspace and loads its configuration, and sees a refused configuration as an error with the sentence", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    expect(shape(yield* rejection(() => loadConfig(home)))).toMatchObject({ message: `No config at ${join(home, "ultrafuzz.toml")}. Run ultrafuzz init first.`, code: undefined })
    yield* Effect.promise(() => initWorkspace(home))
    const config = yield* Effect.promise(() => loadConfig(home))
    expect(config.defaults).toEqual({ executor: "docker", harness: "opencode", model: "", audit_profile: "v2/property-specification-collaborative" })
    expect((yield* Effect.promise(() => listProfiles(home))).map((profile) => profile.name)).toContain("v2/pareto")
    yield* fs.writeFileString(join(home, "ultrafuzz.toml"), '[defaults]\nharness = "opencode"\nmodel = "example/model"\n')
    expect(shape(yield* rejection(() => loadConfig(home)))).toMatchObject({ message: "Config openrouter must be a TOML table.", code: undefined })
    yield* fs.remove(join(home, "ultrafuzz.toml"))
    yield* fs.makeDirectory(join(home, "ultrafuzz.toml"))
    expect(shape(yield* rejection(() => loadConfig(home)))).toEqual({ plain: true, message: "EISDIR: illegal operation on a directory, read", code: "EISDIR" })
  }))

live("Promise code sees an entry in the way of a bundled profile directory as an error with the words of the copy of release 0.2.0 and no code", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = join(yield* temporaryDirectory, "home")
    const installed = join(home, "prompts", "v2")
    yield* fs.makeDirectory(join(home, "prompts"), { recursive: true })
    yield* fs.writeFileString(installed, "A file of the user.")
    expect(shape(yield* rejection(() => initWorkspace(home)))).toMatchObject({
      message: `Cannot overwrite non-directory with directory: cp returned EISDIR (cannot overwrite non-directory ${installed} with directory ${join(bundledProfiles, "v2")}) ${installed}`,
      code: undefined
    })
  }))

test("the sentence of a failed status check tells a busy lock by the code of the rejection, as the dashboard reads it", () => {
  const busy = Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" })
  expect(failure(ID, busy)).toBe(`Run ${ID}: another command is working on this run.`)
  expect(failure(ID, new Error("14 UNAVAILABLE: connection lost"))).toBe(`Run ${ID}: the status check failed (14 UNAVAILABLE: connection lost).`)
  expect(failure(ID, "only text")).toBe(`Run ${ID}: the status check failed (only text).`)
})

test("the adapters get a stored record, or the two marks of a damaged one: a SyntaxError, or a sentence that starts with Invalid", () => {
  const stored = { schema: "ultrafuzz.run.v2", id: ID, executor: { name: "docker" }, later: true }
  expect(JSON.stringify(storedRecord(JSON.stringify(stored)))).toBe(JSON.stringify(stored))
  expect(() => storedRecord('{"schema":')).toThrow(SyntaxError)
  expect(() => storedRecord(JSON.stringify({ ...stored, id: "../escape" }))).toThrow("Invalid v0.2 run record")
})

live("the adapters get the staged runtime and the starting job as promises, with the errors of before", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* temporaryDirectory
    const staging = join(root, "staging")
    yield* fs.makeDirectory(staging)
    expect(shape(yield* rejection(() => stageRuntime(staging, join(root, "no-package"))))).toMatchObject({ message: "Worker bundle missing. Run bun run build before launching.", code: undefined })
    expect(shape(yield* rejection(() => startingJob(staging, 3600)))).toMatchObject({ plain: true, code: "ENOENT" })
    yield* fs.writeFileString(join(staging, "job.json"), '{"deadline_at":')
    expect(yield* rejection(() => startingJob(staging, 3600))).toBeInstanceOf(SyntaxError)
    yield* fs.writeFileString(join(staging, "job.json"), JSON.stringify({ deadline_at: "2000-01-01T00:00:00.000Z", record: { ...record, state: "prepared" } }))
    const job = yield* Effect.promise(() => startingJob(staging, 3600))
    expect(job.record).toMatchObject({ id: ID, state: "launching" })
    expect(Date.parse(job.deadline_at) - Date.parse(job.record.started_at ?? "")).toBe(3_600_000)
  }))
