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
  const runs = yield* engine.recover({ id, executor: yield* executorName(given.executor) })
  yield* emit({ command: "recover", fields: { runs }, text: runs.length > 0 ? runs.map(recoveredLine).join("\n") : "No recoverable runs found." })
})

export const recover = Command.make(
  "recover",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Rebuild the record of this run only."), Argument.optional),
    executor: textFlag({ name: "executor", value: "name", description: "The executor whose storage is read: docker or modal. The default is executor in the configuration." })
  },
  rebuildRecords
).pipe(
  Command.withShortDescription("Rebuild local records from the executor's retained storage."),
  Command.withDescription("Rebuild local records from the executor's retained storage. An existing local record is kept."),
  Command.provide(engineOfCommand)
)
