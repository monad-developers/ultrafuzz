import { Effect } from "effect"
import { Command } from "effect/cli"
import { Engine } from "../engine"
import { emit } from "../output"
import { listLine } from "./render"
import { engineOfCommand } from "./shared"

const listRuns = Effect.fn("Commands.list")(function*() {
  const runs = yield* (yield* Engine).list
  yield* emit({ command: "list", fields: { runs }, text: runs.length > 0 ? runs.map(listLine).join("\n") : "No runs yet." })
})

export const list = Command.make("list", {}, listRuns).pipe(
  Command.withShortDescription("List local runs."),
  Command.withDescription("List the local runs. The last column is the path of the local report, or the reason why there is none."),
  Command.provide(engineOfCommand)
)
