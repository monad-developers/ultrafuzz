import { Effect } from "effect"

const REAL_GIT = Bun.which("git") ?? "git"

export const REAL_GIT_AS_A_SHELL_WORD = `'${REAL_GIT}'`

const withoutTheConfigurationOfTheHost: Readonly<Record<string, string>> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0"
}

const settingsOfAFixture: ReadonlyArray<string> = [
  "user.name=Fixture",
  "user.email=fixture@localhost",
  "filter.lfs.process=",
  "filter.lfs.required=false"
]

const environmentOfAFixture = (): Record<string, string | undefined> => ({ ...process.env, ...withoutTheConfigurationOfTheHost })

export const fixtureGit = Effect.fn("fixtureGit")(function*(args: ReadonlyArray<string>, cwd: string) {
  const command = [REAL_GIT, ...settingsOfAFixture.flatMap((setting) => ["-c", setting]), ...args]
  const child = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: environmentOfAFixture() })
  const ended = Effect.promise(() => Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]))
  const [code, stdout, stderr] = yield* Effect.onInterrupt(ended, () => Effect.sync(() => child.kill()))
  if (code !== 0) return yield* Effect.die(new Error(`git ${args.join(" ")} failed (exit ${code}): ${stderr.slice(-2000)}`))
  return stdout
})
