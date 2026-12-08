import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { type Command, environmentOfThisProcessWith, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const CHECK = resolve(import.meta.dir, "../scripts/new-tests-on-base.ts")
const SLOW = 60_000

type Files = Readonly<Record<string, ReadonlyArray<string>>>

interface Change {
  readonly files: Files
  readonly removed?: ReadonlyArray<string>
}

interface Checked {
  readonly base?: string
  readonly pullRequestText?: string
  readonly environment?: Readonly<Record<string, string>>
}

const GIT_OF_THE_TEST_ONLY = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()) }

const answerOf = Effect.fn("answerOf")(function*(command: Command, cwd: string) {
  const result = yield* (yield* Subprocess).run(command, { cwd, env: environmentOfThisProcessWith(GIT_OF_THE_TEST_ONLY) })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) {
    return yield* Effect.die(new Error(`${command.join(" ")} failed (${JSON.stringify(result.ending)}): ${result.stderr.slice(-2000)}`))
  }
  return result.stdout.trim()
})

const git = (cwd: string, args: ReadonlyArray<string>) =>
  answerOf(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], cwd)

const committed = Effect.fn("committed")(function*(root: string, change: Change) {
  const fs = yield* FileSystem.FileSystem
  for (const path of change.removed ?? []) yield* fs.remove(join(root, path))
  for (const [path, lines] of Object.entries(change.files)) {
    yield* fs.makeDirectory(dirname(join(root, path)), { recursive: true })
    yield* fs.writeFileString(join(root, path), `${lines.join("\n")}\n`)
  }
  yield* git(root, ["add", "--all"])
  yield* git(root, ["commit", "--quiet", "--allow-empty", "--message", "fixture"])
  return yield* git(root, ["rev-parse", "--short", "HEAD"])
})

const temporaryDirectory = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-new-tests-" }))
})

const repositoryWith = Effect.fn("repositoryWith")(function*(files: Files) {
  const root = yield* temporaryDirectory
  yield* git(root, ["init", "--quiet", "--initial-branch=main"])
  return { root, base: yield* committed(root, { files }) }
})

const changed = Effect.fn("changed")(function*(base: Files, change: Change) {
  const repository = yield* repositoryWith(base)
  return { ...repository, head: yield* committed(repository.root, change) }
})

const checkIn = Effect.fn("checkIn")(function*(cwd: string, checked: Checked) {
  const result = yield* (yield* Subprocess).run([process.execPath, CHECK, ...(checked.base === undefined ? [] : [checked.base])], {
    cwd,
    env: environmentOfThisProcessWith({ ...GIT_OF_THE_TEST_ONLY, PULL_REQUEST_TEXT: checked.pullRequestText ?? "", ...checked.environment })
  })
  return { ending: result.ending, out: result.stdout, err: result.stderr }
})

const check = Effect.fn("check")(function*(cwd: string, checked: Omit<Checked, "base"> = {}) {
  const { ending, out } = yield* checkIn(cwd, { ...checked, base: "HEAD^" })
  return { ending, out }
})

const said = (lines: ReadonlyArray<string>): string => lines.map((line) => `${line}\n`).join("")

const PASSED = { _tag: "Exited", code: 0 } as const
const FOUND = { _tag: "Exited", code: 1 } as const
const COULD_NOT_CHECK = { _tag: "Exited", code: 2 } as const

const THESE_PASS = "These tests pass on the old source. Such a test proves nothing about the change of src/:"
const HOW_TO_MARK = "A test may pass there by intent. Then say so in the text of the pull request, with one line for each test:"
const MARKS_OF_NO_TEST = "These lines of the pull request text name no new or changed test that passes on the old source. Remove them:"
const THESE_ARE_MARKED = "These tests pass on the old source, and the text of the pull request says so:"
const THESE_FAIL = "These tests fail on the old source:"
const THESE_DID_NOT_LOAD = "These tests did not run, because their file does not load with the old source. That shows that the file needs the change, and not that an assertion does:"
const THESE_ARE_SKIPPED = "These tests are skipped on this host:"
const THESE_ARE_NOT_FOUND = "These tests are not in the report of the test run, so nothing is known about them:"
const NOT_COMMITTED = "This work tree has changes under src/ or tests/ that are in no commit. The check does not read them."

const SUM = ["export const sum = (a: number, b: number): number => a + b"]
const SUM_AND_PRODUCT = [...SUM, "export const product = (a: number, b: number): number => a * b"]

const IMPORTS = ["import { describe, expect, test } from \"bun:test\"", "import * as Source from \"../src/sum\""]
const ADDS = "test(\"adds two numbers\", () => { expect(Source.sum(1, 2)).toBe(3) })"
const ADDS_ZERO = "test(\"adds zero\", () => { expect(Source.sum(1, 0)).toBe(1) })"
const MULTIPLIES = "test(\"multiplies two numbers\", () => { expect(Reflect.get(Source, \"product\")(2, 3)).toBe(6) })"

const BASE: Files = { "src/sum.ts": SUM, "tests/sum.test.ts": [...IMPORTS, ADDS] }

const withProductAnd = (tests: ReadonlyArray<string>): Change => ({ files: { "src/sum.ts": SUM_AND_PRODUCT, "tests/sum.test.ts": [...IMPORTS, ADDS, ...tests] } })

const heading = (commits: { readonly base: string; readonly head: string }): string => `New and changed tests of ${commits.head} on src/ of ${commits.base}`

live("a new test that passes on the source of the base is reported with the line that marks it, and a new test that fails there is not", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([ADDS_ZERO, MULTIPLIES]))
    expect(yield* check(repository.root)).toEqual({
      ending: FOUND,
      out: said([
        heading(repository),
        "",
        THESE_PASS,
        "  added tests/sum.test.ts: adds zero",
        "",
        HOW_TO_MARK,
        "  Passes on the old source: tests/sum.test.ts: adds zero",
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies two numbers"
      ])
    })
  }), SLOW)

live("the check passes when every new test fails on the source of the base", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([MULTIPLIES]))
    expect(yield* check(repository.root)).toEqual({
      ending: PASSED,
      out: said([heading(repository), "", THESE_FAIL, "  added tests/sum.test.ts: multiplies two numbers"])
    })
  }), SLOW)

live("a test whose text changed is judged like a new test, and a test that moved to another file with the same text is not judged", () =>
  Effect.gen(function*() {
    const moved = "test(\"keeps the order of its values\", () => { expect(Source.sum(2, 1)).toBe(3) })"
    const repository = yield* changed({ ...BASE, "tests/order.test.ts": [...IMPORTS, moved] }, {
      removed: ["tests/order.test.ts"],
      files: {
        "src/sum.ts": SUM_AND_PRODUCT,
        "tests/sum.test.ts": [...IMPORTS, "test(\"adds two numbers\", () => { expect(Source.sum(2, 2)).toBe(4) })"],
        "tests/moved.test.ts": [...IMPORTS, moved]
      }
    })
    expect(yield* check(repository.root)).toEqual({
      ending: FOUND,
      out: said([
        heading(repository),
        "",
        THESE_PASS,
        "  changed tests/sum.test.ts: adds two numbers",
        "",
        HOW_TO_MARK,
        "  Passes on the old source: tests/sum.test.ts: adds two numbers"
      ])
    })
  }), SLOW)

live("a test with the text of a test that stays in another changed file is judged as a new test, and a test that left a changed file with the same text is not judged", () =>
  Effect.gen(function*() {
    const copied = yield* changed(BASE, {
      files: {
        "src/total.ts": SUM,
        "tests/sum.test.ts": [...IMPORTS, ADDS, MULTIPLIES],
        "tests/total.test.ts": ["import { expect, test } from \"bun:test\"", "import * as Source from \"../src/total\"", ADDS]
      }
    })
    expect(yield* check(copied.root)).toEqual({
      ending: PASSED,
      out: said([
        heading(copied),
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies two numbers",
        "",
        THESE_DID_NOT_LOAD,
        "  added tests/total.test.ts: adds two numbers"
      ])
    })
    const moved = yield* changed({ ...BASE, "tests/sum.test.ts": [...IMPORTS, ADDS, ADDS_ZERO] }, {
      files: { "src/sum.ts": SUM_AND_PRODUCT, "tests/sum.test.ts": [...IMPORTS, ADDS], "tests/zero.test.ts": [...IMPORTS, ADDS_ZERO] }
    })
    expect(yield* check(moved.root)).toEqual({
      ending: PASSED,
      out: said([`${heading(moved)}: the change adds or changes no test under tests/, so there is nothing to run.`])
    })
  }), SLOW)

live("a line of the pull request text marks a test that passes on the old source by intent, as a list item and with the line ends of a web form too", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([
      ADDS_ZERO,
      "test(\"keeps <one> & \\\"two\\\": both\", () => { expect(Source.sum(1, 1)).toBe(2) })",
      MULTIPLIES
    ]))
    const pullRequestText = [
      "## Summary",
      "",
      "The two tests below pin behaviour that must not change.",
      "",
      "- Passes on the old source: tests/sum.test.ts: adds zero",
      "Passes on the old source: tests/sum.test.ts: keeps <one> & \"two\": both",
      ""
    ].join("\r\n")
    expect(yield* check(repository.root, { pullRequestText })).toEqual({
      ending: PASSED,
      out: said([
        heading(repository),
        "",
        THESE_ARE_MARKED,
        "  added tests/sum.test.ts: adds zero",
        "  added tests/sum.test.ts: keeps <one> & \"two\": both",
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies two numbers"
      ])
    })
  }), SLOW)

live("a mark is refused when its test fails on the old source, when the change does not touch its test, and when no such test exists", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([ADDS_ZERO, MULTIPLIES]))
    const pullRequestText = [
      "Passes on the old source: tests/sum.test.ts: adds zero",
      "Passes on the old source: tests/sum.test.ts: multiplies two numbers",
      "Passes on the old source: tests/sum.test.ts: adds two numbers",
      "Passes on the old source: tests/other.test.ts: adds zero",
      "A sentence that says Passes on the old source: tests/sum.test.ts: in its middle"
    ].join("\n")
    expect(yield* check(repository.root, { pullRequestText })).toEqual({
      ending: FOUND,
      out: said([
        heading(repository),
        "",
        MARKS_OF_NO_TEST,
        "  Passes on the old source: tests/sum.test.ts: multiplies two numbers",
        "  Passes on the old source: tests/sum.test.ts: adds two numbers",
        "  Passes on the old source: tests/other.test.ts: adds zero",
        "",
        THESE_ARE_MARKED,
        "  added tests/sum.test.ts: adds zero",
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies two numbers"
      ])
    })
  }), SLOW)

live("a change that touches no file under src/ passes and runs no test, and the same test runs when the change touches src/", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const marker = join(yield* temporaryDirectory, "ran")
    const leavesAMarker = [
      "import { writeFileSync } from \"node:fs\"",
      "test(\"leaves a marker\", () => { writeFileSync(process.env[\"MARKER_OF_THE_FIXTURE\"] ?? \"\", \"\") })"
    ]
    const tests = { "tests/sum.test.ts": [...IMPORTS, ADDS, ...leavesAMarker] }
    const outside = yield* changed(BASE, { files: { ...tests, "scripts/tool.ts": ["export const tool = 1"] } })
    expect(yield* check(outside.root, { environment: { MARKER_OF_THE_FIXTURE: marker } })).toEqual({
      ending: PASSED,
      out: said([`${heading(outside)}: the change touches no file under src/, so there is nothing to check.`])
    })
    expect(yield* fs.exists(marker)).toBe(false)
    const inside = yield* changed(BASE, { files: { ...tests, "src/sum.ts": SUM_AND_PRODUCT } })
    expect((yield* check(inside.root, { environment: { MARKER_OF_THE_FIXTURE: marker } })).ending).toEqual(FOUND)
    expect(yield* fs.exists(marker)).toBe(true)
  }), SLOW)

live("a change of src/ that adds or changes no test passes, also when it changes a file of tests/ that is no test file", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, {
      files: {
        "src/sum.ts": SUM_AND_PRODUCT,
        "tests/fixtures/sample.ts": ["import { test } from \"bun:test\"", "test(\"is a fixture and no test of this tree\", () => {})"]
      }
    })
    expect(yield* check(repository.root)).toEqual({
      ending: PASSED,
      out: said([`${heading(repository)}: the change adds or changes no test under tests/, so there is nothing to run.`])
    })
  }), SLOW)

live("a mark is refused when the change of src/ adds or changes no test, and a mark is not read when the change touches no file under src/", () =>
  Effect.gen(function*() {
    const pullRequestText = "Passes on the old source: tests/sum.test.ts: adds two numbers"
    const withoutTest = yield* changed(BASE, { files: { "src/sum.ts": SUM_AND_PRODUCT } })
    expect(yield* check(withoutTest.root, { pullRequestText })).toEqual({
      ending: FOUND,
      out: said([
        `${heading(withoutTest)}: the change adds or changes no test under tests/, so there is nothing to run.`,
        "",
        MARKS_OF_NO_TEST,
        "  Passes on the old source: tests/sum.test.ts: adds two numbers"
      ])
    })
    const outside = yield* changed(BASE, { files: { "tests/sum.test.ts": [...IMPORTS, ADDS, ADDS_ZERO] } })
    expect(yield* check(outside.root, { pullRequestText })).toEqual({
      ending: PASSED,
      out: said([`${heading(outside)}: the change touches no file under src/, so there is nothing to check.`])
    })
  }), SLOW)

live("a test file that does not load with the old source is reported as not run, and the check passes", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, {
      files: {
        "src/product.ts": ["export const product = (a: number, b: number): number => a * b"],
        "tests/product.test.ts": [
          "import { expect, test } from \"bun:test\"",
          "import { product } from \"../src/product\"",
          "test(\"multiplies two numbers\", () => { expect(product(2, 3)).toBe(6) })"
        ]
      }
    })
    expect(yield* check(repository.root)).toEqual({
      ending: PASSED,
      out: said([heading(repository), "", THESE_DID_NOT_LOAD, "  added tests/product.test.ts: multiplies two numbers"])
    })
  }), SLOW)

live("a test run that a signal ends gives no verdict: the check says so and ends with the code of a check that could not run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* changed(BASE, withProductAnd(["process.kill(process.pid, \"SIGKILL\")", ADDS_ZERO]))
    const temporary = yield* temporaryDirectory
    const { ending, out, err } = yield* checkIn(repository.root, { base: "HEAD^", environment: { TMPDIR: temporary } })
    expect({ ending, out }).toEqual({ ending: COULD_NOT_CHECK, out: "" })
    expect(err.split("\n").at(-2)).toBe("The test run on the old source was ended by SIGKILL, so nothing is known about the tests.")
    expect(yield* fs.readDirectory(temporary)).toEqual([])
  }), SLOW)

live("a title that a loop builds is read by its fixed parts, and a test in a group and in a branch is read", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([
      "for (const value of [1, 2]) {",
      "  test(`adds ${value} to itself (${value} + ${value})`, () => { expect(Source.sum(value, value)).toBe(2 * value) })",
      "}",
      "describe(\"the product\", () => {",
      "  if (process.pid > 0) test(\"multiplies in a group\", () => { expect(Reflect.get(Source, \"product\")(2, 3)).toBe(6) })",
      "  else test(\"is never registered\", () => {})",
      "})"
    ]))
    expect(yield* check(repository.root)).toEqual({
      ending: FOUND,
      out: said([
        heading(repository),
        "",
        THESE_PASS,
        "  added tests/sum.test.ts: adds 1 to itself (1 + 1)",
        "  added tests/sum.test.ts: adds 2 to itself (2 + 2)",
        "",
        HOW_TO_MARK,
        "  Passes on the old source: tests/sum.test.ts: adds 1 to itself (1 + 1)",
        "  Passes on the old source: tests/sum.test.ts: adds 2 to itself (2 + 2)",
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies in a group",
        "",
        THESE_ARE_NOT_FOUND,
        "  added tests/sum.test.ts:9: is never registered"
      ])
    })
  }), SLOW)

live("a test with a computed title is listed as unknown, a test that a function of the file registers is not read, and a skipped test is listed as skipped", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([
      "const NAME = \"named by a constant\"",
      "test(NAME, () => { expect(Source.sum(1, 1)).toBe(2) })",
      "const registered = (value: number) => test(\"registered by a function\", () => { expect(Source.sum(value, 0)).toBe(value) })",
      "registered(1)",
      "test.skip(\"needs another host\", () => { expect(Source.sum(1, 1)).toBe(2) })"
    ]))
    expect(yield* check(repository.root)).toEqual({
      ending: PASSED,
      out: said([
        heading(repository),
        "",
        THESE_ARE_SKIPPED,
        "  added tests/sum.test.ts: needs another host",
        "",
        THESE_ARE_NOT_FOUND,
        "  added tests/sum.test.ts:5: NAME"
      ])
    })
  }), SLOW)

live("the old source is that of the merge base of the named commit and HEAD, not that of the named commit", () =>
  Effect.gen(function*() {
    const repository = yield* repositoryWith(BASE)
    yield* git(repository.root, ["checkout", "--quiet", "-b", "work"])
    const head = yield* committed(repository.root, withProductAnd([MULTIPLIES]))
    yield* git(repository.root, ["checkout", "--quiet", "main"])
    yield* committed(repository.root, { files: { "src/sum.ts": SUM_AND_PRODUCT } })
    yield* git(repository.root, ["checkout", "--quiet", "work"])
    const { ending, out } = yield* checkIn(repository.root, { base: "main" })
    expect({ ending, out }).toEqual({
      ending: PASSED,
      out: said([heading({ base: repository.base, head }), "", THESE_FAIL, "  added tests/sum.test.ts: multiplies two numbers"])
    })
  }), SLOW)

live("the check works in a clone that holds only the merge commit of a pull request and its two parents, with the first parent as the base", () =>
  Effect.gen(function*() {
    const repository = yield* repositoryWith(BASE)
    yield* git(repository.root, ["checkout", "--quiet", "-b", "work"])
    yield* committed(repository.root, withProductAnd([ADDS_ZERO, MULTIPLIES]))
    yield* git(repository.root, ["checkout", "--quiet", "main"])
    const base = yield* committed(repository.root, { files: { "README.md": ["A change of the base branch after the pull request started."] } })
    yield* git(repository.root, ["merge", "--quiet", "--no-ff", "--message", "merge", "work"])
    const head = yield* git(repository.root, ["rev-parse", "--short", "HEAD"])
    const clone = yield* temporaryDirectory
    yield* git(clone, ["clone", "--quiet", "--depth", "2", `file://${repository.root}`, "."])
    expect(yield* git(clone, ["rev-list", "--count", "HEAD"])).toBe("3")
    const { ending, out } = yield* checkIn(clone, { base: "HEAD^1" })
    expect({ ending, out }).toEqual({
      ending: FOUND,
      out: said([
        heading({ base, head }),
        "",
        THESE_PASS,
        "  added tests/sum.test.ts: adds zero",
        "",
        HOW_TO_MARK,
        "  Passes on the old source: tests/sum.test.ts: adds zero",
        "",
        THESE_FAIL,
        "  added tests/sum.test.ts: multiplies two numbers"
      ])
    })
  }), SLOW)

live("the copy that the tests run in has src/ of the base, every other file of the change and the packages of the repository, which stay when the copy goes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* repositoryWith({
      ...BASE,
      ".gitignore": ["node_modules/"],
      "src/removed.ts": ["export const removed = 1"],
      "tests/support/values.ts": ["export const value = \"of the base\""],
      "scripts/tool.ts": ["export const tool = \"of the base\""]
    })
    yield* fs.makeDirectory(join(repository.root, "node_modules/fixture-package"), { recursive: true })
    yield* fs.writeFileString(join(repository.root, "node_modules/fixture-package/package.json"), JSON.stringify({ name: "fixture-package", main: "index.js" }))
    yield* fs.writeFileString(join(repository.root, "node_modules/fixture-package/index.js"), "module.exports = { installed: true }\n")
    const head = yield* committed(repository.root, {
      removed: ["src/removed.ts"],
      files: {
        "src/sum.ts": SUM_AND_PRODUCT,
        "src/added.ts": ["export const added = 1"],
        "tests/support/values.ts": ["export const value = \"of the change\""],
        "scripts/tool.ts": ["export const tool = \"of the change\""],
        "tests/copy.test.ts": [
          "import { expect, test } from \"bun:test\"",
          "import { existsSync } from \"node:fs\"",
          "import { join } from \"node:path\"",
          "import { installed } from \"fixture-package\"",
          "import { tool } from \"../scripts/tool\"",
          "import * as Source from \"../src/sum\"",
          "import { value } from \"./support/values\"",
          "const here = (path: string) => existsSync(join(import.meta.dir, \"..\", path))",
          "test(\"sees the old source and the new files\", () => {",
          "  expect([here(\"src/removed.ts\"), here(\"src/added.ts\"), Object.keys(Source)]).toEqual([true, false, [\"sum\"]])",
          "  expect([value, tool, installed, here(\".git\")]).toEqual([\"of the change\", \"of the change\", true, false])",
          "  expect(process.env[\"CI\"]).toBe(\"true\")",
          "})"
        ]
      }
    })
    expect(yield* check(repository.root, { environment: { CI: "false" } })).toEqual({
      ending: FOUND,
      out: said([
        heading({ base: repository.base, head }),
        "",
        THESE_PASS,
        "  added tests/copy.test.ts: sees the old source and the new files",
        "",
        HOW_TO_MARK,
        "  Passes on the old source: tests/copy.test.ts: sees the old source and the new files"
      ])
    })
    expect([...(yield* fs.readDirectory(join(repository.root, "node_modules/fixture-package")))].sort()).toEqual(["index.js", "package.json"])
  }), SLOW)

live("the check changes nothing in the repository, also when it starts in a directory below the root, and it removes its copy", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* changed(BASE, withProductAnd([ADDS_ZERO, MULTIPLIES]))
    const temporary = yield* temporaryDirectory
    const before = yield* git(repository.root, ["status", "--porcelain", "--ignored"])
    const fromTheRoot = yield* check(repository.root, { environment: { TMPDIR: temporary } })
    const fromBelow = yield* check(join(repository.root, "tests"), { environment: { TMPDIR: temporary } })
    expect(fromTheRoot.ending).toEqual(FOUND)
    expect(fromBelow).toEqual(fromTheRoot)
    expect(yield* git(repository.root, ["status", "--porcelain", "--ignored"])).toBe(before)
    expect(before).toBe("")
    const worktrees = (yield* git(repository.root, ["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree "))
    expect(worktrees).toEqual([`worktree ${repository.root}`])
    expect(yield* fs.readDirectory(temporary)).toEqual([])
  }), SLOW)

live("changes that are in no commit are not read, and the report says so", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* changed(BASE, withProductAnd([MULTIPLIES]))
    yield* fs.writeFileString(join(repository.root, "tests/sum.test.ts"), `${[...IMPORTS, ADDS, ADDS_ZERO, MULTIPLIES].join("\n")}\n`)
    expect(yield* check(repository.root)).toEqual({
      ending: PASSED,
      out: said([NOT_COMMITTED, "", heading(repository), "", THESE_FAIL, "  added tests/sum.test.ts: multiplies two numbers"])
    })
  }), SLOW)

live("the check refuses to run without a base commit, with a name that is no commit, with a commit of another history, in a repository without a commit, and outside a Git work tree", () =>
  Effect.gen(function*() {
    const repository = yield* changed(BASE, withProductAnd([ADDS_ZERO]))
    const withoutCommit = yield* temporaryDirectory
    yield* git(withoutCommit, ["init", "--quiet"])
    yield* git(repository.root, ["checkout", "--quiet", "--orphan", "other"])
    yield* committed(repository.root, { files: {} })
    yield* git(repository.root, ["checkout", "--quiet", "main"])
    const refusals = [
      yield* checkIn(repository.root, {}),
      yield* checkIn(repository.root, { base: "no-such-branch" }),
      yield* checkIn(repository.root, { base: "other" }),
      yield* checkIn(withoutCommit, { base: "HEAD^" }),
      yield* checkIn(yield* temporaryDirectory, { base: "HEAD^" })
    ]
    expect(refusals).toEqual([
      { ending: COULD_NOT_CHECK, out: "", err: "Usage: bun scripts/new-tests-on-base.ts <base commit>\n" },
      { ending: COULD_NOT_CHECK, out: "", err: "\"no-such-branch\" names no commit of this repository.\n" },
      { ending: COULD_NOT_CHECK, out: "", err: "\"other\" and HEAD have no commit in common.\n" },
      { ending: COULD_NOT_CHECK, out: "", err: "This repository has no commit.\n" },
      { ending: COULD_NOT_CHECK, out: "", err: "This directory is in no Git work tree. Run the check in the work tree of the repository.\n" }
    ])
  }), SLOW)
