import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { runId } from "./arguments"
import { emitRun, failIfNotCollectedOrNotPublished, runIdArgument } from "./one-run"
import { engineOfCommand } from "./shared"

const waitForRun = Effect.fn("Commands.wait")(function*({ id }: { readonly id: string }) {
  const engine = yield* Engine
  const run = yield* engine.wait(yield* runId(id))
  yield* emitRun("wait", run)
  yield* failIfNotCollectedOrNotPublished(run)
})

export const wait = Command.make("wait", { id: runIdArgument }, waitForRun).pipe(
  Command.withShortDescription("Wait until a run ends and its report is collected."),
  Command.withDescription(
    "Wait until a run ends and its report is collected. The exit code is 1 when the collection or a requested publication failed. A failed audit does not fail this command."
  ),
  Command.provide(engineOfCommand)
)
