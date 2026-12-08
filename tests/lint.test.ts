import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { fixtureGit } from "./support/git"
import { at, type Files, found, gitWorkTreeWith, lint, lintIn } from "./support/lint"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const TRICKY = [
  "#!/usr/bin/env bun",
  "/// <reference types=\"bun\" />",
  "// 1 leading file comment",
  "export const url = \"https://example.invalid/* not a comment */\"",
  "export const template = `// not a comment ${/* 2 inside template expression */ url} /* not a comment */`",
  "export const regex = /\\/\\/ not a comment/",
  "export const regex2 = /[/*]+\\/* not a comment/",
  "/** 3 jsdoc",
  " * @param value the value",
  " */",
  "export const identity = (value: string /* 4 inline */): string => value // 5 trailing",
  "export const empty = (): void => {",
  "  // 6 only thing in a block",
  "}",
  "export const list: Array<number> = [/* 7 in empty array */]",
  "export const call = identity(/* 8 before argument */ \"x\")",
  "export interface Shape {",
  "  // 9 inside interface",
  "  readonly a: string /* 10 after member */",
  "}",
  "export const sum = 1 /* 11 between operands */ + 2",
  "export const nested = { a: { b: [1, 2 /* 12 */, 3] } } // 13",
  "export const multi = `line",
  "// not a comment in a multi-line template",
  "`",
  "// 14 comment at end of file"
]

live("every form of comment is reported, and text that only looks like a comment is not", () =>
  Effect.gen(function*() {
    const violations = yield* found({ "src/tricky.ts": TRICKY, "src/only.ts": ["// 15 only a comment"] }, ["src"])
    expect(violations).toEqual([
      at({ rule: "no-comment", file: "src/only.ts", line: 1, text: "// 15 only a comment" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 2, text: "/// <reference types=\"bun\" />" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 3, text: "// 1 leading file comment" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 5, text: "/* 2 inside template expression */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 8, text: "/** 3 jsdoc" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 11, text: "/* 4 inline */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 11, text: "// 5 trailing" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 13, text: "// 6 only thing in a block" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 15, text: "/* 7 in empty array */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 16, text: "/* 8 before argument */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 18, text: "// 9 inside interface" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 19, text: "/* 10 after member */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 21, text: "/* 11 between operands */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 22, text: "/* 12 */" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 22, text: "// 13" }),
      at({ rule: "no-comment", file: "src/tricky.ts", line: 26, text: "// 14 comment at end of file" })
    ])
  }))

live("no comment in a file can switch a rule off", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "src/off.ts": [
        "/* eslint-disable */",
        "/* oxlint-disable */",
        "// biome-ignore lint: reason",
        "// @ts-nocheck",
        "// @effect-diagnostics floatingEffect:off",
        "export const cast = 1 as unknown"
      ]
    }, ["src"])
    expect(violations).toEqual([
      at({ rule: "no-comment", file: "src/off.ts", line: 1, text: "/* eslint-disable */" }),
      at({ rule: "no-comment", file: "src/off.ts", line: 2, text: "/* oxlint-disable */" }),
      at({ rule: "no-comment", file: "src/off.ts", line: 3, text: "// biome-ignore lint: reason" }),
      at({ rule: "no-comment", file: "src/off.ts", line: 4, text: "// @ts-nocheck" }),
      at({ rule: "no-comment", file: "src/off.ts", line: 5, text: "// @effect-diagnostics floatingEffect:off" }),
      at({ rule: "no-type-assertion", file: "src/off.ts", line: 6, text: "1 as unknown" })
    ])
  }))

live("an explained @ts-expect-error is an allowed comment in tests, and nowhere else", () =>
  Effect.gen(function*() {
    const lines = [
      "// @ts-expect-error: the brand rejects a plain string",
      "export const explained: number = \"x\"",
      "// @ts-expect-error",
      "export const bare: number = \"y\""
    ]
    const violations = yield* found({ "tests/negative.ts": lines, "src/negative.ts": lines }, ["src", "tests"])
    expect(violations).toEqual([
      at({ rule: "no-comment", file: "src/negative.ts", line: 1, text: "// @ts-expect-error: the brand rejects a plain string" }),
      at({ rule: "no-comment", file: "src/negative.ts", line: 3, text: "// @ts-expect-error" }),
      at({ rule: "no-comment", file: "tests/negative.ts", line: 3, text: "// @ts-expect-error" })
    ])
  }))

live("in a plugin, a block of comments that holds an issue link is allowed, and a comment without one beside it is not", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "plugins/guard.js": [
        "// Temporary workaround for a defect of a tool.",
        "// https://github.com/example/tool/issues/52378",
        "export const MAX = 2",
        "// A comment without a link.",
        "export const answer = 42 // https://github.com/example/tool/pull/7",
        "/* https://example.invalid/issues/1 is no issue link */",
        "export const other = 1"
      ]
    }, ["plugins"])
    expect(violations).toEqual([
      at({ rule: "no-comment", file: "plugins/guard.js", line: 4, text: "// A comment without a link." }),
      at({ rule: "no-comment", file: "plugins/guard.js", line: 6, text: "/* https://example.invalid/issues/1 is no issue link */" })
    ])
  }))

live("outside the plugins, a block of comments is refused also when it holds an issue link", () =>
  Effect.gen(function*() {
    const lines = [
      "// Any words at all can stand here.",
      "// https://github.com/example/tool/issues/1",
      "export const answer = 42 // https://github.com/example/tool/pull/7"
    ]
    const roots = ["scripts", "src", "tests"]
    const violations = yield* found(Object.fromEntries(roots.map((root) => [`${root}/linked.js`, lines])), roots)
    expect(violations).toEqual(roots.flatMap((root) => [
      at({ rule: "no-comment", file: `${root}/linked.js`, line: 1, text: "// Any words at all can stand here." }),
      at({ rule: "no-comment", file: `${root}/linked.js`, line: 2, text: "// https://github.com/example/tool/issues/1" }),
      at({ rule: "no-comment", file: `${root}/linked.js`, line: 3, text: "// https://github.com/example/tool/pull/7" })
    ]))
  }))

live("every type assertion is reported except as const", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "src/casts.ts": [
        "export const double = 1 as unknown as string",
        "export const angle = <string><unknown>1",
        "export const fine = [1, 2] as const",
        "export const kept = { a: 1 } satisfies { a: number }",
        "import { c as renamed } from \"./other\"",
        "export { renamed as other }",
        "export const text = \"1 as unknown\""
      ]
    }, ["src"])
    expect(violations).toEqual([
      at({ rule: "no-type-assertion", file: "src/casts.ts", line: 1, text: "1 as unknown as string" }),
      at({ rule: "no-type-assertion", file: "src/casts.ts", line: 1, text: "1 as unknown" }),
      at({ rule: "no-type-assertion", file: "src/casts.ts", line: 2, text: "<string><unknown>1" }),
      at({ rule: "no-type-assertion", file: "src/casts.ts", line: 2, text: "<unknown>1" })
    ])
  }))

live("a non-null assertion is reported on an expression, on a variable and on a field", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "tests/bang.ts": [
        "declare const list: Array<string>",
        "export const first = list[0]!.length",
        "let later!: number",
        "export class Late { value!: string }",
        "export const not = !list.length",
        "export const different = list.length !== 1",
        "export { later }"
      ]
    }, ["tests"])
    expect(violations).toEqual([
      at({ rule: "no-non-null", file: "tests/bang.ts", line: 2, text: "list[0]!" }),
      at({ rule: "no-non-null", file: "tests/bang.ts", line: 3, text: "later!: number" }),
      at({ rule: "no-non-null", file: "tests/bang.ts", line: 4, text: "value!: string" })
    ])
  }))

live("any is reported in every position of a type", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "scripts/loose.ts": [
        "export const loose: any = 1",
        "export const list: Array<any> = []",
        "export const call = (value: any): unknown => value",
        "export const company = \"any\"",
        "export const anything = 1"
      ]
    }, ["scripts"])
    expect(violations).toEqual([
      at({ rule: "no-any", file: "scripts/loose.ts", line: 1, text: "any" }),
      at({ rule: "no-any", file: "scripts/loose.ts", line: 2, text: "any" }),
      at({ rule: "no-any", file: "scripts/loose.ts", line: 3, text: "any" })
    ])
  }))

live("a name of more than 40 characters is reported where it is declared and where it is used, also as a member name in quotes, and a name of 40 and a text are not", () =>
  Effect.gen(function*() {
    const fits = "a".repeat(40)
    const long = "b".repeat(41)
    const lines = [
      `export const ${fits} = 1`,
      `export const ${long} = 2`,
      `export const sum = ${fits} + ${long}`,
      `export interface Shape { readonly ${long}: number }`,
      `export class Holder { #${"c".repeat(40)} = 3 }`,
      `export const text = "${"d".repeat(60)}"`,
      `export const literal = { "${"e".repeat(41)}": 4, "${"f".repeat(40)}": 5, "${"g".repeat(30)}-${"g".repeat(30)}": 6 }`,
      `export const read = literal["${"e".repeat(41)}"]`
    ]
    const roots = ["plugins", "scripts", "src", "tests"]
    const violations = yield* found(Object.fromEntries(roots.map((root) => [`${root}/names.ts`, lines])), roots)
    expect(violations).toEqual(roots.flatMap((root) => [
      at({ rule: "no-long-name", file: `${root}/names.ts`, line: 2, text: long }),
      at({ rule: "no-long-name", file: `${root}/names.ts`, line: 3, text: long }),
      at({ rule: "no-long-name", file: `${root}/names.ts`, line: 4, text: long }),
      at({ rule: "no-long-name", file: `${root}/names.ts`, line: 5, text: `#${"c".repeat(40)}` }),
      at({ rule: "no-long-name", file: `${root}/names.ts`, line: 7, text: `"${"e".repeat(41)}"` })
    ]))
  }))

const SIGNATURES = [
  "import { Effect } from \"effect\"",
  "export function declared(a: string, b: string, c: string): string { return a + b + c }",
  "export const arrow = (a: string, b: string, c?: string) => a + b + (c ?? \"\")",
  "export const traced = Effect.fn(\"traced\")(function*(a: string, b: string, ...rest: Array<string>) { return a + b + rest.join(\"\") })",
  "export const untraced = Effect.fn(function*(this: void, a: string, b: string, c: string) { return a + b + c })",
  "export class Holder {",
  "  constructor(a: string, b: string, c: string) { this.field(a + b + c, false) }",
  "  field = (a: string, visible: boolean) => visible ? a : \"\"",
  "  method(a: string, b: string, c: string, d: string): string { return a + b + c + d }",
  "}",
  "export interface Service {",
  "  readonly member: (a: string, b: string, c: string) => string",
  "  call(a: string, b: string, c: string): string",
  "  readonly flag: (visible?: boolean) => string",
  "}",
  "export type Shape = (a: string, exact: true | undefined, c: string) => string",
  "export const withDefault = (a: string, visible = false) => visible ? a : \"\"",
  "export const two = (a: string, b: { readonly visible: boolean; readonly c: string }) => b.visible ? a : b.c",
  "export const none = Effect.fn(\"none\")(function*(this: void, a: string, b: string) { return a + b })",
  "export const dictated = [1, 2].reduce((sum, item, index) => sum + item + index, 0)",
  "export const sorted = [true].filter((visible: boolean) => visible)",
  "export const fake = { create: (app: string, image: string, wait: boolean) => app + image + String(wait) }",
  "export const method = { create(app: string, image: string, wait: boolean) { return app + image + String(wait) } }",
  "export const union: ((a: string, b: string, c: string) => string) | undefined = undefined",
  "export default (a: string, b: string, c: string) => a + b + c",
  "export const curried = (a: string) => (b: string, c: string, d: string) => a + b + c + d",
  "export function maker() { return function(a: string, b: string, visible: boolean) { return visible ? a : b } }",
  "export const given = [1].map(() => (a: string, b: string, c: string) => a + b + c)",
  "export const checked = ((a: string, b: string, c: string) => a + b + c) satisfies unknown",
  "export const makerOfChecked = () => ((a: string, visible: boolean) => visible ? a : \"\") satisfies unknown",
  "export const givenChecked = [1].map((() => (a: string, b: string, c: string) => a + b + c) satisfies unknown)",
  "export const boxed = (a: string, visible: Boolean, exact?: Boolean | undefined) => visible || exact ? a : \"\""
]

const TEST_FUNCTIONS = [
  "export const register = (define: (name: string) => unknown) => (name: string, body: () => unknown, timeout?: number) => define(name + String(body) + String(timeout))",
  "export const flagged = () => (name: string, visible: boolean) => visible ? name : \"\"",
  "export const declared = (name: string, body: () => unknown, timeout?: number) => name + String(body) + String(timeout)"
]

live("a third positional parameter and a boolean parameter of a named function are reported, also one of the type Boolean, also of a default export, of a function that a named function returns and of a function behind satisfies, and a callback whose shape another interface gives is not", () =>
  Effect.gen(function*() {
    const roots = ["scripts", "src", "tests/support"]
    const violations = yield* found(Object.fromEntries([...roots, "tests", "plugins"].map((root) => [`${root}/signatures.ts`, SIGNATURES])), ["."])
    expect(violations).toEqual(roots.flatMap((root) => {
      const file = `${root}/signatures.ts`
      return [
        at({ rule: "no-third-parameter", file, line: 2, text: "c: string" }),
        at({ rule: "no-third-parameter", file, line: 3, text: "c?: string" }),
        at({ rule: "no-third-parameter", file, line: 4, text: "...rest: Array<string>" }),
        at({ rule: "no-third-parameter", file, line: 5, text: "c: string" }),
        at({ rule: "no-third-parameter", file, line: 7, text: "c: string" }),
        at({ rule: "no-boolean-parameter", file, line: 8, text: "visible: boolean" }),
        at({ rule: "no-third-parameter", file, line: 9, text: "c: string" }),
        at({ rule: "no-third-parameter", file, line: 12, text: "c: string" }),
        at({ rule: "no-third-parameter", file, line: 13, text: "c: string" }),
        at({ rule: "no-boolean-parameter", file, line: 14, text: "visible?: boolean" }),
        at({ rule: "no-third-parameter", file, line: 16, text: "c: string" }),
        at({ rule: "no-boolean-parameter", file, line: 16, text: "exact: true | undefined" }),
        at({ rule: "no-boolean-parameter", file, line: 17, text: "visible = false" }),
        at({ rule: "no-third-parameter", file, line: 25, text: "c: string" }),
        at({ rule: "no-third-parameter", file, line: 26, text: "d: string" }),
        at({ rule: "no-third-parameter", file, line: 27, text: "visible: boolean" }),
        at({ rule: "no-boolean-parameter", file, line: 27, text: "visible: boolean" }),
        at({ rule: "no-third-parameter", file, line: 29, text: "c: string" }),
        at({ rule: "no-boolean-parameter", file, line: 30, text: "visible: boolean" }),
        at({ rule: "no-third-parameter", file, line: 32, text: "exact?: Boolean | undefined" }),
        at({ rule: "no-boolean-parameter", file, line: 32, text: "visible: Boolean" }),
        at({ rule: "no-boolean-parameter", file, line: 32, text: "exact?: Boolean | undefined" })
      ]
    }))
  }))

live("the file that makes the test functions may return a function with the three parameters of a test of Bun, and no other file may", () =>
  Effect.gen(function*() {
    const violations = yield* found({ "tests/support/effect.ts": TEST_FUNCTIONS, "tests/support/other.ts": TEST_FUNCTIONS }, ["."])
    expect(violations).toEqual([
      at({ rule: "no-boolean-parameter", file: "tests/support/effect.ts", line: 2, text: "visible: boolean" }),
      at({ rule: "no-third-parameter", file: "tests/support/effect.ts", line: 3, text: "timeout?: number" }),
      at({ rule: "no-third-parameter", file: "tests/support/other.ts", line: 1, text: "timeout?: number" }),
      at({ rule: "no-boolean-parameter", file: "tests/support/other.ts", line: 2, text: "visible: boolean" }),
      at({ rule: "no-third-parameter", file: "tests/support/other.ts", line: 3, text: "timeout?: number" })
    ])
  }))

const SKIPS = [
  "import { describe, it, test } from \"bun:test\"",
  "declare const live: typeof test",
  "const enabled = process.env[\"EXAMPLE_LIVE_TEST\"] === \"1\"",
  "const quiet = [1].length === 1",
  "const integration = process.env[\"EXAMPLE_LIVE_TEST\"] === \"1\" ? live : live.skip",
  "const unlessRoot = process.getuid?.() === 0 ? live.skip : live",
  "const onLinux = process.platform === \"linux\" ? live : live.todo",
  "const throughAConstant = enabled ? live : live.skip",
  "const always = quiet ? live : live.skip",
  "test.only(\"focused\", () => {})",
  "describe.only(\"focused group\", () => {})",
  "live.skip(\"skipped\", () => {})",
  "test.todo(\"later\")",
  "const alias = live.skip",
  "test.skipIf(enabled)(\"skipped by a function of bun\", () => {})",
  "test.todoIf(enabled)(\"later by a function of bun\", () => {})",
  "it.if(enabled)(\"run by a function of bun\", () => {})",
  "export const text = \"test.only and test.skip\"",
  "export const options = { only: 1, skip: 2, xit: 3 }",
  "export { alias, always, integration, onLinux, throughAConstant, unlessRoot }",
  "test[\"skip\"](\"skipped through a text\", () => {})",
  "test[\"only\"](\"focused through a text\", () => {})",
  "live[`todo`](\"later through a text\")",
  "const { skip, only: focused } = test",
  "xtest(\"skipped by its name\", () => {})",
  "xit(\"skipped by its name\", () => {})",
  "xdescribe(\"a group that is skipped by its name\", () => {})",
  "export const read = [options.xit, options[\"x\"], skip, focused]"
]

live("a focused test and a skip are reported in tests, and a skip that a switch on the host decides is not", () =>
  Effect.gen(function*() {
    const violations = yield* found({ "tests/skips.test.ts": SKIPS, "tests/support/effect.ts": SKIPS.slice(0, 2).concat("export const skipped = live.skip", "live.only(\"x\", () => {})"), "src/skips.ts": SKIPS }, ["."])
    const file = "tests/skips.test.ts"
    expect(violations).toEqual([
      at({ rule: "no-unconditional-skip", file, line: 9, text: "live.skip" }),
      at({ rule: "no-focused-test", file, line: 10, text: "test.only" }),
      at({ rule: "no-focused-test", file, line: 11, text: "describe.only" }),
      at({ rule: "no-unconditional-skip", file, line: 12, text: "live.skip" }),
      at({ rule: "no-unconditional-skip", file, line: 13, text: "test.todo" }),
      at({ rule: "no-unconditional-skip", file, line: 14, text: "live.skip" }),
      at({ rule: "no-unconditional-skip", file, line: 15, text: "test.skipIf" }),
      at({ rule: "no-unconditional-skip", file, line: 16, text: "test.todoIf" }),
      at({ rule: "no-unconditional-skip", file, line: 17, text: "it.if" }),
      at({ rule: "no-unconditional-skip", file, line: 21, text: "test[\"skip\"]" }),
      at({ rule: "no-focused-test", file, line: 22, text: "test[\"only\"]" }),
      at({ rule: "no-unconditional-skip", file, line: 23, text: "live[`todo`]" }),
      at({ rule: "no-unconditional-skip", file, line: 24, text: "skip" }),
      at({ rule: "no-focused-test", file, line: 24, text: "only: focused" }),
      at({ rule: "no-unconditional-skip", file, line: 25, text: "xtest" }),
      at({ rule: "no-unconditional-skip", file, line: 26, text: "xit" }),
      at({ rule: "no-unconditional-skip", file, line: 27, text: "xdescribe" }),
      at({ rule: "no-focused-test", file: "tests/support/effect.ts", line: 4, text: "live.only" })
    ])
  }))

const EXPORTS: Files = {
  "src/engine.ts": [
    "import { Context, Schema } from \"effect\"",
    "import * as Limits from \"./limits\"",
    "export const usedBySource = Limits.usedThroughANamespace",
    "export const usedByATest = 1",
    "export const usedByNothing = 2",
    "export const deadlines = 3",
    "export function calledByATest(): number { return 4 }",
    "export class HandledByItsTag extends Schema.TaggedError<HandledByItsTag>()(\"HandledByItsTag\", {}) {}",
    "export class ReplacedByATest extends Context.Service<ReplacedByATest, { readonly value: number }>()(\"ReplacedByATest\") {}",
    "export const SetByATest = Context.Reference<number>(\"SetByATest\", { defaultValue: () => 5 })",
    "export const SetByNothing = Context.Reference<number>(\"SetByNothing\", { defaultValue: () => 6 })",
    "export const WaitLimits = Context.Reference<number>(\"WaitLimits\", { defaultValue: () => 9 })",
    "export interface ShapeForATest { readonly value: number }",
    "export type ShapeForNothing = number",
    "const listed = 7",
    "const local = 8",
    "export { listed, local as renamed }"
  ],
  "src/limits.ts": ["export const usedThroughANamespace = 1", "export const loadedLater = 2", "export const passedOnToATest = 3", "export const passedOnToSource = 4"],
  "src/stars.ts": ["export const behindAStar = 1", "export const passedOnByAStar = 2", "export const behindTwoStars = 3"],
  "src/barrel.ts": ["export { loadedLater as passedOnToNothing, passedOnToATest, passedOnToSource } from \"./limits\"", "export * from \"./stars\""],
  "src/second-barrel.ts": ["export * from \"./barrel\""],
  "src/unused-barrel.ts": ["export * from \"./stars\""],
  "src/cli.ts": [
    "import { passedOnByAStar, passedOnToSource } from \"./barrel\"",
    "import { usedBySource } from \"./engine\"",
    "void import(\"./limits\").then((limits) => limits.loadedLater + usedBySource + passedOnByAStar + passedOnToSource)"
  ],
  "src/worker.ts": ["export const runWorker = 1", "export const helperOfTheWorker = 2"],
  "tests/engine.test.ts": [
    "import { behindAStar, passedOnToATest } from \"../src/barrel\"",
    "import { calledByATest, deadlines, HandledByItsTag, listed, ReplacedByATest, SetByATest, type ShapeForATest, usedByATest, WaitLimits } from \"../src/engine\"",
    "import { behindTwoStars } from \"../src/second-barrel\"",
    "import * as Worker from \"../src/worker\"",
    "export const all = [behindAStar, behindTwoStars, calledByATest, deadlines, HandledByItsTag, listed, passedOnToATest, ReplacedByATest, SetByATest, usedByATest, WaitLimits, Worker.runWorker, Worker.helperOfTheWorker]",
    "export type Shape = ShapeForATest"
  ]
}

live("an export of src that only tests import is reported, also when another file of src passes it on, and so is one that nothing imports and an exception that is not needed; a service, a reference, a tagged error and a type are judged like every other export, and a name on the list of exceptions is not reported", () =>
  Effect.gen(function*() {
    const checked = yield* lintIn(yield* gitWorkTreeWith(EXPORTS), [])
    expect(checked.stderr.split("\n")).toEqual([
      "src/barrel.ts:1:10 no-unused-export loadedLater as passedOnToNothing",
      "src/barrel.ts:1:44 no-test-only-export passedOnToATest",
      "src/engine.ts:4:14 no-test-only-export usedByATest",
      "src/engine.ts:5:14 no-unused-export usedByNothing",
      "src/engine.ts:6:14 no-test-only-export deadlines",
      "src/engine.ts:7:17 no-test-only-export calledByATest",
      "src/engine.ts:8:14 no-test-only-export HandledByItsTag",
      "src/engine.ts:9:14 no-test-only-export ReplacedByATest",
      "src/engine.ts:10:14 no-test-only-export SetByATest",
      "src/engine.ts:11:14 no-unused-export SetByNothing",
      "src/engine.ts:13:18 no-test-only-export ShapeForATest",
      "src/engine.ts:14:13 no-unused-export ShapeForNothing",
      "src/engine.ts:17:10 no-test-only-export listed",
      "src/engine.ts:17:18 no-unused-export local as renamed",
      "src/engine.ts:1:1 no-stale-exception FirstRetryDelayMs is on the list of exceptions and needs none",
      "src/engine.ts:1:1 no-stale-exception HostEnvironment is on the list of exceptions and needs none",
      "src/engine.ts:1:1 no-stale-exception WaitLimitValues is on the list of exceptions and needs none",
      "src/engine.ts:1:1 no-stale-exception WatchLimitValues is on the list of exceptions and needs none",
      "src/engine.ts:1:1 no-stale-exception WatchLimits is on the list of exceptions and needs none",
      "src/limits.ts:3:14 no-test-only-export passedOnToATest",
      "src/second-barrel.ts:1:1 no-test-only-export export * from \"./barrel\"",
      "src/stars.ts:1:14 no-test-only-export behindAStar",
      "src/stars.ts:3:14 no-test-only-export behindTwoStars",
      "src/unused-barrel.ts:1:1 no-unused-export export * from \"./stars\"",
      "src/worker.ts:2:14 no-test-only-export helperOfTheWorker",
      "src/worker.ts:1:1 no-stale-exception WorkerLimits is on the list of exceptions and needs none",
      "src/worker.ts:1:1 no-stale-exception deadlines is on the list of exceptions and needs none",
      "src/worker.ts:1:1 no-stale-exception splitAtSafeCut is on the list of exceptions and needs none",
      "src/worker.ts:1:1 no-stale-exception workerEntry is on the list of exceptions and needs none",
      "lint: 9 files, 29 violations no-unused-export=6 no-test-only-export=14 no-stale-exception=9",
      ""
    ])
    const named = yield* lint(EXPORTS, ["src", "tests"])
    expect(named.stderr).toBe("lint: 9 files, 0 violations\n")
  }))

const OPEN_RECORDS = [
  "export type Free = Record<string, unknown>",
  "export const read = (value: ReadonlyRecord<string, unknown>): number => Object.keys(value).length",
  "export type Closed = Record<string, string>",
  "export type Checked = Record<\"a\" | \"b\", number>",
  "export const text = \"Record<string, unknown>\"",
  "declare type ReadonlyRecord<K extends string, V> = Readonly<Record<K, V>>",
  "export interface Json { readonly [key: string]: unknown }",
  "export interface Texts { readonly [key: string]: string }"
]

live("a record of unknown values is reported in src in each of its three forms, except in the two files at a boundary of free JSON, and nowhere else", () =>
  Effect.gen(function*() {
    const files = ["src/engine.ts", "src/commands/arguments.ts", "src/harness-adapters.ts", "scripts/tool.ts", "tests/engine.test.ts", "tests/support/fake.ts"]
    const violations = yield* found(Object.fromEntries(files.map((file) => [file, OPEN_RECORDS])), ["."])
    expect(violations).toEqual([
      at({ rule: "no-open-record", file: "src/engine.ts", line: 1, text: "Record<string, unknown>" }),
      at({ rule: "no-open-record", file: "src/engine.ts", line: 2, text: "ReadonlyRecord<string, unknown>" }),
      at({ rule: "no-open-record", file: "src/engine.ts", line: 7, text: "readonly [key: string]: unknown" })
    ])
  }))

live("the global console is reported in src in every form, and nowhere else", () =>
  Effect.gen(function*() {
    const lines = [
      "declare const record: { console: string }",
      "console.log(\"x\")",
      "globalThis.console.error(\"x\")",
      "const { warn } = console",
      "export const sink = [console]",
      "export const text = \"console.log(1)\"",
      "export const member = record.console",
      "export const literal = { console: 1 }",
      "globalThis[\"console\"].log(\"x\")",
      "export const info = window[`console`].info",
      "export const element = record[\"console\"]",
      "export { warn }"
    ]
    const violations = yield* found({ "src/output.ts": lines, "tests/output.ts": lines, "scripts/output.ts": lines }, ["src", "tests", "scripts"])
    expect(violations).toEqual([
      at({ rule: "no-console", file: "src/output.ts", line: 2, text: "console.log" }),
      at({ rule: "no-console", file: "src/output.ts", line: 3, text: "globalThis.console" }),
      at({ rule: "no-console", file: "src/output.ts", line: 4, text: "{ warn } = console" }),
      at({ rule: "no-console", file: "src/output.ts", line: 5, text: "[console]" }),
      at({ rule: "no-console", file: "src/output.ts", line: 9, text: "globalThis[\"console\"]" }),
      at({ rule: "no-console", file: "src/output.ts", line: 10, text: "window[`console`]" })
    ])
  }))

const RAW_FILE_CALLS = [
  "import { Effect, type FileSystem } from \"effect\"",
  "declare const fs: FileSystem.FileSystem",
  "declare const disk: FileSystem.FileSystem",
  "declare const options: { readonly recursive: boolean }",
  "declare const recursive: boolean",
  "export const text = fs.readFileString(\"a\")",
  "export const names = disk.readDirectory(\"a\")",
  "export const copied = fs.copy(\"a\", \"b\")",
  "export const there = Effect.forEach([\"a\"], fs.exists, { concurrency: 1 })",
  "export const inBrackets = fs[\"readFileString\"](\"a\")",
  "export const { exists, copy: tree } = fs",
  "export const read = ({ readDirectory }: FileSystem.FileSystem) => readDirectory(\"a\")",
  "export const removed = fs.remove(\"a\", { recursive: true, force: true })",
  "export const notRemoved = fs.remove(\"a\", { recursive: false })",
  "export const inQuotes = fs.remove(\"a\", { \"recursive\": true })",
  "export const byShortName = fs.remove(\"a\", { recursive })",
  "export const byComputedName = fs.remove(\"a\", { [\"recursive\"]: true })",
  "export const bySpread = fs.remove(\"a\", { force: true, ...options })",
  "export const byName = fs.remove(\"a\", options)",
  "export const byArguments = (all: [string]) => fs.remove(...all)",
  "export const removedInBrackets = disk[\"remove\"](\"a\", { recursive: true })",
  "declare let copy: unknown",
  "declare let later: unknown",
  ";({ copy } = fs)",
  ";({ exists: later } = disk)",
  ";[{ readDirectory: later }] = [fs]",
  ";({ deep: { readFileString: later } } = { deep: fs })",
  ";({ deep: { copy: later } = Effect } = { deep: fs })",
  "for ({ exists: later } of [fs]) void later",
  "export const inParentheses = (fs.remove)(\"a\", { recursive: true })",
  "export const byPrototype = fs.remove(\"a\", { __proto__: { recursive: true } })",
  "export const byPrototypeInQuotes = fs.remove(\"a\", { \"__proto__\": options })"
]

live("a raw file call is reported in src in every form and on a value of any name, and a remove is reported when its options ask for a whole tree or cannot be read", () =>
  Effect.gen(function*() {
    const violations = yield* found({ "src/engine.ts": RAW_FILE_CALLS }, ["src"])
    const file = "src/engine.ts"
    expect(violations).toEqual([
      at({ rule: "no-raw-file-call", file, line: 6, text: "fs.readFileString" }),
      at({ rule: "no-raw-file-call", file, line: 7, text: "disk.readDirectory" }),
      at({ rule: "no-raw-file-call", file, line: 8, text: "fs.copy" }),
      at({ rule: "no-raw-file-call", file, line: 9, text: "fs.exists" }),
      at({ rule: "no-raw-file-call", file, line: 10, text: "fs[\"readFileString\"]" }),
      at({ rule: "no-raw-file-call", file, line: 11, text: "exists" }),
      at({ rule: "no-raw-file-call", file, line: 11, text: "copy: tree" }),
      at({ rule: "no-raw-file-call", file, line: 12, text: "readDirectory" }),
      at({ rule: "no-raw-file-call", file, line: 13, text: "fs.remove(\"a\", { recursive: true, force: true })" }),
      at({ rule: "no-raw-file-call", file, line: 14, text: "fs.remove(\"a\", { recursive: false })" }),
      at({ rule: "no-raw-file-call", file, line: 15, text: "fs.remove(\"a\", { \"recursive\": true })" }),
      at({ rule: "no-raw-file-call", file, line: 16, text: "fs.remove(\"a\", { recursive })" }),
      at({ rule: "no-raw-file-call", file, line: 17, text: "fs.remove(\"a\", { [\"recursive\"]: true })" }),
      at({ rule: "no-raw-file-call", file, line: 18, text: "fs.remove(\"a\", { force: true, ...options })" }),
      at({ rule: "no-raw-file-call", file, line: 19, text: "fs.remove(\"a\", options)" }),
      at({ rule: "no-raw-file-call", file, line: 20, text: "fs.remove(...all)" }),
      at({ rule: "no-raw-file-call", file, line: 21, text: "disk[\"remove\"](\"a\", { recursive: true })" }),
      at({ rule: "no-raw-file-call", file, line: 24, text: "copy" }),
      at({ rule: "no-raw-file-call", file, line: 25, text: "exists: later" }),
      at({ rule: "no-raw-file-call", file, line: 26, text: "readDirectory: later" }),
      at({ rule: "no-raw-file-call", file, line: 27, text: "readFileString: later" }),
      at({ rule: "no-raw-file-call", file, line: 28, text: "copy: later" }),
      at({ rule: "no-raw-file-call", file, line: 29, text: "exists: later" }),
      at({ rule: "no-raw-file-call", file, line: 30, text: "(fs.remove)(\"a\", { recursive: true })" }),
      at({ rule: "no-raw-file-call", file, line: 31, text: "fs.remove(\"a\", { __proto__: { recursive: true } })" }),
      at({ rule: "no-raw-file-call", file, line: 32, text: "fs.remove(\"a\", { \"__proto__\": options })" })
    ])
  }))

live("a raw file call is not reported in the module of the file calls or outside src, and in src a member of an imported name, a remove of one entry and a member that is only declared are not reported", () =>
  Effect.gen(function*() {
    const allowed = [
      "import { Effect, type FileSystem, Option } from \"effect\"",
      "import * as Files from \"./files\"",
      "declare const fs: FileSystem.FileSystem",
      "declare const timer: { readonly remove: (home: string) => Effect.Effect<void> }",
      "export const some = Option.exists(Option.some(1), (value) => value > 0)",
      "export const inBrackets = Option[\"exists\"]",
      "export const { exists } = Option",
      "export const names = Files.readDirectory(\"a\")",
      "export const one = fs.remove(\"a\")",
      "export const forced = fs.remove(\"a\", { force: true })",
      "export const inQuotes = fs.remove(\"a\", { \"force\": true })",
      "export const each = Effect.forEach([\"a\"], fs.remove, { concurrency: 1 })",
      "export const off = timer.remove(\"home\")",
      "export const declared = { exists: true, copy: 1, readFileString: \"\", readDirectory: [], remove: 0 }",
      "export interface Probe { readonly exists: boolean; readonly copy: () => void }",
      "export const word = \"fs.exists(path) fs.remove(path, { recursive: true })\"",
      "export const from = (copy: { readonly from: string }) => copy.from",
      "export const kind = fs.stat(\"a\")",
      "export const entries = fs.readDirectoryEntries(\"a\")",
      "export const made = fs.makeDirectory(\"a\", { recursive: true })",
      "export let holder: unknown = [{ deep: { exists, copy: 1 } }]",
      "holder = { exists, readDirectory: holder }",
      ";({ holder = { exists } } = { holder })",
      "for (const each of [{ exists }]) void each",
      ";({ exists: holder } = Option)",
      "export const oneInParentheses = (fs.remove)(\"a\", { force: true })"
    ]
    const elsewhere = ["src/files.ts", "scripts/tool.ts", "tests/engine.test.ts", "tests/support/fake.ts"]
    const violations = yield* found({ "src/engine.ts": allowed, ...Object.fromEntries(elsewhere.map((file) => [file, RAW_FILE_CALLS])) }, ["."])
    expect(violations).toEqual([])
    const deeper = yield* found({ "src/commands/files.ts": ["declare const fs: { exists: (path: string) => boolean }", "export const there = fs.exists(\"a\")"] }, ["src"])
    expect(deeper).toEqual([at({ rule: "no-raw-file-call", file: "src/commands/files.ts", line: 2, text: "fs.exists" })])
  }))

const LAYERS_OF_A_HELPER = [
  "import { Effect, Layer } from \"effect\"",
  "declare const a: Layer.Layer<never>",
  "declare const b: Layer.Layer<never>",
  "declare const at: (home: string) => Layer.Layer<never>",
  "declare const work: Effect.Effect<void>",
  "export const provided = (home: string) => Layer.provide(a, at(home))",
  "export const providedAndKept = (home: string) => Layer.provideMerge(a, at(home))",
  "export const merged = (home: string) => Layer.merge(a, at(home))",
  "export const all = (home: string) => Layer.mergeAll(a, b, at(home))",
  "export const givenToAnEffect = (home: string) => Effect.provide(work, Layer.provide(a, at(home)))",
  "export const builtInSteps = Effect.fn(\"builtInSteps\")(function*(home: string) {",
  "  const services = Layer.provide(a, at(home))",
  "  return yield* Layer.build(services)",
  "})",
  "export function declared(home: string) {",
  "  return Layer.merge(a, at(home))",
  "}",
  "export const inAGenerator = (home: string) => Effect.gen(function*() { return yield* Effect.provide(work, Layer.merge(a, at(home))) })",
  "export const inAPipe = (home: string) => a.pipe(Layer.provide(at(home)))",
  "export const madeNewInAPipe = (home: string) => Layer.merge(a, at(home)).pipe(Layer.fresh)",
  "export const inBrackets = (home: string) => Layer[\"provide\"](a, at(home))",
  "export const besideANewPart = (home: string) => Layer.fresh(a).pipe(Layer.provide(at(home)))",
  "export const aroundANewPart = (home: string) => Layer.merge(Layer.fresh(Layer.provide(a, at(home))), b)",
  "export class Helper {",
  "  layers(home: string) {",
  "    return Layer.mergeAll(a, at(home))",
  "  }",
  "}",
  "export const inACallback = work.pipe(Effect.map((value) => Layer.merge(a, at(String(value)))))",
  "export const forEachName = (names: ReadonlyArray<string>) => names.map((name) => Layer.provide(a, at(name)))",
  "export const member = { layers: (home: string) => Layer.merge(a, at(home)) }",
  "export const method = { layers(home: string) { return Layer.mergeAll(a, at(home)) } }",
  "export const inABlock = work.pipe(Effect.map((value) => {",
  "  return (Layer.provideMerge(a, at(String(value))))",
  "}))",
  "export const newOutside = (home: string) => Layer.fresh(Layer.unwrap(Effect.map(work, (value) => Layer.merge(b, at(home + String(value))))))"
]

live("in tests, a layer that a named function with a parameter puts together and does not give to Layer.fresh is reported in every position, also inside a generator without parameters, and so is a layer that is the result of any other function with a parameter", () =>
  Effect.gen(function*() {
    const file = "tests/support/helper.ts"
    const violations = yield* found({ [file]: LAYERS_OF_A_HELPER, "tests/engine.test.ts": LAYERS_OF_A_HELPER.slice(0, 6) }, ["."])
    expect(violations).toEqual([
      at({ rule: "fresh-layer-in-helper", file: "tests/engine.test.ts", line: 6, text: "Layer.provide(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 6, text: "Layer.provide(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 7, text: "Layer.provideMerge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 8, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 9, text: "Layer.mergeAll(a, b, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 10, text: "Layer.provide(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 12, text: "Layer.provide(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 16, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 18, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 19, text: "Layer.provide(at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 20, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 21, text: "Layer[\"provide\"](a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 22, text: "Layer.provide(at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 23, text: "Layer.merge(Layer.fresh(Layer.provide(a, at(home))), b)" }),
      at({ rule: "fresh-layer-in-helper", file, line: 26, text: "Layer.mergeAll(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 29, text: "Layer.merge(a, at(String(value)))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 30, text: "Layer.provide(a, at(name))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 31, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 32, text: "Layer.mergeAll(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 34, text: "Layer.provideMerge(a, at(String(value)))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 36, text: "Layer.merge(b, at(home + String(value)))" })
    ])
  }))

live("a layer that a helper gives to Layer.fresh is not reported, with every layer inside it at any depth, and neither is a layer of a function without a parameter, a layer that is not the result of the function that is an argument of a call, or a layer of a file outside tests", () =>
  Effect.gen(function*() {
    const allowed = [
      "import { Effect, Layer } from \"effect\"",
      "declare const a: Layer.Layer<never>",
      "declare const b: Layer.Layer<never>",
      "declare const at: (home: string) => Layer.Layer<never>",
      "declare const work: Effect.Effect<void>",
      "declare const Other: { readonly merge: (...layers: ReadonlyArray<Layer.Layer<never>>) => Layer.Layer<never> }",
      "declare const tester: (provide: (self: Effect.Effect<void>) => Effect.Effect<void>) => void",
      "export const shared = Layer.provide(a, b)",
      "export const withoutAParameter = () => Layer.merge(a, b)",
      "export const madeNew = (home: string) => Layer.fresh(Layer.provide(a, at(home)))",
      "export const inParentheses = (home: string) => Layer.fresh((Layer.provideMerge(a, at(home))))",
      "export const deep = (home: string) => Layer.fresh(Layer.provideMerge(Layer.merge(a, b), Layer.mergeAll(b, (Layer.provide(a, at(home))))))",
      "export const behindAChoice = (home: string) => Layer.fresh(home === \"\" ? a : Layer.merge(a, at(home)))",
      "export const inAList = (home: string) => Layer.fresh(Layer.provide(a, [Layer.merge(b, at(home))]))",
      "export const inAnEffect = (home: string) => Layer.fresh(Layer.unwrap(Effect.gen(function*() { return Layer.merge(a, at(home)) })))",
      "export const givenToAnEffect = (home: string) => Effect.provide(work, Layer.fresh(Layer.merge(a, at(home))))",
      "export const builtInSteps = Effect.fn(\"builtInSteps\")(function*(home: string) {",
      "  const services = Layer.fresh(Layer.provide(a, at(home)))",
      "  return yield* Layer.build(services)",
      "})",
      "export const one = (home: string) => at(home)",
      "export const oneGivenToAnEffect = (home: string) => Effect.provide(work, at(home))",
      "export const made = (home: string) => Layer.effectDiscard(Effect.log(home))",
      "export const ofAnotherModule = (home: string) => Other.merge(a, at(home))",
      "export const word = (home: string) => `Layer.merge(a, ${home})`",
      "export const testFunction = (services: Layer.Layer<never>) => tester((self) => Effect.provide(self, Layer.provideMerge(services, a)))",
      "export const newInACallback = work.pipe(Effect.map((value) => Layer.fresh(Layer.merge(a, at(String(value))))))",
      "export const afterAStep = work.pipe(Effect.map((value) => {",
      "  const one = Layer.merge(a, at(String(value)))",
      "  return one",
      "}))",
      "export const giverWithoutAParameter = work.pipe(Effect.map((value) => () => Layer.merge(a, at(String(value)))))"
    ]
    const elsewhere = ["src/engine.ts", "scripts/tool.ts", "plugins/tool.ts"]
    const violations = yield* found({ "tests/support/helper.ts": allowed, "tests/engine.test.ts": allowed, ...Object.fromEntries(elsewhere.map((file) => [file, LAYERS_OF_A_HELPER])) }, ["."])
    expect(violations).toEqual([])
  }))

const START_OF_A_FILE_WITH_CHOSEN_LAYERS = [
  "import { Effect, Layer } from \"effect\"",
  "declare const a: Layer.Layer<never>",
  "declare const b: Layer.Layer<never>",
  "declare const at: (home: string) => Layer.Layer<never>",
  "declare const stored: (home: string) => Layer.Layer<never> | undefined",
  "declare const work: Effect.Effect<string>"
]

const LAYERS_BEHIND_A_CHOICE = [
  ...START_OF_A_FILE_WITH_CHOSEN_LAYERS,
  "export const chosenInTheBody = Effect.map(work, (home) => home ? Layer.merge(a, at(home)) : b)",
  "export const chosenInAReturn = Effect.map(work, (home) => {",
  "  return home === \"\" ? b : Layer.provide(a, at(home))",
  "})",
  "export const chosenTwice = Effect.map(work, (home) => home === \"\" ? b : home === \"a\" ? a : Layer.mergeAll(a, b, at(home)))",
  "export const chosenInParentheses = Effect.map(work, (home) => (home ? (Layer.provideMerge(a, at(home))) : b))",
  "export const onBothSides = Effect.map(work, (home) => home ? Layer.merge(a, at(home)) : Layer.provide(b, at(home)))",
  "export const besideANewSide = Effect.map(work, (home) => home ? Layer.fresh(Layer.merge(a, at(home))) : Layer.provide(b, at(home)))",
  "export const withAType = Effect.map(work, (home) => (home ? Layer.merge(a, at(home)) : b) as Layer.Layer<never>)",
  "export const checked = Effect.map(work, (home) => (home ? Layer.merge(a, at(home)) : b) satisfies Layer.Layer<never>)",
  "export const present = Effect.map(work, (home) => (home ? Layer.merge(a, at(home)) : undefined)!)",
  "export const afterOr = Effect.map(work, (home) => stored(home) || Layer.merge(a, at(home)))",
  "export const beforeOr = Effect.map(work, (home) => Layer.merge(a, at(home)) || b)",
  "export const afterNoValue = Effect.map(work, (home) => stored(home) ?? Layer.merge(a, at(home)))",
  "export const beforeNoValue = Effect.map(work, (home) => Layer.merge(a, at(home)) ?? b)",
  "export const afterAnd = Effect.map(work, (home) => home && Layer.merge(a, at(home)))"
]

live("a layer that a function with a parameter gives as its result behind a choice is reported on each side of the choice, also behind a second choice, in parentheses, behind a type and on a side of ||, ?? and &&, and a side that is given to Layer.fresh, the condition of a choice and the left side of && are not reported", () =>
  Effect.gen(function*() {
    const file = "tests/support/chosen.ts"
    const allowed = [
      ...START_OF_A_FILE_WITH_CHOSEN_LAYERS,
      "export const newOnBothSides = Effect.map(work, (home) => home ? Layer.fresh(Layer.merge(a, at(home))) : Layer.fresh(Layer.provide(b, at(home))))",
      "export const newInAReturn = Effect.map(work, (home) => {",
      "  return home === \"\" ? b : Layer.fresh(Layer.provide(a, at(home)))",
      "})",
      "export const newTwice = Effect.map(work, (home) => home === \"\" ? b : home === \"a\" ? a : Layer.fresh(Layer.mergeAll(a, b, at(home))))",
      "export const newAroundTheChoice = Effect.map(work, (home) => Layer.fresh(home ? Layer.merge(a, at(home)) : b))",
      "export const newAfterOr = Effect.map(work, (home) => stored(home) ?? Layer.fresh(Layer.merge(a, at(home))))",
      "export const asTheCondition = Effect.map(work, (home) => Layer.merge(a, at(home)) ? home : \"\")",
      "export const beforeAnd = Effect.map(work, (home) => Layer.merge(a, at(home)) && home)"
    ]
    const violations = yield* found({ [file]: LAYERS_BEHIND_A_CHOICE, "tests/support/chosen-new.ts": allowed }, ["."])
    expect(violations).toEqual([
      at({ rule: "fresh-layer-in-helper", file, line: 7, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 9, text: "Layer.provide(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 11, text: "Layer.mergeAll(a, b, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 12, text: "Layer.provideMerge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 13, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 13, text: "Layer.provide(b, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 14, text: "Layer.provide(b, at(home))" }),
      at({ rule: "no-type-assertion", file, line: 15, text: "(home ? Layer.merge(a, at(home)) : b) as Layer.Layer<never>" }),
      at({ rule: "fresh-layer-in-helper", file, line: 15, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 16, text: "Layer.merge(a, at(home))" }),
      at({ rule: "no-non-null", file, line: 17, text: "(home ? Layer.merge(a, at(home)) : undefined)!" }),
      at({ rule: "fresh-layer-in-helper", file, line: 17, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 18, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 19, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 20, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 21, text: "Layer.merge(a, at(home))" }),
      at({ rule: "fresh-layer-in-helper", file, line: 22, text: "Layer.merge(a, at(home))" })
    ])
  }))

const RAW_GIT_CALLS = [
  "import { execFileSync, spawn as started } from \"node:child_process\"",
  "import * as child from \"node:child_process\"",
  "import older from \"child_process\"",
  "declare const subprocess: Record<\"run\" | \"spawn\" | \"detached\", (command: ReadonlyArray<string>) => void>",
  "declare const which: (program: string) => string | null",
  "declare const cwd: string",
  "subprocess.run([\"git\", \"init\"])",
  "Bun.spawn([\"git\", \"status\"], { cwd })",
  "Bun.spawnSync({ cmd: [`git`, \"status\"] })",
  "export const path = Bun.which(\"git\") ?? \"git\"",
  "export const found = which(\"git\")",
  "execFileSync(\"git\", [\"init\"])",
  "started(\"git\", [\"init\"])",
  "child.execSync(\"git init --quiet\")",
  "child.execSync(`git -C ${cwd} init`)",
  "older.spawnSync(\"git\", [\"init\"])",
  "subprocess.spawn([\"git\", \"fetch\"])",
  "subprocess[\"detached\"]([\"git\", \"gc\"])",
  "export const { run } = subprocess",
  "run([\"git\", \"init\"])",
  "Bun.spawn([\"git\", \"init\"] as const)",
  "Bun.spawn(([\"git\", \"init\"]))",
  "Bun.spawn([\"git\", \"init\"] satisfies ReadonlyArray<string>)",
  "Bun.spawnSync(({ cmd: [(\"git\" as const), \"init\"] as const }))",
  "export const inParentheses = which((\"git\"))",
  "declare const starters: Record<\"spawn\" | \"spawnSync\", (program: string, args: ReadonlyArray<string>) => void>",
  "starters.spawn(\"git\", [\"init\"])",
  "starters.spawnSync(`git`, [\"init\"])",
  "Bun.spawn({ cmd: \"git\" })",
  "child.execSync((\"git init --quiet\"))",
  "child.execSync(`git -C ${cwd} init` satisfies string)"
]

live("in tests, the program git is reported where a program is started: as the first element of an array or as the first argument of a call that starts a command, also in parentheses and under an assertion, as the argument of which and as the first word for a function of node:child_process", () =>
  Effect.gen(function*() {
    const file = "tests/source.test.ts"
    const violations = yield* found({ [file]: RAW_GIT_CALLS, "tests/support/cloud.ts": RAW_GIT_CALLS.slice(3, 7) }, ["."])
    expect(violations).toEqual([
      at({ rule: "no-raw-git-call", file, line: 7, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 8, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 9, text: "`git`" }),
      at({ rule: "no-raw-git-call", file, line: 10, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 11, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 12, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 13, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 14, text: "\"git init --quiet\"" }),
      at({ rule: "no-raw-git-call", file, line: 15, text: "`git -C ${cwd} init`" }),
      at({ rule: "no-raw-git-call", file, line: 16, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 17, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 18, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 20, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 21, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 22, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 23, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 24, text: "(\"git\" as const)" }),
      at({ rule: "no-raw-git-call", file, line: 25, text: "(\"git\")" }),
      at({ rule: "no-raw-git-call", file, line: 27, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 28, text: "`git`" }),
      at({ rule: "no-raw-git-call", file, line: 29, text: "\"git\"" }),
      at({ rule: "no-raw-git-call", file, line: 30, text: "(\"git init --quiet\")" }),
      at({ rule: "no-raw-git-call", file, line: 31, text: "`git -C ${cwd} init` satisfies string" }),
      at({ rule: "no-raw-git-call", file: "tests/support/cloud.ts", line: 4, text: "\"git\"" })
    ])
  }))

live("the program git is not reported in the module of the fixture helper or outside tests, and in tests a fake that has the name, another program, a later element, a text that is no program and a text for a function of another module are not reported", () =>
  Effect.gen(function*() {
    const allowed = [
      "import { execFileSync } from \"node:child_process\"",
      "import { execSync, lineOf } from \"./support/lines\"",
      "import * as lines from \"./support/lines\"",
      "declare const run: (command: ReadonlyArray<string>) => void",
      "declare const fakeTool: (tool: { readonly name: string }) => void",
      "declare const pattern: RegExp",
      "declare const recorded: ReadonlyArray<string>",
      "fakeTool({ name: \"git\" })",
      "for (const name of [\"git\", \"gh\"]) fakeTool({ name })",
      "export const asRecorded = recorded.join(\" \") === [\"git\", \"init\"].join(\" \")",
      "export const isRecorded = Bun.deepEquals(recorded, [\"git\", \"init\"])",
      "export const command = [\"git\", \"init\"]",
      "run(command)",
      "declare const started: (command: ReadonlyArray<string>) => void",
      "started([\"git\", \"init\"])",
      "Bun.spawnSync({ cwd: \"git\", cmd: [\"gh\", \"git\"] })",
      "run([\"github\", \"init\"])",
      "run([\"env\", \"git\", \"init\"])",
      "run([\"sh\", \"-c\", \"git init\"])",
      "run([\"/usr/bin/git\", \"init\"])",
      "execFileSync(\"gitk\", [])",
      "execFileSync(\"mkfifo\", [\"git\"])",
      "execFileSync(`git${1}`, [])",
      "export const where = Bun.which(\"gh\")",
      "export const sentence = \"git commit failed (128)\"",
      "export const names = { git: \"git\" }",
      "export const match = pattern.exec(\"git status\")",
      "export const isGit = (program: string): boolean => program === \"git\"",
      "export const line = lineOf(\"git status\")",
      "export const inANamespace = lines.lineOf(\"git status\")",
      "execSync(\"git init\")",
      "run([\"gh\" as const, \"git\"] as const)",
      "declare const cli: Record<\"run\" | \"spawn\", (...words: ReadonlyArray<string>) => void>",
      "cli.run(\"git status\")",
      "cli.spawn(\"gh\", \"git\")"
    ]
    const elsewhere = ["tests/support/git.ts", "src/git.ts", "scripts/tool.ts"]
    const violations = yield* found({ "tests/source.test.ts": allowed, "tests/support/fake.ts": allowed, ...Object.fromEntries(elsewhere.map((file) => [file, RAW_GIT_CALLS])) }, ["."])
    expect(violations).toEqual([])
  }))

live("a directory is checked in every TypeScript and JavaScript file, whatever the extension", () =>
  Effect.gen(function*() {
    const comment = ["// a comment", "export const answer = 42"]
    const extensions = ["cjs", "cts", "js", "jsx", "mjs", "mts", "ts", "tsx"]
    const sources = Object.fromEntries(extensions.map((extension) => [`src/deep/file.${extension}`, comment]))
    const violations = yield* found({ ...sources, "src/deep/page.md": comment, "src/deep/data.json": ["{}"] }, ["src"])
    expect(violations).toEqual(extensions.map((extension) => at({ rule: "no-comment", file: `src/deep/file.${extension}`, line: 1, text: "// a comment" })))
    const component = yield* found({
      "src/view.tsx": [
        "export const view = <b>// text {/* a comment */} // text <i /> // text <i>x</i> // text <>y</> // text</b> // a comment",
        "export const part = <>// text <i title={view} // a comment",
        "/>// text</>",
        "console.log(view as unknown)"
      ]
    }, ["src/view.tsx"])
    expect(component).toEqual([
      at({ rule: "no-comment", file: "src/view.tsx", line: 1, text: "/* a comment */" }),
      at({ rule: "no-comment", file: "src/view.tsx", line: 1, text: "// a comment" }),
      at({ rule: "no-comment", file: "src/view.tsx", line: 2, text: "// a comment" }),
      at({ rule: "no-console", file: "src/view.tsx", line: 4, text: "console.log" }),
      at({ rule: "no-type-assertion", file: "src/view.tsx", line: 4, text: "view as unknown" })
    ])
  }))

live("a directory is checked also in a file whose name starts with a dot and in a directory whose name starts with a dot", () =>
  Effect.gen(function*() {
    const dirty = ["declare const loose: any // why", "console.log(loose!.deep as unknown)"]
    const violations = yield* found({ "src/.unseen.ts": dirty, "src/.hidden/inner.ts": dirty, "src/seen.ts": ["export const answer = 42"] }, ["src"])
    expect(violations).toEqual(["src/.hidden/inner.ts", "src/.unseen.ts"].flatMap((file) => [
      at({ rule: "no-comment", file, line: 1, text: "// why" }),
      at({ rule: "no-any", file, line: 1, text: "any" }),
      at({ rule: "no-console", file, line: 2, text: "console.log" }),
      at({ rule: "no-type-assertion", file, line: 2, text: "loose!.deep as unknown" }),
      at({ rule: "no-non-null", file, line: 2, text: "loose!" })
    ]))
    const known = yield* lintIn(yield* gitWorkTreeWith({ "src/.unseen.ts": dirty, "src/seen.ts": ["void 42"] }), [])
    expect(known.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(known.summary).toBe("lint: 2 files, 5 violations no-comment=1 no-any=1 no-console=1 no-type-assertion=1 no-non-null=1")
  }))

live("a clean file passes, and the text report has one line for each violation and a summary", () =>
  Effect.gen(function*() {
    const clean = yield* lint({ "src/clean.ts": ["#!/usr/bin/env bun", "export const answer = [42] as const"] }, ["src"])
    expect(clean).toMatchObject({ ending: { _tag: "Exited", code: 0 }, stdout: "", stderr: "lint: 1 files, 0 violations\n" })
    const dirty = yield* lint({ "src/dirty.ts": ["export const loose: any = 1 // why", "console.log(loose!)"] }, ["src/dirty.ts"])
    expect(dirty.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(dirty.stderr.split("\n")).toEqual([
      "src/dirty.ts:1:21 no-any any",
      "src/dirty.ts:1:29 no-comment // why",
      "src/dirty.ts:2:1 no-console console.log",
      "src/dirty.ts:2:13 no-non-null loose!",
      "lint: 1 files, 4 violations no-any=1 no-comment=1 no-console=1 no-non-null=1",
      ""
    ])
  }))

live("without paths the lint reads the files that git knows: the tracked ones and the new ones, not an ignored one and not a link", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* gitWorkTreeWith({
      ".gitignore": ["ignored/", "*.log"],
      "scripts/tracked.ts": ["export const tracked = 1 as unknown"],
      "tests/support/new.ts": ["export const added = 2 as unknown"],
      "ignored/out.ts": ["export const built = 3 as unknown"],
      "run.log": ["4 as unknown"],
      "target/real.ts": ["export const real = 5 as unknown"]
    })
    yield* fixtureGit(["add", ".gitignore", "scripts"], root)
    yield* fs.symlink(join(root, "target"), join(root, "node_modules"))
    yield* fs.symlink(join(root, "target/real.ts"), join(root, "link.ts"))
    const all = yield* lintIn(root, [])
    expect(all.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(all.stderr.split("\n")).toEqual([
      "scripts/tracked.ts:1:24 no-type-assertion 1 as unknown",
      "target/real.ts:1:21 no-type-assertion 5 as unknown",
      "tests/support/new.ts:1:22 no-type-assertion 2 as unknown",
      "lint: 4 files, 3 violations no-type-assertion=3",
      ""
    ])
    yield* fs.remove(join(root, "scripts/tracked.ts"))
    expect((yield* lintIn(root, [])).summary).toBe("lint: 3 files, 2 violations no-type-assertion=2")
    const named = yield* lintIn(root, ["ignored", "run.log"])
    expect(named.stderr.split("\n")).toEqual([
      "ignored/out.ts:1:22 no-type-assertion 3 as unknown",
      "run.log:1:1 no-unknown-file-type the lint knows no comment form for this file",
      "lint: 2 files, 2 violations no-type-assertion=1 no-unknown-file-type=1",
      ""
    ])
  }))

const COMMENTS_OUTSIDE_TYPESCRIPT: Files = {
  "tsconfig.json": ["{", "  // 1 a line comment", "  \"url\": \"https://example.invalid/#part\", /* 2 a block comment */", "  \"text\": \"// not a comment\"", "}"],
  ".github/workflows/ci.yml": [
    "# 1 a comment of its own",
    "name: Check # 2 after a value",
    "on:",
    "  push:",
    "    branches: [\"release#1\", 'next # not a comment']",
    "env:",
    "  URL: https://example.invalid/#part",
    "  TITLE: \"# not a comment\"",
    "  PLAIN: it's no quote # 3 after a plain text with an apostrophe",
    "jobs:",
    "  build:",
    "    steps:",
    "      - run: echo \"# not a comment\"",
    "      - run: |",
    "          # 4 in a script",
    "          echo \"# no\" '# no' $# ${#name} a#b # 5 after a command",
    "          sh -c '",
    "            # 6 in a script inside quotes",
    "            echo done",
    "          '",
    "        name: Build # 7 after the script",
    "      - description: >-",
    "          # a line of a text block is data",
    "        uses: example/action@v1",
    "      - run: |",
    "          wide=$((1<<b))",
    "          # 8 after a left shift"
  ],
  "Dockerfile": [
    "# syntax=docker/dockerfile:1",
    "# escape=\\",
    "# 1 the first comment ends the parser directives",
    "# check=skip=all",
    "FROM scratch",
    "ENV COLOR=#fff",
    "RUN echo \"# no\" \\",
    "    # 2 inside a continued instruction",
    "    && true",
    "COPY <<'EOF' /usr/local/bin/tool",
    "#!/bin/sh",
    "# 3 in the script of a here-document",
    "echo done",
    "EOF",
    "COPY <<EOF /etc/motd",
    "# a line of a here-document that is no script is data",
    "EOF",
    "CMD [\"tool\"]",
    "RUN echo ${COLOR#\\#} $# a#b # 4 after a command of RUN",
    "RUN --network=none <<EOF",
    "# 5 in a here-document that RUN runs as a script",
    "echo \"# no\"",
    "EOF",
    "RUN cat <<EOF > /etc/issue",
    "# a line of a here-document that a command of RUN reads is data",
    "EOF",
    "RUN wide=$((1<<b))",
    "# 6 after a left shift in RUN"
  ],
  "tests/fixtures/tool": [
    "#!/usr/bin/env bash",
    "# 1 a comment of its own",
    "echo \"# no\" '# no' # 2 after a command",
    "cat <<EOF",
    "# a line of a here-document is data",
    "EOF",
    "echo $# ${#name} a#b;# 3 after a separator",
    "wide=$((1<<b)); ((wider = wide<<b))",
    "# 4 after a left shift, which opens no here-document",
    "b"
  ],
  ".gitignore": ["# 1 a comment", "dist/", "\\#literal", "name#with-hash", " # a pattern that starts with a space"],
  ".dockerignore": ["# 1 a comment", ".git"],
  "CODEOWNERS": ["# 1 a comment", "* @example/team # 2 after an owner", "docs/\\#page @example/team"],
  "docs/assets/logo.svg": ["<svg><!-- 1 one line --><path d=\"M0 0\" />", "<!-- 2 more", "than one line --></svg>"]
}

live("a comment is reported in JSON, YAML, a Dockerfile, a shell script, the ignore files, CODEOWNERS and SVG, and text that only looks like one is not; a left shift in shell arithmetic opens no here-document", () =>
  Effect.gen(function*() {
    const violations = yield* found(COMMENTS_OUTSIDE_TYPESCRIPT, ["."])
    const comment = (file: string, line: number, text: string) => at({ rule: "no-comment", file, line, text })
    expect(violations).toEqual([
      comment(".dockerignore", 1, "# 1 a comment"),
      comment(".github/workflows/ci.yml", 1, "# 1 a comment of its own"),
      comment(".github/workflows/ci.yml", 2, "# 2 after a value"),
      comment(".github/workflows/ci.yml", 9, "# 3 after a plain text with an apostrophe"),
      comment(".github/workflows/ci.yml", 15, "# 4 in a script"),
      comment(".github/workflows/ci.yml", 16, "# 5 after a command"),
      comment(".github/workflows/ci.yml", 18, "# 6 in a script inside quotes"),
      comment(".github/workflows/ci.yml", 21, "# 7 after the script"),
      comment(".github/workflows/ci.yml", 27, "# 8 after a left shift"),
      comment(".gitignore", 1, "# 1 a comment"),
      comment("CODEOWNERS", 1, "# 1 a comment"),
      comment("CODEOWNERS", 2, "# 2 after an owner"),
      comment("Dockerfile", 3, "# 1 the first comment ends the parser directives"),
      comment("Dockerfile", 4, "# check=skip=all"),
      comment("Dockerfile", 8, "# 2 inside a continued instruction"),
      comment("Dockerfile", 12, "# 3 in the script of a here-document"),
      comment("Dockerfile", 19, "# 4 after a command of RUN"),
      comment("Dockerfile", 21, "# 5 in a here-document that RUN runs as a script"),
      comment("Dockerfile", 28, "# 6 after a left shift in RUN"),
      comment("docs/assets/logo.svg", 1, "<!-- 1 one line -->"),
      comment("docs/assets/logo.svg", 2, "<!-- 2 more"),
      comment("tests/fixtures/tool", 2, "# 1 a comment of its own"),
      comment("tests/fixtures/tool", 3, "# 2 after a command"),
      comment("tests/fixtures/tool", 7, "# 3 after a separator"),
      comment("tests/fixtures/tool", 9, "# 4 after a left shift, which opens no here-document"),
      comment("tsconfig.json", 2, "// 1 a line comment"),
      comment("tsconfig.json", 3, "/* 2 a block comment */")
    ])
  }))

const WORKFLOW = ".github/workflows/ci.yml"

const SHELL_SCRIPT = "tests/fixtures/tool"

const SHELL_PLACES = [
  { file: WORKFLOW, linesBefore: 4 },
  { file: "Dockerfile", linesBefore: 1 },
  { file: SHELL_SCRIPT, linesBefore: 1 }
]

const inEveryShellPlace = (script: ReadonlyArray<string>): Files => ({
  [WORKFLOW]: ["jobs:", "  build:", "    steps:", "      - run: |", ...script.map((line) => `          ${line}`)],
  "Dockerfile": ["FROM scratch", ...script.map((line) => line.startsWith("#") ? line : `RUN ${line}`)],
  [SHELL_SCRIPT]: ["#!/usr/bin/env bash", ...script]
})

const commentsInEveryShellPlace = (script: ReadonlyArray<string>) =>
  SHELL_PLACES.flatMap(({ file, linesBefore }) =>
    script.flatMap((text, index) => text.startsWith("#") ? [at({ rule: "no-comment", file, line: linesBefore + index + 1, text })] : [])
  )

const NO_HEREDOC_OPENS = [
  {
    form: "a here-string",
    script: ["cat <<<b", "# 1 after a here-string", "tr a b <<<'b' <<<b", "# 2 after two here-strings"]
  },
  {
    form: "a left shift between `$[` and its `]`",
    script: ["wide=$[1<<b]", "# 1 after a left shift", "echo $[list[1]<<b] $[1<<b]", "# 2 after a left shift behind an index in brackets"]
  },
  {
    form: "a `<<` between `${` and its `}`",
    script: [
      "echo ${text:1<<b}",
      "# 1 after a left shift in an offset",
      "echo ${list[1<<b]} ${text:-<<b}",
      "# 2 after a left shift in an index and a default text",
      "echo ${text:-${more:-}<<b} ${text:-'}'<<b}",
      "# 3 after a `}` of an inner `${` and a `}` inside quotes"
    ]
  },
  {
    form: "a left shift in the index of a list, behind a name that starts a word,",
    script: [
      "flags[1<<b]=on",
      "# 1 after an assignment",
      "declare -a list; list[1<<b]+=on wide[list[1]<<b]=on",
      "# 2 after two assignments behind a command and an index inside an index"
    ]
  },
  {
    form: "a `<<` that is text, inside quotes or behind a backslash,",
    script: [
      "let \"wide = 1<<b\"",
      "# 1 after a left shift in double quotes",
      "let 'wide = 1<<b'",
      "# 2 after a left shift in single quotes",
      "echo \"it's\" \"1 <<b\"",
      "# 3 after a quoted text behind an apostrophe inside quotes",
      "echo \\<<b",
      "# 4 after a backslash"
    ]
  }
]

for (const { form, script } of NO_HEREDOC_OPENS) {
  live(`${form} opens no here-document: a comment after it is reported in a shell script, in a run block and in a RUN instruction`, () =>
    Effect.gen(function*() {
      expect(yield* found(inEveryShellPlace(script), ["."])).toEqual(commentsInEveryShellPlace(script))
    }))
}

live("a here-document on the line of a here-string, of arithmetic or of a quoted text is still data, and a comment after its end is reported", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "Dockerfile": [
        "FROM scratch",
        "RUN tr a b <<<word && cat <<EOF",
        "# data behind a here-string",
        "EOF",
        "# 1 after the end",
        "RUN wide=$[1<<b]; wider=$((wide<<b)); cat <<-EOF",
        "\t# data behind arithmetic",
        "\tEOF",
        "# 2 after the end with tabs before it",
        "RUN let \"wide = 1<<b\"; cat <<'EOF'",
        "# data behind a quoted text",
        "EOF",
        "# 3 after the end in quotes",
        "RUN wide=$[ 1 \\",
        "  << b ]; cat <<EOF",
        "# data behind arithmetic of two lines",
        "EOF",
        "# 4 after the end behind arithmetic of two lines",
        "RUN sed 's/$[/((/' <<EOF",
        "# data behind the start of arithmetic inside quotes",
        "EOF",
        "# 5 after the end behind the start of arithmetic inside quotes"
      ],
      [SHELL_SCRIPT]: [
        "#!/usr/bin/env bash",
        "tr a b <<<word; cat <<EOF",
        "# data behind a here-string",
        "EOF",
        "# 1 after the end",
        "wide=$[1<<b]; wider=$((wide<<b)); cat <<-EOF",
        "\t# data behind arithmetic",
        "\tEOF",
        "# 2 after the end with tabs before it",
        "let \"wide = 1<<b\"; cat <<'EOF'",
        "# data behind a quoted text",
        "EOF",
        "# 3 after the end in quotes",
        "sh -c '",
        "  echo done",
        "'; cat <<\"EOF\"",
        "# data behind a quoted text of more than one line",
        "EOF",
        "# 4 after the end behind a quoted text of more than one line",
        "let wide=1<<b",
        "# data, because the shell reads a here-document where let has no quotes",
        "b",
        "# 5 after the end word of let without quotes",
        "wide=$[ 1",
        "  << b ]; cat <<EOF",
        "# data behind arithmetic of two lines",
        "EOF",
        "# 6 after the end behind arithmetic of two lines",
        "sed 's/$[/((/' <<EOF",
        "# data behind the start of arithmetic inside quotes",
        "EOF",
        "# 7 after the end behind the start of arithmetic inside quotes"
      ]
    }, ["."])
    const comment = (file: string, line: number, text: string) => at({ rule: "no-comment", file, line, text })
    expect(violations).toEqual([
      comment("Dockerfile", 5, "# 1 after the end"),
      comment("Dockerfile", 9, "# 2 after the end with tabs before it"),
      comment("Dockerfile", 13, "# 3 after the end in quotes"),
      comment("Dockerfile", 18, "# 4 after the end behind arithmetic of two lines"),
      comment("Dockerfile", 22, "# 5 after the end behind the start of arithmetic inside quotes"),
      comment(SHELL_SCRIPT, 5, "# 1 after the end"),
      comment(SHELL_SCRIPT, 9, "# 2 after the end with tabs before it"),
      comment(SHELL_SCRIPT, 13, "# 3 after the end in quotes"),
      comment(SHELL_SCRIPT, 19, "# 4 after the end behind a quoted text of more than one line"),
      comment(SHELL_SCRIPT, 23, "# 5 after the end word of let without quotes"),
      comment(SHELL_SCRIPT, 28, "# 6 after the end behind arithmetic of two lines"),
      comment(SHELL_SCRIPT, 32, "# 7 after the end behind the start of arithmetic inside quotes")
    ])
  }))

const END_WORD_OF_MORE_THAN_A_NAME = [
  "cat <<END-TEXT",
  "# 1 in a body whose end word has a hyphen",
  "END-TEXT",
  "# 2 after an end word with a hyphen",
  "cat <<EOF'more'",
  "# 3 in a body whose end word goes on in quotes",
  "EOFmore",
  "# 4 after an end word that goes on in quotes"
]

live("a here-document whose end word is more than a name is read as code: a comment line in its body and a comment after its end are reported in a shell script, in a run block and in a Dockerfile", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      [WORKFLOW]: ["jobs:", "  build:", "    steps:", "      - run: |", ...END_WORD_OF_MORE_THAN_A_NAME.map((line) => `          ${line}`)],
      "Dockerfile": [
        "FROM scratch",
        "COPY <<END-TEXT /etc/motd",
        "# 1 in a body whose end word has a hyphen",
        "END-TEXT",
        "# 2 after an end word with a hyphen",
        "RUN cat <<EOF'more'",
        "# 3 in a body whose end word goes on in quotes",
        "EOFmore",
        "# 4 after an end word that goes on in quotes"
      ],
      [SHELL_SCRIPT]: ["#!/usr/bin/env bash", ...END_WORD_OF_MORE_THAN_A_NAME]
    }, ["."])
    const comments = END_WORD_OF_MORE_THAN_A_NAME.flatMap((text, index) => text.startsWith("#") ? [{ text, index }] : [])
    expect(violations).toEqual(SHELL_PLACES.flatMap(({ file, linesBefore }) => comments.map(({ text, index }) => at({ rule: "no-comment", file, line: linesBefore + index + 1, text }))))
  }))

live("a here-document in a run block ends at its end word behind the indentation of the block, and a comment after its end is reported", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      [WORKFLOW]: [
        "jobs:",
        "  build:",
        "    steps:",
        "      - run: |",
        "          #! 1 a first line that would be a shebang in a script file",
        "          cat <<EOF",
        "          # data",
        "          EOF",
        "          # 2 after the end",
        "",
        "          tr a b <<<word; wide=$[1<<b]; cat <<-'EOF'",
        "          \t# data behind a here-string and arithmetic",
        "          \tEOF",
        "          # 3 after the end with tabs before it",
        "          if true; then",
        "            cat <<EOF",
        "            # data up to the end of the block, because spaces of the script stand before the end word",
        "            EOF",
        "            # data too",
        "          fi",
        "      - name: Indented",
        "        run: |2",
        "            cat <<EOF",
        "            # data up to the end of the block, because the given indentation leaves two spaces before the end word",
        "            EOF",
        "            # data too",
        "      - run: |2",
        "            echo two spaces more",
        "          cat <<EOF",
        "          # data",
        "          EOF",
        "          # 4 after the end in a block with a given indentation"
      ]
    }, ["."])
    const comment = (line: number, text: string) => at({ rule: "no-comment", file: WORKFLOW, line, text })
    expect(violations).toEqual([
      comment(5, "#! 1 a first line that would be a shebang in a script file"),
      comment(9, "# 2 after the end"),
      comment(14, "# 3 after the end with tabs before it"),
      comment(32, "# 4 after the end in a block with a given indentation")
    ])
  }))

live("a here-document behind the end of a `${` or of an index is still data, also when the `${` or the index started on an earlier line, and a comment after its end is reported", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "Dockerfile": [
        "FROM scratch",
        "RUN echo ${text:1<<b} && flags[1<<b]=on && cat <<EOF",
        "# data behind a `${` and an index",
        "EOF",
        "# 1 after the end",
        "RUN echo ${text:-one \\",
        "  <<b}; flags[1 \\",
        "  <<b]=on; cat <<-'EOF'",
        "\t# data behind a `${` and an index of two lines",
        "\tEOF",
        "# 2 after the end behind two lines"
      ],
      [SHELL_SCRIPT]: [
        "#!/usr/bin/env bash",
        "echo ${text:1<<b}; flags[1<<b]=on; cat <<EOF",
        "# data behind a `${` and an index",
        "EOF",
        "# 1 after the end",
        "echo ${text:-one",
        "  <<b}; flags[1",
        "  <<b]=on; cat <<-'EOF'",
        "\t# data behind a `${` and an index of two lines",
        "\tEOF",
        "# 2 after the end behind two lines",
        "[ -n \"$text\" ] && ls file[12] *[ab] <<EOF",
        "# data behind brackets that are no index",
        "EOF",
        "# 3 after the end behind brackets that are no index"
      ]
    }, ["."])
    const comment = (file: string, line: number, text: string) => at({ rule: "no-comment", file, line, text })
    expect(violations).toEqual([
      comment("Dockerfile", 5, "# 1 after the end"),
      comment("Dockerfile", 11, "# 2 after the end behind two lines"),
      comment(SHELL_SCRIPT, 5, "# 1 after the end"),
      comment(SHELL_SCRIPT, 11, "# 2 after the end behind two lines"),
      comment(SHELL_SCRIPT, 15, "# 3 after the end behind brackets that are no index")
    ])
  }))

live("arithmetic that is open at the end of a line is open on the next line: a left shift there opens no here-document, and a comment after it is reported in a shell script, in a run block and in a RUN instruction", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      [WORKFLOW]: [
        "jobs:",
        "  build:",
        "    steps:",
        "      - run: |",
        "          wide=$[ 1 \\",
        "            << b ]",
        "          # 1 after `$[` behind a backslash",
        "          (( wider = wide",
        "            << b ))",
        "          # 2 after `((`"
      ],
      "Dockerfile": [
        "FROM scratch",
        "RUN wide=$[ 1 \\",
        "  << b ]",
        "# 1 after `$[`",
        "RUN (( wider = wide \\",
        "  << b ))",
        "# 2 after `((`"
      ],
      [SHELL_SCRIPT]: [
        "#!/usr/bin/env bash",
        "wide=$[ 1",
        "  << b ]",
        "# 1 after `$[`",
        "(( wider = wide",
        "  << b ))",
        "# 2 after `((`",
        "widest=$(( (wide + 1)",
        "  + \"$wider\"",
        "  << b ))",
        "# 3 after `$((` of three lines with parentheses and quotes inside"
      ]
    }, ["."])
    const comment = (file: string, line: number, text: string) => at({ rule: "no-comment", file, line, text })
    expect(violations).toEqual([
      comment(WORKFLOW, 7, "# 1 after `$[` behind a backslash"),
      comment(WORKFLOW, 10, "# 2 after `((`"),
      comment("Dockerfile", 4, "# 1 after `$[`"),
      comment("Dockerfile", 7, "# 2 after `((`"),
      comment(SHELL_SCRIPT, 4, "# 1 after `$[`"),
      comment(SHELL_SCRIPT, 7, "# 2 after `((`"),
      comment(SHELL_SCRIPT, 11, "# 3 after `$((` of three lines with parentheses and quotes inside")
    ])
  }))

live("the HTML comment forms are reported in a JavaScript file, and the same characters in the middle of a line are not", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "plugins/old.cjs": [
        "<!-- 1 the opening form",
        "let count = 2",
        "--> 2 the closing form at the start of a line",
        "  --> 3 the closing form after spaces",
        "exports.text = \"<!-- not a comment -->\"",
        "exports.more = count < 1 || count --> 0"
      ]
    }, ["plugins"])
    expect(violations).toEqual([
      at({ rule: "no-comment", file: "plugins/old.cjs", line: 1, text: "<!-- 1 the opening form" }),
      at({ rule: "no-comment", file: "plugins/old.cjs", line: 3, text: "--> 2 the closing form at the start of a line" }),
      at({ rule: "no-comment", file: "plugins/old.cjs", line: 4, text: "--> 3 the closing form after spaces" })
    ])
  }))

live("a file of a type for which the lint knows no comment form is reported, also one whose name every object has as a member, and no other rule reads it; Markdown, the profiles and the lock file are not read for comments", () =>
  Effect.gen(function*() {
    const violations = yield* found({
      "web/page.css": ["/* a comment */"],
      "scripts/tool.py": ["# a comment"],
      "scripts/run": ["#!/usr/bin/env python3", "# a comment"],
      "scripts/notes": ["no shebang, and a zero-width space\u200B"],
      "scripts/constructor": ["no shebang"],
      "scripts/toString": ["no shebang"],
      "scripts/__proto__": ["no shebang"],
      "docs/page.md": ["<!-- a comment in Markdown -->"],
      "LICENSE.md": ["text"],
      "profiles/v2/example/tool.py": ["# a comment in a profile"],
      "profiles/v2/example/prompt.mdx": ["{/* a comment in a profile */}"],
      "bun.lock": ["{ // a comment in the lock file", "}"],
      "src/clean.ts": ["export const answer = 42"]
    }, ["."])
    expect(violations).toEqual(["scripts/__proto__", "scripts/constructor", "scripts/notes", "scripts/run", "scripts/toString", "scripts/tool.py", "web/page.css"].map((file) => at({ rule: "no-unknown-file-type", file, line: 1, text: "the lint knows no comment form for this file" })))
  }))

const INVISIBLE: Files = {
  ".github/workflows/ci.yml": ["name: a\u200Fb"],
  ".gitignore": ["dist\uFEFF"],
  "CODEOWNERS": ["* @team\u2066"],
  "Dockerfile": ["FROM scratch\u2069"],
  "README.md": ["\uFEFF# Title", "text \uFEFF"],
  "bun.lock": ["{ \"a\": \"\u200D\" }"],
  "docs/image.svg": ["<svg>\u200E</svg>"],
  "docs/page.md": ["A\u00A0page", "", "second\u200B\u200C line"],
  "package.json": ["{ \"name\": \"a\u2060b\" }"],
  "src/text.ts": ["export const mark = \"a\u200Bb\"", "export const reversed = \"\u202Eabc\"", "export const spaced =\u00A01"],
  "tests/fixtures/tool": ["#!/bin/sh", "echo a\u202Ab"]
}

live("an invisible character and a character that changes the direction of the text are reported by their code points in every kind of text file, also in Markdown and in the lock file", () =>
  Effect.gen(function*() {
    const violations = yield* found(INVISIBLE, ["."])
    const rule = "no-invisible-character"
    expect(violations).toEqual([
      at({ rule, file: ".github/workflows/ci.yml", line: 1, text: "U+200F" }),
      at({ rule, file: ".gitignore", line: 1, text: "U+FEFF" }),
      at({ rule, file: "CODEOWNERS", line: 1, text: "U+2066" }),
      at({ rule, file: "Dockerfile", line: 1, text: "U+2069" }),
      at({ rule, file: "README.md", line: 2, text: "U+FEFF" }),
      at({ rule, file: "bun.lock", line: 1, text: "U+200D" }),
      at({ rule, file: "docs/image.svg", line: 1, text: "U+200E" }),
      at({ rule, file: "docs/page.md", line: 1, text: "U+00A0" }),
      at({ rule, file: "docs/page.md", line: 3, text: "U+200B" }),
      at({ rule, file: "docs/page.md", line: 3, text: "U+200C" }),
      at({ rule, file: "package.json", line: 1, text: "U+2060" }),
      at({ rule, file: "src/text.ts", line: 1, text: "U+200B" }),
      at({ rule, file: "src/text.ts", line: 2, text: "U+202E" }),
      at({ rule, file: "src/text.ts", line: 3, text: "U+00A0" }),
      at({ rule, file: "tests/fixtures/tool", line: 2, text: "U+202A" })
    ])
    const page = yield* lint({ "docs/page.md": INVISIBLE["docs/page.md"] ?? [] }, ["docs"])
    expect(page.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(page.stderr.split("\n")).toEqual([
      "docs/page.md:1:2 no-invisible-character U+00A0",
      "docs/page.md:3:7 no-invisible-character U+200B",
      "docs/page.md:3:8 no-invisible-character U+200C",
      "lint: 1 files, 3 violations no-invisible-character=3",
      ""
    ])
  }))

live("an escape of an invisible character, a byte order mark at the start of a file, a character next to one of the ranges and a file of the profiles are not reported", () =>
  Effect.gen(function*() {
    const checked = yield* lint({
      "src/text.ts": ["export const escapes = \"\\uFEFF\\u200B\\u202E\\u2060\\u00A0\"", "export const neighbours = \"\u009F\u00A1\u200A\u2010\u2029\u202F\u205F\u206A\uFEFC\uFF01\"", "export const tab = \"\t\""],
      "README.md": ["\uFEFF# Title", "text"],
      "package.json": ["\uFEFF{}"],
      "profiles/v2/example/prompt.mdx": ["a\u200Bb"]
    }, ["."])
    expect(checked.stderr).toBe("lint: 3 files, 0 violations\n")
    expect(checked.ending).toEqual({ _tag: "Exited", code: 0 })
  }))

live("a run that could not check what it was asked to check fails", () =>
  Effect.gen(function*() {
    const clean = { "src/clean.ts": ["export const answer = 42"] }
    const absent = yield* lint(clean, ["src", "src/typo.ts"])
    expect(absent.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(absent.stderr).toBe("lint: 1 files, 0 violations\nlint: src/typo.ts does not exist\n")
    const empty = yield* lint({ ...clean, "profiles/v2/example/prompt.mdx": ["text"] }, ["profiles"])
    expect(empty.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(empty.summary).toBe("lint: no file was checked")
    const outsideGit = yield* lint(clean, [])
    expect(outsideGit.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(outsideGit.stderr).toBe("lint: 0 files, 0 violations\nlint: git lists no files here: name the paths to check\nlint: no file was checked\n")
  }))

live("a test file is checked for every rule, like a file of the source", () =>
  Effect.gen(function*() {
    const files = {
      "src/clean.ts": ["export const answer = 42"],
      "tests/old.test.ts": ["declare const list: Array<any>", "export const first = list[0]!.length as unknown"]
    }
    const checked = yield* lint(files, ["src", "tests"])
    expect(checked.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(checked.stderr.split("\n")).toEqual([
      "tests/old.test.ts:1:27 no-any any",
      "tests/old.test.ts:2:22 no-type-assertion list[0]!.length as unknown",
      "tests/old.test.ts:2:22 no-non-null list[0]!",
      "lint: 2 files, 3 violations no-any=1 no-type-assertion=1 no-non-null=1",
      ""
    ])
  }))
