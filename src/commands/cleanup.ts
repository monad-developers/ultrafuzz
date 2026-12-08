import { Effect, Layer, Option } from "effect"
import { Command } from "effect/cli"
import { automaticCleanupLine, turnedOff, turnedOn } from "../automatic-cleanup"
import { emit } from "../output"
import { Retention } from "../retention"
import { FAILURE_EXIT_CODE, ProcessExit } from "../runtime"
import { ArgumentRefused, executorName, timerAction } from "./arguments"
import { cleanupLines } from "./render"
import { switchFlag, textFlag, workspaceOfCommand } from "./shared"

interface CleanupArguments {
  readonly dryRun: boolean
  readonly executor: Option.Option<string>
  readonly timer: Option.Option<string>
}

const changeAutomaticCleanup = Effect.fn("Commands.cleanup.timer")(function*(action: "install" | "remove") {
  const { schema: _schema, ...automatic } = yield* (action === "install" ? turnedOn : turnedOff)
  yield* emit({ command: "cleanup", fields: { automatic }, text: yield* automaticCleanupLine(automatic) })
  if (automatic.error !== undefined) return yield* new ProcessExit({ code: FAILURE_EXIT_CODE })
})

const removeOldStores = Effect.fn("Commands.cleanup")(function*(given: CleanupArguments) {
  const action = yield* timerAction(given.timer)
  if (action !== undefined) {
    if (given.dryRun || Option.isSome(given.executor)) return yield* new ArgumentRefused({ message: "--timer does not go together with --dry-run or --executor." })
    return yield* changeAutomaticCleanup(action)
  }
  const retention = yield* Retention
  const result = yield* retention.cleanup({ dryRun: given.dryRun, executor: yield* executorName(given.executor) })
  yield* emit({ command: "cleanup", fields: result, text: cleanupLines(result) })
  if (result.selected.some((run) => run.outcome === "failed")) return yield* new ProcessExit({ code: FAILURE_EXIT_CODE })
})

export const cleanup = Command.make(
  "cleanup",
  {
    dryRun: switchFlag("dry-run", "Show what would be removed. Nothing is removed, and no record is written."),
    executor: textFlag({ name: "executor", value: "name", description: "Work only on the runs of this executor: docker or modal. The default is every run of the workspace." }),
    timer: textFlag({
      name: "timer",
      value: "install|remove",
      description:
        "Turn automatic cleanup on or off, and remember it in the workspace. install adds a systemd timer of this user that runs cleanup every hour. remove takes it away. No cleanup pass runs. Not together with --dry-run or --executor."
    })
  },
  removeOldStores
).pipe(
  Command.withShortDescription("Remove the stores of old runs at the executor. The local report stays."),
  Command.withDescription(
    "Remove the store of each run that ended longer ago than the retention period, at the executor of that run. A run is removed also when it was not collected or not published. The local report and package stay. The exit code is 1 when a removal failed, or when --timer could not install or remove the timer."
  ),
  Command.provide(Layer.provideMerge(Retention.layer, workspaceOfCommand))
)
