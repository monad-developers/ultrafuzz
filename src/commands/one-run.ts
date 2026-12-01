import { Effect } from "effect"
import { Argument } from "effect/cli"
import { emit } from "../output"
import { ProcessExit } from "../runtime"
import type { RunRecord } from "../types"
import { failsTheCommand, outcomeFields, runDetailLines } from "./render"

export const runIdArgument = Argument.String("id").pipe(Argument.withDescription("The ID of the run, as launch and list print it."))

export const emitRun = Effect.fn("Commands.emitRun")(function*(command: string, run: RunRecord) {
  yield* emit({ command, fields: { ...outcomeFields(run), run }, text: runDetailLines(run) })
})

const FAILED_COLLECTION_OR_PUBLICATION = 1

export const failIfNotCollectedOrNotPublished = Effect.fn("Commands.failIfNotCollectedOrNotPublished")(function*(run: RunRecord) {
  if (failsTheCommand(run)) return yield* new ProcessExit({ code: FAILED_COLLECTION_OR_PUBLICATION })
})
