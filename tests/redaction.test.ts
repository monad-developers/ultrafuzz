import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import { Clock, Effect, FileSystem, PlatformError } from "effect"
import { isRedactionTemporary, redactText } from "../src/redaction"
import { collectedOutputs, redactedInPlace } from "./support/artifacts"
import * as it from "./support/effect"
import { TestTime } from "./support/time"

const live = it.liveLayer(BunFileSystem.layer)
const timed = it.layer(BunFileSystem.layer)

const DEVELOPMENT_MNEMONIC = "test test test test test test test test test test test junk"
const ANVIL_FIRST_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>): Uint8Array =>
  Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part)))

live("an exact secret is replaced even when it is a public development fixture", () =>
  Effect.sync(() => {
    expect(redactText(`seed: ${DEVELOPMENT_MNEMONIC}`)).toEqual({ text: `seed: ${DEVELOPMENT_MNEMONIC}`, count: 0 })
    expect(redactText(`seed: ${DEVELOPMENT_MNEMONIC}`, [DEVELOPMENT_MNEMONIC])).toEqual({ text: "seed: [REDACTED]", count: 1 })
    expect(redactText(`private_key: 0x${ANVIL_FIRST_KEY}`)).toEqual({ text: `private_key: 0x${ANVIL_FIRST_KEY}`, count: 0 })
    expect(redactText(`private_key: 0x${ANVIL_FIRST_KEY}`, [ANVIL_FIRST_KEY])).toEqual({ text: "private_key: 0x[REDACTED]", count: 1 })
  }))

live("of two exact secrets where one holds the other, the longer one is replaced whole, and an empty or repeated one counts for nothing", () =>
  Effect.sync(() => {
    expect(redactText("a long-secret-value and a secret", ["secret", "long-secret-value", "", "secret"])).toEqual({ text: "a [REDACTED] and a [REDACTED]", count: 2 })
  }))

live("a binary file is redacted by exact bytes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    const binary = join(source, "raw/data.bin")
    yield* fs.writeFile(binary, bytes("bin", [0], "ary known-secret ", [0xff, 0xfe, 0x80], " end known-secret", [0xc3]))
    yield* fs.chmod(binary, 0o640)
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(2)
    expect([...(yield* fs.readFile(binary))]).toEqual([...bytes("bin", [0], "ary [REDACTED] ", [0xff, 0xfe, 0x80], " end [REDACTED]", [0xc3])])
    expect((yield* fs.stat(binary)).mode & 0o777).toBe(0o640)
  }))

live("a gzip file is redacted inside, and a file with that name that is no gzip file is redacted as it is", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFile(join(source, "raw/packed.bin.gz"), gzipSync(bytes("known-secret", [0, 0xff], "tail")))
    yield* fs.writeFileString(join(source, "raw/fake.gz"), "not really gzip known-secret\n")
    yield* fs.writeFile(join(source, "raw/clean.txt.gz"), gzipSync("nothing to find\n"))
    const cleanBefore = yield* fs.readFile(join(source, "raw/clean.txt.gz"))
    expect(yield* redactedInPlace(source, ["known-secret"])).toBe(2)
    expect([...gunzipSync(yield* fs.readFile(join(source, "raw/packed.bin.gz")))]).toEqual([...bytes("[REDACTED]", [0, 0xff], "tail")])
    expect(yield* fs.readFileString(join(source, "raw/fake.gz"))).toBe("not really gzip [REDACTED]\n")
    expect([...(yield* fs.readFile(join(source, "raw/clean.txt.gz")))]).toEqual([...cleanBefore])
  }))

live("a redaction pass that meets a file it cannot read fails in the words of the system and leaves no temporary file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "raw/a-first.txt"), "known-secret\n")
    yield* fs.writeFileString(join(source, "raw/locked.txt"), "known-secret\n")
    yield* fs.chmod(join(source, "raw/locked.txt"), 0)
    const failure = yield* Effect.flip(redactedInPlace(source, ["known-secret"]))
    yield* fs.chmod(join(source, "raw/locked.txt"), 0o600)
    expect(String(failure.cause)).toBe(`Error: EACCES: permission denied, open '${join(source, "raw/locked.txt")}'`)
    expect(yield* fs.readFileString(join(source, "raw/a-first.txt"))).toBe("[REDACTED]\n")
    expect((yield* fs.readDirectory(join(source, "raw"))).sort()).toEqual(["a-first.txt", "locked.txt", "report.md", "transcript.jsonl"])
  }))

timed("the removal of the temporary file of a redacted file that could not be put in place is given up after 10 seconds, and the failure stays", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const fs = yield* FileSystem.FileSystem
    const { source } = yield* collectedOutputs
    yield* fs.writeFileString(join(source, "raw/a-first.txt"), "known-secret\n")
    const renames = { refused: 0 }
    const refusedRename = Effect.suspend(() => {
      renames.refused++
      return Effect.fail(PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "rename",
        cause: Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" })
      }))
    })
    const whoseTemporaryFileStays: FileSystem.FileSystem = {
      ...fs,
      rename: (from, to) => isRedactionTemporary(from) ? refusedRename : fs.rename(from, to),
      remove: (path, options) => renames.refused > 0 && isRedactionTemporary(path) ? Effect.never : fs.remove(path, options)
    }
    const started = yield* Clock.currentTimeMillis
    const pass = Effect.flip(Effect.provideService(redactedInPlace(source, ["known-secret"]), FileSystem.FileSystem, whoseTemporaryFileStays))
    const failure = yield* time.pace(pass, 10_000)
    expect(failure.message).toBe("ENOSPC: no space left on device, rename")
    expect((yield* Clock.currentTimeMillis) - started).toBe(10_000)
    expect(yield* fs.readFileString(join(source, "raw/a-first.txt"))).toBe("known-secret\n")
  }))
