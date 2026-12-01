import { Cause, Console, Context, Effect, Layer, Ref } from "effect"
import { CliError } from "effect/cli"
import { ProcessExit } from "./runtime"

export type OutputFormat = "text" | "json"

export class OutputFormatInUse extends Context.Service<OutputFormatInUse, Ref.Ref<OutputFormat>>()("ultrafuzz/OutputFormatInUse") {
  static readonly guessedFromRawArguments = (args: ReadonlyArray<string>): Layer.Layer<OutputFormatInUse> =>
    Layer.effect(OutputFormatInUse, Ref.make<OutputFormat>(args.includes("--json") ? "json" : "text"))
}

export interface CommandResult {
  readonly command: string
  readonly fields: object
  readonly text: string
}

const formatInUse = Effect.flatMap(OutputFormatInUse, Ref.get)

export const emit = Effect.fn("Output.emit")(function*(result: CommandResult) {
  const line = (yield* formatInUse) === "json" ? JSON.stringify({ schema: `ultrafuzz.${result.command}.v2`, ...result.fields }) : result.text
  yield* Console.log(line)
})

const emitFailure = Effect.fn("Output.emitFailure")(function*(sentence: string) {
  if ((yield* formatInUse) === "json") yield* Console.log(JSON.stringify({ schema: "ultrafuzz.error.v2", error: sentence }))
  else yield* Console.error(`Error: ${sentence}`)
})

type Ending =
  | { readonly _tag: "ExitCodeOfTheCommand"; readonly exit: ProcessExit }
  | { readonly _tag: "HelpWasShown" }
  | { readonly _tag: "Refused"; readonly sentence: string }

const sentenceOf = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure)

const endingOf = (failure: unknown): Ending => {
  if (failure instanceof ProcessExit) return { _tag: "ExitCodeOfTheCommand", exit: failure }
  if (!CliError.isCliError(failure) || failure._tag !== "ShowHelp") return { _tag: "Refused", sentence: sentenceOf(failure) }
  const first = failure.errors[0]
  return first === undefined ? { _tag: "HelpWasShown" } : { _tag: "Refused", sentence: first.message }
}

const FAILED_COMMAND = 1

export const failuresAsOutput = Effect.fn("Output.failuresAsOutput")(<A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.catchCauseIf(Effect.asVoid(command), (cause) => !Cause.hasInterruptsOnly(cause), (cause) => {
    const ending = endingOf(Cause.squash(cause))
    switch (ending._tag) {
      case "ExitCodeOfTheCommand":
        return Effect.fail(ending.exit)
      case "HelpWasShown":
        return Effect.void
      case "Refused":
        return Effect.andThen(emitFailure(ending.sentence), Effect.fail(new ProcessExit({ code: FAILED_COMMAND })))
      default:
        return ending satisfies never
    }
  })
)
