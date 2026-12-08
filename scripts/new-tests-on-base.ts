import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Outcome, testRunOf } from "./junit-report"
import { keyOf, names, type Registration, registrationsIn, written } from "./test-registrations"

type Kind = "added" | "changed"

type State = Outcome | "not loaded" | "not found"

interface Judged {
  readonly kind: Kind
  readonly state: State
  readonly test: string
}

interface Answer {
  readonly code: number
  readonly out: string
  readonly err: string
}

const USAGE = "Usage: bun scripts/new-tests-on-base.ts <base commit>"
const SOURCE = "src"
const TESTS = "tests"
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/
const MARK = "Passes on the old source: "
const MARK_LINE = new RegExp(`^(?:[-*+] )?${MARK}(\\S+: .+)$`)
const TEXT_OF_THE_PULL_REQUEST = "PULL_REQUEST_TEXT"
const FOUND = 1
const COULD_NOT_CHECK = 2

const refuse: (sentence: string) => never = (sentence) => {
  process.stderr.write(`${sentence}\n`)
  process.exit(COULD_NOT_CHECK)
}

const say = (lines: ReadonlyArray<string>): void => {
  process.stdout.write(lines.map((line) => `${line}\n`).join(""))
}

const gitIn = (directory: string) => (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): Answer => {
  const asked = Bun.spawnSync(["git", "-C", directory, ...args], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  return { code: asked.exitCode, out: asked.stdout.toString(), err: asked.stderr.toString() }
}

const [named] = process.argv.slice(2)
if (named === undefined) refuse(USAGE)

const topLevel = gitIn(process.cwd())(["rev-parse", "--show-toplevel"])
if (topLevel.code !== 0) refuse("This directory is in no Git work tree. Run the check in the work tree of the repository.")
const root = topLevel.out.replace(/\n$/, "")
const git = gitIn(root)

const answerOf = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): string => {
  const answer = git(args, env)
  if (answer.code !== 0) refuse(`git ${args.join(" ")} failed: ${answer.err.trim()}`)
  return answer.out
}

const commitOf = (name: string): string | undefined => {
  const answer = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`])
  return answer.code === 0 ? answer.out.trim() : undefined
}

const head = commitOf("HEAD") ?? refuse("This repository has no commit.")
const start = commitOf(named) ?? refuse(`"${named}" names no commit of this repository.`)
const mergeBase = git(["merge-base", start, head])
if (mergeBase.code !== 0) refuse(`"${named}" and HEAD have no commit in common.`)
const base = mergeBase.out.trim()

const shortOf = (commit: string): string => answerOf(["rev-parse", "--short", commit]).trim()

const uncommitted = answerOf(["status", "--porcelain", "--", SOURCE, TESTS]) === ""
  ? []
  : [`This work tree has changes under ${SOURCE}/ or ${TESTS}/ that are in no commit. The check does not read them.`, ""]

const pathsWithStatus = (statuses: string): ReadonlyArray<string> =>
  answerOf(["diff", "--no-renames", "--name-only", "-z", `--diff-filter=${statuses}`, base, head, "--", TESTS])
    .split("\0")
    .filter((path) => TEST_FILE.test(path))

const registrationsAt = (commit: string, paths: ReadonlyArray<string>): ReadonlyArray<Registration> =>
  paths.flatMap((path) => registrationsIn({ path, text: answerOf(["show", `${commit}:${path}`]) }))

const kindIn = (earlier: ReadonlyArray<Registration>, later: ReadonlyArray<Registration>) => (test: Registration): Kind | "same" => {
  const stays = (old: Registration): boolean => later.some((now) => now.file === old.file && now.text === old.text)
  const withThisTitle = earlier.filter((old) => keyOf(old.title) === keyOf(test.title) && (old.file === test.file || !stays(old)))
  if (withThisTitle.length === 0) return "added"
  return withThisTitle.some((old) => old.text === test.text) ? "same" : "changed"
}

const copyWithTheOldSource = (scratch: string): string => {
  const tree = join(scratch, "tree")
  const checkOut = (index: string, treeish: ReadonlyArray<string>): void => {
    const env = { GIT_INDEX_FILE: join(scratch, index) }
    answerOf(["read-tree", ...treeish], env)
    answerOf(["checkout-index", "--all", `--prefix=${tree}/`], env)
  }
  mkdirSync(tree)
  checkOut("index-of-the-change", [head])
  rmSync(join(tree, SOURCE), { recursive: true, force: true })
  if (git(["rev-parse", "--verify", "--quiet", `${base}:${SOURCE}`]).code === 0) checkOut("index-of-the-base", [`--prefix=${SOURCE}/`, `${base}:${SOURCE}`])
  if (existsSync(join(root, "node_modules"))) symlinkSync(join(root, "node_modules"), join(tree, "node_modules"))
  return tree
}

const judgedOn = (scratch: string, tests: ReadonlyArray<Registration & { readonly kind: Kind }>): ReadonlyArray<Judged> => {
  const report = join(scratch, "report.xml")
  const files = [...new Set(tests.map((test) => test.file))]
  const ran = Bun.spawnSync([process.execPath, "test", "--reporter=junit", `--reporter-outfile=${report}`, ...files.map((file) => `./${file}`)], {
    cwd: copyWithTheOldSource(scratch),
    env: { ...process.env, CI: "true" },
    stdout: process.stderr.fd,
    stderr: "inherit"
  })
  if (ran.signalCode !== undefined) refuse(`The test run on the old source was ended by ${ran.signalCode}, so nothing is known about the tests.`)
  const run = testRunOf(existsSync(report) ? readFileSync(report, "utf8") : "")
  return tests.flatMap((test): ReadonlyArray<Judged> => {
    if (!run.loadedFiles.has(test.file)) return [{ kind: test.kind, state: "not loaded", test: `${test.file}: ${written(test.title)}` }]
    const cases = run.cases.filter((one) => one.file === test.file && names(test.title, one.name))
    if (cases.length === 0) return [{ kind: test.kind, state: "not found", test: `${test.file}:${test.line}: ${written(test.title)}` }]
    return cases.map((one) => ({ kind: test.kind, state: one.outcome, test: `${one.file}: ${one.name}` }))
  })
}

const section = (heading: string, lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.length === 0 ? [] : ["", heading, ...[...new Set(lines)].map((line) => `  ${line}`)]

const marksIn = (text: string): ReadonlyArray<string> => text.split("\n").flatMap((line) => MARK_LINE.exec(line.trim())?.[1] ?? [])

const marksOfNoTest = (marks: ReadonlyArray<string>): ReadonlyArray<string> =>
  section("These lines of the pull request text name no new or changed test that passes on the old source. Remove them:", marks.map((mark) => `${MARK}${mark}`))

const checked = (): number => {
  const title = `New and changed tests of ${shortOf(head)} on ${SOURCE}/ of ${shortOf(base)}`
  if (git(["diff", "--quiet", base, head, "--", SOURCE]).code === 0) {
    say([...uncommitted, `${title}: the change touches no file under ${SOURCE}/, so there is nothing to check.`])
    return 0
  }
  const later = registrationsAt(head, pathsWithStatus("AM"))
  const kindOf = kindIn(registrationsAt(base, pathsWithStatus("MD")), later)
  const tests = later.flatMap((test) => {
    const kind = kindOf(test)
    return kind === "same" ? [] : [{ ...test, kind }]
  })
  const marked = marksIn(process.env[TEXT_OF_THE_PULL_REQUEST] ?? "")
  if (tests.length === 0) {
    say([...uncommitted, `${title}: the change adds or changes no test under ${TESTS}/, so there is nothing to run.`, ...marksOfNoTest(marked)])
    return marked.length > 0 ? FOUND : 0
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ultrafuzz-old-source-")))
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true }))
  const judged = judgedOn(scratch, tests)
  const passed = judged.filter((one) => one.state === "passed")
  const withoutMark = passed.filter((one) => !marked.includes(one.test))
  const withoutTest = marked.filter((mark) => !passed.some((one) => one.test === mark))
  const inState = (state: State): ReadonlyArray<string> => judged.filter((one) => one.state === state).map((one) => `${one.kind} ${one.test}`)
  say([
    ...uncommitted,
    title,
    ...section(`These tests pass on the old source. Such a test proves nothing about the change of ${SOURCE}/:`, withoutMark.map((one) => `${one.kind} ${one.test}`)),
    ...section("A test may pass there by intent. Then say so in the text of the pull request, with one line for each test:", withoutMark.map((one) => `${MARK}${one.test}`)),
    ...marksOfNoTest(withoutTest),
    ...section("These tests pass on the old source, and the text of the pull request says so:", passed.filter((one) => marked.includes(one.test)).map((one) => `${one.kind} ${one.test}`)),
    ...section("These tests fail on the old source:", inState("failed")),
    ...section("These tests did not run, because their file does not load with the old source. That shows that the file needs the change, and not that an assertion does:", inState("not loaded")),
    ...section("These tests are skipped on this host:", inState("skipped")),
    ...section("These tests are not in the report of the test run, so nothing is known about them:", inState("not found"))
  ])
  return withoutMark.length > 0 || withoutTest.length > 0 ? FOUND : 0
}

process.exitCode = checked()
