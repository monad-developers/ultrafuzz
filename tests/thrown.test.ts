import { expect } from "bun:test"
import { Effect } from "effect"
import { defectAsFailure, parsedJson, sentenceOf, systemCode, Thrown } from "../src/thrown"
import * as it from "./support/effect"

it.live("the sentence of a thrown value is the message of an error and the text of every other value", () =>
  Effect.sync(() => {
    expect([sentenceOf(new Error("the disk is full")), sentenceOf("plain text"), sentenceOf(7), sentenceOf(undefined), sentenceOf({ message: "no error" })]).toEqual([
      "the disk is full",
      "plain text",
      "7",
      "undefined",
      "[object Object]"
    ])
  }))

it.live("the system code of a thrown value is its code when that is text", () =>
  Effect.sync(() => {
    expect([systemCode(Object.assign(new Error("gone"), { code: "ENOENT" })), systemCode({ code: 2 }), systemCode(new Error("plain")), systemCode(null)]).toEqual([
      "ENOENT",
      undefined,
      undefined,
      undefined
    ])
  }))

it.live("JSON text is parsed, and text that is no JSON fails with the error that the caller builds from the sentence of the parser", () =>
  Effect.gen(function*() {
    const refused = (sentence: string) => ({ refused: sentence })
    expect(yield* parsedJson('{"a":[1,null]}', refused)).toEqual({ a: [1, null] })
    const told = Effect.match(parsedJson('{"a":', refused), { onSuccess: () => "parsed", onFailure: (failure) => failure.refused })
    expect(yield* told).toBe("JSON Parse error: Unexpected EOF")
  }))

it.live("a defect becomes the failure Thrown with the thrown value as its cause, and a failure passes as it is", () =>
  Effect.gen(function*() {
    const thrown = new TypeError("undefined is not an object")
    const failure = yield* Effect.flip(defectAsFailure(Effect.die(thrown)))
    expect(failure).toBeInstanceOf(Thrown)
    expect([failure.cause, failure.message]).toEqual([thrown, "undefined is not an object"])
    expect(yield* Effect.flip(defectAsFailure(Effect.fail("own failure")))).toBe("own failure")
    expect(yield* defectAsFailure(Effect.succeed(7))).toBe(7)
  }))
