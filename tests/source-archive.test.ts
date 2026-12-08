import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { closeSync, constants, openSync, writeSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { Clock, Effect, FileSystem } from "effect"
import { extractSourceArchive } from "../src/source-archive"
import { listing, tarEntry, tarOf } from "./support/docker"
import * as it from "./support/effect"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const NO_STOP_AND_NO_TIME_LIMIT = { cutoffEpochMs: Number.MAX_SAFE_INTEGER, stopRequested: () => false }

const emptyWorkspace = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const home = yield* temporaryDirectory
  yield* fs.makeDirectory(join(home, "workspace"))
  yield* fs.makeDirectory(join(home, "beside"))
  return { home, archive: join(home, "source.tar.gz"), into: join(home, "workspace"), beside: join(home, "beside") }
})

live("a source archive is unpacked with its files, its links and its executable bits", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { archive, into } = yield* emptyWorkspace
    yield* fs.writeFile(archive, gzipSync(tarOf(
      tarEntry({ path: "./", type: "Directory", mode: 0o755 }),
      tarEntry({ path: "./src/", type: "Directory", mode: 0o755 }),
      tarEntry({ path: "./src/Vault.sol", mode: 0o644 }, "contract Vault {}\n"),
      tarEntry({ path: "./build.sh", mode: 0o755 }, "#!/bin/sh\n"),
      tarEntry({ path: "./latest", type: "SymbolicLink", linkpath: "src/Vault.sol" })
    )))
    yield* extractSourceArchive({ archive, into, ...NO_STOP_AND_NO_TIME_LIMIT })
    expect(yield* listing(into)).toEqual(["build.sh", "latest", "src/", "src/Vault.sol"])
    expect(yield* fs.readFileString(join(into, "src/Vault.sol"))).toBe("contract Vault {}\n")
    expect(yield* fs.readLink(join(into, "latest"))).toBe("src/Vault.sol")
    expect([(yield* fs.stat(join(into, "build.sh"))).mode & 0o111, (yield* fs.stat(join(into, "src/Vault.sol"))).mode & 0o111]).toEqual([0o111, 0])
  }))

live("an entry of a source archive that would leave the workspace is not written outside of it: a name above it, an absolute name and a name behind a link", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { archive, beside, home, into } = yield* emptyWorkspace
    yield* fs.writeFile(archive, gzipSync(tarOf(
      tarEntry({ path: "first.sol" }, "first\n"),
      tarEntry({ path: "../climbed.sol" }, "climbed\n"),
      tarEntry({ path: join(beside, "absolute.sol") }, "absolute\n"),
      tarEntry({ path: "way-out", type: "SymbolicLink", linkpath: beside }),
      tarEntry({ path: "way-out/through.sol" }, "through\n"),
      tarEntry({ path: "last.sol" }, "last\n")
    )))
    yield* extractSourceArchive({ archive, into, ...NO_STOP_AND_NO_TIME_LIMIT })
    expect([...(yield* fs.readDirectory(home))].sort()).toEqual(["beside", "source.tar.gz", "workspace"])
    expect(yield* fs.readDirectory(beside)).toEqual([])
    expect([yield* fs.readFileString(join(into, "first.sol")), yield* fs.readFileString(join(into, "last.sol"))]).toEqual(["first\n", "last\n"])
  }))

const BROKEN_ARCHIVES: ReadonlyArray<{ readonly title: string; readonly bytes: Uint8Array; readonly sentence: string }> = [
  {
    title: "a source archive that is cut off",
    bytes: gzipSync(tarOf(tarEntry({ path: "first.sol" }, "first\n".repeat(20_000)))).subarray(0, 200),
    sentence: "unexpected end of file"
  },
  { title: "a file that is no archive at the place of the source archive", bytes: Buffer.from("no archive\n".repeat(100)), sentence: "TAR_BAD_ARCHIVE: Unrecognized archive format" }
]

for (const { bytes, sentence, title } of BROKEN_ARCHIVES) {
  live(`${title} fails the unpacking in the words of the tar library`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { archive, into } = yield* emptyWorkspace
      yield* fs.writeFile(archive, bytes)
      const failure = yield* Effect.flip(extractSourceArchive({ archive, into, ...NO_STOP_AND_NO_TIME_LIMIT }))
      expect(failure.message).toContain(sentence)
    }))
}

const archiveThatIsStillArriving = Effect.fn("archiveThatIsStillArriving")(function*(pipe: string) {
  expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0)
  const writer = yield* Effect.acquireRelease(Effect.sync(() => openSync(pipe, constants.O_RDWR)), (open) => Effect.sync(() => closeSync(open)))
  return { arrives: (entry: Uint8Array) => Effect.sync(() => writeSync(writer, entry)) }
})

const ENDS_OF_AN_UNPACKING: ReadonlyArray<{
  readonly title: string
  readonly sentence: string
  readonly limits: (now: number) => { readonly cutoffEpochMs: number; readonly stopRequested: () => boolean }
}> = [
  {
    title: "a stop request",
    sentence: "Cancelled during source preparation",
    limits: () => ({ cutoffEpochMs: Number.MAX_SAFE_INTEGER, stopRequested: () => true })
  },
  {
    title: "the end of the time for the first harness call",
    sentence: "Timed out preparing source",
    limits: (now) => ({ cutoffEpochMs: now + 250, stopRequested: () => false })
  }
]

for (const { limits, sentence, title } of ENDS_OF_AN_UNPACKING) {
  live(`${title} ends the unpacking of a source archive that is still arriving with its own sentence, and an entry that arrives later is not written`, () =>
    Effect.gen(function*() {
      const { archive, into } = yield* emptyWorkspace
      const source = yield* archiveThatIsStillArriving(archive)
      yield* source.arrives(tarEntry({ path: "first.sol" }, "first\n"))
      const failure = yield* Effect.flip(extractSourceArchive({ archive, into, ...limits(yield* Clock.currentTimeMillis) }))
      expect(failure.message).toBe(sentence)
      yield* source.arrives(tarOf(tarEntry({ path: "late.sol" }, "late\n")))
      yield* Effect.sleep("300 millis")
      expect(yield* listing(into)).toEqual(["first.sol"])
    }))
}
