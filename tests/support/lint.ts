import { expect } from "bun:test"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem } from "effect"
import { Subprocess } from "../../src/subprocess"
import { fixtureGit } from "./git"

const LINT = resolve(import.meta.dir, "../../scripts/lint.ts")

export type Files = Readonly<Record<string, ReadonlyArray<string>>>

const directoryWith = Effect.fn("directoryWith")(function*(files: Files) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  for (const [path, lines] of Object.entries(files)) {
    yield* fs.makeDirectory(dirname(join(root, path)), { recursive: true })
    yield* fs.writeFileString(join(root, path), lines.join("\n"))
  }
  return root
})

export const lintIn = Effect.fn("lintIn")(function*(root: string, args: ReadonlyArray<string>) {
  const result = yield* (yield* Subprocess).run([process.execPath, LINT, ...args], { cwd: root })
  return { ...result, summary: result.stderr.trim().split("\n").at(-1) }
})

export const lint = Effect.fn("lint")(function*(files: Files, args: ReadonlyArray<string>) {
  return yield* lintIn(yield* directoryWith(files), args)
})

export const found = Effect.fn("found")(function*(files: Files, args: ReadonlyArray<string>) {
  const result = yield* lint(files, [...args, "--json"])
  const violations: unknown = JSON.parse(result.stdout)
  return violations
})

export const gitWorkTreeWith = Effect.fn("gitWorkTreeWith")(function*(files: Files) {
  const root = yield* directoryWith(files)
  yield* fixtureGit(["init", "--quiet"], root)
  return root
})

export interface Place {
  readonly rule: string
  readonly file: string
  readonly line: number
  readonly text: string
}

export const at = (place: Place) => expect.objectContaining(place)

export const foundInWorkTree = Effect.fn("foundInWorkTree")(function*(files: Files) {
  const result = yield* lintIn(yield* gitWorkTreeWith(files), ["--json"])
  const violations: unknown = JSON.parse(result.stdout)
  return violations
})
