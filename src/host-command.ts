import { constants } from "node:os"
import { Effect, Schema } from "effect"
import { environmentSecrets, redactText } from "./artifacts"
import type { Command, Ending, Subprocess, SubprocessError } from "./subprocess"

export interface Completed {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export class CommandNotCompleted extends Schema.TaggedError<CommandNotCompleted>()("CommandNotCompleted", {
  reason: Schema.String,
  cause: Schema.Defect()
}) {
  override get message() {
    return this.reason
  }
}

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", { message: Schema.String }) {}

const SHELL_EXIT_CODE_BEFORE_THE_SIGNAL_NUMBER = 128

const exitCodeAsAShellGivesIt = (ending: Ending): number =>
  ending._tag === "Exited" ? ending.code : SHELL_EXIT_CODE_BEFORE_THE_SIGNAL_NUMBER + constants.signals[ending.signal]

const inSystemWords = (failure: SubprocessError): CommandNotCompleted => new CommandNotCompleted({ reason: failure.reason, cause: failure })

export const redactedTail = (text: string, characters: number): string => redactText(text, environmentSecrets()).text.slice(-characters)

export const whatTheCommandSaid = (completed: Completed): string => completed.stderr || completed.stdout

export const PUBLICATION_FAILURE_TAIL = 3000

export const firstTwoWordsFailed = (command: Command, completed: Completed): CommandFailed =>
  new CommandFailed({
    message: `${command[0]} ${command[1]} failed (${completed.code}): ${redactedTail(whatTheCommandSaid(completed), PUBLICATION_FAILURE_TAIL)}`
  })

export interface HostCommand {
  readonly command: Command
  readonly cwd?: string | undefined
  readonly addedEnvironment?: Readonly<Record<string, string>> | undefined
  readonly input?: string | undefined
}

const environmentOfThisProcessWith = (added: Readonly<Record<string, string>>): Record<string, string | undefined> => ({
  ...process.env,
  ...added
})

export const completedOnHost = Effect.fn("HostCommand.completedOnHost")(function*(subprocess: Subprocess["Service"], call: HostCommand) {
  const result = yield* Effect.mapError(
    subprocess.run(call.command, {
      cwd: call.cwd,
      env: call.addedEnvironment === undefined ? undefined : environmentOfThisProcessWith(call.addedEnvironment),
      input: call.input,
      group: "inherited"
    }),
    inSystemWords
  )
  const completed: Completed = { code: exitCodeAsAShellGivesIt(result.ending), stdout: result.stdout, stderr: result.stderr }
  return completed
})
