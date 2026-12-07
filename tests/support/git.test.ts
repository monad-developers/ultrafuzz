import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Cause, Effect, Exit, Fiber, FileSystem, Schedule } from "effect"
import * as it from "./effect"
import { fixtureGit, REAL_GIT_AS_A_SHELL_WORD } from "./git"
import { fakeTool, isAlive, withEnvironment } from "./host-tools"
import { temporaryDirectory } from "./workspace"

const live = it.liveLayer(BunFileSystem.layer)

const filterThat = (commands: Readonly<Record<string, string>>): string =>
  ['[filter "lfs"]', ...Object.entries(commands).map(([name, command]) => `\t${name} = ${command}`), "\trequired = true", ""].join("\n")

const FILTER_THAT_FAILS = filterThat({ clean: "false", smudge: "false", process: "false" })

const FILTER_THAT_CHANGES_THE_TEXT = filterThat({ clean: "echo cleaned", smudge: "echo smudged" })

const LFS_ATTRIBUTES = "*.bin filter=lfs diff=lfs merge=lfs -text\n"

const repositoryIn = Effect.fn("repositoryIn")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const repository = join(root, "repository")
  yield* fs.makeDirectory(repository)
  yield* fixtureGit(["init", "--quiet"], repository)
  return repository
})

const hostWhoseGitConfiguration = Effect.fn("hostWhoseGitConfiguration")(function*(text: string) {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* fs.makeDirectory(join(home, "git"))
  for (const file of [".gitconfig", "git/config", "global", "system"]) yield* fs.writeFileString(join(home, file), text)
  yield* withEnvironment({ HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: join(home, "global"), GIT_CONFIG_SYSTEM: join(home, "system") })
})

live("the git of a fixture does not read the global and the system configuration of the host, and it commits without an identity of the host", () =>
  Effect.gen(function*() {
    const repository = yield* repositoryIn(yield* temporaryDirectory)
    yield* hostWhoseGitConfiguration('[host]\n\tmarker = set\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[core]\n\thooksPath = /nowhere\n')
    const settings = (yield* fixtureGit(["config", "--list", "--name-only"], repository)).trim().split("\n")
    expect(settings.filter((name) => ["host.marker", "commit.gpgsign", "gpg.program", "core.hookspath"].includes(name))).toEqual([])
    expect(settings).toEqual(expect.arrayContaining(["user.name", "user.email"]))
    const environment = (yield* fixtureGit(["-c", "alias.environment=!env", "environment"], repository)).split("\n")
    expect(environment).toEqual(expect.arrayContaining(["GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0"]))
    yield* fixtureGit(["commit", "--quiet", "--allow-empty", "--message", "Fixture"], repository)
    expect((yield* fixtureGit(["log", "--format=%an <%ae>, %cn <%ce>"], repository)).trim()).toBe("Fixture <fixture@localhost>, Fixture <fixture@localhost>")
  }))

for (const [what, filter] of [["fails", FILTER_THAT_FAILS], ["changes the text", FILTER_THAT_CHANGES_THE_TEXT]] as const) {
  live(`the git of a fixture runs no Git LFS filter of the host and none of the repository, also not a required one that ${what}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* temporaryDirectory
      const repository = yield* repositoryIn(root)
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 1\n`
      yield* fs.writeFileString(join(repository, ".gitattributes"), LFS_ATTRIBUTES)
      yield* fs.writeFileString(join(repository, "payload.bin"), pointer)
      yield* hostWhoseGitConfiguration(filter)
      yield* fs.writeFileString(join(repository, ".git/config"), (yield* fs.readFileString(join(repository, ".git/config"))) + filter)
      yield* fixtureGit(["add", "."], repository)
      yield* fixtureGit(["commit", "--quiet", "--message", "A pointer of Git LFS"], repository)
      expect(yield* fixtureGit(["show", "HEAD:payload.bin"], repository)).toBe(pointer)
      yield* fs.remove(join(repository, "payload.bin"))
      yield* fixtureGit(["checkout", "--quiet", "--", "payload.bin"], repository)
      expect(yield* fs.readFileString(join(repository, "payload.bin"))).toBe(pointer)
      yield* fixtureGit(["clone", "--quiet", repository, join(root, "clone")], root)
      expect(yield* fs.readFileString(join(root, "clone/payload.bin"))).toBe(pointer)
    }))
}

live("the git of a fixture is the real git also while a fake git is the first on PATH, and so is the shell word for the script of a fake", () =>
  Effect.gen(function*() {
    const directory = yield* temporaryDirectory
    const fake = yield* fakeTool({ name: "git" })
    yield* fake.behaves("echo 'the fake git'; exit 97")
    expect(yield* fixtureGit(["--version"], directory)).toStartWith("git version ")
    const inAShell = Bun.spawnSync(["sh", "-c", `${REAL_GIT_AS_A_SHELL_WORD} --version`], { cwd: directory, env: { ...process.env } })
    expect([inAShell.exitCode, inAShell.stdout.toString().startsWith("git version ")]).toEqual([0, true])
    expect(yield* fake.calls).toEqual([])
  }))

live("a call of the git of a fixture that fails ends the test with the arguments, the exit code and what git said, and a call that works gives the output as it is", () =>
  Effect.gen(function*() {
    const repository = yield* repositoryIn(yield* temporaryDirectory)
    const failed = yield* Effect.exit(fixtureGit(["rev-parse", "--verify", "a-branch-that-is-not-there"], repository))
    const defect = Exit.isFailure(failed) ? Cause.squash(failed.cause) : undefined
    expect(defect instanceof Error ? defect.message : defect).toBe("git rev-parse --verify a-branch-that-is-not-there failed (exit 128): fatal: Needed a single revision\n")
    expect(yield* fixtureGit(["rev-parse", "--is-inside-work-tree"], repository)).toBe("true\n")
  }))

live("a call of the git of a fixture that is interrupted ends its git", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const waiting = yield* Effect.forkChild(fixtureGit(["-c", "alias.wait=!echo $PPID > pid && mv pid written && exec sleep 5", "wait"], directory))
    const written = fs.readFileString(join(directory, "written")).pipe(Effect.retry(Schedule.spaced("10 millis")))
    const pid = Number(yield* written)
    expect(isAlive(pid)).toBe(true)
    yield* Fiber.interrupt(waiting)
    const alive = yield* Effect.sync(() => isAlive(pid)).pipe(Effect.repeat({ until: (still) => !still, schedule: Schedule.spaced("10 millis"), times: 200 }))
    expect(alive).toBe(false)
  }), 10_000)
