import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { join } from "node:path"
import { Cause, Console, Deferred, Effect, Exit, FileSystem, Layer } from "effect"
import { CliOutput, Command, type HelpDoc } from "effect/cli"
import { TestConsole } from "effect/testing"
import { commandLine, commandTree, parserServices } from "../../src/command-line"
import { type Executor, ExecutorFailure, ExecutorRegistry, LaunchUnconfirmed } from "../../src/executor"
import { OutputFormatInUse } from "../../src/output"
import { PublicationFailed, Publisher } from "../../src/publish"
import { ProcessExit, Stop, type StopSignal } from "../../src/runtime"
import { type RunRecord, VERSION } from "../../src/types"
import { gitOfThisMachine } from "./platform-fakes"
import { registryAt, temporaryDirectory, workspaceAt } from "./workspace"

export interface Outcome {
  readonly out: string
  readonly err: string
  readonly code: number
}

const text = (lines: ReadonlyArray<unknown>): string => lines.map((line) => `${String(line)}\n`).join("")

const exitCodeOf = (exit: Exit.Exit<void, unknown>): Effect.Effect<number> => {
  if (Exit.isSuccess(exit)) return Effect.succeed(0)
  const failure = Cause.squash(exit.cause)
  return failure instanceof ProcessExit ? Effect.succeed(failure.code) : Effect.die(failure)
}

export const commandLineRun = Effect.fn("commandLineRun")(function*(args: ReadonlyArray<string>) {
  const console = yield* TestConsole.make
  const exit = yield* Effect.exit(Effect.provideService(commandLine(args), Console.Console, console))
  const outcome: Outcome = { out: text(yield* console.logLines), err: text(yield* console.errorLines), code: yield* exitCodeOf(exit) }
  return outcome
})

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
  recoverRecords: () => storeFailure
}

export const executorThat = (answers: Partial<Executor>): Layer.Layer<ExecutorRegistry> =>
  Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed({ ...executorWithoutStore, ...answers }) }))

export const publisherThat = (publish: Publisher["Service"]["publish"]): Layer.Layer<Publisher> => Layer.succeed(Publisher, Publisher.of({ publish }))

export const publicationFails = (message: string) => Effect.fail(new PublicationFailed({ message }))

export const stopOn = (received: Deferred.Deferred<StopSignal>): Layer.Layer<Stop> => Layer.succeed(Stop, Stop.of({ claim: Effect.succeed(received) }))

const neverStopped = Layer.succeed(Stop, Stop.of({ claim: Deferred.make<StopSignal>() }))

export const hostOfCommandTests = Layer.mergeAll(
  BunFileSystem.layer,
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

const helpOf = Effect.fn("helpOf")(function*(path: ReadonlyArray<string>) {
  const shown: Array<HelpDoc.HelpDoc> = []
  const recorder = CliOutput.layerPresenter({
    present: (event) =>
      Effect.sync(() => {
        if (event._tag === "Help") shown.push(event.helpDoc)
      })
  })
  const services = Layer.mergeAll(recorder, parserServices, OutputFormatInUse.guessedFromRawArguments([]))
  yield* Effect.provide(Command.runWith(commandTree, { version: VERSION })([...path, "--help"]), services)
  const [doc] = shown
  return doc === undefined ? yield* Effect.die(new Error(`The command tree showed no help for ${path.join(" ")}.`)) : doc
})

export interface DocumentedFlag {
  readonly name: string
  readonly takesValue: boolean
}

const documented = (flags: ReadonlyArray<HelpDoc.FlagDoc>): Array<DocumentedFlag> =>
  flags.map((flag) => ({ name: `--${flag.name}`, takesValue: flag.type !== "[=boolean]" }))

export const commandsOfTheTree: ReadonlyArray<string> = commandTree.subcommands.flatMap((group) => group.commands.map((command) => command.name))

export const flagsOfCommand = (command: string) => Effect.map(helpOf([command]), (doc) => documented(doc.flags))

export const globalFlagsOfTheTree = Effect.map(helpOf([]), (doc) => documented(doc.globalFlags ?? []))
