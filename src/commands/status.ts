import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { runId } from "./arguments"
import { emitRun, runIdArgument } from "./one-run"
import { engineOfCommand } from "./shared"

const refreshRun = Effect.fn("Commands.status")(function*({ id }: { readonly id: string }) {
  const engine = yield* Engine
  yield* emitRun("status", yield* engine.status(yield* runId(id)))
})

export const status = Command.make("status", { id: runIdArgument }, refreshRun).pipe(
  Command.withShortDescription("Refresh a run. Collect its report if it ended."),
  Command.withDescription("Refresh a run. Collect its report if it ended. A failed audit, a failed collection and a failed publication do not fail this command."),
  Command.provide(engineOfCommand)
)
