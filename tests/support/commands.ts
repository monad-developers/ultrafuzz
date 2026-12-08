import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { join } from "node:path"
import { Cause, Console, Effect, Exit, FileSystem, Layer } from "effect"
import { TestConsole } from "effect/testing"
import { commandLine } from "../../src/command-line"
import { type Executor, ExecutorFailure, ExecutorRegistry, LaunchUnconfirmed } from "../../src/executor"
import { HostTimer } from "../../src/host-timer"
import { Operator } from "../../src/operator"
import { PublicationFailed, Publisher } from "../../src/publish"
import { ProcessExit } from "../../src/runtime"
import type { RunRecord } from "../../src/types"
import { printed } from "./effect"
import { gitOfThisMachine } from "./engine"
import { neverStopped } from "./stop"
import { registryAt, temporaryDirectory, workspaceAt } from "./workspace"

export interface Outcome {
  readonly out: string
  readonly err: string
  readonly code: number
}

const exitCodeOf = (exit: Exit.Exit<void, unknown>): Effect.Effect<number> => {
  if (Exit.isSuccess(exit)) return Effect.succeed(0)
  const failure = Cause.squash(exit.cause)
  return failure instanceof ProcessExit ? Effect.succeed(failure.code) : Effect.die(failure)
}

const withConsoleOfItsOwn = <A, E, R>(run: Effect.Effect<A, E, R>) => Effect.flatMap(TestConsole.make, (console) => Effect.provideService(run, Console.Console, console))

export const commandLineRun = Effect.fn("commandLineRun")(function*(args: ReadonlyArray<string>) {
  const exit = yield* Effect.exit(commandLine(args))
  const outcome: Outcome = { ...(yield* printed), code: yield* exitCodeOf(exit) }
  return outcome
}, withConsoleOfItsOwn)

export const refusal = (sentence: string): Outcome => ({ code: 1, out: "", err: `Error: ${sentence}\n` })

export const refusalAsJson = (sentence: string): Outcome => ({ code: 1, out: `${JSON.stringify({ schema: "ultrafuzz.error.v2", error: sentence })}\n`, err: "" })

export const STORE_FAILURE = "Simulated store failure"

const storeFailure = Effect.fail(new ExecutorFailure({ cause: new Error(STORE_FAILURE) }))

const executorWithoutStore: Executor = {
  prepare: () => Effect.void,
  launch: () => Effect.fail(new LaunchUnconfirmed({ cause: new Error(STORE_FAILURE) })),
  observe: () => storeFailure,
  downloadOutputs: () => storeFailure,
  cancel: () => storeFailure,
  recoverRecords: () => storeFailure,
  inspectStore: () => storeFailure,
  removeStore: () => storeFailure
}

export const executorThat = (answers: Partial<Executor>): Layer.Layer<ExecutorRegistry> =>
  Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed({ ...executorWithoutStore, ...answers }) }))

export const publisherThat = (publish: Publisher["Service"]["publish"]): Layer.Layer<Publisher> => Layer.succeed(Publisher, Publisher.of({ publish }))

export const publicationFails = (message: string) => Effect.fail(new PublicationFailed({ message }))

const notExpected = (what: string) => Effect.die(new Error(`The test did not expect ${what}.`))

export const timerThat = (answers: Partial<HostTimer["Service"]>): Layer.Layer<HostTimer> =>
  Layer.succeed(HostTimer, HostTimer.of({ install: () => notExpected("the install of a timer"), remove: () => notExpected("the removal of a timer"), ...answers }))

export const WITHOUT_TERMINAL: Operator = { stdinIsTerminal: false, stderrIsTerminal: false, inCi: false, answer: () => notExpected("a question to the operator") }

export const hostOfCommandTests = Layer.mergeAll(
  BunFileSystem.layer,
  timerThat({}),
  Layer.succeed(Operator, WITHOUT_TERMINAL),
  gitOfThisMachine,
  executorThat({}),
  publisherThat(() => publicationFails("The publisher must not run")),
  neverStopped
)

export const KEY_VARIABLE = "ULTRAFUZZ_COMMANDS_TEST_KEY"

const CONFIG = `[defaults]
harness = "opencode"
model = "example/model"
audit_profile = "v2/pareto"
[openrouter]
key_env = "${KEY_VARIABLE}"
[docker]
cpu = 1
memory_mib = 1024
timeout_seconds = 3600
[repositories.example]
url = "https://github.com/example/source"
`

export const workspace = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* (yield* workspaceAt(home)).init
  yield* fs.writeFileString(join(home, "ultrafuzz.toml"), CONFIG)
  return home
})

export const writeRecord = Effect.fn("writeRecord")(function*(home: string, record: RunRecord) {
  yield* (yield* registryAt(home)).write(record)
})

const helpOf = (path: ReadonlyArray<string>) => Effect.map(commandLineRun([...path, "--help"]), (shown) => shown.out)

const sectionOf = (help: string, title: string): ReadonlyArray<string> => {
  const lines = help.split("\n")
  const start = lines.indexOf(title)
  return start < 0 ? [] : lines.slice(start + 1, lines.indexOf("", start))
}

interface DocumentedFlag {
  readonly name: string
  readonly takesValue: boolean
}

const documented = (line: string): DocumentedFlag => {
  const [signature = ""] = line.trim().split(/ {2,}/)
  const [name = ""] = signature.split(/[, ]/)
  return { name, takesValue: !signature.endsWith("[=boolean]") }
}

export const commandsOfTheTree = Effect.map(helpOf([]), (help) => sectionOf(help, "SUBCOMMANDS").map((line) => line.trim().split(" ")[0] ?? ""))

export const flagsOfCommand = (command: string) => Effect.map(helpOf([command]), (help) => sectionOf(help, "FLAGS").map(documented))

export const globalFlagsOfTheTree = Effect.map(helpOf([]), (help) => sectionOf(help, "GLOBAL FLAGS").map(documented))
