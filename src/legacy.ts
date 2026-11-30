import { Effect, Layer, Logger, Schema } from "effect"
import { ProcessConsole } from "./console"

export class LegacyFailure extends Schema.TaggedError<LegacyFailure>()("LegacyFailure", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export const fromPromise = Effect.fn("Legacy.fromPromise")(<A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new LegacyFailure({ cause }) })
)

const processOutput = Layer.mergeAll(ProcessConsole, Layer.succeed(Logger.LogToStderr, true))

export const toPromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, processOutput))
