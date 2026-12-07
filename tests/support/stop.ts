import { Deferred, Effect, Layer } from "effect"
import { Stop, type StopSignal } from "../../src/runtime"

export const stopOn = (received: Deferred.Deferred<StopSignal>): Layer.Layer<Stop> => Layer.succeed(Stop, Stop.of({ claim: Effect.succeed(received) }))

export const neverStopped: Layer.Layer<Stop> = Layer.succeed(Stop, Stop.of({ claim: Deferred.make<StopSignal>() }))
