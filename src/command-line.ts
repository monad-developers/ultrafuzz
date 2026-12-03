import { Effect, Layer, Path, Stdio, Terminal } from "effect"
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli"
import { ChildProcessSpawner } from "effect/process"
import { cancel } from "./commands/cancel"
import { cleanup } from "./commands/cleanup"
import { collect } from "./commands/collect"
import { init } from "./commands/init"
import { launch } from "./commands/launch"
import { list } from "./commands/list"
import { profiles } from "./commands/profiles"
import { publish } from "./commands/publish"
import { recover } from "./commands/recover"
import { Help, Home, Json, Version } from "./commands/shared"
import { status } from "./commands/status"
import { wait } from "./commands/wait"
import { watch } from "./commands/watch"
import { emit, failuresAsOutput, OutputFormatInUse } from "./output"
import { VERSION } from "./types"

const commandTree = Command.make("ultrafuzz").pipe(
  Command.withDescription(
    `ultrafuzz ${VERSION}: prompt-driven audits on Docker or Modal. Experimental release: live runs have completed only with OpenCode on Modal. The report of a run is collected to this machine: status, wait, watch, collect and list print its path.`
  ),
  Command.withSubcommands([init, launch, list, status, wait, watch, collect, publish, cancel, recover, cleanup, profiles]),
  Command.withGlobalFlags([Version, Help, Home, Json])
)

const neverAsked = (service: string) => Effect.die(new Error(`The command line does not use ${service}.`))

const terminalThatIsNeverAsked = Terminal.make({
  columns: neverAsked("the terminal"),
  rows: neverAsked("the terminal"),
  size: neverAsked("the terminal"),
  readInput: neverAsked("the terminal"),
  readLine: neverAsked("the terminal"),
  display: () => neverAsked("the terminal")
})

const parserServices = Layer.mergeAll(
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(Terminal.Terminal, terminalThatIsNeverAsked),
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => neverAsked("the process spawner of effect"))),
  CliConfig.layer({ builtIns: [GlobalFlag.Completions] })
)

const helpInPlainText = CliOutput.defaultFormatter({ colors: false })

const helpAndVersionAsResults = Layer.effect(
  CliOutput.Presenter,
  Effect.map(OutputFormatInUse, (format): CliOutput.Presenter => ({
    present: (event) => {
      switch (event._tag) {
        case "Help": {
          const help = helpInPlainText.formatHelpDoc(event.helpDoc)
          return Effect.provideService(emit({ command: "help", fields: { help }, text: help }), OutputFormatInUse, format)
        }
        case "Version":
          return Effect.provideService(emit({ command: "version", fields: { version: event.version }, text: event.version }), OutputFormatInUse, format)
        case "InvalidInvocation":
          return Effect.void
        default:
          return event satisfies never
      }
    }
  }))
)

export const commandLine = Effect.fn("CommandLine.commandLine")((args: ReadonlyArray<string>) =>
  failuresAsOutput(Command.runWith(commandTree, { version: VERSION })(args)).pipe(
    Effect.provide(
      Layer.provideMerge(Layer.merge(helpAndVersionAsResults, parserServices), OutputFormatInUse.guessedFromRawArguments(args))
    )
  )
)
