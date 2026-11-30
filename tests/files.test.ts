import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, FileSystem } from "effect"
import { failInSystemWords, FileSystemFailure, isMissing, textWithByteOrderMarkKept } from "../src/files"
import * as it from "./support/effect"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

live("a failure of the file system is told in the sentence and with the code of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const missing = join(directory, "nothing")
    const failure = yield* Effect.flip(failInSystemWords(fs.readFileString(missing)))
    expect(failure).toBeInstanceOf(FileSystemFailure)
    expect(failure).toMatchObject({ _tag: "FileSystemFailure", message: `ENOENT: no such file or directory, open '${missing}'`, code: "ENOENT" })
    expect(failure.cause).toMatchObject({ code: "ENOENT", syscall: "open" })
    const onDirectory = yield* Effect.flip(failInSystemWords(fs.readFileString(directory)))
    expect(onDirectory).toMatchObject({ message: "EISDIR: illegal operation on a directory, read", code: "EISDIR" })
  }))

live("a failure that does not come from the file system passes as it is, and so does a value", () =>
  Effect.gen(function*() {
    const own = new Error("a failure of the caller")
    expect(yield* Effect.flip(failInSystemWords(Effect.fail(own)))).toBe(own)
    expect(yield* failInSystemWords(Effect.succeed(7))).toBe(7)
  }))

live("a path that does not exist can be told apart before the failure is put in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const absent = Effect.catchIf(fs.readFileString(join(directory, "nothing")), isMissing, () => Effect.succeed("no file"))
    expect(yield* failInSystemWords(absent)).toBe("no file")
    const refused = yield* Effect.flip(failInSystemWords(Effect.catchIf(fs.readFileString(directory), isMissing, () => Effect.succeed("no file"))))
    expect(refused.code).toBe("EISDIR")
  }))

live("the text of a file keeps a byte order mark, as a read with the utf8 encoding of Node keeps it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = join(yield* temporaryDirectory, "marked.json")
    yield* fs.writeFile(file, Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))
    expect(textWithByteOrderMarkKept(yield* fs.readFile(file))).toBe("\uFEFF{}")
    expect(textWithByteOrderMarkKept(yield* fs.readFile(file))).toBe(readFileSync(file, "utf8"))
    expect(yield* fs.readFileString(file)).toBe("{}")
    expect(textWithByteOrderMarkKept(Uint8Array.from([0x61, 0xff, 0x62]))).toBe("a\uFFFDb")
  }))
