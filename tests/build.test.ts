import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { type Command, environmentOfThisProcessWith, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const BUILD_SCRIPT = resolve(import.meta.dir, "../scripts/build.ts")
const BUILD_MODULE = resolve(import.meta.dir, "../src/build.ts")

const PRINTS_ITS_BUILD = [
  `import { BuildOfThisProgram } from ${JSON.stringify(BUILD_MODULE)}`,
  "process.stdout.write(JSON.stringify(BuildOfThisProgram.defaultValue()))",
  ""
].join("\n")

const PACKAGE_FILES = { "src/cli.ts": PRINTS_ITS_BUILD, "src/worker.ts": PRINTS_ITS_BUILD, ".gitignore": "dist/\nignored.txt\n" }

const BUNDLES = ["dist/cli.js", "dist/worker.js"]

const NO_COMMIT = { kind: "bundle", commit: null }

const GIT_OF_THE_TEST_ONLY = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()) }

const answerOf = Effect.fn("answerOf")(function*(command: Command, cwd: string) {
  const subprocess = yield* Subprocess
  const result = yield* subprocess.run(command, { cwd, env: environmentOfThisProcessWith(GIT_OF_THE_TEST_ONLY) })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) {
    return yield* Effect.die(new Error(`${command.join(" ")} failed (${JSON.stringify(result.ending)}): ${result.stderr.slice(-2000)}`))
  }
  return result.stdout.trim()
})

const git = (cwd: string, args: ReadonlyArray<string>) =>
  answerOf(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)

const packageIn = Effect.fn("packageIn")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  for (const [path, text] of Object.entries(PACKAGE_FILES)) {
    yield* fs.makeDirectory(dirname(join(directory, path)), { recursive: true })
    yield* fs.writeFileString(join(directory, path), text)
  }
  return directory
})

const temporaryPackage = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* packageIn(yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-build-test-" })))
})

const committedPackage = Effect.gen(function*() {
  const directory = yield* temporaryPackage
  yield* git(directory, ["init", "--quiet"])
  yield* git(directory, ["add", "."])
  yield* git(directory, ["commit", "--quiet", "--message", "fixture"])
  return { directory, commit: yield* git(directory, ["rev-parse", "HEAD"]) }
})

const printedBy = Effect.fn("printedBy")(function*(program: string, cwd: string) {
  const printed: unknown = JSON.parse(yield* answerOf([process.execPath, program], cwd))
  return printed
})

const buildsOfBundles = Effect.fn("buildsOfBundles")(function*(directory: string) {
  yield* answerOf([process.execPath, BUILD_SCRIPT], directory)
  return yield* Effect.forEach(BUNDLES, (bundle) => printedBy(bundle, directory), { concurrency: 1 })
})

live("a build of a tree without uncommitted changes puts the commit of the tree into the command line and into the worker, as a clean tree", () =>
  Effect.gen(function*() {
    const { directory, commit } = yield* committedPackage
    expect(commit).toMatch(/^[0-9a-f]{40}$/)
    const clean = { kind: "bundle", commit, tree: "clean" }
    expect(yield* buildsOfBundles(directory)).toEqual([clean, clean])
  }), 60_000)

live("a second build of the same tree is clean too, because the bundles of the first build and a file that Git ignores are no change", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { directory, commit } = yield* committedPackage
    yield* buildsOfBundles(directory)
    yield* fs.writeFileString(join(directory, "ignored.txt"), "left out by .gitignore\n")
    const clean = { kind: "bundle", commit, tree: "clean" }
    expect(yield* buildsOfBundles(directory)).toEqual([clean, clean])
  }), 60_000)

live("a build of a tree with a changed tracked file has the commit and says that the tree was modified", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { directory, commit } = yield* committedPackage
    yield* fs.writeFileString(join(directory, "src/worker.ts"), `${PRINTS_ITS_BUILD}\n`)
    const modified = { kind: "bundle", commit, tree: "modified" }
    expect(yield* buildsOfBundles(directory)).toEqual([modified, modified])
  }), 60_000)

live("a build of a tree with a staged change, and one with a new file that Git does not ignore, says that the tree was modified", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* committedPackage
    yield* fs.writeFileString(join(staged.directory, "src/cli.ts"), `${PRINTS_ITS_BUILD}\n`)
    yield* git(staged.directory, ["add", "src/cli.ts"])
    const withNewFile = yield* committedPackage
    yield* fs.writeFileString(join(withNewFile.directory, "src/added.ts"), "export const added = 1\n")
    for (const { directory, commit } of [staged, withNewFile]) {
      const modified = { kind: "bundle", commit, tree: "modified" }
      expect(yield* buildsOfBundles(directory)).toEqual([modified, modified])
    }
  }), 60_000)

live("a build outside a Git work tree, and one in a repository without a commit, has no commit and says nothing about the tree", () =>
  Effect.gen(function*() {
    const outside = yield* temporaryPackage
    expect(yield* buildsOfBundles(outside)).toEqual([NO_COMMIT, NO_COMMIT])
    const unborn = yield* temporaryPackage
    yield* git(unborn, ["init", "--quiet"])
    expect(yield* buildsOfBundles(unborn)).toEqual([NO_COMMIT, NO_COMMIT])
  }), 60_000)

live("a build in a directory below the work tree of another repository does not take the commit of that repository", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const outer = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-build-test-" }))
    const nested = yield* packageIn(join(outer, "vendored"))
    yield* git(outer, ["init", "--quiet"])
    yield* git(outer, ["add", "."])
    yield* git(outer, ["commit", "--quiet", "--message", "fixture"])
    yield* answerOf([process.execPath, BUILD_SCRIPT], nested)
    expect(yield* printedBy("dist/worker.js", nested)).toEqual(NO_COMMIT)
  }), 60_000)

live("a program that runs from its source files, without a build, says that it runs from source", () =>
  Effect.gen(function*() {
    const { directory } = yield* committedPackage
    expect(yield* printedBy("src/cli.ts", directory)).toEqual({ kind: "source" })
    expect(yield* printedBy("src/worker.ts", directory)).toEqual({ kind: "source" })
  }), 60_000)
