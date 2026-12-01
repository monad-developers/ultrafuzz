import { Deferred, Effect, Option } from "effect"
import { Command } from "effect/cli"
import { serve, usablePort } from "../dashboard"
import { Engine } from "../engine"
import { emit } from "../output"
import { Stop } from "../runtime"
import { positiveInteger } from "./arguments"
import { textFlag, workspaceOfCommand } from "./shared"

const DEFAULT_PORT = 3000

const serveDashboardUntilStopped = Effect.fn("Commands.viewer")(function*(given: { readonly port: Option.Option<string> }) {
  const stopRequest = yield* (yield* Stop).claim
  const port = yield* usablePort(Option.getOrElse(yield* positiveInteger("--port", given.port), () => DEFAULT_PORT))
  const served = Effect.gen(function*() {
    const { url } = yield* serve(port)
    yield* emit({ command: "viewer", fields: { url }, text: `Dashboard: ${url}` })
    yield* Deferred.await(stopRequest)
  })
  yield* Effect.provide(Effect.scoped(served), Engine.layer)
}, Effect.scoped)

export const viewer = Command.make(
  "viewer",
  { port: textFlag({ name: "port", value: "number", description: `The port of the dashboard on 127.0.0.1. The default is ${DEFAULT_PORT}.` }) },
  serveDashboardUntilStopped
).pipe(
  Command.withShortDescription("Serve the local dashboard on 127.0.0.1."),
  Command.withDescription("Serve the local dashboard on 127.0.0.1 until SIGINT or SIGTERM stops it."),
  Command.provide(workspaceOfCommand)
)
