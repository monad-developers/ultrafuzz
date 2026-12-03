import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { emit } from "../output"
import { runId } from "./arguments"
import { runIdArgument } from "./one-run"
import { outcomeFields, statusLines } from "./render"
import { engineOfCommand } from "./shared"

const refreshRun = Effect.fn("Commands.status")(function*({ id }: { readonly id: string }) {
  const engine = yield* Engine
  const run = yield* engine.status(yield* runId(id))
  yield* emit({ command: "status", fields: { ...outcomeFields(run), run }, text: statusLines(run) })
})

export const status = Command.make("status", { id: runIdArgument }, refreshRun).pipe(
  Command.withShortDescription("Refresh a run. Collect its report if it ended."),
  Command.withDescription("Refresh a run. Collect its report if it ended. A failed audit, a failed collection and a failed publication do not fail this command."),
  Command.provide(engineOfCommand)
)
