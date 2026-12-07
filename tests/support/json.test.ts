import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { Effect } from "effect"
import * as it from "./effect"
import { memberAt, objectAt, objectIn, workerJobIn } from "./json"
import { stagedJob } from "./worker"

const live = it.liveLayer(BunFileSystem.layer)

const DOCUMENT = '{"z":1,"runs":[{"collection":{"report":null}}],"a":{"later":true,"earlier":false},"none":null,"text":"x"}'

live("memberAt gives the member at a path of keys and indexes, and undefined where the path leaves the value", () =>
  Effect.sync(() => {
    const value: unknown = JSON.parse(DOCUMENT)
    expect(memberAt(value)).toBe(value)
    expect([memberAt(value, "z"), memberAt(value, "runs", 0, "collection"), memberAt(value, "runs", 0, "collection", "report")]).toEqual([1, { report: null }, null])
    expect([memberAt(value, "absent"), memberAt(value, "runs", 1, "collection"), memberAt(value, "z", "more"), memberAt(value, "none", "more"), memberAt(value, "text", "length")]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined
    ])
  }))

live("objectAt gives the object itself, with its keys in their order, and it refuses a list, null, a text, a number and a member that is absent", () =>
  Effect.sync(() => {
    const value: unknown = JSON.parse(DOCUMENT)
    expect(objectAt(value)).toBe(objectAt(value))
    expect(objectAt(value, "a")).toBe(objectAt(objectAt(value), "a"))
    expect([Object.keys(objectAt(value)), Object.keys(objectAt(value, "a")), Object.keys(objectAt(value, "runs", 0))]).toEqual([["z", "runs", "a", "none", "text"], ["later", "earlier"], ["collection"]])
    for (const path of [["runs"], ["none"], ["text"], ["z"], ["absent"], ["a", "later"]]) {
      expect(() => objectAt(value, ...path)).toThrow(`The value of the test has no JSON object at [${path.join(", ")}].`)
    }
  }))

live("objectIn parses a text that holds a JSON object, and it refuses a text that holds another JSON value or no JSON", () =>
  Effect.sync(() => {
    expect<unknown>(objectIn(DOCUMENT)).toEqual(JSON.parse(DOCUMENT))
    expect(Object.keys(objectIn(DOCUMENT))).toEqual(["z", "runs", "a", "none", "text"])
    for (const text of ["[]", "null", '"text"', "7", "true"]) expect(() => objectIn(text)).toThrow("The value of the test has no JSON object at [].")
    expect(() => objectIn('{"schema":')).toThrow(SyntaxError)
  }))

live("workerJobIn gives the parsed job with the keys that the schema does not know, and it refuses a text that holds no worker job", () =>
  Effect.gen(function*() {
    const { job } = yield* stagedJob()
    const withALaterKey = { ...job, later_key: { n: 1 } }
    expect<unknown>(workerJobIn(JSON.stringify(withALaterKey))).toEqual(withALaterKey)
    expect(Object.keys(workerJobIn(JSON.stringify(withALaterKey)))).toEqual(Object.keys(withALaterKey))
    for (const other of [{}, [], null, { ...job, deadline_at: 7 }, { ...job, record: { ...job.record, state: "paused" } }]) {
      expect(() => workerJobIn(JSON.stringify(other))).toThrow("The text of the test is no worker job.")
    }
  }))
