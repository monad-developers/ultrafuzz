import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Option, Stream } from "effect"
import { Subprocess } from "../../src/subprocess"
import { temporaryDirectory } from "./workspace"

const HOLDER = resolve(import.meta.dir, "../fixtures/registry/holder.ts")

export const heldByAnotherProcess = Effect.fn("heldByAnotherProcess")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const subprocess = yield* Subprocess
  const releaseMarker = join(yield* temporaryDirectory, "release")
  const holder = yield* subprocess.spawn([process.execPath, HOLDER, file, releaseMarker])
  const said = yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead)
  expect(said).toEqual(Option.some("held"))
  return { release: Effect.andThen(fs.writeFileString(releaseMarker, ""), holder.closed) }
})
