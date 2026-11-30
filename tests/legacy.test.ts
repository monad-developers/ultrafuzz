import { expect, test } from "bun:test"
import { Console, Effect, Fiber, Schema } from "effect"
import { fromPromise, LegacyFailure, toPromise } from "../src/legacy"
import { processOutput } from "./support/capture"
import * as it from "./support/effect"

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
