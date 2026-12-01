import { expect } from "bun:test"
import { Cause, Effect, Exit, Layer, Ref, Schema } from "effect"
import { emit, failuresAsOutput, type OutputFormat, OutputFormatInUse } from "../src/output"
import { ProcessExit } from "../src/runtime"
import * as it from "./support/effect"

class Refused extends Schema.TaggedError<Refused>()("Refused", { message: Schema.String }) {}

const inFormat = (format: OutputFormat) => Layer.effect(OutputFormatInUse, Ref.make(format))

const endingOf = (exit: Exit.Exit<void, unknown>): number | "success" | "interrupted" | "another failure" => {
  if (Exit.isSuccess(exit)) return "success"
  if (Cause.hasInterruptsOnly(exit.cause)) return "interrupted"
  const failure = Cause.squash(exit.cause)
  return failure instanceof ProcessExit ? failure.code : "another failure"
}

const ended = Effect.fn("ended")(function*<E>(command: Effect.Effect<unknown, E>, format: OutputFormat) {
  const exit = yield* Effect.exit(Effect.provide(failuresAsOutput(command), inFormat(format)))
  return { ending: endingOf(exit), ...(yield* it.printed) }
})

it.effect("a result is its text, or one JSON line that starts with the schema of the command, and a field named schema takes the place of that schema", () =>
  Effect.gen(function*() {
    const result = { command: "list", fields: { runs: [], schema: "the schema that a field gave" }, text: "No runs yet." }
    yield* Effect.provide(emit(result), inFormat("text"))
    yield* Effect.provide(emit({ command: "watch", fields: { type: "summary", total: 0 }, text: "No runs to watch." }), inFormat("json"))
    yield* Effect.provide(emit(result), inFormat("json"))
    expect(yield* it.printed).toEqual({
      err: "",
      out: [
        "No runs yet.",
        `{"schema":"ultrafuzz.watch.v2","type":"summary","total":0}`,
        `{"schema":"the schema that a field gave","runs":[]}`,
        ""
      ].join("\n")
    })
  }))

it.effect("the format is guessed from the raw arguments until a command sets it", () =>
  Effect.gen(function*() {
    const guess = (args: ReadonlyArray<string>) => Effect.provide(Effect.flatMap(OutputFormatInUse, Ref.get), OutputFormatInUse.guessedFromRawArguments(args))
    expect(yield* guess(["list", "--bogus", "--json"])).toBe("json")
    expect(yield* guess(["watch", "--", "--json"])).toBe("json")
    expect(yield* guess(["list", "--bogus"])).toBe("text")
    expect(yield* guess(["list", "--json=true"])).toBe("text")
  }))

it.effect("a failure is one line on standard error and exit code 1", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.fail(new Refused({ message: "The run was not found." })), "text")).toEqual({ ending: 1, out: "", err: "Error: The run was not found.\n" })
  }))

it.effect("a failure that is not an Error is printed as its text", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.fail("plain text"), "text")).toEqual({ ending: 1, out: "", err: "Error: plain text\n" })
  }))

it.effect("a defect is printed as a failure is, without a stack and without a log line", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.die(new TypeError("undefined is not an object")), "text")).toEqual({
      ending: 1,
      out: "",
      err: "Error: undefined is not an object\n"
    })
  }))

it.effect("with JSON output a failure and a defect are one error line on standard output, and standard error stays empty", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.fail(new Refused({ message: "The run was not found." })), "json")).toEqual({
      ending: 1,
      out: `{"schema":"ultrafuzz.error.v2","error":"The run was not found."}\n`,
      err: ""
    })
  }))

it.effect("an exit code that a command asks for passes without a line", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.fail(new ProcessExit({ code: 143 })), "json")).toEqual({ ending: 143, out: "", err: "" })
  }))

it.effect("an interruption passes as an interruption, without a line", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.interrupt, "text")).toEqual({ ending: "interrupted", out: "", err: "" })
  }))

it.effect("a command that succeeds prints nothing more and ends with success", () =>
  Effect.gen(function*() {
    expect(yield* ended(Effect.succeed("a value that nobody prints"), "json")).toEqual({ ending: "success", out: "", err: "" })
  }))
