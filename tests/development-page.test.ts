import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import { parse } from "yaml"
import { exportsThatOnlyTestsImport } from "../scripts/lint-exports"
import { rulesOfTheLint } from "../scripts/lint-rules"
import * as it from "./support/effect"

const live = it.liveLayer(BunFileSystem.layer)

const ROOT = resolve(import.meta.dir, "..")

const Tsconfig = Schema.fromJsonString(Schema.Struct({
  compilerOptions: Schema.Record(Schema.String, Schema.Unknown)
}))

const PluginBlock = Schema.fromJsonString(Schema.Struct({
  compilerOptions: Schema.Struct({
    plugins: Schema.Tuple([Schema.Struct({ diagnosticSeverity: Schema.Record(Schema.String, Schema.String) })])
  })
}))

const optionsThatAreNoRule: ReadonlyArray<string> = ["skipLibCheck", "noEmit"]

const severitiesThatFailTheStep: ReadonlyArray<string> = ["error", "warning"]

const textOf = Effect.fn("textOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(ROOT, path))
})

const page = textOf("docs/development.md")

const tableUnder = (text: string, header: string): ReadonlyArray<ReadonlyArray<string>> => {
  const lines = text.split("\n")
  const start = lines.indexOf(header)
  const end = lines.indexOf("", start)
  return start < 0 ? [] : lines.slice(start + 2, end < 0 ? lines.length : end).map((line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim()))
}

const codeSpansOf = (text: string): ReadonlyArray<string> => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "")

const namesOnly = (cell: string): ReadonlyArray<string> => /^`[^`]+`(?:, `[^`]+`)*$/.test(cell) ? codeSpansOf(cell) : []

const rulesOfStep = (text: string, step: string): ReadonlyArray<string> =>
  tableUnder(text, "| Rule | Step | What it forbids | Where | Why |").flatMap(([rule = "", ofStep]) => ofStep === step ? namesOnly(rule) : [])

const sorted = (names: ReadonlyArray<string>): ReadonlyArray<string> => [...names].sort()

interface Excepted {
  readonly count: number | undefined
  readonly exports: ReadonlyArray<string>
}

const exceptedIn = ([kind = "", cell = ""]: ReadonlyArray<string>): Excepted => ({
  count: Number(/\((\d+)\)$/.exec(kind)?.[1]),
  exports: cell.split("; ").flatMap((group) => {
    const [, names = "", file = ""] = /^(.*) in `([^`]+)`$/.exec(group) ?? []
    return codeSpansOf(names).map((name) => `${name} in ${file}`)
  })
})

const numbersOf = (text: string, sentence: RegExp): ReadonlyArray<number> => (sentence.exec(text) ?? []).slice(1).map(Number)

live("the rows of the step Lint in the table of rules name the rules of the lint, each one once", () =>
  Effect.gen(function*() {
    expect(sorted(rulesOfStep(yield* page, "Lint"))).toEqual(sorted(rulesOfTheLint))
  }))

live("each compiler option that a row of the step Types names has that value in tsconfig.json, and each switch of tsconfig.json that is a rule has a row", () =>
  Effect.gen(function*() {
    const { compilerOptions } = yield* Schema.decodeUnknownEffect(Tsconfig)(yield* textOf("tsconfig.json"))
    const named = rulesOfStep(yield* page, "Types").map((rule) => rule.endsWith(": false") ? { name: rule.slice(0, -": false".length), value: false } : { name: rule, value: true })
    expect(named.length).toBeGreaterThan(0)
    for (const { name, value } of named) expect({ [name]: compilerOptions[name] }).toEqual({ [name]: value })
    const switches = Object.keys(compilerOptions).filter((name) => typeof compilerOptions[name] === "boolean" && !optionsThatAreNoRule.includes(name))
    expect(sorted(named.map(({ name }) => name))).toEqual(sorted(switches))
  }))

live("the rows of the step Effect diagnostics name the diagnostics that tsconfig.json sets, and each of them has a severity that fails the step", () =>
  Effect.gen(function*() {
    const { compilerOptions: { plugins: [plugin] } } = yield* Schema.decodeUnknownEffect(PluginBlock)(yield* textOf("tsconfig.json"))
    expect(sorted(rulesOfStep(yield* page, "Effect diagnostics"))).toEqual(sorted(Object.keys(plugin.diagnosticSeverity)))
    for (const [name, severity] of Object.entries(plugin.diagnosticSeverity)) expect(severitiesThatFailTheStep.includes(severity) ? "" : name).toBe("")
  }))

live("the two tables of excepted exports hold the names of the list of the lint, and the counts in the tables and in the sentences are the counts of the list", () =>
  Effect.gen(function*() {
    const text = yield* page
    const kinds = tableUnder(text, "| Kind | Exports that only tests import |").map(exceptedIn)
    const others = tableUnder(text, "| Export | Reason |").map(([cell = ""]) => exceptedIn(["", cell]))
    const ofKinds = kinds.flatMap((kind) => kind.exports)
    const ofOthers = others.flatMap((other) => other.exports)
    const onTheList = Object.entries(exportsThatOnlyTestsImport).flatMap(([file, names]) => names.map((name) => `${name} in ${file}`))
    expect(sorted([...new Set([...ofKinds, ...ofOthers])])).toEqual(sorted(onTheList))
    expect(kinds.map((kind) => kind.count)).toEqual(kinds.map((kind) => kind.exports.length))
    expect(numbersOf(text, /The list has (\d+) names for (\d+) exports/)).toEqual([onTheList.length, ofKinds.length + ofOthers.length])
    expect(numbersOf(text, /(\d+) of the (\d+) are of three kinds/)).toEqual([ofKinds.length, ofKinds.length + ofOthers.length])
    expect(numbersOf(text, /The (\d+) other exports are of none of these kinds/)).toEqual([ofOthers.length])
  }))

const WORKFLOWS = ".github/workflows"

const Triggers = Schema.Struct({ on: Schema.Record(Schema.String, Schema.Unknown) })

const triggersOf = Effect.fn("triggersOf")(function*(file: string) {
  const workflow = yield* Schema.decodeUnknownEffect(Triggers)(parse(yield* textOf(join(WORKFLOWS, file))))
  return [file, Object.keys(workflow.on).sort()] as const
})

live("no workflow runs on a push, as the page says: Check and Pull request run for a pull request only, and Worker image for a pull request and on request", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const files = (yield* fs.readDirectory(join(ROOT, WORKFLOWS))).sort()
    expect(Object.fromEntries(yield* Effect.forEach(files, triggersOf))).toEqual({
      "check.yml": ["pull_request"],
      "image.yml": ["pull_request", "workflow_dispatch"],
      "pull-request.yml": ["pull_request"]
    })
    expect(yield* page).toContain("No workflow runs on a push to a branch. `Pull request` and `Check` run for every pull request, and `Check` has no other trigger.")
  }))
