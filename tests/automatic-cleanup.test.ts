import { expect } from "bun:test"
import { join } from "node:path"
import { Deferred, Effect, Fiber, FileSystem, Layer, Option } from "effect"
import { remembered } from "../src/automatic-cleanup"
import { HostEnvironment } from "../src/engine"
import { WorkspaceHome } from "../src/home"
import { HostTimerFailure } from "../src/host-timer"
import { Operator } from "../src/operator"
import { exitCode, Subprocess } from "../src/subprocess"
import { commandLineRun, executorThat, hostOfCommandTests, KEY_VARIABLE, refusal, timerThat, WITHOUT_TERMINAL, workspace } from "./support/commands"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.merge(hostOfCommandTests, Subprocess.layer))

const UNIT = "ultrafuzz-cleanup-0a1b2c3d.timer"
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const RUN_ID = /\d{8}-\d{6}-[0-9a-f]{8}/g

const OFF =
  "Automatic cleanup is off: the stores of runs stay at the executor until ultrafuzz cleanup is run. Turn it on with ultrafuzz cleanup --timer install.\n"
const ON = `Automatic cleanup is on. The timer ${UNIT} runs ultrafuzz cleanup every hour, and ultrafuzz watch runs it in each cycle.\n`
const NO_SESSION = "systemctl --user daemon-reload failed (1): Failed to connect to bus: No medium found"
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
    return (yield* fs.exists(decisionFile(home))) ? JSON.parse(yield* fs.readFileString(decisionFile(home))) : "no decision file"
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
    expect(Object.keys(stored)).toEqual(["schema", "decision", "decided_at", "timer"])
    expect((yield* fs.stat(decisionFile(home))).mode & 0o777).toBe(0o600)
    expect((yield* fs.readDirectory(home)).filter((name) => name.startsWith("automatic-cleanup"))).toEqual(["automatic-cleanup.json"])
    expect(yield* rememberedAt(home)).toEqual(Option.some(stored))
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
    const platform = Layer.merge(layer, timerThat({ install: () => Effect.fail(new HostTimerFailure({ message: NO_SESSION })) }))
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
    expect(Object.keys(JSON.parse(asJson.out))).toEqual(LAUNCH_FIELDS)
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
