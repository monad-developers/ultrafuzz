import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { appendFileSync } from "node:fs"
import { Duration, Effect, FileSystem, Layer } from "effect"
import { runMain } from "../../../src/runtime"
import { Subprocess } from "../../../src/subprocess"
import { workerEntry, WorkerLimits } from "../../../src/worker"
import { isThisFile } from "../../support/open-file"

const argumentAfter = (flag: string): string => process.argv[process.argv.indexOf(flag) + 1] ?? ""

const neverRead = argumentAfter("--never-read")
const proof = argumentAfter("--proof")

const keepTheProcessAliveUntilStopped = (): () => void => {
  const alive = setInterval(() => appendFileSync(proof, "reading\n"), 20)
  return () => {
    clearInterval(alive)
    appendFileSync(proof, "stopped\n")
  }
}

const readThatNeverEndsAndKeepsTheProcessAlive = Effect.callback<never>(() => Effect.sync(keepTheProcessAliveUntilStopped()))

const OneFileIsNeverRead = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (files) => ({
    ...files,
    readFile: (path: string) => isThisFile(path, neverRead) ? readThatNeverEndsAndKeepsTheProcessAlive : files.readFile(path)
  }))
)

const OneSecondOfGrace = Layer.effect(WorkerLimits, Effect.map(WorkerLimits, (defaults) => ({ ...defaults, stopGrace: Duration.seconds(1) })))

const platform = Layer.mergeAll(Layer.provide(OneFileIsNeverRead, BunFileSystem.layer), Subprocess.layer, OneSecondOfGrace)

runMain(Effect.provide(workerEntry, platform), { repeatedSignal: "is-ignored" })
