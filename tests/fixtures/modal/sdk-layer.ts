import { Effect, Layer, Result } from "effect"
import { ModalSdk } from "../../../src/modal"

const packageIsLoaded = (): boolean => Object.keys(require.cache).some((path) => path.includes("/node_modules/modal/"))

const built = Effect.provide(Effect.map(ModalSdk, (sdk) => sdk), Layer.fresh(ModalSdk.layer))

const report = Effect.gen(function*() {
  const loadedBeforeTheLayer = packageIsLoaded()
  const first = yield* built
  const loadedByTheLayer = packageIsLoaded()
  const second = yield* built
  const clients = [yield* Effect.result(first.client), yield* Effect.result(second.client), yield* Effect.result(first.client)]
  const made = clients.filter(Result.isSuccess).map((client) => client.success)
  return {
    loadedBeforeTheLayer,
    loadedByTheLayer,
    clientsMade: made.length,
    distinctClients: new Set(made).size,
    refusals: clients.filter(Result.isFailure).map((client) => `${client.failure._tag}: ${client.failure.message}`)
  }
})

process.stdout.write(`${JSON.stringify(await Effect.runPromise(report))}\n`)
