import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { realpathSync } from "node:fs"
import { Effect, Fiber, Layer } from "effect"
import { Git } from "../src/git"
import { KillGrace, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { fakeTool, isAlive, withEnvironment } from "./support/host-tools"

const live = it.liveLayer(Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer))

const fakeGit = fakeTool({ name: "git", recordedVariables: ["GIT_TERMINAL_PROMPT", "GIT_LFS_SKIP_SMUDGE", "ULTRAFUZZ_GIT_TEST_VALUE"] })

const GITHUB_CREDENTIALS_FROM_GH = ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"]

const sentenceOf = <A, E extends { readonly message: string }, R>(call: Effect.Effect<A, E, R>) =>
  Effect.match(call, { onSuccess: () => "no failure", onFailure: (failure) => failure.message })

live("a call for a source snapshot has no hooks, no ext transport, the credentials of gh, no terminal prompt and no LFS download", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* fake.behaves("echo tracked")
    const completed = yield* git.run({ use: "source-snapshot", args: ["ls-files", "-z"], cwd: fake.directory })
    expect(completed).toEqual({ code: 0, stdout: "tracked\n", stderr: "" })
    expect(yield* fake.calls).toEqual([{
      args: ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", ...GITHUB_CREDENTIALS_FROM_GH, "ls-files", "-z"],
      cwd: realpathSync(fake.directory),
      input: "",
      environment: { GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" }
    }])
  }))

live("a call for a publication has no hooks, no commit signing, the credentials of gh and no terminal prompt, and it leaves LFS alone", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* git.run({ use: "results-publication", args: ["push", "origin", "HEAD:refs/heads/ultrafuzz/run"], cwd: fake.directory })
    expect(yield* fake.calls).toEqual([{
      args: ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...GITHUB_CREDENTIALS_FROM_GH, "push", "origin", "HEAD:refs/heads/ultrafuzz/run"],
      cwd: realpathSync(fake.directory),
      input: "",
      environment: { GIT_TERMINAL_PROMPT: "0" }
    }])
  }))

live("each call reads the environment of the process again: PATH and a variable that changed between two calls", () =>
  Effect.gen(function*() {
    const first = yield* fakeGit
    const git = yield* Git
    yield* git.run({ use: "source-snapshot", args: ["status"], cwd: first.directory })
    const second = yield* fakeGit
    yield* withEnvironment({ ULTRAFUZZ_GIT_TEST_VALUE: "set after the first call" })
    yield* git.run({ use: "source-snapshot", args: ["status"], cwd: first.directory })
    expect((yield* first.calls).map((call) => call.environment["ULTRAFUZZ_GIT_TEST_VALUE"])).toEqual([undefined])
    expect((yield* second.calls).map((call) => call.environment["ULTRAFUZZ_GIT_TEST_VALUE"])).toEqual(["set after the first call"])
  }))

live("the input of a call is the standard input of git, and a call without input gives git an empty one", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    const megabyte = "a/path\0".repeat(150_000)
    yield* git.run({ use: "source-snapshot", args: ["check-attr", "-z", "--stdin", "filter"], cwd: fake.directory, input: megabyte })
    yield* git.run({ use: "source-snapshot", args: ["rev-parse", "HEAD"], cwd: fake.directory })
    expect((yield* fake.calls).map((call) => call.input.length)).toEqual([megabyte.length, 0])
  }))

live("a failed call for a source snapshot names the verb and gives the last 2000 characters of what git said, without a secret of the environment", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* withEnvironment({ ULTRAFUZZ_GIT_TEST_TOKEN: "a-secret-of-the-test" })
    yield* fake.behaves("echo on stdout; echo 'fatal: bad token a-secret-of-the-test' >&2; exit 128")
    expect(yield* sentenceOf(git.run({ use: "source-snapshot", args: ["clone", "--", "remote", "checkout"], cwd: fake.directory }))).toBe(
      "Git clone failed: fatal: bad token [REDACTED]\n"
    )
    yield* fake.behaves("echo only on stdout; exit 1")
    expect(yield* sentenceOf(git.run({ use: "source-snapshot", args: ["fetch"], cwd: fake.directory }))).toBe("Git fetch failed: only on stdout\n")
    yield* fake.behaves(`head -c 2500 /dev/zero | tr '\\0' x >&2; exit 1`)
    expect(yield* sentenceOf(git.run({ use: "source-snapshot", args: ["fetch"], cwd: fake.directory }))).toBe(`Git fetch failed: ${"x".repeat(2000)}`)
  }))

live("a failed call for a publication names git and its verb, the exit code and the last 3000 characters", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* fake.behaves("echo 'fatal: could not read from remote repository' >&2; exit 128")
    expect(yield* sentenceOf(git.run({ use: "results-publication", args: ["fetch", "--no-tags", "origin", "main"], cwd: fake.directory }))).toBe(
      "git fetch failed (128): fatal: could not read from remote repository\n"
    )
    yield* fake.behaves(`head -c 3500 /dev/zero | tr '\\0' x; exit 2`)
    expect(yield* sentenceOf(git.run({ use: "results-publication", args: ["add", "--force", "--", "attempts"], cwd: fake.directory }))).toBe(
      `git add failed (2): ${"x".repeat(3000)}`
    )
  }))

live("the settings of a call follow the options of its use, and a failed call with settings is still named by its verb", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* fake.behaves("echo 'fatal: unable to write new index file' >&2; exit 128")
    const commit = git.run({ use: "results-publication", settings: { "user.name": "A", "user.email": "a@localhost" }, args: ["commit", "-m", "text"], cwd: fake.directory })
    expect(yield* sentenceOf(commit)).toBe("git commit failed (128): fatal: unable to write new index file\n")
    expect((yield* fake.calls).map((call) => call.args)).toEqual([
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...GITHUB_CREDENTIALS_FROM_GH, "-c", "user.name=A", "-c", "user.email=a@localhost", "commit", "-m", "text"]
    ])
  }))

live("with allowFailure the exit code is a value, and a git that a signal ended has the exit code that a shell gives", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* fake.behaves("echo quiet difference >&2; exit 1")
    expect(yield* git.run({ use: "results-publication", args: ["diff", "--cached", "--quiet"], cwd: fake.directory, allowFailure: true })).toEqual({
      code: 1,
      stdout: "",
      stderr: "quiet difference\n"
    })
    yield* fake.behaves("kill -KILL $$")
    expect((yield* git.run({ use: "results-publication", args: ["push"], cwd: fake.directory, allowFailure: true })).code).toBe(137)
    expect(yield* sentenceOf(git.run({ use: "results-publication", args: ["push"], cwd: fake.directory }))).toBe("git push failed (137): ")
  }))

live("a git that is not on PATH fails in the words of the system", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* withEnvironment({ PATH: fake.directory })
    const failure = yield* Effect.flip(git.run({ use: "source-snapshot", args: ["status"], cwd: fake.directory, allowFailure: true }))
    expect([failure._tag, failure.message]).toEqual(["CommandFailed", 'Executable not found in $PATH: "git"'])
  }))

live("git runs in the process group of this process, so a signal of the terminal reaches it and it keeps the terminal", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    const subprocess = yield* Subprocess
    yield* fake.behaves("ps -o pgid= -o sid= -p $$")
    const ofGit = (yield* git.run({ use: "source-snapshot", args: ["clone"], cwd: fake.directory })).stdout
    const ofThisProcess = (yield* subprocess.run(["ps", "-o", "pgid=", "-o", "sid=", "-p", String(process.pid)])).stdout
    expect(ofGit.trim().split(/\s+/)).toEqual(ofThisProcess.trim().split(/\s+/))
  }))

live("an interrupted call ends its git", () =>
  Effect.gen(function*() {
    const fake = yield* fakeGit
    const git = yield* Git
    yield* fake.behaves(`echo $$ > "$home/pid"; exec sleep 300`)
    const fiber = yield* Effect.forkChild(git.run({ use: "source-snapshot", args: ["clone", "--", "remote", "checkout"], cwd: fake.directory }))
    const pid = Number(yield* fake.appears("pid"))
    expect(isAlive(pid)).toBe(true)
    yield* Fiber.interrupt(fiber)
    expect(isAlive(pid)).toBe(false)
  }).pipe(Effect.provideService(KillGrace, "2 seconds")))
