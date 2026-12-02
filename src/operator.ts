import { createInterface } from "node:readline"
import { Context, Effect } from "effect"

export interface Operator {
  readonly stdinIsTerminal: boolean
  readonly stderrIsTerminal: boolean
  readonly inCi: boolean
  readonly answer: (question: string) => Effect.Effect<string>
}

const answerOnTerminal = (question: string): Effect.Effect<string> =>
  Effect.callback<string>((resume) => {
    const lines = createInterface({ input: process.stdin, output: process.stderr })
    const endOfInputIsAnEmptyAnswer = (): void => resume(Effect.succeed(""))
    lines.once("close", endOfInputIsAnEmptyAnswer)
    lines.once("SIGINT", () => {
      lines.off("close", endOfInputIsAnEmptyAnswer)
      lines.close()
      process.kill(process.pid, "SIGINT")
    })
    lines.question(question, (answer) => {
      resume(Effect.succeed(answer))
      lines.close()
    })
    return Effect.sync(() => lines.close())
  })

export const Operator = Context.Reference<Operator>("ultrafuzz/Operator", {
  defaultValue: () => ({
    stdinIsTerminal: Boolean(process.stdin.isTTY),
    stderrIsTerminal: Boolean(process.stderr.isTTY),
    inCi: Boolean(process.env["CI"]),
    answer: answerOnTerminal
  })
})
