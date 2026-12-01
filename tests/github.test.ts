import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { GitHubCli } from "../src/github"
import { Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { fakeTool, withEnvironment } from "./support/host-tools"

const live = it.liveLayer(Layer.mergeAll(Layer.provide(GitHubCli.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer))

const fakeGh = fakeTool({ name: "gh", recordedVariables: ["GIT_TERMINAL_PROMPT", "ULTRAFUZZ_GH_TEST_VALUE"] })

const prints = (answer: unknown): string => `cat <<'ANSWER'\n${JSON.stringify(answer)}\nANSWER`

const failureOf = <A, E extends { readonly _tag: string; readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.match(call, { onSuccess: () => ["no failure", ""], onFailure: (failure) => [failure._tag, failure.message] })

const pull = (number: number, more: Record<string, unknown> = {}) => ({
  number,
  state: "OPEN",
  url: `https://github.com/owner/results/pull/${number}`,
  mergedAt: null,
  baseRefName: "main",
  ...more
})

live("the view of a repository asks gh for two fields and tells whether it is private and which branch is its default", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    yield* withEnvironment({ ULTRAFUZZ_GH_TEST_VALUE: "from the process" })
    yield* fake.behaves(prints({ isPrivate: true, defaultBranchRef: { name: "main" } }))
    expect(yield* gh.viewRepository("owner/results")).toEqual({ isPrivate: true, defaultBranch: "main" })
    expect(yield* fake.calls).toEqual([{
      args: ["repo", "view", "owner/results", "--json", "isPrivate,defaultBranchRef"],
      cwd: process.cwd(),
      input: "",
      environment: { ULTRAFUZZ_GH_TEST_VALUE: "from the process" }
    }])
    yield* fake.behaves(prints({ isPrivate: false, defaultBranchRef: null }))
    expect(yield* gh.viewRepository("owner/results")).toEqual({ isPrivate: false, defaultBranch: undefined })
    yield* fake.behaves(prints({ isPrivate: true, defaultBranchRef: { name: "" } }))
    expect(yield* gh.viewRepository("owner/results")).toEqual({ isPrivate: true, defaultBranch: undefined })
  }))

live("an answer of gh that is not JSON fails in the words of the JSON parser, and an answer without the fields names the fields", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    yield* fake.behaves("echo not JSON")
    expect(yield* failureOf(gh.viewRepository("owner/results"))).toEqual(["GitHubAnswerNotJson", 'JSON Parse error: Unexpected identifier "not"'])
    expect(yield* failureOf(gh.pullRequestsNewestFirst({ repository: "owner/results", head: "ultrafuzz/run" }))).toEqual([
      "GitHubAnswerNotJson",
      'JSON Parse error: Unexpected identifier "not"'
    ])
    for (const answer of [null, {}, { isPrivate: "yes", defaultBranchRef: null }, { isPrivate: true }, { isPrivate: true, defaultBranchRef: {} }]) {
      yield* fake.behaves(prints(answer))
      expect(yield* failureOf(gh.viewRepository("owner/results"))).toEqual([
        "GitHubAnswerIncomplete",
        "gh repo view did not return the fields that were asked for (isPrivate,defaultBranchRef)."
      ])
    }
    for (const answer of [null, {}, [null], [{ number: 1 }], [pull(1, { number: "1" })], [pull(1, { url: undefined })]]) {
      yield* fake.behaves(prints(answer))
      expect(yield* failureOf(gh.pullRequestsNewestFirst({ repository: "owner/results", head: "ultrafuzz/run" }))).toEqual([
        "GitHubAnswerIncomplete",
        "gh pr list did not return the fields that were asked for (number,state,url,mergedAt,baseRefName)."
      ])
    }
  }))

live("a gh command that fails names its first two words, the exit code and what gh said, without a secret of the environment", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    yield* withEnvironment({ ULTRAFUZZ_GH_TEST_TOKEN: "a-secret-of-the-test" })
    yield* fake.behaves("echo 'GraphQL: Could not resolve to a Repository (token a-secret-of-the-test)' >&2; exit 1")
    expect(yield* failureOf(gh.viewRepository("owner/results"))).toEqual([
      "CommandFailed",
      "gh repo failed (1): GraphQL: Could not resolve to a Repository (token [REDACTED])\n"
    ])
    expect(yield* failureOf(gh.cloneWithoutCheckout({ repository: "owner/results", destination: "/tmp/checkout" }))).toEqual([
      "CommandFailed",
      "gh repo failed (1): GraphQL: Could not resolve to a Repository (token [REDACTED])\n"
    ])
    yield* fake.behaves("echo 'on stdout only'; exit 4")
    expect(yield* failureOf(gh.reopenPullRequest({ repository: "owner/results", number: 7 }))).toEqual(["CommandFailed", "gh pr failed (4): on stdout only\n"])
    expect(yield* failureOf(gh.pullRequestsNewestFirst({ repository: "owner/results", head: "ultrafuzz/run" }))).toEqual([
      "CommandFailed",
      "gh pr failed (4): on stdout only\n"
    ])
  }))

live("the pull requests of a branch come newest first, each as open, closed or merged, with its base branch when gh names one", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    yield* fake.behaves(prints([
      pull(3, { state: "CLOSED" }),
      pull(12),
      pull(5, { state: "MERGED", mergedAt: "2026-11-04T00:00:00Z", baseRefName: "release" }),
      pull(4, { state: "CLOSED", mergedAt: "2026-11-04T00:00:00Z", baseRefName: "" }),
      pull(2, { state: "A_STATE_OF_A_LATER_GH" })
    ]))
    expect(yield* gh.pullRequestsNewestFirst({ repository: "owner/results", head: "ultrafuzz/run" })).toEqual([
      { number: 12, url: "https://github.com/owner/results/pull/12", status: "open", baseBranch: "main" },
      { number: 5, url: "https://github.com/owner/results/pull/5", status: "merged", baseBranch: "release" },
      { number: 4, url: "https://github.com/owner/results/pull/4", status: "merged", baseBranch: undefined },
      { number: 3, url: "https://github.com/owner/results/pull/3", status: "closed", baseBranch: "main" },
      { number: 2, url: "https://github.com/owner/results/pull/2", status: "open", baseBranch: "main" }
    ])
    expect((yield* fake.calls).map((call) => call.args)).toEqual([
      ["pr", "list", "--repo", "owner/results", "--head", "ultrafuzz/run", "--state", "all", "--limit", "100", "--json", "number,state,url,mergedAt,baseRefName"]
    ])
    yield* fake.behaves(prints([]))
    expect(yield* gh.pullRequestsNewestFirst({ repository: "owner/results", head: "ultrafuzz/run" })).toEqual([])
  }))

live("gh runs in the process group of this process", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    const subprocess = yield* Subprocess
    yield* fake.behaves(`ps -o pgid= -o sid= -p $$ > "$home/group"`)
    yield* gh.reopenPullRequest({ repository: "owner/results", number: 7 })
    const ofThisProcess = (yield* subprocess.run(["ps", "-o", "pgid=", "-o", "sid=", "-p", String(process.pid)])).stdout
    expect((yield* fake.appears("group")).trim().split(/\s+/)).toEqual(ofThisProcess.trim().split(/\s+/))
  }))

live("clone, reopen and create send the command lines of the publication", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    yield* gh.cloneWithoutCheckout({ repository: "owner/results", destination: "/tmp/checkout" })
    yield* gh.reopenPullRequest({ repository: "owner/results", number: 7 })
    yield* gh.createPullRequest({ repository: "owner/results", head: "ultrafuzz/run", base: "main", title: "Run run: label", bodyFile: "/tmp/body.md" })
    expect((yield* fake.calls).map((call) => call.args)).toEqual([
      ["repo", "clone", "owner/results", "/tmp/checkout", "--", "--no-checkout", "--filter=blob:none"],
      ["pr", "reopen", "7", "--repo", "owner/results"],
      ["pr", "create", "--repo", "owner/results", "--head", "ultrafuzz/run", "--base", "main", "--title", "Run run: label", "--body-file", "/tmp/body.md"]
    ])
  }))

live("the creation of a pull request is created with its URL, answered without a URL, or refused with what gh said; a refusal is a value", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGh
    const gh = yield* GitHubCli
    const create = gh.createPullRequest({ repository: "owner/results", head: "ultrafuzz/run", base: "main", title: "Run run: label", bodyFile: "/tmp/body.md" })
    yield* fake.behaves("echo; echo ' https://github.com/owner/results/pull/12 '")
    expect(yield* create).toEqual({ _tag: "Created", url: "https://github.com/owner/results/pull/12" })
    for (const answer of ["Creating pull request", "http://github.com/owner/results/pull/12", "https://github.com/owner/results/pull/12/files", "https://github.com/owner/results/pull/12 created"]) {
      yield* fake.behaves(`echo '${answer}'`)
      expect(yield* create).toEqual({ _tag: "AnsweredWithoutUrl" })
    }
    yield* fake.behaves("echo 'https://github.com/owner/results/pull/12'; echo 'pull request create failed' >&2; exit 1")
    expect(yield* create).toEqual({ _tag: "Refused", output: "pull request create failed\n" })
    yield* fake.behaves("echo 'said on stdout'; exit 1")
    expect(yield* create).toEqual({ _tag: "Refused", output: "said on stdout\n" })
  }))
