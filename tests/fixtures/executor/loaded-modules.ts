import { Schema } from "effect"
import { loadExecutor } from "../../../src/executor"
import { ExecutorName } from "../../../src/types"

const executor = Schema.decodeUnknownSync(ExecutorName)(process.argv[2])

await loadExecutor(executor)

const modalClientLoaded = Object.keys(require.cache).some((path) => path.includes("/node_modules/modal/"))

process.stdout.write(`${JSON.stringify({ executor, modalClientLoaded })}\n`)
