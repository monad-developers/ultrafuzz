import { constants } from "node:os"
import { Effect, Schema } from "effect"
import { environmentSecrets, redactText } from "./redaction"
import { type Command, type Ending, environmentOfThisProcessWith, type Subprocess } from "./subprocess"

export interface Completed {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", { message: Schema.String }) {}

const SIGNAL_EXIT_BASE = 128

const shellExitCode = (ending: Ending): number => ending._tag === "Exited" ? ending.code : SIGNAL_EXIT_BASE + constants.signals[ending.signal]

export const redactedTail = (text: string, characters: number): string => redactText(text, environmentSecrets()).text.slice(-characters)

export const whatTheCommandSaid = (completed: Completed): string => completed.stderr || completed.stdout

export const PUBLICATION_FAILURE_TAIL = 3000

export const commandFailed = (command: Command, completed: Completed): CommandFailed =>
  new CommandFailed({
    message: `${command[0]} ${command[1]} failed (${completed.code}): ${redactedTail(whatTheCommandSaid(completed), PUBLICATION_FAILURE_TAIL)}`
  })

interface HostCommand {
  readonly command: Command
  readonly cwd?: string | undefined
  readonly addedEnvironment?: Readonly<Record<string, string>> | undefined
  readonly input?: string | undefined
}

export const completedOnHost = Effect.fn("HostCommand.completedOnHost")(function*(subprocess: Subprocess["Service"], call: HostCommand) {
  const result = yield* Effect.mapError(
    subprocess.run(call.command, {
      cwd: call.cwd,
      env: call.addedEnvironment === undefined ? undefined : environmentOfThisProcessWith(call.addedEnvironment),
      input: call.input,
      group: "inherited"
    }),
    (failure) => new CommandFailed({ message: failure.reason })
  )
  const completed: Completed = { code: shellExitCode(result.ending), stdout: result.stdout, stderr: result.stderr }
  return completed
})
