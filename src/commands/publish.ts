import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { runId } from "./arguments"
import { emitRun, failIfNotCollectedOrNotPublished, runIdArgument } from "./one-run"
import { engineOfCommand } from "./shared"

const publishRun = Effect.fn("Commands.publish")(function*({ id }: { readonly id: string }) {
  const engine = yield* Engine
  const run = yield* engine.publish(yield* runId(id))
  yield* emitRun("publish", run)
  yield* failIfNotCollectedOrNotPublished(run)
})

export const publish = Command.make("publish", { id: runIdArgument }, publishRun).pipe(
  Command.withShortDescription("Publish a run that has ended. Collect it first if needed."),
  Command.withDescription(
    "Publish a run that has ended, also one that was launched without --publish. The run is collected first if it has no local package. No audit runs. The exit code is 1 when the collection or the publication failed."
  ),
  Command.provide(engineOfCommand)
)
