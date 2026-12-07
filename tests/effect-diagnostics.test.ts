import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const ROOT = resolve(import.meta.dir, "..")
const WRAPPER = join(ROOT, "scripts/effect-diagnostics.ts")
const SLOW = 120_000

const Tsconfig = Schema.fromJsonString(Schema.Struct({
  compilerOptions: Schema.Struct({
    plugins: Schema.Tuple([Schema.Struct({ name: Schema.String, diagnosticSeverity: Schema.Record(Schema.String, Schema.String) })])
  })
}))

interface Project {
  readonly source: ReadonlyArray<string>
  readonly severity?: Readonly<Record<string, string>>
  readonly plugin?: "absent"
  readonly baseline?: ReadonlyArray<{ readonly file: string; readonly rule: string }>
}

const diagnose = Effect.fn("diagnose")(function*(project: Project) {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const root = yield* fs.makeTempDirectoryScoped()
  const repository = yield* Schema.decodeUnknownEffect(Tsconfig)(yield* fs.readFileString(join(ROOT, "tsconfig.json")))
  const [plugin] = repository.compilerOptions.plugins
  const plugins = project.plugin === "absent"
    ? []
    : [{ ...plugin, diagnosticSeverity: { ...plugin.diagnosticSeverity, ...project.severity } }]
  yield* fs.symlink(join(ROOT, "node_modules"), join(root, "node_modules"))
  yield* fs.writeFileString(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, skipLibCheck: true, noEmit: true, types: ["bun"], plugins },
    include: ["src"]
  }))
  yield* fs.writeFileString(join(root, "package.json"), JSON.stringify({ name: "fixture", effectDiagnosticsBaseline: project.baseline ?? [] }))
  yield* fs.makeDirectory(join(root, "src"))
  yield* fs.writeFileString(join(root, "src/program.ts"), project.source.join("\n"))
  const result = yield* subprocess.run([process.execPath, WRAPPER], { cwd: root })
  return { ending: result.ending, lines: result.stderr.trim().split("\n") }
})

const reported = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.flatMap((line) => /^src\/program\.ts:(\d+):\d+ (\w+) effect\((\w+)\)/.exec(line)?.slice(1, 4).join(" ") ?? []).sort()

const CLEAN = [
  "import { Effect } from \"effect\"",
  "export const program = Effect.gen(function*() {",
  "  const value = yield* Effect.succeed(1)",
  "  return value + 1",
  "})"
]

const NATIVE_ERROR = ["export class Plain extends Error {}"]

const BROKEN = [
  "import { Context, Effect } from \"effect\"",
  "export class Right extends Context.Service<Right, { readonly value: number }>()(\"fixture/Right\") {}",
  "export class Mismatch extends Context.Service<Right, { readonly value: number }>()(\"fixture/Mismatch\") {}",
  "export class Plain extends Error {}",
  "export const floating = Effect.gen(function*() {",
  "  Effect.log(\"never runs\")",
  "  return 1",
  "})",
  "export const bareYield = Effect.gen(function*() {",
  "  return yield Effect.succeed(1)",
  "})",
  "export const noReturn = Effect.gen(function*() {",
  "  if (Math.random() > 2) {",
  "    yield* Effect.fail(\"stop\")",
  "  }",
  "  return 1",
  "})",
  "export const globals = Effect.gen(function*() {",
  "  const now = Date.now()",
  "  console.log(now)",
  "  setTimeout(() => {}, 1)",
  "  const home = process.env[\"HOME\"]",
  "  yield* Effect.promise(() => fetch(\"http://127.0.0.1:9\"))",
  "  return home",
  "})",
  "export const tryCatch = Effect.gen(function*() {",
  "  try {",
  "    return yield* Effect.succeed(1)",
  "  } catch {",
  "    return 2",
  "  }",
  "})",
  "export const nested = Effect.gen(function*() {",
  "  return Effect.runSync(Effect.succeed(1))",
  "})",
  "export const lazy = Effect.sync(() => Promise.resolve(1))"
]

live("a clean project passes, and the summary says how many files were checked", () =>
  Effect.gen(function*() {
    const result = yield* diagnose({ source: CLEAN })
    expect(result).toEqual({ ending: { _tag: "Exited", code: 0 }, lines: ["effect diagnostics: 1 files, 0 problems"] })
  }), SLOW)

live("errors and warnings of the language service fail the check, with one line for each", () =>
  Effect.gen(function*() {
    const result = yield* diagnose({ source: BROKEN })
    expect(result.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(reported(result.lines)).toEqual([
      "10 error missingStarInYieldEffectGen",
      "14 error missingReturnYieldStar",
      "13 error globalRandomInEffect",
      "19 error globalDateInEffect",
      "20 error globalConsoleInEffect",
      "21 error globalTimersInEffect",
      "22 error processEnvInEffect",
      "23 error globalFetchInEffect",
      "27 error tryCatchInEffectGen",
      "3 error classSelfMismatch",
      "34 error runEffectInsideEffect",
      "36 warning lazyPromiseInEffectSync",
      "4 error extendsNativeError",
      "6 error floatingEffect",
      "9 error missingStarInYieldEffectGen"
    ].sort())
    expect(result.lines.at(-1)).toBe("effect diagnostics: 1 files, 15 problems")
  }), SLOW)

live("a warning alone fails the check, and a message does not", () =>
  Effect.gen(function*() {
    const [warning, message] = yield* Effect.all([
      diagnose({ source: NATIVE_ERROR, severity: { extendsNativeError: "warning" } }),
      diagnose({ source: NATIVE_ERROR, severity: { extendsNativeError: "message" } })
    ], { concurrency: 2 })
    expect(warning.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(reported(warning.lines)).toEqual(["1 warning extendsNativeError"])
    expect(message).toEqual({ ending: { _tag: "Exited", code: 0 }, lines: ["effect diagnostics: 1 files, 0 problems"] })
  }), SLOW)

live("the check fails when the language service checked no file, which it does in silence without the plugin block", () =>
  Effect.gen(function*() {
    const result = yield* diagnose({ source: BROKEN, plugin: "absent" })
    expect(result).toEqual({
      ending: { _tag: "Exited", code: 1 },
      lines: [
        "effect diagnostics checked 0 of 1 files: the plugin entry in tsconfig.json does not reach all of them",
        "effect diagnostics: 0 files, 0 problems"
      ]
    })
  }), SLOW)

live("a baseline entry accepts one diagnostic of its rule in its file, and no other", () =>
  Effect.gen(function*() {
    const entry = { file: "src/program.ts", rule: "extendsNativeError" }
    const [accepted, second, other] = yield* Effect.all([
      diagnose({ source: NATIVE_ERROR, baseline: [entry] }),
      diagnose({ source: [...NATIVE_ERROR, "export class Another extends Error {}"], baseline: [entry] }),
      diagnose({ source: NATIVE_ERROR, baseline: [{ file: "src/program.ts", rule: "floatingEffect" }] })
    ], { concurrency: 3 })
    expect(accepted).toEqual({ ending: { _tag: "Exited", code: 0 }, lines: ["effect diagnostics: 1 files, 0 problems"] })
    expect(second.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(reported(second.lines)).toEqual(["2 error extendsNativeError"])
    expect(other.ending).toEqual({ _tag: "Exited", code: 1 })
    expect(reported(other.lines)).toEqual(["1 error extendsNativeError"])
  }), SLOW)

live("a baseline entry whose diagnostic is gone fails the check, so the list can only shrink", () =>
  Effect.gen(function*() {
    const result = yield* diagnose({ source: CLEAN, baseline: [{ file: "src/program.ts", rule: "extendsNativeError" }] })
    expect(result).toEqual({
      ending: { _tag: "Exited", code: 1 },
      lines: [
        "src/program.ts effect(extendsNativeError) is in effectDiagnosticsBaseline of package.json, but the diagnostic is gone: remove the entry",
        "effect diagnostics: 1 files, 0 problems"
      ]
    })
  }), SLOW)
