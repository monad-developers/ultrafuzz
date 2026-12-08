import { expect } from "bun:test"
import { resolve } from "node:path"
import { Effect, Predicate, Schema } from "effect"
import { parse as parseYaml } from "yaml"
import * as it from "./support/effect"

const MANIFEST = resolve(import.meta.dir, "../package.json")

const TEXT = '{"n":1,"at":"2026-11-03T12:00:00Z"}'

interface Counted {
  readonly n: number
}

it.live("a value from JSON.parse does not compile as a typed value: not in a constant with a type, not as the result of a function with a type, not with a member read from it, and not with a reviver", () =>
  Effect.sync(() => {
    // @ts-expect-error: the result of JSON.parse is unknown, and a constant with a type does not take it
    const typed: Counted = JSON.parse(TEXT)
    // @ts-expect-error: the result of JSON.parse is unknown, and a function with a result type does not return it
    const counted = (text: string): Counted => JSON.parse(text)
    // @ts-expect-error: the result of JSON.parse is unknown, and no member can be read from it
    const member: number = JSON.parse(TEXT).n
    // @ts-expect-error: the result is unknown with a reviver too
    const revived: Counted = JSON.parse(TEXT, (_key, value) => value)
    // @ts-expect-error: the result is unknown also when the reviver names a type for its value
    const revivedAsText: Counted = JSON.parse(TEXT, (_key: string, value: string | number) => value)
    // @ts-expect-error: the result is unknown also when parse is called through call
    const called: Counted = JSON.parse.call(JSON, TEXT)
    expect([typed.n, counted(TEXT).n, member, revived.n, revivedAsText.n, called.n]).toEqual([1, 1, 1, 1, 1, 1])
  }))

it.live("a value from JSON.parse compiles as an unknown value, after a narrowing check and through a Schema, and a reviver gets its value as unknown", () =>
  Effect.sync(() => {
    const parsed: unknown = JSON.parse(TEXT)
    const narrowed = Predicate.hasProperty(parsed, "n") && Predicate.isNumber(parsed.n) ? parsed.n : undefined
    const decoded: Counted = Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))(JSON.parse(TEXT))
    const revived: unknown = JSON.parse(TEXT, (key, value) => key === "at" && Predicate.isString(value) ? value.length : value)
    expect([parsed, narrowed, decoded, revived]).toEqual([{ n: 1, at: "2026-11-03T12:00:00Z" }, 1, { n: 1 }, { n: 1, at: 20 }])
  }))

it.live("the declaration does not reach JSON.parse that is given away as a function with a result type, the json method of a Response and of a file of Bun, and parse of the yaml package", () =>
  Effect.gen(function*() {
    const parse: (text: string) => Counted = JSON.parse
    const ofResponse: Counted = yield* Effect.promise(() => new Response(TEXT).json())
    const ofFile: { readonly name: string } = yield* Effect.promise(() => Bun.file(MANIFEST).json())
    const ofYaml: Counted = parseYaml(TEXT)
    expect([parse(TEXT).n, ofResponse.n, ofFile.name, ofYaml.n]).toEqual([1, 1, "ultrafuzz", 1])
  }))
