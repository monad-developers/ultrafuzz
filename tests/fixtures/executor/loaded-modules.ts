import { Effect, Schema } from "effect"
import { applicationLayer } from "../../../src/application"
import { ExecutorRegistry } from "../../../src/executor"
import { ExecutorName } from "../../../src/types"

const executor = Schema.decodeUnknownSync(ExecutorName)(process.argv[2])

await Effect.runPromise(Effect.provide(Effect.flatMap(ExecutorRegistry, (registry) => registry.get(executor)), applicationLayer))

const modalClientLoaded = Object.keys(require.cache).some((path) => path.includes("/node_modules/modal/"))

process.stdout.write(`${JSON.stringify({ executor, modalClientLoaded })}\n`)
