import { DateTime, Deferred, Effect, Option } from "effect"
import { Argument, Command } from "effect/cli"
import { Engine, type WatchSelection } from "../engine"
import { emit, OutputFormatInUse } from "../output"
import { FirstRetryDelayMs } from "../retry"
import { ProcessExit, signalExitCode, Stop } from "../runtime"
import { ArgumentRefused, positiveInteger, runId } from "./arguments"
import { watchEventResult, watchSummary } from "./render"
import { engineOfCommand, switchFlag, textFlag } from "./shared"

const DEFAULT_INTERVAL_SECONDS = 60
const SHORTEST_INTERVAL_SECONDS = 5
const LONGEST_INTERVAL_SECONDS = 86_400
const WATCH_FAILURE = 1

interface WatchArguments {
  readonly ids: ReadonlyArray<string>
  readonly label: Option.Option<string>
  readonly interval: Option.Option<string>
  readonly once: boolean
}

const selectionOf = (ids: ReadonlyArray<string>, label: Option.Option<string>): WatchSelection => {
  if (ids.length > 0) return { _tag: "Ids", ids }
  return Option.match(label, { onNone: () => ({ _tag: "Unsettled" }), onSome: (name) => ({ _tag: "Label", label: name }) })
}

const watchExitCode = (ended: { readonly failed: number; readonly notSettled: number; readonly stoppedBy: Option.Option<"SIGINT" | "SIGTERM"> }): number => {
  if (ended.failed > 0) return WATCH_FAILURE
  return Option.match(ended.stoppedBy, { onNone: () => 0, onSome: (signal) => ended.notSettled > 0 ? signalExitCode(signal) : 0 })
}

const watchRuns = Effect.fn("Commands.watch")(function*(given: WatchArguments) {
  const engine = yield* Engine
  const ids = [...new Set(given.ids)]
  if (ids.length > 0 && Option.isSome(given.label)) return yield* new ArgumentRefused({ message: "watch takes run IDs or --label, not both." })
  yield* Effect.forEach(ids, runId, { concurrency: 1, discard: true })
  const seconds = Option.getOrElse(yield* positiveInteger("--interval", given.interval), () => DEFAULT_INTERVAL_SECONDS)
  if (seconds < SHORTEST_INTERVAL_SECONDS || seconds > LONGEST_INTERVAL_SECONDS) {
    return yield* new ArgumentRefused({ message: `--interval must be between ${SHORTEST_INTERVAL_SECONDS} and ${LONGEST_INTERVAL_SECONDS} seconds.` })
  }
  const stopRequest = yield* (yield* Stop).claim
  const format = yield* OutputFormatInUse
  const now = Effect.map(DateTime.now, DateTime.formatIso)
  const rows = yield* engine.watch({
    selection: selectionOf(ids, given.label),
    intervalMs: seconds * 1000,
    once: given.once,
    firstRetryDelayMs: yield* FirstRetryDelayMs,
    stopAfterCurrentRun: stopRequest,
    onEvent: (event) => Effect.provideService(Effect.flatMap(now, (at) => emit(watchEventResult(event, at))), OutputFormatInUse, format)
  })
  const summary = watchSummary(rows, yield* now)
  yield* emit(summary.result)
  const stoppedBy = (yield* Deferred.isDone(stopRequest)) ? Option.some(yield* Deferred.await(stopRequest)) : Option.none()
  const code = watchExitCode({ failed: summary.failed, notSettled: summary.notSettled, stoppedBy })
  if (code !== 0) return yield* new ProcessExit({ code })
}, Effect.scoped)

export const watch = Command.make(
  "watch",
  {
    ids: Argument.String("id").pipe(
      Argument.withDescription("Watch these runs only. Without an ID and without --label, every local run that is not settled is watched."),
      Argument.variadic()
    ),
    label: textFlag({ name: "label", value: "name", description: "Watch the runs with this label. Not together with run IDs." }),
    interval: textFlag({
      name: "interval",
      value: "seconds",
      description: `The pause between two cycles, from ${SHORTEST_INTERVAL_SECONDS} to ${LONGEST_INTERVAL_SECONDS}. The default is ${DEFAULT_INTERVAL_SECONDS}.`
    }),
    once: switchFlag("once", "Do one cycle, print the summary and exit.")
  },
  watchRuns
).pipe(
  Command.withShortDescription("Collect many runs as they end, then print a summary."),
  Command.withDescription(
    "Collect many runs as they end, then print a summary. The exit code is 1 when a collection or a requested publication failed, when a run was given up, or when an ID has no usable record. It is 130 or 143 when SIGINT or SIGTERM stopped the watch before every run was settled."
  ),
  Command.provide(engineOfCommand)
)
