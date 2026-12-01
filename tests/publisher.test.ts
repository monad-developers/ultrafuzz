import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { basename, join } from "node:path"
import { Effect, Fiber, FileSystem, Layer, PlatformError, Schedule } from "effect"
import { Git } from "../src/git"
import { GitHubCli, type PullRequest, type PullRequestCreation } from "../src/github"
import { CommandFailed } from "../src/host-command"
import { mergedResultsDiffer, Publisher } from "../src/publish"
import { Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { isTrustedAsRecordToPublish } from "./support/publication"

const ID = "20261103-120000-aabbccdd"
const BRANCH = `ultrafuzz/${ID}`
const RUN_DIRECTORY = `attempts/baseline/runs/${ID}`

const live = it.liveLayer(Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer))

const recordOfRun = (): RunRecord => {
  const record = { id: ID, label: "baseline", publication: { state: "pending", repository: "owner/results", branch: BRANCH, path: RUN_DIRECTORY, pr_url: null } }
  if (!isTrustedAsRecordToPublish(record)) throw new TypeError("The record of the test lacks what the publisher reads.")
  return record
}

const fixtureGit = Effect.fn("fixtureGit")(function*(args: ReadonlyArray<string>, cwd: string) {
  const subprocess = yield* Subprocess
  const result = yield* subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) return yield* Effect.die(new Error(result.stderr))
  return result.stdout
})

const pull = (number: number, status: PullRequest["status"] = "open", baseBranch = "main"): PullRequest => ({
  number,
  url: `https://github.com/owner/results/pull/${number}`,
  status,
  baseBranch
})

interface Script {
  readonly defaultBranch?: string
  readonly view?: Effect.Effect<void, CommandFailed>
  readonly clone?: Effect.Effect<void, CommandFailed>
  readonly pullsAtEachLookup?: ReadonlyArray<ReadonlyArray<PullRequest>>
  readonly creation?: PullRequestCreation
  readonly removalOfTheTemporaryDirectory?: "refused"
}

const whoseRemovalOfATemporaryDirectoryIsRefused = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
  ...fs,
  remove: (path, options) =>
    basename(path).startsWith("ultrafuzz-publish-")
      ? Effect.fail(PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "remove",
        pathOrDescriptor: path,
        cause: Object.assign(new Error(`EACCES: permission denied, rm '${path}'`), { code: "EACCES" })
      }))
      : fs.remove(path, options)
})

const resultsRepository = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-publisher-test-" })
  const remote = join(root, "remote.git")
  const seed = join(root, "seed")
  const packageDirectory = join(root, "package")
  const temporary = join(root, "tmp")
  for (const directory of [seed, packageDirectory, temporary]) yield* fs.makeDirectory(directory)
  yield* fixtureGit(["init", "--bare", "--initial-branch=main", remote], root)
  yield* fixtureGit(["init", "--initial-branch=main"], seed)
  yield* fs.writeFileString(join(seed, "README.md"), "Private results\n")
  yield* fixtureGit(["add", "README.md"], seed)
  yield* fixtureGit(["commit", "-m", "Initialize"], seed)
  yield* fixtureGit(["push", remote, "main"], seed)
  yield* fs.writeFileString(join(packageDirectory, "report.md"), "Report one\n")
  yield* withEnvironment({ TMPDIR: temporary })

  const publishWith = (script: Script = {}) => {
    const calls: Array<string> = []
    const lookups = { count: 0 }
    const called = (name: string) =>
      Effect.sync(() => {
        calls.push(name)
      })
    const gh = Layer.succeed(
      GitHubCli,
      GitHubCli.of({
        viewRepository: () =>
          called("view").pipe(Effect.andThen(script.view ?? Effect.void), Effect.as({ isPrivate: true, defaultBranch: script.defaultBranch ?? "main" })),
        cloneWithoutCheckout: ({ destination }) =>
          called("clone").pipe(
            Effect.andThen(script.clone ?? Effect.void),
            Effect.andThen(Effect.orDie(subprocess.run(["git", "clone", "--no-checkout", remote, destination]))),
            Effect.asVoid
          ),
        pullRequestsNewestFirst: () =>
          called("list").pipe(Effect.map(() => {
            const answers = script.pullsAtEachLookup ?? [[]]
            return [...(answers[Math.min(lookups.count++, answers.length - 1)] ?? [])]
          })),
        reopenPullRequest: ({ number }) => called(`reopen ${number}`),
        createPullRequest: ({ base, title, bodyFile }) =>
          Effect.gen(function*() {
            calls.push(`create ${title} onto ${base}: ${yield* Effect.orDie(fs.readFileString(bodyFile))}`)
            return script.creation ?? { _tag: "Created", url: pull(1).url }
          })
      })
    )
    return Effect.flatMap(Publisher, (publisher) => publisher.publish({ record: recordOfRun(), packageDirectory })).pipe(
      Effect.provide(Layer.provide(
        Publisher.layer,
        Layer.mergeAll(gh, Layer.succeed(FileSystem.FileSystem, script.removalOfTheTemporaryDirectory === "refused" ? whoseRemovalOfATemporaryDirectoryIsRefused(fs) : fs))
      )),
      Effect.match({
        onSuccess: (pullRequest) => ({ answer: pullRequest.pr_url, calls }),
        onFailure: (failure) => ({ answer: `${failure._tag}: ${failure.message}`, calls })
      })
    )
  }
  const onBranch = (path: string) => fixtureGit(["show", `${BRANCH}:${RUN_DIRECTORY}/${path}`], remote)
  return { root, packageDirectory, publishWith, onBranch, leftInTemporary: fs.readDirectory(temporary) }
})

const verbs = (calls: ReadonlyArray<string>): ReadonlyArray<string> => calls.map((call) => call.split(" ")[0] ?? "")

live("a first publication pushes the package to the branch of the run, opens a pull request and leaves no temporary directory", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const first = yield* results.publishWith()
    expect(first.answer).toBe("https://github.com/owner/results/pull/1")
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
    expect(JSON.parse(yield* results.onBranch(".ultrafuzz-files.json"))).toEqual({ schema: "ultrafuzz.files.v1", run_id: ID, files: ["report.md"] })
    expect(first.calls).toEqual([
      "view",
      "clone",
      "list",
      "list",
      `create Run ${ID}: baseline onto main: Results for run \`${ID}\`, grouped under \`baseline\`.\n\nThe run record, report, prompt, usage and retained evidence are in \`${RUN_DIRECTORY}/\`. External evaluation files can be added alongside them.\n`,
      "list"
    ])
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a pull request that another collector opened between the lookup and the creation is used, and the refused creation is no failure", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const published = yield* results.publishWith({
      pullsAtEachLookup: [[], [], [pull(9)]],
      creation: { _tag: "Refused", output: "a pull request for this branch already exists\n" }
    })
    expect(published.answer).toBe("https://github.com/owner/results/pull/9")
    expect(verbs(published.calls)).toEqual(["view", "clone", "list", "list", "create", "list"])
  }))

live("a refused creation with no pull request afterwards fails with what gh said, and a creation without a URL asks for a new collection", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const refused = yield* results.publishWith({ creation: { _tag: "Refused", output: "pull request create failed: no commits\n" } })
    expect(refused.answer).toBe("PublicationFailed: Result PR creation failed: pull request create failed: no commits\n")
    const silent = yield* results.publishWith({ creation: { _tag: "AnsweredWithoutUrl" } })
    expect(silent.answer).toBe("PublicationFailed: GitHub did not return a result PR URL; retry collection to look it up")
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a closed pull request is opened again, and one that was merged after the push is a failure that a new collection can check", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* results.publishWith()
    const reopened = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "closed")]] })
    expect([reopened.answer, reopened.calls]).toEqual(["https://github.com/owner/results/pull/7", ["view", "clone", "list", "list", "reopen 7"]])
    yield* fs.writeFileString(join(results.packageDirectory, "report.md"), "Report two\n")
    const merged = yield* results.publishWith({ pullsAtEachLookup: [[pull(7)], [pull(7, "merged")]] })
    expect(merged.answer).toBe("PublicationFailed: Results PR was merged during publication; recollect to verify the merged artifacts")
    expect(yield* results.onBranch("report.md")).toBe("Report two\n")
  }))

live("a merged pull request with other files than the package fails as ResultsMerged with the address of the request", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const merged = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "merged")]] })
    expect([merged.answer, merged.calls]).toEqual([
      `ResultsMerged: Results for ${ID} were already merged; these artifacts differ. Preserve the merged result and publish a new run.`,
      ["view", "clone", "list"]
    ])
    expect(mergedResultsDiffer({ id: ID, pr_url: pull(7).url })).toMatchObject({ _tag: "ResultsMerged", name: "ResultsMerged", pr_url: pull(7).url })
    expect(mergedResultsDiffer({ id: ID }).pr_url).toBeUndefined()
  }))

const remoteRefusesEachPushSaying = Effect.fn("remoteRefusesEachPushSaying")(function*(root: string, sentence: string) {
  const fs = yield* FileSystem.FileSystem
  const hook = join(root, "remote.git/hooks/pre-receive")
  yield* fs.writeFileString(hook, `#!/bin/sh\necho '${sentence}' >&2\nexit 1\n`)
  yield* fs.chmod(hook, 0o755)
})

live("a push that is refused in the words of a competing push is tried three times in all and then fails with what git said", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* remoteRefusesEachPushSaying(results.root, "non-fast-forward")
    const refused = yield* results.publishWith()
    expect(refused.answer).toStartWith("PublicationFailed: Result publication push failed: ")
    expect(refused.answer).toContain("remote: non-fast-forward")
    expect(refused.calls).toEqual(["view", "clone", "list", "list", "list"])
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a push that is refused in other words is not tried again", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* remoteRefusesEachPushSaying(results.root, "the disk of the remote is full")
    const refused = yield* results.publishWith()
    expect(refused.answer).toStartWith("PublicationFailed: Result publication push failed: ")
    expect(refused.answer).toContain("remote: the disk of the remote is full")
    expect(refused.calls).toEqual(["view", "clone", "list"])
  }))

live("a merged pull request is compared with the branch that it was merged into, which need not be the default branch", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const remote = join(results.root, "remote.git")
    yield* results.publishWith()
    yield* fixtureGit(["branch", "release", BRANCH], remote)
    const sameFilesOnRelease = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "merged", "release")]] })
    expect([sameFilesOnRelease.answer, sameFilesOnRelease.calls]).toEqual(["https://github.com/owner/results/pull/7", ["view", "clone", "list"]])
  }))

live("a pull request whose branch is gone from the remote is built on the head that GitHub keeps for the request", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    const remote = join(results.root, "remote.git")
    yield* results.publishWith()
    const headOfTheRequest = (yield* fixtureGit(["rev-parse", BRANCH], remote)).trim()
    yield* fixtureGit(["update-ref", "refs/pull/5/head", headOfTheRequest], remote)
    yield* fixtureGit(["update-ref", "-d", `refs/heads/${BRANCH}`], remote)
    yield* fs.writeFileString(join(results.packageDirectory, "report.md"), "Report two\n")
    const published = yield* results.publishWith({ pullsAtEachLookup: [[pull(5)]] })
    expect([published.answer, published.calls]).toEqual(["https://github.com/owner/results/pull/5", ["view", "clone", "list", "list"]])
    expect((yield* fixtureGit(["rev-parse", `${BRANCH}^`], remote)).trim()).toBe(headOfTheRequest)
    expect(yield* results.onBranch("report.md")).toBe("Report two\n")
  }))

live("a link in the results repository at the place of a file of the package is refused, and nothing is written through it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    const seed = join(results.root, "seed")
    yield* fs.makeDirectory(join(seed, RUN_DIRECTORY), { recursive: true })
    yield* fs.symlink("../../../../README.md", join(seed, RUN_DIRECTORY, "report.md"))
    yield* fixtureGit(["add", "."], seed)
    yield* fixtureGit(["commit", "-m", "A link where the report goes"], seed)
    yield* fixtureGit(["push", join(results.root, "remote.git"), "main"], seed)
    const refused = yield* results.publishWith()
    expect(refused.answer).toBe(`PublicationFailed: Unsafe repository path: ${RUN_DIRECTORY}/report.md`)
    expect(yield* fixtureGit(["ls-remote", "--heads", join(results.root, "remote.git")], results.root)).not.toContain(BRANCH)
  }))

live("a git command that fails in a publication is reported as 'git -c failed' with its exit code", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const failed = yield* results.publishWith({ defaultBranch: "a-branch-that-the-remote-does-not-have" })
    expect(failed.answer).toStartWith("PublicationFailed: git -c failed (128): fatal: couldn't find remote ref a-branch-that-the-remote-does-not-have")
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a failure before the clone is given whole; a failure from the clone on keeps its last 3000 characters, without a secret of the environment", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* withEnvironment({ ULTRAFUZZ_PUBLISHER_TEST_TOKEN: "a-secret-of-the-test" })
    const long = `${"x".repeat(4000)} a-secret-of-the-test`
    const early = yield* results.publishWith({ view: Effect.fail(new CommandFailed({ message: long })) })
    expect([early.answer, early.calls]).toEqual([`PublicationFailed: ${long}`, ["view"]])
    const late = yield* results.publishWith({ clone: Effect.fail(new CommandFailed({ message: long })) })
    expect([late.answer, late.calls]).toEqual([`PublicationFailed: ${"x".repeat(2989)} [REDACTED]`, ["view", "clone"]])
  }))

live("a temporary directory that cannot be removed replaces neither the pull request of a publication nor the failure of one: the directory stays", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const published = yield* results.publishWith({ removalOfTheTemporaryDirectory: "refused" })
    expect(published.answer).toBe("https://github.com/owner/results/pull/1")
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
    expect(yield* results.leftInTemporary).toHaveLength(1)
    const silent = yield* results.publishWith({ removalOfTheTemporaryDirectory: "refused", creation: { _tag: "AnsweredWithoutUrl" } })
    expect(silent.answer).toBe("PublicationFailed: GitHub did not return a result PR URL; retry collection to look it up")
    expect(yield* results.leftInTemporary).toHaveLength(2)
  }))

live("an interrupted publication removes its temporary directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    const fiber = yield* Effect.forkChild(results.publishWith({ clone: Effect.never }))
    yield* fs.readDirectory(join(results.root, "tmp")).pipe(Effect.repeat({ until: (made) => made.length === 1, schedule: Schedule.spaced("10 millis") }))
    yield* Fiber.interrupt(fiber)
    expect(yield* results.leftInTemporary).toEqual([])
  }))
