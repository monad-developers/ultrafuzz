import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Deferred, Effect, Fiber, FileSystem, Layer, Option } from "effect"
import { remembered } from "../src/automatic-cleanup"
import { HostEnvironment } from "../src/engine"
import { WorkspaceHome } from "../src/home"
import { lock, registryPolicy } from "../src/lock"
import { Operator } from "../src/operator"
import { exitCode, Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import { stillRunningAfterAMoment } from "./support/cloud"
import { commandLineRun, executorThat, hostOfCommandTests, KEY_VARIABLE, refusal, refusalAsJson, timerThat, WITHOUT_TERMINAL, workspace, writeRecord } from "./support/commands"
import * as it from "./support/effect"
import { failedReloadSaying, hostWhoseSystemctl, systemctlAnswers, unitOf } from "./support/host-timer"
import { objectAt, objectIn } from "./support/json"

const live = it.liveLayer(Layer.merge(hostOfCommandTests, Subprocess.layer))

const UNIT = "ultrafuzz-cleanup-0a1b2c3d.timer"
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const RUN_ID = /\d{8}-\d{6}-[0-9a-f]{8}/g

const OFF =
  "Automatic cleanup is off: the stores of runs stay at the executor until ultrafuzz cleanup is run. Turn it on with ultrafuzz cleanup --timer install.\n"
const ON = `Automatic cleanup is on. The timer ${UNIT} runs ultrafuzz cleanup every hour, and ultrafuzz watch runs it in each cycle.\n`
const NO_BUS = "Failed to connect to bus: No medium found"
const NO_SESSION = `systemctl --user daemon-reload failed (1): ${NO_BUS}`
const ON_WITHOUT_TIMER = `Automatic cleanup is on, but the timer is not installed (${NO_SESSION}). ultrafuzz watch still runs the cleanup pass in each cycle.\n`
const QUESTION =
  "Remove the stores of old runs automatically? An hourly timer of this user then runs ultrafuzz cleanup, and ultrafuzz watch does the same in each cycle. The store of a run is removed at its executor when the retention period after its end is over, also when the run was not collected. The local reports stay. [y/N] "

const LAUNCHED_AS_TEXT = "<id>  nightly  running\n"

const withoutRunIds = (text: string): string => text.replace(RUN_ID, "<id>")

const workspaceWithSource = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const home = yield* workspace
  const source = join(home, "source-repository")
  yield* fs.makeDirectory(source)
  yield* fs.writeFileString(join(source, "contract.sol"), "contract Audited {}\n")
  for (const args of [["init", "-q", "--initial-branch=main"], ["add", "."], ["commit", "-qm", "source"]]) {
    const done = yield* subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: source })
    expect(exitCode(done.ending)).toBe(0)
  }
  const config = join(home, "ultrafuzz.toml")
  yield* fs.writeFileString(config, (yield* fs.readFileString(config)).replace('"https://github.com/example/source"', JSON.stringify(source)))
  return home
})

const host = () => {
  const seen: { readonly questions: Array<string>; readonly installs: Array<string>; readonly removals: Array<string>; launches: number } = {
    questions: [],
    installs: [],
    removals: [],
    launches: 0
  }
  const timer = timerThat({
    install: (home) =>
      Effect.sync(() => {
        seen.installs.push(home)
        return { unit: UNIT }
      }),
    remove: (home) =>
      Effect.sync(() => {
        seen.removals.push(home)
      })
  })
  const executors = executorThat({ launch: () => Effect.sync(() => ({ runtimeId: `container-${++seen.launches}` })) })
  const answering = (answer: Effect.Effect<string>): Operator => ({
    stdinIsTerminal: true,
    stderrIsTerminal: true,
    inCi: false,
    answer: (question) =>
      Effect.suspend(() => {
        seen.questions.push(question)
        return answer
      })
  })
  return { seen, answering, layer: Layer.merge(timer, executors) }
}

interface Invocation {
  readonly home: string
  readonly operator: Operator
  readonly platform: ReturnType<typeof host>["layer"]
}

const cliAs = ({ home, operator, platform }: Invocation, ...args: ReadonlyArray<string>) =>
  commandLineRun([...args, "--home", home]).pipe(
    Effect.provide(platform),
    Effect.provideService(Operator, operator),
    Effect.provideService(HostEnvironment, { [KEY_VARIABLE]: "not-a-real-key" })
  )

const launchAs = (invocation: Invocation, ...flags: ReadonlyArray<string>) =>
  Effect.map(cliAs(invocation, "launch", "example", "--label", "nightly", ...flags), (outcome) => ({ ...outcome, out: withoutRunIds(outcome.out) }))

const decisionFile = (home: string): string => join(home, "automatic-cleanup.json")

const decisionOf = (home: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(decisionFile(home)))) return "no decision file"
    const decision: unknown = JSON.parse(yield* fs.readFileString(decisionFile(home)))
    return decision
  })

const rememberedAt = (home: string) => Effect.provide(remembered, WorkspaceHome.at(home))

live("the first launch at a terminal asks once before the run is handed to the executor, yes installs the timer and is remembered, and no later launch asks or says anything", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspaceWithSource
    const { answering, layer: platform, seen } = host()
    const launchesWhenAsked: Array<number> = []
    const operator = answering(Effect.sync(() => {
      launchesWhenAsked.push(seen.launches)
      return " Yes "
    }))
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: ON })
    expect([seen.questions, launchesWhenAsked, seen.installs, seen.launches]).toEqual([[QUESTION], [0], [home], 1])
    const stored = yield* decisionOf(home)
    expect(stored).toEqual({
      schema: "ultrafuzz.automatic-cleanup.v2",
      decision: "accepted",
      decided_at: expect.stringMatching(ISO_TIME),
      timer: { kind: "systemd-user", unit: UNIT, installed_at: expect.stringMatching(ISO_TIME) }
    })
    expect(Object.keys(objectAt(stored))).toEqual(["schema", "decision", "decided_at", "timer"])
    expect((yield* fs.stat(decisionFile(home))).mode & 0o777).toBe(0o600)
    expect((yield* fs.readDirectory(home)).filter((name) => name.startsWith("automatic-cleanup"))).toEqual(["automatic-cleanup.json"])
    expect<unknown>(yield* rememberedAt(home)).toEqual(Option.some(stored))
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: "" })
    expect(yield* launchAs({ home, operator: WITHOUT_TERMINAL, platform }, "--json")).toMatchObject({ code: 0, err: "" })
    expect([seen.questions.length, seen.installs.length, seen.launches]).toEqual([1, 1, 3])
  }))

live("an answer other than y or yes, also an empty one, is remembered as no: no timer is installed, and that launch and each later one say on stderr that automatic cleanup is off, without a second question", () =>
  Effect.gen(function*() {
    for (const answer of ["", "n", "no", "yes please", "\n"]) {
      const home = yield* workspaceWithSource
      const { answering, layer: platform, seen } = host()
      const operator = answering(Effect.succeed(answer))
      expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
      expect(yield* decisionOf(home)).toEqual({ schema: "ultrafuzz.automatic-cleanup.v2", decision: "declined", decided_at: expect.stringMatching(ISO_TIME), timer: null })
      expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
      expect([seen.questions.length, seen.installs, seen.launches]).toEqual([1, [], 2])
      expect(Option.map(yield* rememberedAt(home), (stored) => stored.decision)).toEqual(Option.some("declined"))
    }
  }))

live("a yes on a host where the timer cannot be installed is remembered as accepted without a timer, with the error, and one line says that watch still runs the pass", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer, seen } = host()
    const failing = yield* failedReloadSaying(NO_BUS)
    const platform = Layer.merge(layer, timerThat({ install: () => Effect.fail(failing) }))
    const operator = answering(Effect.succeed("y"))
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: ON_WITHOUT_TIMER })
    expect(yield* decisionOf(home)).toEqual({
      schema: "ultrafuzz.automatic-cleanup.v2",
      decision: "accepted",
      decided_at: expect.stringMatching(ISO_TIME),
      timer: null,
      error: NO_SESSION
    })
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: "" })
    expect([seen.questions.length, seen.launches]).toEqual([1, 2])
  }))

const LAUNCH_FIELDS = ["schema", "id", "state", "status", "executor", "publication", "pr_url"]

live("without a terminal on stdin or on stderr, in CI and with --json, a launch asks nothing, writes no decision, says on stderr that automatic cleanup is off and prints its usual result, and the next launch at a terminal asks", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer: platform, seen } = host()
    const atTerminal = answering(Effect.succeed("no"))
    for (const operator of [{ ...atTerminal, stdinIsTerminal: false }, { ...atTerminal, stderrIsTerminal: false }, { ...atTerminal, inCi: true }, WITHOUT_TERMINAL]) {
      expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    }
    const asJson = yield* launchAs({ home, operator: atTerminal, platform }, "--json")
    expect([asJson.code, asJson.err, asJson.out.endsWith("\n"), asJson.out.trimEnd().split("\n").length]).toEqual([0, OFF, true, 1])
    expect(Object.keys(objectIn(asJson.out))).toEqual(LAUNCH_FIELDS)
    expect(JSON.parse(asJson.out)).toEqual({ schema: "ultrafuzz.launch.v2", id: "<id>", state: "running", status: "pending", executor: "docker", publication: "disabled", pr_url: null })
    expect([seen.questions, seen.installs, yield* decisionOf(home), yield* rememberedAt(home)]).toEqual([[], [], "no decision file", Option.none()])
    yield* launchAs({ home, operator: atTerminal, platform })
    expect(seen.questions).toEqual([QUESTION])
  }))

live("two launches that start at the same moment ask once: the one that does not get the question says that automatic cleanup is off and starts its run", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer: platform, seen } = host()
    const asked = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<string>()
    const operator = answering(Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answer)))
    const first = yield* Effect.forkChild(launchAs({ home, operator, platform }))
    yield* Deferred.await(asked)
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    expect([seen.questions.length, seen.launches, yield* decisionOf(home)]).toEqual([1, 1, "no decision file"])
    yield* Deferred.succeed(answer, "y")
    expect(yield* Fiber.join(first)).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: ON })
    const both = yield* Effect.all([launchAs({ home, operator, platform }), launchAs({ home, operator, platform })], { concurrency: 2 })
    expect(both.map((outcome) => outcome.err)).toEqual(["", ""])
    expect([seen.questions.length, seen.installs.length, seen.launches]).toEqual([1, 1, 4])
  }))

live("a launch that is refused asks nothing and says nothing about cleanup, and a decision that cannot be read or written does not fail a launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspaceWithSource
    const { answering, layer: platform, seen } = host()
    const operator = answering(Effect.succeed("y"))
    expect(yield* cliAs({ home, operator, platform }, "launch", "missing", "--label", "nightly")).toEqual(refusal("Unknown repository missing; add it to ultrafuzz.toml."))
    expect(yield* cliAs({ home, operator, platform }, "launch", "example", "--label", "nightly", "--timeout", "100")).toEqual(
      refusal("Timeout must be between 3600 and 86400 seconds, including continuation and export time.")
    )
    expect([seen.questions, yield* decisionOf(home)]).toEqual([[], "no decision file"])
    yield* fs.writeFileString(decisionFile(home), "{ not a decision")
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    expect([seen.questions, yield* rememberedAt(home)]).toEqual([[], Option.none()])
    yield* fs.remove(decisionFile(home))
    yield* fs.makeDirectory(decisionFile(home))
    const unreadable = yield* launchAs({ home, operator, platform })
    expect([unreadable.code, unreadable.out, seen.questions, seen.installs]).toEqual([0, LAUNCHED_AS_TEXT, [], []])
    expect(unreadable.err).toStartWith("Automatic cleanup was not set up (")
    expect(unreadable.err).toEndWith(`). ${OFF}`)
    yield* fs.remove(decisionFile(home), { recursive: true })
    const broken = answering(Effect.die(new Error("the terminal is gone")))
    expect(yield* launchAs({ home, operator: broken, platform })).toEqual({
      code: 0,
      out: LAUNCHED_AS_TEXT,
      err: `Automatic cleanup was not set up (the terminal is gone). ${OFF}`
    })
    expect([seen.launches, yield* decisionOf(home)]).toEqual([3, "no decision file"])
  }))

const oldRun = (id: string): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id,
  label: "baseline",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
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
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${id}`, path: `attempts/baseline/runs/${id}`, pr_url: null }
})

live("cleanup --timer install and --timer remove turn automatic cleanup on and off without a terminal and without a question, print one line or one JSON line, and run no cleanup pass", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    yield* writeRecord(home, oldRun("20261103-120000-aabbccdd"))
    const { layer, seen } = host()
    const storesAsked: Array<string> = []
    const noted = (operation: string) => () => Effect.die(new Error(`${operation} was asked`)).pipe(Effect.onExit(() => Effect.sync(() => storesAsked.push(operation))))
    const platform = Layer.merge(layer, executorThat({ launch: () => Effect.succeed({ runtimeId: "container-1" }), inspectStore: noted("inspectStore"), removeStore: noted("removeStore") }))
    const invocation = { home, operator: WITHOUT_TERMINAL, platform }
    expect(yield* launchAs(invocation)).toMatchObject({ code: 0, err: OFF })
    expect(yield* cliAs(invocation, "cleanup", "--timer", "install")).toEqual({ code: 0, out: ON, err: "" })
    const accepted = { decision: "accepted", decided_at: expect.stringMatching(ISO_TIME), timer: { kind: "systemd-user", unit: UNIT, installed_at: expect.stringMatching(ISO_TIME) } }
    expect(yield* decisionOf(home)).toEqual({ schema: "ultrafuzz.automatic-cleanup.v2", ...accepted })
    expect(yield* launchAs(invocation)).toMatchObject({ code: 0, err: "" })
    const again = yield* cliAs(invocation, "cleanup", "--timer=install", "--json")
    expect([again.code, again.err, again.out.trimEnd().split("\n").length]).toEqual([0, "", 1])
    expect(JSON.parse(again.out)).toEqual({ schema: "ultrafuzz.cleanup.v2", automatic: accepted })
    expect(Object.keys(objectAt(JSON.parse(again.out), "automatic"))).toEqual(["decision", "decided_at", "timer"])
    expect([seen.installs, seen.removals]).toEqual([[home, home], []])
    expect(yield* cliAs(invocation, "cleanup", "--timer", "remove")).toEqual({ code: 0, out: "Automatic cleanup is off.\n", err: "" })
    expect(yield* decisionOf(home)).toEqual({ schema: "ultrafuzz.automatic-cleanup.v2", decision: "declined", decided_at: expect.stringMatching(ISO_TIME), timer: null })
    expect(seen.removals).toEqual([home])
    expect(yield* launchAs(invocation)).toMatchObject({ code: 0, err: OFF })
    const removedAsJson = yield* cliAs(invocation, "cleanup", "--timer", "remove", "--json")
    expect([removedAsJson.code, removedAsJson.err, JSON.parse(removedAsJson.out)]).toEqual([
      0,
      "",
      { schema: "ultrafuzz.cleanup.v2", automatic: { decision: "declined", decided_at: expect.stringMatching(ISO_TIME), timer: null } }
    ])
    expect([seen.questions, storesAsked]).toEqual([[], []])
  }))

live("cleanup --timer ends with code 1 and still remembers the decision when the timer cannot be installed or removed, and it is refused with --dry-run, with --executor and with another value", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { layer } = host()
    const failing = yield* failedReloadSaying(NO_BUS)
    const platform = Layer.merge(layer, timerThat({ install: () => Effect.fail(failing), remove: () => Effect.fail(failing) }))
    const invocation = { home, operator: WITHOUT_TERMINAL, platform }
    for (const args of [["--timer", "install", "--dry-run"], ["--timer", "remove", "--executor", "docker"]]) {
      expect(yield* cliAs(invocation, "cleanup", ...args)).toEqual(refusal("--timer does not go together with --dry-run or --executor."))
    }
    expect(yield* cliAs(invocation, "cleanup", "--timer", "start")).toEqual(refusal("--timer must be one of install, remove."))
    expect(yield* cliAs(invocation, "cleanup", "--timer", "start", "--json")).toEqual(refusalAsJson("--timer must be one of install, remove."))
    expect(yield* decisionOf(home)).toBe("no decision file")
    expect(yield* cliAs(invocation, "cleanup", "--timer", "install")).toEqual({ code: 1, out: ON_WITHOUT_TIMER, err: "" })
    expect(yield* decisionOf(home)).toMatchObject({ decision: "accepted", timer: null, error: NO_SESSION })
    expect(yield* launchAs(invocation)).toMatchObject({ code: 0, err: "" })
    const removal = yield* cliAs(invocation, "cleanup", "--timer", "remove", "--json")
    expect([removal.code, removal.err, JSON.parse(removal.out)]).toEqual([
      1,
      "",
      { schema: "ultrafuzz.cleanup.v2", automatic: { decision: "declined", decided_at: expect.stringMatching(ISO_TIME), timer: null, error: NO_SESSION } }
    ])
    expect(yield* cliAs(invocation, "cleanup", "--timer", "remove")).toEqual({
      code: 1,
      out: `Automatic cleanup is off, but the timer ${unitOf(home)}.timer could not be removed (${NO_SESSION}). Disable it with systemctl --user disable --now ${unitOf(home)}.timer.\n`,
      err: ""
    })
  }))

live("the line for a timer that could not be installed or removed has one period after the bracket, also when systemctl said nothing", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer } = host()
    const silent = yield* failedReloadSaying("")
    const platform = Layer.merge(layer, timerThat({ install: () => Effect.fail(silent), remove: () => Effect.fail(silent) }))
    expect(yield* launchAs({ home, operator: answering(Effect.succeed("y")), platform })).toEqual({
      code: 0,
      out: LAUNCHED_AS_TEXT,
      err: "Automatic cleanup is on, but the timer is not installed (systemctl --user daemon-reload failed (1)). ultrafuzz watch still runs the cleanup pass in each cycle.\n"
    })
    expect(yield* decisionOf(home)).toMatchObject({ decision: "accepted", timer: null, error: "systemctl --user daemon-reload failed (1)." })
    expect(yield* cliAs({ home, operator: WITHOUT_TERMINAL, platform }, "cleanup", "--timer", "remove")).toEqual({
      code: 1,
      out: `Automatic cleanup is off, but the timer ${unitOf(home)}.timer could not be removed (systemctl --user daemon-reload failed (1)). Disable it with systemctl --user disable --now ${unitOf(home)}.timer.\n`,
      err: ""
    })
  }))

live("a no at the question takes away the timer that an earlier install left for the workspace, and runs no systemctl when the workspace has no unit", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspaceWithSource
    const units = yield* hostWhoseSystemctl(systemctlAnswers)
    const { answering, layer, seen } = host()
    const platform = Layer.merge(layer, Layer.provide(units.layer, BunFileSystem.layer))
    const operator = answering(Effect.succeed("no"))
    const declined = { schema: "ultrafuzz.automatic-cleanup.v2", decision: "declined", decided_at: expect.stringMatching(ISO_TIME), timer: null }
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    expect([units.calls, yield* units.unitFiles, yield* decisionOf(home)]).toEqual([[], [], declined])
    const timer = `${unitOf(home)}.timer`
    expect((yield* cliAs({ home, operator: WITHOUT_TERMINAL, platform }, "cleanup", "--timer", "install")).code).toBe(0)
    expect(yield* units.unitFiles).toEqual([`${unitOf(home)}.service`, timer])
    yield* fs.remove(decisionFile(home))
    units.calls.length = 0
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    expect([units.calls, yield* units.unitFiles, yield* decisionOf(home)]).toEqual([
      [`systemctl --user disable --now ${timer}`, "systemctl --user daemon-reload"],
      [],
      declined
    ])
    expect(seen.questions.length).toBe(2)
  }))

live("a no at the question whose timer cannot be removed says so in one line with the name of the unit and the systemctl command that disables it, and the error is remembered", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer, seen } = host()
    const failing = yield* failedReloadSaying(NO_BUS)
    const platform = Layer.merge(layer, timerThat({ remove: () => Effect.fail(failing) }))
    const operator = answering(Effect.succeed("n"))
    expect(yield* launchAs({ home, operator, platform })).toEqual({
      code: 0,
      out: LAUNCHED_AS_TEXT,
      err: `Automatic cleanup is off, but the timer ${unitOf(home)}.timer could not be removed (${NO_SESSION}). Disable it with systemctl --user disable --now ${unitOf(home)}.timer.\n`
    })
    expect(yield* decisionOf(home)).toEqual({
      schema: "ultrafuzz.automatic-cleanup.v2",
      decision: "declined",
      decided_at: expect.stringMatching(ISO_TIME),
      timer: null,
      error: NO_SESSION
    })
    expect(yield* launchAs({ home, operator, platform })).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: OFF })
    expect([seen.questions.length, seen.launches]).toEqual([1, 2])
  }))

live("after a removal that failed at systemctl the unit files are gone and cleanup --timer remove runs no systemctl, so the line of the failure names the systemctl command", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const session = { gone: false }
    const units = yield* hostWhoseSystemctl(() => session.gone ? { code: 1, stderr: "Failed to connect to bus" } : { code: 0, stderr: "" })
    const { layer } = host()
    const invocation = { home, operator: WITHOUT_TERMINAL, platform: Layer.merge(layer, Layer.provide(units.layer, BunFileSystem.layer)) }
    const timer = `${unitOf(home)}.timer`
    expect((yield* cliAs(invocation, "cleanup", "--timer", "install")).code).toBe(0)
    session.gone = true
    units.calls.length = 0
    expect(yield* cliAs(invocation, "cleanup", "--timer", "remove")).toEqual({
      code: 1,
      out: `Automatic cleanup is off, but the timer ${timer} could not be removed (systemctl --user daemon-reload failed (1): Failed to connect to bus). Disable it with systemctl --user disable --now ${timer}.\n`,
      err: ""
    })
    expect([units.calls, yield* units.unitFiles]).toEqual([[`systemctl --user disable --now ${timer}`, "systemctl --user daemon-reload"], []])
    units.calls.length = 0
    expect(yield* cliAs(invocation, "cleanup", "--timer", "remove")).toEqual({ code: 0, out: "Automatic cleanup is off.\n", err: "" })
    expect(units.calls).toEqual([])
  }))

live("the decision is written to a temporary file that is renamed onto the decision file, and a rename that fails leaves neither file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    const { layer: platform } = host()
    const renames: Array<readonly [string, string]> = []
    const refusing = { renames: true }
    const noting = FileSystem.FileSystem.of({
      ...fs,
      rename: (from, to) =>
        Effect.suspend(() => {
          renames.push([from, to])
          return refusing.renames ? fs.rename(join(home, "no-such-directory", "file"), to) : fs.rename(from, to)
        })
    })
    const install = cliAs({ home, operator: WITHOUT_TERMINAL, platform }, "cleanup", "--timer", "install").pipe(Effect.provideService(FileSystem.FileSystem, noting))
    const aboutTheDecision = Effect.map(fs.readDirectory(home), (names) => names.filter((name) => name.startsWith("automatic-cleanup")))
    const refused = yield* install
    expect([refused.code, refused.out]).toEqual([1, ""])
    expect(refused.err).toStartWith("Error: ")
    expect(yield* aboutTheDecision).toEqual([])
    refusing.renames = false
    expect(yield* install).toEqual({ code: 0, out: ON, err: "" })
    expect(renames.map(([, to]) => to)).toEqual([decisionFile(home), decisionFile(home)])
    for (const [from] of renames) expect(from).toMatch(/\/automatic-cleanup\.json\.[0-9a-f-]{36}\.tmp$/)
    expect(yield* aboutTheDecision).toEqual(["automatic-cleanup.json"])
    expect((yield* fs.stat(decisionFile(home))).mode & 0o777).toBe(0o600)
  }))

live("a line with words in brackets has one period after the bracket when the words end with a period: after a no whose removal failed and when the question could not be asked", () =>
  Effect.gen(function*() {
    const home = yield* workspaceWithSource
    const { answering, layer } = host()
    const silent = yield* failedReloadSaying("")
    const platform = Layer.merge(layer, timerThat({ remove: () => Effect.fail(silent) }))
    const gone = answering(Effect.die(new Error("The terminal is gone.")))
    expect(yield* launchAs({ home, operator: gone, platform })).toEqual({
      code: 0,
      out: LAUNCHED_AS_TEXT,
      err: `Automatic cleanup was not set up (The terminal is gone). ${OFF}`
    })
    const timer = `${unitOf(home)}.timer`
    expect(yield* launchAs({ home, operator: answering(Effect.succeed("n")), platform })).toEqual({
      code: 0,
      out: LAUNCHED_AS_TEXT,
      err: `Automatic cleanup is off, but the timer ${timer} could not be removed (systemctl --user daemon-reload failed (1)). Disable it with systemctl --user disable --now ${timer}.\n`
    })
  }))

live("an interruption while the timer is installed or removed does not cut the change from the write of the decision: both end before the command does", () =>
  Effect.gen(function*() {
    for (const [action, decision] of [["install", "accepted"], ["remove", "declined"]] as const) {
      const home = yield* workspace
      const { layer } = host()
      const entered = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const changed: Array<string> = []
      const change = Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(released)).pipe(Effect.andThen(Effect.sync(() => changed.push(action))))
      const platform = Layer.merge(layer, timerThat({ install: () => Effect.as(change, { unit: UNIT }), remove: () => Effect.asVoid(change) }))
      const command = yield* Effect.forkChild(cliAs({ home, operator: WITHOUT_TERMINAL, platform }, "cleanup", "--timer", action))
      yield* Deferred.await(entered)
      const interruption = yield* Effect.forkChild(Fiber.interrupt(command))
      expect(yield* stillRunningAfterAMoment(command)).toBe(true)
      expect([changed, yield* decisionOf(home)]).toEqual([[], "no decision file"])
      yield* Deferred.succeed(released, undefined)
      yield* Fiber.join(interruption)
      expect(changed).toEqual([action])
      expect(yield* decisionOf(home)).toMatchObject({ decision, timer: action === "install" ? { kind: "systemd-user", unit: UNIT } : null })
    }
  }))

live("a launch that found no decision, and for which another command wrote one before it got the lock, reads the decision again and asks nothing", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspaceWithSource
    const { answering, layer: platform, seen } = host()
    const reads = { ofDecision: 0 }
    const writtenAfterTheFirstRead = FileSystem.FileSystem.of({
      ...fs,
      readFileString: (path, encoding) =>
        path === decisionFile(home) && ++reads.ofDecision === 1
          ? Effect.onExit(fs.readFileString(path, encoding), () =>
            Effect.orDie(fs.writeFileString(path, JSON.stringify({ schema: "ultrafuzz.automatic-cleanup.v2", decision: "accepted", decided_at: "2026-11-01T00:00:00.000Z", timer: null }))))
          : fs.readFileString(path, encoding)
    })
    const launched = yield* launchAs({ home, operator: answering(Effect.succeed("no")), platform }).pipe(Effect.provideService(FileSystem.FileSystem, writtenAfterTheFirstRead))
    expect(launched).toEqual({ code: 0, out: LAUNCHED_AS_TEXT, err: "" })
    expect([seen.questions, seen.removals, reads.ofDecision]).toEqual([[], [], 2])
    expect(yield* decisionOf(home)).toMatchObject({ decision: "accepted", decided_at: "2026-11-01T00:00:00.000Z" })
  }))

live("cleanup --timer install and remove take the lock of the decision: while another command holds it, each fails with a sentence and code 1 and changes nothing", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const { layer: platform, seen } = host()
    const invocation = { home, operator: WITHOUT_TERMINAL, platform }
    const busy = "Another command works on the decision about automatic cleanup. Try again when it has ended."
    yield* Effect.scoped(Effect.gen(function*() {
      yield* lock(decisionFile(home), registryPolicy)
      expect(yield* cliAs(invocation, "cleanup", "--timer", "install")).toEqual(refusal(busy))
      expect(yield* cliAs(invocation, "cleanup", "--timer", "remove", "--json")).toEqual(refusalAsJson(busy))
    }))
    expect([seen.installs, seen.removals, yield* decisionOf(home)]).toEqual([[], [], "no decision file"])
    expect((yield* cliAs(invocation, "cleanup", "--timer", "install")).code).toBe(0)
    expect(seen.installs).toEqual([home])
  }))
