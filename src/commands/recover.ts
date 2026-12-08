import { Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { Engine } from "../engine"
import { emit } from "../output"
import { executorName, runId } from "./arguments"
import { recoveredLine } from "./render"
import { engineOfCommand, textFlag } from "./shared"

interface RecoverArguments {
  readonly id: Option.Option<string>
  readonly executor: Option.Option<string>
}

const rebuildRecords = Effect.fn("Commands.recover")(function*(given: RecoverArguments) {
  const engine = yield* Engine
  const id = Option.getOrUndefined(given.id)
  if (id) yield* runId(id)
  const { conflicts, failures, runs } = yield* engine.recover({ id, executor: yield* executorName(given.executor) })
  yield* emit({ command: "recover", fields: { runs, failures, conflicts }, text: runs.length > 0 ? runs.map(recoveredLine).join("\n") : "No recoverable runs found." })
})

export const recover = Command.make(
  "recover",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Rebuild the record of this run only."), Argument.optional),
    executor: textFlag({
      name: "executor",
      value: "name",
      description: "Read the storage of this executor only: docker or modal. Without it, every configured executor is read, or for one run ID the executor of the configuration."
    })
  },
  rebuildRecords
).pipe(
  Command.withShortDescription("Rebuild local records from the retained storage of the configured executors."),
  Command.withDescription(
    "Rebuild local records from the retained storage of the configured executors. An existing local record is kept. A store that cannot be used and a local record that differs from its store are reported on standard error and in the JSON result."
  ),
  Command.provide(engineOfCommand)
)
