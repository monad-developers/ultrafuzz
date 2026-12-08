import { Context, Effect, Layer } from "effect"
import { CommandFailed, type Completed, completedOnHost, PUBLICATION_FAILURE_TAIL, redactedTail, whatTheCommandSaid } from "./host-command"
import { type Command, Subprocess } from "./subprocess"

type GitUse = "source-snapshot" | "results-publication"

export interface GitCall {
  readonly use: GitUse
  readonly args: readonly [verb: string, ...rest: ReadonlyArray<string>]
  readonly settings?: Readonly<Record<string, string>> | undefined
  readonly cwd: string
  readonly input?: string | undefined
  readonly allowFailure?: boolean | undefined
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"] as const
const NO_EXT_TRANSPORT = ["-c", "protocol.ext.allow=never"] as const
const NO_COMMIT_SIGNING = ["-c", "commit.gpgsign=false"] as const
const GITHUB_CREDENTIALS_FROM_GH_CLI = [
  "-c",
  "credential.https://github.com.helper=",
  "-c",
  "credential.https://github.com.helper=!gh auth git-credential"
] as const
const NEVER_ASK_AT_THE_TERMINAL = { GIT_TERMINAL_PROMPT: "0" } as const
const LEAVE_LFS_POINTERS_UNTIL_ASKED = { GIT_LFS_SKIP_SMUDGE: "1" } as const
const SOURCE_FAILURE_TAIL = 2000

interface Profile {
  readonly options: ReadonlyArray<string>
  readonly addedEnvironment: Readonly<Record<string, string>>
  readonly failed: (call: { readonly verb: string; readonly completed: Completed }) => CommandFailed
}

const PROFILES: Readonly<Record<GitUse, Profile>> = {
  "source-snapshot": {
    options: [...NO_HOOKS, ...NO_EXT_TRANSPORT, ...GITHUB_CREDENTIALS_FROM_GH_CLI],
    addedEnvironment: { ...NEVER_ASK_AT_THE_TERMINAL, ...LEAVE_LFS_POINTERS_UNTIL_ASKED },
    failed: ({ verb, completed }) => new CommandFailed({ message: `Git ${verb} failed: ${redactedTail(whatTheCommandSaid(completed), SOURCE_FAILURE_TAIL)}` })
  },
  "results-publication": {
    options: [...NO_HOOKS, ...NO_COMMIT_SIGNING, ...GITHUB_CREDENTIALS_FROM_GH_CLI],
    addedEnvironment: NEVER_ASK_AT_THE_TERMINAL,
    failed: ({ verb, completed }) =>
      new CommandFailed({ message: `git ${verb} failed (${completed.code}): ${redactedTail(whatTheCommandSaid(completed), PUBLICATION_FAILURE_TAIL)}` })
  }
}

export class Git extends Context.Service<Git, {
  readonly run: (call: GitCall) => Effect.Effect<Completed, CommandFailed>
}>()("ultrafuzz/Git") {
  static readonly layer = Layer.effect(
    Git,
    Effect.gen(function*() {
      const subprocess = yield* Subprocess
      const run = Effect.fn("Git.run")(function*(call: GitCall) {
        const profile = PROFILES[call.use]
        const settings = Object.entries(call.settings ?? {}).flatMap(([name, value]) => ["-c", `${name}=${value}`])
        const command: Command = ["git", ...profile.options, ...settings, ...call.args]
        const completed = yield* completedOnHost(subprocess, {
          command,
          cwd: call.cwd,
          addedEnvironment: profile.addedEnvironment,
          input: call.input
        })
        if (completed.code !== 0 && call.allowFailure !== true) return yield* profile.failed({ verb: call.args[0], completed })
        return completed
      })
      return Git.of({ run })
    })
  )
}
