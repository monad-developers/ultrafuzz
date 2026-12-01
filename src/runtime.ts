import { Context, Data, Deferred, Effect, Layer, Logger, Runtime, type Scope } from "effect"
import { ProcessConsole } from "./console"

export type StopSignal = "SIGINT" | "SIGTERM"

export const FAILURE_EXIT_CODE = 1

export const signalExitCode = (signal: StopSignal): number => signal === "SIGINT" ? 130 : 143

export class ProcessExit extends Data.TaggedError("ProcessExit")<{ readonly code: number }> {
  override get [Runtime.errorExitCode]() {
    return this.code
  }
  override readonly [Runtime.errorReported] = false
}

export class Stop extends Context.Service<Stop, {
  readonly claim: Effect.Effect<Deferred.Deferred<StopSignal>, never, Scope.Scope>
}>()("ultrafuzz/Stop") {}

export interface EntryPolicy {
  readonly repeatedSignal: "ends-the-process-after-two-seconds" | "is-ignored"
}

const REPEAT_ENDS_PROCESS_AFTER_MILLIS = 2000

export const makeStop = () => {
  const slot: { claimed: Deferred.Deferred<StopSignal> | undefined } = { claimed: undefined }
  const claim = Effect.acquireRelease(
    Effect.tap(Deferred.make<StopSignal>(), (deferred) =>
      Effect.sync(() => {
        slot.claimed = deferred
      })),
    () =>
      Effect.sync(() => {
        slot.claimed = undefined
      })
  )
  return {
    layer: Layer.succeed(Stop, Stop.of({ claim })),
    deliver: (signal: StopSignal): boolean => slot.claimed !== undefined && Deferred.doneUnsafe(slot.claimed, Effect.succeed(signal))
  }
}

const exitFlushed = (code: number): void => {
  const standardOutput = { notWritten: false }
  const closed = [process.stdout, process.stderr].map((stream) =>
    new Promise<void>((done) => {
      stream.once("error", () => {
        if (stream === process.stdout) standardOutput.notWritten = true
        done()
      })
      stream.end(() => setImmediate(done))
    })
  )
  void Promise.all(closed).then(() => process.exit(code === 0 && standardOutput.notWritten ? 1 : code))
}

export const runMain = <A, E>(program: Effect.Effect<A, E, Stop>, policy: EntryPolicy): void => {
  const stop = makeStop()
  const run = Runtime.makeRunMain(({ fiber, teardown }) => {
    const first: { at: number | undefined } = { at: undefined }
    const receive = (signal: StopSignal) => (): void => {
      if (first.at !== undefined) {
        const late = performance.now() - first.at > REPEAT_ENDS_PROCESS_AFTER_MILLIS
        if (late && policy.repeatedSignal === "ends-the-process-after-two-seconds") process.exit(signalExitCode(signal))
        return
      }
      first.at = performance.now()
      if (!stop.deliver(signal)) {
        fiber.interruptUnsafe(fiber.id, Context.make(Runtime.InterruptExitCode, signalExitCode(signal)))
      }
    }
    const onInterrupt = receive("SIGINT")
    const onTerminate = receive("SIGTERM")
    process.on("SIGINT", onInterrupt)
    process.on("SIGTERM", onTerminate)
    fiber.addObserver((exit) => {
      process.off("SIGINT", onInterrupt)
      process.off("SIGTERM", onTerminate)
      teardown(exit, exitFlushed)
    })
  })
  const entry = Layer.mergeAll(stop.layer, ProcessConsole, Layer.succeed(Logger.LogToStderr, true))
  run(Effect.provide(program, entry), { disableErrorReporting: true })
}
