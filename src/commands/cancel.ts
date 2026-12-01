import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { runId } from "./arguments"
import { emitRun, runIdArgument } from "./one-run"
import { engineOfCommand } from "./shared"

const requestStop = Effect.fn("Commands.cancel")(function*({ id }: { readonly id: string }) {
  const engine = yield* Engine
  yield* emitRun("cancel", yield* engine.cancel(yield* runId(id)))
})

export const cancel = Command.make("cancel", { id: runIdArgument }, requestStop).pipe(
  Command.withDescription("Request a stop, with time to export artifacts."),
  Command.provide(engineOfCommand)
)
