import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { runId } from "./arguments"
import { emitRun, failIfNotCollectedOrNotPublished, runIdArgument } from "./one-run"
import { engineOfCommand, switchFlag } from "./shared"

const collectRun = Effect.fn("Commands.collect")(function*({ force, id }: { readonly id: string; readonly force: boolean }) {
  const engine = yield* Engine
  const run = yield* engine.collect({ id: yield* runId(id), downloadAgain: force })
  yield* emitRun("collect", run)
  yield* failIfNotCollectedOrNotPublished(run)
})

export const collect = Command.make(
  "collect",
  {
    id: runIdArgument,
    force: switchFlag(
      "force",
      "Download and package again. If this fails for a run that is already collected, the command fails, and the earlier package and the record stay as they are."
    )
  },
  collectRun
).pipe(
  Command.withShortDescription("Collect the local report. Retry publication if it is enabled."),
  Command.withDescription(
    "Collect the local report. Retry publication if it is enabled. The exit code is 1 when the collection or a requested publication failed."
  ),
  Command.provide(engineOfCommand)
)
