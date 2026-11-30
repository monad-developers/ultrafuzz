import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const LINT = resolve(import.meta.dir, "../scripts/lint.ts")

const lint = Effect.fn("lint")(function*(files: Readonly<Record<string, ReadonlyArray<string>>>, args: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const root = yield* fs.makeTempDirectoryScoped()
  for (const [path, lines] of Object.entries(files)) {
    yield* fs.makeDirectory(dirname(join(root, path)), { recursive: true })
    yield* fs.writeFileString(join(root, path), lines.join("\n"))
  }
  const result = yield* subprocess.run([process.execPath, LINT, ...args], { cwd: root })
  return { ...result, summary: result.stderr.trim().split("\n").at(-1) }
})

const found = Effect.fn("found")(function*(files: Readonly<Record<string, ReadonlyArray<string>>>, args: ReadonlyArray<string>) {
  const result = yield* lint(files, [...args, "--json"])
  const violations: unknown = JSON.parse(result.stdout)
  return violations
})

const at = (rule: string, file: string, line: number, text: string) => expect.objectContaining({ rule, file, line, text })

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
      at("no-comment", "src/only.ts", 1, "// 15 only a comment"),
      at("no-comment", "src/tricky.ts", 2, "/// <reference types=\"bun\" />"),
      at("no-comment", "src/tricky.ts", 3, "// 1 leading file comment"),
      at("no-comment", "src/tricky.ts", 5, "/* 2 inside template expression */"),
      at("no-comment", "src/tricky.ts", 8, "/** 3 jsdoc"),
      at("no-comment", "src/tricky.ts", 11, "/* 4 inline */"),
      at("no-comment", "src/tricky.ts", 11, "// 5 trailing"),
      at("no-comment", "src/tricky.ts", 13, "// 6 only thing in a block"),
      at("no-comment", "src/tricky.ts", 15, "/* 7 in empty array */"),
      at("no-comment", "src/tricky.ts", 16, "/* 8 before argument */"),
      at("no-comment", "src/tricky.ts", 18, "// 9 inside interface"),
      at("no-comment", "src/tricky.ts", 19, "/* 10 after member */"),
      at("no-comment", "src/tricky.ts", 21, "/* 11 between operands */"),
      at("no-comment", "src/tricky.ts", 22, "/* 12 */"),
      at("no-comment", "src/tricky.ts", 22, "// 13"),
      at("no-comment", "src/tricky.ts", 26, "// 14 comment at end of file")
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
      at("no-comment", "src/off.ts", 1, "/* eslint-disable */"),
      at("no-comment", "src/off.ts", 2, "/* oxlint-disable */"),
      at("no-comment", "src/off.ts", 3, "// biome-ignore lint: reason"),
      at("no-comment", "src/off.ts", 4, "// @ts-nocheck"),
      at("no-comment", "src/off.ts", 5, "// @effect-diagnostics floatingEffect:off"),
      at("no-type-assertion", "src/off.ts", 6, "1 as unknown")
    ])
  }))

live("the one allowed comment is an explained @ts-expect-error in tests", () =>
  Effect.gen(function*() {
    const lines = [
      "// @ts-expect-error: the brand rejects a plain string",
      "export const explained: number = \"x\"",
      "// @ts-expect-error",
      "export const bare: number = \"y\""
    ]
    const violations = yield* found({ "tests/negative.ts": lines, "src/negative.ts": lines }, ["src", "tests"])
    expect(violations).toEqual([
      at("no-comment", "src/negative.ts", 1, "// @ts-expect-error: the brand rejects a plain string"),
      at("no-comment", "src/negative.ts", 3, "// @ts-expect-error"),
      at("no-comment", "tests/negative.ts", 3, "// @ts-expect-error")
    ])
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
      at("no-type-assertion", "src/casts.ts", 1, "1 as unknown as string"),
      at("no-type-assertion", "src/casts.ts", 1, "1 as unknown"),
      at("no-type-assertion", "src/casts.ts", 2, "<string><unknown>1"),
      at("no-type-assertion", "src/casts.ts", 2, "<unknown>1")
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
      at("no-non-null", "tests/bang.ts", 2, "list[0]!"),
      at("no-non-null", "tests/bang.ts", 3, "later!: number"),
      at("no-non-null", "tests/bang.ts", 4, "value!: string")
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
      at("no-any", "scripts/loose.ts", 1, "any"),
      at("no-any", "scripts/loose.ts", 2, "any"),
      at("no-any", "scripts/loose.ts", 3, "any")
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
      "export { warn }"
    ]
    const violations = yield* found({ "src/output.ts": lines, "tests/output.ts": lines, "scripts/output.ts": lines }, ["src", "tests", "scripts"])
    expect(violations).toEqual([
      at("no-console", "src/output.ts", 2, "console.log"),
      at("no-console", "src/output.ts", 3, "globalThis.console"),
      at("no-console", "src/output.ts", 4, "{ warn } = console"),
      at("no-console", "src/output.ts", 5, "[console]")
    ])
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

live("without paths the lint checks the lintPaths list of package.json, files and directories alike", () =>
  Effect.gen(function*() {
    const files = {
      "package.json": [JSON.stringify({ name: "fixture", lintPaths: ["src/listed.ts", "tests/support"] })],
      "src/listed.ts": ["export const listed = 1 as unknown"],
      "src/unlisted.ts": ["export const unlisted = 1 as unknown"],
      "tests/support/helper.ts": ["export const helper = 2 as unknown"],
      "tests/old.test.ts": ["export const old = 3 as unknown"]
    }
    const listed = yield* lint(files, [])
    expect(listed.summary).toBe("lint: 2 files, 2 violations no-type-assertion=2")
    expect(listed.stderr).toContain("src/listed.ts:1:23 no-type-assertion")
    expect(listed.stderr).toContain("tests/support/helper.ts:1:23 no-type-assertion")
    const named = yield* lint(files, ["src/unlisted.ts"])
    expect(named.summary).toBe("lint: 1 files, 1 violations no-type-assertion=1")
  }))

live("a run that could not check what it was asked to check fails", () =>
  Effect.gen(function*() {
    const clean = { "src/clean.ts": ["export const answer = 42"] }
    const absent = yield* lint(clean, ["src", "src/typo.ts"])
    expect(absent.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(absent.stderr).toBe("lint: 1 files, 0 violations\nlint: src/typo.ts does not exist\n")
    const empty = yield* lint({ ...clean, "docs/page.md": ["text"] }, ["docs"])
    expect(empty.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(empty.summary).toBe("lint: no file was checked")
    const unlisted = yield* lint({ ...clean, "package.json": [JSON.stringify({ name: "fixture" })] }, [])
    expect(unlisted.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(unlisted.stderr).toContain("lint: package.json has no lintPaths list\n")
  }))
