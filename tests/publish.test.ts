import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { basename, join } from "node:path"
import { Effect, Fiber, FileSystem, Layer, PlatformError, Schedule } from "effect"
import { TestConsole } from "effect/testing"
import { Git } from "../src/git"
import { GitHubCli, type PullRequest, type PullRequestCreation } from "../src/github"
import { CommandFailed } from "../src/host-command"
import { Publisher } from "../src/publish"
import { Subprocess } from "../src/subprocess"
import type { RunRecord } from "../src/types"
import * as it from "./support/effect"
import { fakeTool, withEnvironment } from "./support/host-tools"
import { listedLastNameFirst } from "./support/listing"
import { isTrustedAsRecordToPublish } from "./support/publication"

const ID = "20261103-120000-aabbccdd"
const BRANCH = `ultrafuzz/${ID}`
const RUN_DIRECTORY = `attempts/baseline/runs/${ID}`

const REAL_GIT = Bun.which("git") ?? "git"

const live = it.liveLayer(Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer, TestConsole.layer))

const SOURCE = "https://github.com/owner/source"

const recordOfRun = (script: Script): RunRecord => {
  const record = {
    id: ID,
    label: "baseline",
    source: { repository: script.source ?? SOURCE, commit: "a".repeat(40) },
    publication: {
      state: "pending",
      repository: script.repository === undefined ? "owner/results" : script.repository,
      branch: script.branch ?? BRANCH,
      path: RUN_DIRECTORY,
      pr_url: null
    }
  }
  if (!isTrustedAsRecordToPublish(record)) throw new TypeError("The record of the test lacks what the publisher reads.")
  return record
}

const fixtureGit = Effect.fn("fixtureGit")(function*(args: ReadonlyArray<string>, cwd: string) {
  const subprocess = yield* Subprocess
  const result = yield* subprocess.run([REAL_GIT, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd })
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
  readonly repository?: string | null
  readonly source?: string
  readonly branch?: string
  readonly nameOnGitHub?: string
  readonly isPrivate?: boolean
  readonly defaultBranch?: string
  readonly view?: Effect.Effect<void, CommandFailed>
  readonly clone?: Effect.Effect<void, CommandFailed>
  readonly pullsAtEachLookup?: ReadonlyArray<ReadonlyArray<PullRequest>>
  readonly creation?: PullRequestCreation
  readonly removalOfTheTemporaryDirectory?: "refused"
  readonly files?: FileSystem.FileSystem
}

const keepingItsTemporaryDirectories = (fs: FileSystem.FileSystem): FileSystem.FileSystem => ({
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
          called("view").pipe(
            Effect.andThen(script.view ?? Effect.void),
            Effect.as({ isPrivate: script.isPrivate ?? true, defaultBranch: script.defaultBranch ?? "main", nameWithOwner: script.nameOnGitHub ?? "owner/results" })
          ),
        cloneWithoutCheckout: ({ destination }) =>
          called("clone").pipe(
            Effect.andThen(script.clone ?? Effect.void),
            Effect.andThen(Effect.orDie(subprocess.run([REAL_GIT, "clone", "--no-checkout", remote, destination]))),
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
    const record = recordOfRun(script)
    return Effect.flatMap(Publisher, (publisher) => publisher.publish({ record, packageDirectory })).pipe(
      Effect.provide(Layer.provide(
        Publisher.layer,
        Layer.mergeAll(gh, Layer.succeed(FileSystem.FileSystem, script.removalOfTheTemporaryDirectory === "refused" ? keepingItsTemporaryDirectories(fs) : script.files ?? fs))
      )),
      Effect.match({
        onSuccess: (pullRequest) => ({ answer: pullRequest.pr_url, calls, failure: undefined }),
        onFailure: (failure) => ({ answer: `${failure._tag}: ${failure.message}`, calls, failure })
      })
    )
  }
  const onBranch = (path: string) => fixtureGit(["show", `${BRANCH}:${RUN_DIRECTORY}/${path}`], remote)
  const filesOnBranch = Effect.map(fixtureGit(["ls-tree", "-r", "--name-only", BRANCH], remote), (names) => names.trim().split("\n"))
  const headOf = (ref: string) => fixtureGit(["rev-parse", ref], remote)
  const pushFromSeed = Effect.fn("pushFromSeed")(function*(ref: string) {
    yield* fixtureGit(["add", "."], seed)
    yield* fixtureGit(["commit", "-m", "A commit of the test"], seed)
    yield* fixtureGit(["push", remote, `HEAD:refs/heads/${ref}`], seed)
  })
  return { root, remote, seed, packageDirectory, publishWith, onBranch, filesOnBranch, headOf, pushFromSeed, leftInTemporary: fs.readDirectory(temporary) }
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

live("a merged pull request with the files of the package gives its address; with other files the publication fails as ResultsMerged with that address, and the branch it was merged into does not move", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* results.publishWith()
    yield* fixtureGit(["fetch", results.remote, BRANCH], results.seed)
    yield* fixtureGit(["merge", "--ff-only", "FETCH_HEAD"], results.seed)
    yield* fixtureGit(["push", results.remote, "main"], results.seed)
    yield* fixtureGit(["push", results.remote, "--delete", BRANCH], results.seed)
    const unchanged = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "merged")]] })
    expect([unchanged.answer, unchanged.calls]).toEqual([pull(7).url, ["view", "clone", "list"]])
    const head = yield* results.headOf("main")
    yield* fs.writeFileString(join(results.packageDirectory, "report.md"), "Changed report\n")
    const changed = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "merged")]] })
    expect([changed.answer, changed.calls]).toEqual([
      `ResultsMerged: Results for ${ID} were already merged; these artifacts differ. Preserve the merged result and publish a new run.`,
      ["view", "clone", "list"]
    ])
    expect(changed.failure).toMatchObject({ _tag: "ResultsMerged", name: "ResultsMerged", pr_url: pull(7).url })
    expect(yield* results.headOf("main")).toBe(head)
  }))

const remoteRefusesEachPushSaying = Effect.fn("remoteRefusesEachPushSaying")(function*(remote: string, sentence: string) {
  const fs = yield* FileSystem.FileSystem
  const hook = join(remote, "hooks/pre-receive")
  yield* fs.writeFileString(hook, `#!/bin/sh\necho '${sentence}' >&2\nexit 1\n`)
  yield* fs.chmod(hook, 0o755)
})

live("a push that is refused in the words of a competing push is tried three times in all and then fails with what git said", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* remoteRefusesEachPushSaying(results.remote, "non-fast-forward")
    const refused = yield* results.publishWith()
    expect(refused.answer).toStartWith("PublicationFailed: Result publication push failed: ")
    expect(refused.answer).toContain("remote: non-fast-forward")
    expect(refused.calls).toEqual(["view", "clone", "list", "list", "list"])
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a push that is refused in other words is not tried again", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* remoteRefusesEachPushSaying(results.remote, "the disk of the remote is full")
    const refused = yield* results.publishWith()
    expect(refused.answer).toStartWith("PublicationFailed: Result publication push failed: ")
    expect(refused.answer).toContain("remote: the disk of the remote is full")
    expect(refused.calls).toEqual(["view", "clone", "list"])
  }))

live("a merged pull request is compared with the branch that it was merged into, which need not be the default branch", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* results.publishWith()
    yield* fixtureGit(["branch", "release", BRANCH], results.remote)
    const sameFilesOnRelease = yield* results.publishWith({ pullsAtEachLookup: [[pull(7, "merged", "release")]] })
    expect([sameFilesOnRelease.answer, sameFilesOnRelease.calls]).toEqual(["https://github.com/owner/results/pull/7", ["view", "clone", "list"]])
  }))

live("a pull request whose branch is gone from the remote is built on the head that GitHub keeps for the request", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* results.publishWith()
    const headOfTheRequest = (yield* results.headOf(BRANCH)).trim()
    yield* fixtureGit(["update-ref", "refs/pull/5/head", headOfTheRequest], results.remote)
    yield* fixtureGit(["update-ref", "-d", `refs/heads/${BRANCH}`], results.remote)
    yield* fs.writeFileString(join(results.packageDirectory, "report.md"), "Report two\n")
    const published = yield* results.publishWith({ pullsAtEachLookup: [[pull(5)]] })
    expect([published.answer, published.calls]).toEqual(["https://github.com/owner/results/pull/5", ["view", "clone", "list", "list"]])
    expect((yield* results.headOf(`${BRANCH}^`)).trim()).toBe(headOfTheRequest)
    expect(yield* results.onBranch("report.md")).toBe("Report two\n")
  }))

live("a link in the results repository at the place of a file of the package is refused, and nothing is written through it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* fs.makeDirectory(join(results.seed, RUN_DIRECTORY), { recursive: true })
    yield* fs.symlink("../../../../README.md", join(results.seed, RUN_DIRECTORY, "report.md"))
    yield* results.pushFromSeed("main")
    const refused = yield* results.publishWith()
    expect(refused.answer).toBe(`PublicationFailed: Unsafe repository path: ${RUN_DIRECTORY}/report.md`)
    expect(yield* fixtureGit(["ls-remote", "--heads", results.remote], results.root)).not.toContain(BRANCH)
  }))

live("a git command that fails in a publication is reported with its verb and its exit code", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const failed = yield* results.publishWith({ defaultBranch: "a-branch-that-the-remote-does-not-have" })
    expect(failed.answer).toStartWith("PublicationFailed: git fetch failed (128): fatal: couldn't find remote ref a-branch-that-the-remote-does-not-have")
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("of two entries of a package that cannot be published, the refusal names the one whose name is first, not the one that the file system lists first", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    for (const name of ["m-link", "a-link", "z-link"]) yield* fs.symlink("report.md", join(results.packageDirectory, name))
    const listedInReverse = yield* Effect.provide(Effect.flatMap(FileSystem.FileSystem, (files) => Effect.succeed(files)), listedLastNameFirst)
    const answers = [(yield* results.publishWith()).answer, (yield* results.publishWith({ files: listedInReverse })).answer]
    expect(answers).toEqual(["PublicationFailed: Cannot publish non-regular artifact: a-link", "PublicationFailed: Cannot publish non-regular artifact: a-link"])
    expect(yield* fixtureGit(["ls-remote", "--heads", results.remote], results.root)).not.toContain(BRANCH)
  }))

live("a commit that fails in a publication is reported as a failed git commit, not by the settings that the call gives to git", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const git = yield* fakeTool({ name: "git" })
    yield* git.behaves(
      `for argument in "$@"; do if [ "$argument" = commit ]; then echo 'fatal: unable to write new index file' >&2; exit 128; fi; done; exec '${REAL_GIT}' "$@"`
    )
    const failed = yield* results.publishWith()
    expect(failed.answer).toBe("PublicationFailed: git commit failed (128): fatal: unable to write new index file\n")
    expect((yield* git.calls).map((call) => call.args.slice(-7)).filter((args) => args.includes("commit"))).toEqual([
      ["-c", "user.name=Ultrafuzz", "-c", "user.email=ultrafuzz@localhost", "commit", "-m", `Collect run ${ID}`]
    ])
    expect(yield* fixtureGit(["ls-remote", "--heads", results.remote], results.root)).not.toContain(BRANCH)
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

live("a publication keeps the files that another party added to the directory of the run, removes a file that left the package, and makes no commit for a package that the branch holds", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* results.publishWith()
    yield* fixtureGit(["fetch", results.remote, BRANCH], results.seed)
    yield* fixtureGit(["checkout", "-b", BRANCH, "FETCH_HEAD"], results.seed)
    yield* fs.writeFileString(join(results.seed, RUN_DIRECTORY, "findings.yml"), "external: true\n")
    yield* fs.writeFileString(join(results.seed, RUN_DIRECTORY, "judgments.json"), '{"score":4}\n')
    yield* results.pushFromSeed(BRANCH)
    yield* fs.remove(join(results.packageDirectory, "report.md"))
    yield* fs.writeFileString(join(results.packageDirectory, "report.md.gz"), "stand-in compressed report")
    const second = yield* results.publishWith({ pullsAtEachLookup: [[pull(1, "closed")]] })
    expect([second.answer, second.calls.at(-1)]).toEqual([pull(1).url, "reopen 1"])
    expect(yield* results.onBranch("findings.yml")).toBe("external: true\n")
    expect(yield* results.onBranch("judgments.json")).toBe('{"score":4}\n')
    expect(yield* results.onBranch("report.md.gz")).toBe("stand-in compressed report")
    expect(yield* results.filesOnBranch).not.toContain(`${RUN_DIRECTORY}/report.md`)
    const head = yield* results.headOf(BRANCH)
    expect((yield* results.publishWith({ pullsAtEachLookup: [[pull(1)]] })).answer).toBe(pull(1).url)
    expect(yield* results.headOf(BRANCH)).toBe(head)
  }))

live("a results repository that is not private is refused before it is cloned", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const refused = yield* results.publishWith({ isPrivate: false })
    expect([refused.answer, refused.calls]).toEqual(["PublicationFailed: Results repository must be private", ["view"]])
  }))

live("a record without a results repository is refused before GitHub is asked anything", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const refused = yield* results.publishWith({ repository: null })
    expect([refused.answer, refused.calls]).toEqual([
      "PublicationFailed: No results repository is recorded for this run. Set results_repository in ultrafuzz.toml and launch with --publish.",
      []
    ])
  }))

const NOTHING_PUBLISHED = "Nothing was published. Set results_repository in ultrafuzz.toml to another private repository and launch again."

const auditedSources: ReadonlyArray<readonly [source: string, printed?: string]> = [
  ["owner/results"],
  ["Owner/Results"],
  ["https://github.com/Owner/Results.git"],
  ["https://github.com/owner/results/"],
  ["git@github.com:owner/results.git"],
  ["ssh://git@ssh.github.com:443/OWNER/results.git/"],
  ["https://someone:a-token-of-the-test@github.com/owner/results", "https://github.com/owner/results"],
  ["https://someone@else:a-token-of-the-test@github.com/owner/results", "https://github.com/owner/results"],
  [" https://git@someone:a-token-of-the-test@github.com/owner/results.git", "https://github.com/owner/results.git"]
]

live("a record whose results repository is the audited repository of its run, in any spelling, is refused before GitHub is asked anything, at each attempt", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    for (const [source, printed] of auditedSources) {
      const refused = yield* results.publishWith({ source })
      expect([source, refused.answer, refused.calls]).toEqual([
        source,
        `PublicationFailed: Results repository owner/results is the audited repository of this run (${printed ?? source}). ${NOTHING_PUBLISHED}`,
        []
      ])
    }
    expect(yield* fixtureGit(["ls-remote", "--heads", results.remote], results.root)).not.toContain(BRANCH)
    expect(yield* results.leftInTemporary).toEqual([])
  }))

live("a record of the audited repository that fails a check of the record itself is refused with the sentence of that check, before GitHub is asked anything", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const rows: ReadonlyArray<readonly [script: Script, sentence: string]> = [
      [{ source: "owner/results", repository: null }, "No results repository is recorded for this run. Set results_repository in ultrafuzz.toml and launch with --publish."],
      [{ source: "owner/results", repository: "https://github.com/owner/results" }, "Results repository must be owner/name"],
      [{ source: "owner/results", branch: "ultrafuzz/another-run" }, "Publication branch or directory does not match the run identity"]
    ]
    for (const [script, sentence] of rows) {
      const refused = yield* results.publishWith(script)
      expect([refused.answer, refused.calls]).toEqual([`PublicationFailed: ${sentence}`, []])
    }
  }))

live("a results repository that GitHub answers under the name of the audited repository of the run is refused after the view, before the privacy check and the clone", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    for (const source of ["owner/source", "https://github.com/owner/source.git", "git@github.com:owner/source"]) {
      const refused = yield* results.publishWith({ source, nameOnGitHub: "Owner/Source", isPrivate: false })
      expect([source, refused.answer, refused.calls]).toEqual([
        source,
        `PublicationFailed: Results repository owner/results is Owner/Source on GitHub, the audited repository of this run (${source}). ${NOTHING_PUBLISHED}`,
        ["view"]
      ])
    }
    expect(yield* fixtureGit(["ls-remote", "--heads", results.remote], results.root)).not.toContain(BRANCH)
  }))

live("the refusal after the view shows no user information of the source of the run, in a spelling that only the address parser reads", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const refused = yield* results.publishWith({ source: " https:/someone@else:a-token-of-the-test@github.com/owner/source", nameOnGitHub: "owner/source" })
    expect([refused.answer, refused.calls]).toEqual([
      `PublicationFailed: Results repository owner/results is owner/source on GitHub, the audited repository of this run (https://github.com/owner/source). ${NOTHING_PUBLISHED}`,
      ["view"]
    ])
  }))

live("a run whose source is a local path, a file address or an address on another host is published, also when the path ends in the owner and the name of the results repository", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    for (const source of ["/srv/owner/results", "./owner/results", "../owner/results", "file:///owner/results", "file://github.com/owner/results", "https://gitlab.com/owner/results.git", "git@example.org:owner/results"]) {
      const published = yield* results.publishWith({ source })
      expect([source, published.answer]).toEqual([source, pull(1).url])
    }
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
  }))

live("a run whose source is another GitHub repository than the one that GitHub answers is published", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const published = yield* results.publishWith({ source: "https://github.com/owner/source.git", nameOnGitHub: "owner/renamed-results" })
    expect([published.answer, verbs(published.calls)]).toEqual([pull(1).url, ["view", "clone", "list", "list", "create", "list"]])
  }))

const gitOnPathThat = Effect.fn("gitOnPathThat")(function*(behaviour: string) {
  const fake = yield* fakeTool({ name: "git", recordedVariables: ["GIT_TERMINAL_PROMPT"] })
  yield* fake.behaves(behaviour)
  return fake
})

const RUNS_THE_REAL_GIT = `exec '${REAL_GIT}' "$@" < "$call/input"`

live("a commit that another party pushed to the branch between the fetch and the push is fetched and kept by the next try", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    const competitor = join(results.root, "competitor")
    yield* fixtureGit(["clone", results.remote, competitor], results.root)
    yield* fixtureGit(["checkout", "-b", BRANCH], competitor)
    yield* fs.makeDirectory(join(competitor, RUN_DIRECTORY), { recursive: true })
    yield* fs.writeFileString(join(competitor, RUN_DIRECTORY, "external.json"), "external result\n")
    yield* fixtureGit(["add", "."], competitor)
    yield* fixtureGit(["commit", "-m", "Concurrent result"], competitor)
    const pushOfTheCompetitor = `'${REAL_GIT}' -C '${competitor}' push -q origin '${BRANCH}'`
    yield* gitOnPathThat(
      `for argument in "$@"; do if [ "$argument" = push ] && [ ! -e "$home/raced" ]; then : > "$home/raced"; ${pushOfTheCompetitor} || exit 97; fi; done; ${RUNS_THE_REAL_GIT}`
    )
    const published = yield* results.publishWith()
    expect([published.answer, verbs(published.calls)]).toEqual([pull(1).url, ["view", "clone", "list", "list", "list", "create", "list"]])
    expect(yield* results.onBranch("external.json")).toBe("external result\n")
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
  }))

live("a file of another party at the place of a file of the package is not overwritten: the publication is refused, and the file stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* fs.makeDirectory(join(results.seed, RUN_DIRECTORY), { recursive: true })
    yield* fs.writeFileString(join(results.seed, RUN_DIRECTORY, "report.md"), "External report\n")
    yield* results.pushFromSeed(BRANCH)
    const refused = yield* results.publishWith()
    expect(refused.answer).toBe(`PublicationFailed: Publication would overwrite an external file: ${RUN_DIRECTORY}/report.md`)
    expect(yield* results.onBranch("report.md")).toBe("External report\n")
  }))

live("files that an ignore rule of the results repository matches are published and later removed like every other file of the package", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* fs.writeFileString(join(results.seed, ".gitignore"), "*.log\nlib/\nbuild/\n")
    yield* results.pushFromSeed("main")
    yield* fs.makeDirectory(join(results.packageDirectory, "raw/workspace/lib"), { recursive: true })
    yield* fs.writeFileString(join(results.packageDirectory, "raw/stderr.log"), "stderr\n")
    yield* fs.writeFileString(join(results.packageDirectory, "raw/worker.log"), "worker\n")
    yield* fs.writeFileString(join(results.packageDirectory, "raw/workspace/lib/Harness.sol"), "contract Harness {}\n")
    const publishedAgain = Effect.map(results.publishWith({ pullsAtEachLookup: [[pull(1)]] }), (published) => published.answer)
    expect((yield* results.publishWith()).answer).toBe(pull(1).url)
    const files = ["raw/stderr.log", "raw/worker.log", "raw/workspace/lib/Harness.sol", "report.md"]
    expect(JSON.parse(yield* results.onBranch(".ultrafuzz-files.json"))).toEqual({ schema: "ultrafuzz.files.v1", run_id: ID, files })
    expect(yield* results.filesOnBranch).toEqual(expect.arrayContaining(files.map((file) => `${RUN_DIRECTORY}/${file}`)))
    const head = yield* results.headOf(BRANCH)
    expect([yield* publishedAgain, yield* results.headOf(BRANCH)]).toEqual([pull(1).url, head])
    yield* fs.remove(join(results.packageDirectory, "raw/worker.log"))
    expect(yield* publishedAgain).toBe(pull(1).url)
    expect(yield* results.filesOnBranch).not.toContain(`${RUN_DIRECTORY}/raw/worker.log`)
  }))

live("each git call of a publication has no terminal prompt, no hooks, no commit signing and the credentials of gh as its only credential helper", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const git = yield* gitOnPathThat(RUNS_THE_REAL_GIT)
    expect((yield* results.publishWith()).answer).toBe(pull(1).url)
    const calls = yield* git.calls
    expect(["ls-remote", "fetch", "checkout", "add", "commit", "push"].filter((verb) => !calls.some((call) => call.args.includes(verb)))).toEqual([])
    for (const call of calls) {
      expect(call.environment).toEqual({ GIT_TERMINAL_PROMPT: "0" })
      expect(call.args.slice(0, 8)).toEqual([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "credential.https://github.com.helper=",
        "-c",
        "credential.https://github.com.helper=!gh auth git-credential"
      ])
      expect(call.args.join(" ")).not.toMatch(/-c credential\.helper=/)
    }
  }))

live("only the directory of the run is checked out, whatever the results repository already holds, and the commit keeps the files that were not checked out", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    const earlier = ["attempts/baseline/runs/20261101-000000-00000001/report.md", "attempts/other/runs/20261102-000000-00000002/raw/transcript.jsonl", "attempts/note.txt"]
    for (const path of earlier) {
      yield* fs.makeDirectory(join(results.seed, path, ".."), { recursive: true })
      yield* fs.writeFileString(join(results.seed, path), "earlier result\n")
    }
    yield* results.pushFromSeed("main")
    const git = yield* gitOnPathThat(
      `'${REAL_GIT}' "$@" < "$call/input"; code=$?; case " $* " in *" sparse-checkout "*) ;; *" checkout "*) find . -path ./.git -prune -o -type f -print > "$call/files" ;; esac; exit $code`
    )
    expect((yield* results.publishWith()).answer).toBe(pull(1).url)
    const checkouts = (yield* git.calls).flatMap((call, index) => call.args.includes("checkout") && !call.args.includes("sparse-checkout") ? [index] : [])
    expect(checkouts.length).toBeGreaterThan(0)
    for (const index of checkouts) {
      const files = (yield* fs.readFileString(join(git.directory, "calls", String(index), "files"))).trim().split("\n").sort()
      expect(files).toEqual(["./README.md", "./attempts/note.txt"])
    }
    expect(yield* results.filesOnBranch).toEqual(expect.arrayContaining([`${RUN_DIRECTORY}/report.md`, ...earlier]))
  }))

live("a link in the results repository on the path to the directory of the run is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const results = yield* resultsRepository
    yield* fs.makeDirectory(join(results.seed, "attempts"))
    yield* fs.makeDirectory(join(results.seed, "elsewhere"))
    yield* fs.writeFileString(join(results.seed, "elsewhere/keep.txt"), "external\n")
    yield* fs.symlink("../elsewhere", join(results.seed, "attempts/baseline"))
    yield* results.pushFromSeed("main")
    expect((yield* results.publishWith()).answer).toBe(`PublicationFailed: Unsafe repository path: ${RUN_DIRECTORY}/.ultrafuzz-files.json`)
  }))

live("a git without the sparse-checkout command still publishes", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    yield* gitOnPathThat(
      `for argument in "$@"; do if [ "$argument" = sparse-checkout ]; then echo "git: 'sparse-checkout' is not a git command." >&2; exit 1; fi; done; ${RUNS_THE_REAL_GIT}`
    )
    expect((yield* results.publishWith()).answer).toBe(pull(1).url)
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
  }))

live("a sparse-checkout that fails after it set another directory is undone: the publication works and prints nothing", () =>
  Effect.gen(function*() {
    const results = yield* resultsRepository
    const setsAnotherDirectoryAndFails = `'${REAL_GIT}' sparse-checkout set --cone not-the-run >/dev/null 2>&1; echo "error: the cone could not be set" >&2; exit 129`
    yield* gitOnPathThat(
      `previous=; for argument in "$@"; do if [ "$previous" = sparse-checkout ] && [ "$argument" = set ]; then ${setsAnotherDirectoryAndFails}; fi; previous=$argument; done; ${RUNS_THE_REAL_GIT}`
    )
    expect((yield* results.publishWith()).answer).toBe(pull(1).url)
    expect(yield* results.onBranch("report.md")).toBe("Report one\n")
    expect([yield* TestConsole.logLines, yield* TestConsole.errorLines]).toEqual([[], []])
  }))
