import { Cause, Console, Context, Effect, Layer, Ref } from "effect"
import { CliError } from "effect/cli"
import { FAILURE_EXIT_CODE, ProcessExit } from "./runtime"
import { sentenceOf } from "./thrown"

export type OutputFormat = "text" | "json"

export class OutputFormatInUse extends Context.Service<OutputFormatInUse, Ref.Ref<OutputFormat>>()("ultrafuzz/OutputFormatInUse") {
  static readonly guessedFromRawArguments = (args: ReadonlyArray<string>): Layer.Layer<OutputFormatInUse> =>
    Layer.effect(OutputFormatInUse, Ref.make<OutputFormat>(args.includes("--json") ? "json" : "text"))
}

interface CommandResult {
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

export const failuresAsOutput = Effect.fn("Output.failuresAsOutput")(<A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.catchCauseIf(Effect.asVoid(command), (cause) => !Cause.hasInterruptsOnly(cause), (cause) => {
    const failure = Cause.squash(cause)
    if (failure instanceof ProcessExit) return Effect.fail(failure)
    const sentence = CliError.isCliError(failure) && failure._tag === "ShowHelp" ? failure.errors[0]?.message : sentenceOf(failure)
    if (sentence === undefined) return Effect.void
    return Effect.andThen(emitFailure(sentence), Effect.fail(new ProcessExit({ code: FAILURE_EXIT_CODE })))
  })
)
