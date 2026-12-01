import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Schema } from "effect"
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

interface Place {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly text: string
}

const at = (place: Place) => expect.objectContaining(place)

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
    const roots = ["scripts", "src", "tests", "web"]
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
    const listed = yield* lint({ "src/.unseen.ts": dirty, "src/seen.ts": ["export const answer = 42"], "package.json": [JSON.stringify({ name: "fixture", lintPaths: ["src"] })] }, [])
    expect(listed.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(listed.summary).toBe("lint: 2 files, 5 violations no-comment=1 no-any=1 no-console=1 no-type-assertion=1 no-non-null=1")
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

const EXEMPTION_LIST = "lintTestFilesExemptFromTheTypeAssertionNonNullAndAnyRules"

const manifestWithExemptions = (exempt: ReadonlyArray<string>) => [JSON.stringify({ name: "fixture", lintPaths: ["src", "tests"], [EXEMPTION_LIST]: exempt })]

live("a test file on the exemption list of package.json is checked for comments like every file, and only its type assertions, non-null assertions and any are not reported", () =>
  Effect.gen(function*() {
    const loose = [
      "declare const list: Array<any>",
      "export const first = list[0]!.length as unknown"
    ]
    const files = {
      "src/clean.ts": ["export const answer = 42"],
      "tests/old.test.ts": ["// a comment in an exempt file", ...loose, "/** a doc block in an exempt file */", "export const answer = 42 /* inline */"],
      "tests/new.test.ts": ["// a comment in a file that is not exempt", ...loose]
    }
    const exempted = yield* lint({ ...files, "package.json": manifestWithExemptions(["tests/old.test.ts"]) }, [])
    expect(exempted.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(exempted.stderr.split("\n")).toEqual([
      "tests/new.test.ts:1:1 no-comment // a comment in a file that is not exempt",
      "tests/new.test.ts:2:27 no-any any",
      "tests/new.test.ts:3:22 no-type-assertion list[0]!.length as unknown",
      "tests/new.test.ts:3:22 no-non-null list[0]!",
      "tests/old.test.ts:1:1 no-comment // a comment in an exempt file",
      "tests/old.test.ts:4:1 no-comment /** a doc block in an exempt file */",
      "tests/old.test.ts:5:26 no-comment /* inline */",
      "lint: 3 files, 7 violations no-comment=4 no-any=1 no-type-assertion=1 no-non-null=1",
      `lint: 1 files are on the ${EXEMPTION_LIST} list and were checked for the other rules only`,
      ""
    ])
    const withoutComments = yield* lint({ ...files, "tests/old.test.ts": loose, "tests/new.test.ts": ["export const fresh = 4"], "package.json": manifestWithExemptions(["tests/old.test.ts"]) }, [])
    expect(withoutComments.ending).toEqual({ _tag: "Exited", code: 0 })
    expect(withoutComments.stderr.split("\n")).toEqual([
      "lint: 3 files, 0 violations",
      `lint: 1 files are on the ${EXEMPTION_LIST} list and were checked for the other rules only`,
      ""
    ])
  }))

live("a named test file is checked for every rule also when it is on the exemption list, and an entry that is wrong fails the run", () =>
  Effect.gen(function*() {
    const files = {
      "src/clean.ts": ["export const answer = 42"],
      "tests/old.test.ts": ["export const old = 3 as unknown"],
      "tests/new.test.ts": ["export const fresh = 4 // only a comment is left"],
      "tests/support/helper.ts": ["export const helper = 5 as unknown"]
    }
    const exempted = yield* lint({ ...files, "tests/new.test.ts": ["export const fresh = 4"], "package.json": manifestWithExemptions(["tests/old.test.ts"]) }, [])
    expect(exempted.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(exempted.stderr.split("\n")).toEqual([
      "tests/support/helper.ts:1:23 no-type-assertion 5 as unknown",
      "lint: 4 files, 1 violations no-type-assertion=1",
      `lint: 1 files are on the ${EXEMPTION_LIST} list and were checked for the other rules only`,
      ""
    ])
    const named = yield* lint({ ...files, "package.json": manifestWithExemptions(["tests/old.test.ts"]) }, ["tests/old.test.ts"])
    expect(named.summary).toBe("lint: 1 files, 1 violations no-type-assertion=1")
    const wrong = yield* lint({
      ...files,
      "tests/support/helper.ts": ["export const helper = 5"],
      "package.json": manifestWithExemptions(["tests/old.test.ts", "tests/new.test.ts", "tests/gone.test.ts", "tests/support/helper.ts", "src/clean.ts"])
    }, [])
    expect(wrong.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(wrong.stderr.split("\n")).toEqual([
      "tests/new.test.ts:1:24 no-comment // only a comment is left",
      "lint: 4 files, 1 violations no-comment=1",
      `lint: 2 files are on the ${EXEMPTION_LIST} list and were checked for the other rules only`,
      `lint: tests/new.test.ts is on the ${EXEMPTION_LIST} list but has no violation of the rules that the list switches off`,
      `lint: tests/gone.test.ts is on the ${EXEMPTION_LIST} list but does not exist`,
      `lint: tests/support/helper.ts is on the ${EXEMPTION_LIST} list but is not a test file directly in tests`,
      `lint: src/clean.ts is on the ${EXEMPTION_LIST} list but is not a test file directly in tests`,
      ""
    ])
  }))

const TEST_FILES_FROM_BEFORE_THE_MOVE_TO_EFFECT = [
  "tests/cli.test.ts",
  "tests/config-store.test.ts",
  "tests/dashboard.test.ts",
  "tests/docker.integration.test.ts",
  "tests/docker.test.ts",
  "tests/engine.test.ts",
  "tests/executor.test.ts",
  "tests/modal.integration.test.ts",
  "tests/modal.test.ts",
  "tests/profiles.test.ts",
  "tests/publish.test.ts",
  "tests/source.test.ts",
  "tests/task-guard.test.ts",
  "tests/worker.test.ts"
]

const RepositoryManifest = Schema.fromJsonString(Schema.Struct({ [EXEMPTION_LIST]: Schema.Array(Schema.String) }))

live("the exemption list of this repository holds no file that is newer than the move to Effect", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const manifest = yield* Schema.decodeUnknownEffect(RepositoryManifest)(yield* fs.readFileString(resolve(import.meta.dir, "../package.json")))
    expect(manifest[EXEMPTION_LIST].filter((path) => !TEST_FILES_FROM_BEFORE_THE_MOVE_TO_EFFECT.includes(path))).toEqual([])
  }))
