import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { join } from "node:path"
import { Effect, FileSystem, Layer, Option, Result } from "effect"
import {
  copyOneFileOrLink,
  copyWholeTree,
  directoryHeldOpen,
  existsFollowingLinks,
  failInSystemWords,
  FileSystemFailure,
  ifPresent,
  isFile,
  isInside,
  isMissing,
  isNonemptyFile,
  isText,
  namesInAnyOrder,
  newFileWithOwnerAndMode,
  readSmallRegularFile,
  readTextWithoutByteOrderMark,
  regularFileHeldOpen,
  removeWholeTree,
  sha256OfFile,
  sizeOfRegularFile,
  sortedNamesIn,
  textWithByteOrderMarkKept
} from "../src/files"
import * as it from "./support/effect"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)
const unlessRoot = process.getuid?.() === 0 ? live.skip : live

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

live("a copy of one file or link replaces a file that is there, keeps the mode, leaves a link a link, and refuses a directory in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const place = (name: string): string => join(directory, name)
    yield* fs.writeFileString(place("script.sh"), "#!/bin/sh\n")
    yield* fs.chmod(place("script.sh"), 0o755)
    yield* fs.writeFileString(place("there"), "an older and longer text\n")
    yield* copyOneFileOrLink(place("script.sh"), place("there"))
    expect([yield* fs.readFileString(place("there")), ((yield* fs.stat(place("there"))).mode & 0o777).toString(8)]).toEqual(["#!/bin/sh\n", "755"])
    yield* fs.symlink("script.sh", place("link"))
    yield* copyOneFileOrLink(place("link"), place("copied-link"))
    expect((yield* fs.lstat(place("copied-link"))).type).toBe("SymbolicLink")
    yield* fs.makeDirectory(place("tree/deeper"), { recursive: true })
    yield* fs.writeFileString(place("tree/deeper/file"), "not copied\n")
    const refused = yield* Effect.flip(copyOneFileOrLink(place("tree"), place("copied-tree")))
    expect(refused).toBeInstanceOf(FileSystemFailure)
    expect([refused.code, refused.message]).toEqual([
      "ERR_FS_EISDIR",
      `Path is a directory: cp returned EISDIR (${place("tree")} is a directory (not copied)) ${place("tree")}`
    ])
    expect(yield* fs.exists(place("copied-tree"))).toBe(false)
  }))

live("a read of the text of a file drops a byte order mark at the start and no other, and a path with nothing fails as a missing path", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const file = join(directory, "marked.json")
    yield* fs.writeFile(file, Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0xef, 0xbb, 0xbf, 0x7d]))
    expect(yield* readTextWithoutByteOrderMark(file)).toBe("{\uFEFF}")
    expect(textWithByteOrderMarkKept(yield* fs.readFile(file))).toBe("\uFEFF{\uFEFF}")
    const missing = join(directory, "nothing")
    expect(yield* ifPresent(readTextWithoutByteOrderMark(missing))).toEqual(Option.none())
    expect((yield* Effect.flip(failInSystemWords(readTextWithoutByteOrderMark(missing)))).message).toBe(`ENOENT: no such file or directory, open '${missing}'`)
    expect((yield* Effect.flip(failInSystemWords(readTextWithoutByteOrderMark(directory)))).message).toBe("EISDIR: illegal operation on a directory, read")
  }))

live("a path exists when it leads to something through its links: a link to a file does, a link to nothing and a path with nothing do not, and a path below a file fails in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const place = (name: string): string => join(directory, name)
    yield* fs.writeFileString(place("file"), "text\n")
    yield* fs.symlink("file", place("link"))
    yield* fs.symlink("nothing", place("dangling"))
    const paths = [place("file"), directory, place("link"), place("dangling"), place("nothing")]
    expect(yield* Effect.forEach(paths, existsFollowingLinks, { concurrency: 1 })).toEqual([true, true, true, false, false])
    const belowAFile = yield* Effect.flip(failInSystemWords(existsFollowingLinks(place("file/below"))))
    expect([belowAFile.code, belowAFile.message]).toEqual(["ENOTDIR", `ENOTDIR: not a directory, access '${place("file/below")}'`])
  }))

live("the names in a directory come sorted by code unit from the sorted listing and as the same set from the other, and a path with nothing fails as a missing path", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const names = ["b", "a", "B", "9", "10", ".hidden", "sub"]
    yield* Effect.forEach(names.slice(0, -1), (name) => fs.writeFileString(join(directory, name), ""), { concurrency: 1, discard: true })
    yield* fs.makeDirectory(join(directory, "sub/deeper"), { recursive: true })
    expect(yield* sortedNamesIn(directory)).toEqual([".hidden", "10", "9", "B", "a", "b", "sub"])
    expect(new Set(yield* namesInAnyOrder(directory))).toEqual(new Set(names))
    expect((yield* namesInAnyOrder(directory)).length).toBe(names.length)
    const missing = join(directory, "nothing")
    expect(yield* ifPresent(sortedNamesIn(missing))).toEqual(Option.none())
    expect(yield* ifPresent(namesInAnyOrder(missing))).toEqual(Option.none())
    expect((yield* Effect.flip(failInSystemWords(sortedNamesIn(missing)))).message).toBe(`ENOENT: no such file or directory, scandir '${missing}'`)
    expect((yield* Effect.flip(failInSystemWords(namesInAnyOrder(missing)))).message).toBe(`ENOENT: no such file or directory, scandir '${missing}'`)
  }))

live("a copy of a whole tree brings every directory, file and link, a link with a relative target becomes a link to the absolute path in the source tree, and a file that is there is kept or replaced as the caller says", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const from = join(directory, "from")
    const to = join(directory, "to")
    yield* fs.makeDirectory(join(from, "sub/deeper"), { recursive: true })
    yield* fs.writeFileString(join(from, "a.txt"), "the text of the source\n")
    yield* fs.writeFileString(join(from, "sub/deeper/b.txt"), "b\n")
    yield* fs.symlink("a.txt", join(from, "link"))
    yield* copyWholeTree({ from, to, existingFiles: "kept" })
    expect(yield* sortedNamesIn(to)).toEqual(["a.txt", "link", "sub"])
    expect(yield* fs.readFileString(join(to, "sub/deeper/b.txt"))).toBe("b\n")
    expect([(yield* fs.lstat(join(to, "link"))).type, yield* fs.readLink(join(to, "link"))]).toEqual(["SymbolicLink", join(from, "a.txt")])
    yield* fs.writeFileString(join(to, "a.txt"), "a text that was there\n")
    yield* fs.writeFileString(join(from, "sub/new.txt"), "new\n")
    yield* copyWholeTree({ from, to, existingFiles: "kept" })
    expect([yield* fs.readFileString(join(to, "a.txt")), yield* fs.readFileString(join(to, "sub/new.txt"))]).toEqual(["a text that was there\n", "new\n"])
    yield* copyWholeTree({ from, to, existingFiles: "replaced" })
    expect(yield* fs.readFileString(join(to, "a.txt"))).toBe("the text of the source\n")
    const missing = join(directory, "nothing")
    expect((yield* Effect.flip(failInSystemWords(copyWholeTree({ from: missing, to: join(directory, "other"), existingFiles: "kept" })))).code).toBe("ENOENT")
  }))

live("a removal of a whole tree takes a directory with everything below it, takes a link and not what it points to, takes one file, and a path with nothing is no failure", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const place = (name: string): string => join(directory, name)
    yield* fs.makeDirectory(place("tree/sub/deeper"), { recursive: true })
    yield* fs.writeFileString(place("tree/sub/deeper/file"), "text\n")
    yield* fs.makeDirectory(place("kept"))
    yield* fs.writeFileString(place("kept/file"), "stays\n")
    yield* fs.symlink(place("kept"), place("link"))
    yield* fs.writeFileString(place("one"), "text\n")
    yield* Effect.forEach([place("tree"), place("link"), place("one"), place("nothing")], removeWholeTree, { concurrency: 1, discard: true })
    expect(yield* sortedNamesIn(directory)).toEqual(["kept"])
    expect(yield* fs.readFileString(place("kept/file"))).toBe("stays\n")
  }))

live("a removal without the option for a whole tree takes one file or one link, and fails for a directory, also an empty one", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const place = (name: string): string => join(directory, name)
    yield* fs.makeDirectory(place("empty"))
    yield* fs.writeFileString(place("one"), "text\n")
    yield* fs.symlink(place("empty"), place("link"))
    yield* Effect.forEach([place("one"), place("link")], (path) => fs.remove(path, { force: true }), { concurrency: 1, discard: true })
    const refusals = yield* Effect.all([fs.remove(place("empty")), fs.remove(place("empty"), { force: true })].map((removal) => Effect.flip(failInSystemWords(removal))), { concurrency: 1 })
    expect(refusals.map((refusal) => refusal.code)).toEqual(["ERR_FS_EISDIR", "ERR_FS_EISDIR"])
    expect(refusals.map((refusal) => refusal.message.startsWith("Path is a directory: rm returned EISDIR"))).toEqual([true, true])
    expect(yield* sortedNamesIn(directory)).toEqual(["empty"])
  }))

live("only a regular file is a file, and only one with more than white space is nonempty", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const report = join(directory, "report.md")
    const blank = join(directory, "blank.md")
    yield* fs.writeFileString(report, "# Report\n")
    yield* fs.writeFileString(blank, " \n\t")
    yield* fs.symlink(report, join(directory, "link.md"))
    expect(yield* Effect.all([isFile(report), isFile(blank), isFile(join(directory, "link.md")), isFile(directory), isFile(join(directory, "nothing"))], { concurrency: 1 })).toEqual([true, true, true, false, false])
    expect(yield* Effect.all([isNonemptyFile(report), isNonemptyFile(blank), isNonemptyFile(directory), isNonemptyFile(join(directory, "nothing"))], { concurrency: 1 })).toEqual([true, false, false, false])
  }))

it.live("a path is inside a root when it is the root or below it, also when a name starts with two dots", () =>
  Effect.sync(() => {
    expect([isInside("/a/b", "/a/b"), isInside("/a/b", "/a/b/c"), isInside("/a/b", "/a/b/..c"), isInside("/a/b", "/a/b/c/../d")]).toEqual([true, true, true, true])
    expect([isInside("/a/b", "/a"), isInside("/a/b", "/a/bc"), isInside("/a/b", "/a/c"), isInside("/a/b", "/a/b/../c"), isInside("/a/b", "/")]).toEqual([false, false, false, false, false])
  }))

it.live("bytes are text when they are valid UTF-8 without a zero byte", () =>
  Effect.sync(() => {
    const text = [[], [0x41], [0xef, 0xbb, 0xbf, 0x41], [0xe2, 0x82, 0xac], [0xf0, 0x9f, 0x98, 0x80], [0xf4, 0x8f, 0xbf, 0xbf], [0xef, 0xbf, 0xbf]]
    const noText = [[0], [0x41, 0, 0x42], [0x80], [0xc2], [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf], [0xf0, 0x9f, 0x98], [0xf4, 0x90, 0x80, 0x80], [0xff]]
    expect(text.map((bytes) => isText(Uint8Array.from(bytes)))).toEqual(text.map(() => true))
    expect(noText.map((bytes) => isText(Buffer.from(bytes)))).toEqual(noText.map(() => false))
  }))

live("the size of a regular file is its byte count, and a link, a directory or nothing has none", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const file = join(directory, "file")
    yield* fs.writeFileString(file, "12345")
    yield* fs.symlink(file, join(directory, "link"))
    const sizes = yield* Effect.all([file, join(directory, "link"), directory, join(directory, "nothing")].map(sizeOfRegularFile), { concurrency: 1 })
    expect(sizes).toEqual([5, undefined, undefined, undefined])
  }))

live("the SHA-256 of a file is the digest of its bytes, and a file that cannot be read fails in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const file = join(directory, "file")
    yield* fs.writeFileString(file, "abc")
    yield* fs.writeFileString(join(directory, "empty"), "")
    expect(yield* sha256OfFile(file)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(yield* sha256OfFile(join(directory, "empty"))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    expect(yield* Effect.flip(sha256OfFile(join(directory, "nothing")))).toMatchObject({ _tag: "FileSystemFailure", code: "ENOENT" })
  }))

const mkfifo = Effect.fn("mkfifo")(function*(path: string) {
  const code = yield* Effect.promise(() => Bun.spawn(["mkfifo", path], { stdout: "ignore", stderr: "ignore" }).exited)
  if (code !== 0) return yield* Effect.die(new Error(`mkfifo ended with code ${code}.`))
})

live("a small regular file is read whole up to the limit, a file of one byte more is refused, and a path with nothing is absent", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    yield* fs.writeFileString(join(directory, "at-the-limit"), "0123456789")
    yield* fs.writeFileString(join(directory, "above"), "0123456789a")
    yield* fs.writeFileString(join(directory, "empty"), "")
    expect(yield* readSmallRegularFile(join(directory, "at-the-limit"), 10)).toEqual({ _tag: "Read", bytes: Buffer.from("0123456789") })
    expect(yield* readSmallRegularFile(join(directory, "empty"), 10)).toEqual({ _tag: "Read", bytes: Buffer.alloc(0) })
    expect(yield* readSmallRegularFile(join(directory, "above"), 10)).toEqual({ _tag: "Refused", reason: "it is larger than 10 bytes" })
    expect(yield* readSmallRegularFile(join(directory, "nothing"), 10)).toEqual({ _tag: "Absent" })
  }))

live("a named pipe, a symbolic link and a directory are refused as not regular without being opened, and a link is not followed to its file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    yield* fs.writeFileString(join(directory, "target"), "behind the link")
    yield* fs.symlink(join(directory, "target"), join(directory, "link"))
    yield* fs.makeDirectory(join(directory, "directory"))
    yield* mkfifo(join(directory, "pipe"))
    for (const name of ["pipe", "link", "directory"]) {
      expect([name, yield* readSmallRegularFile(join(directory, name), 100)]).toEqual([name, { _tag: "Refused", reason: "it is not a regular file" }])
    }
  }), 10_000)

const whereEveryPathLooksRegular = (regular: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, (files) => ({ ...files, lstat: () => files.lstat(regular) }))),
    BunFileSystem.layer
  ))

live("a path that became a named pipe or a link after it was looked at is opened without waiting and without following, and is refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    yield* fs.writeFileString(join(directory, "target"), "behind the link")
    yield* fs.symlink(join(directory, "target"), join(directory, "link"))
    yield* mkfifo(join(directory, "pipe"))
    const swapped = (name: string) => Effect.provide(readSmallRegularFile(join(directory, name), 100), whereEveryPathLooksRegular(join(directory, "target")))
    expect(yield* swapped("pipe")).toEqual({ _tag: "Refused", reason: "it is not a regular file" })
    const link = yield* swapped("link")
    expect(link._tag).toBe("Refused")
    expect(link._tag === "Refused" ? link.reason : "").toMatch(/ELOOP|symbolic link/i)
    expect(yield* swapped("target")).toEqual({ _tag: "Read", bytes: Buffer.from("behind the link") })
  }), 10_000)

const whatItPointsAt = (path: string): string | undefined => {
  try {
    return readlinkSync(path)
  } catch {
    return undefined
  }
}

const heldAndLetGoInOneTurn = (directory: string) =>
  Effect.runSync(Effect.scoped(Effect.map(directoryHeldOpen(directory), (path) => ({ path, pointsAt: whatItPointsAt(path), names: readdirSync(path) }))))

live("a directory is held open and let go without a wait: the open and the close are synchronous, and the descriptor is closed when the scope ends", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.realPath(yield* temporaryDirectory)
    yield* fs.writeFileString(join(directory, "inside.txt"), "kept")
    const held = heldAndLetGoInOneTurn(directory)
    expect({ pointsAt: held.pointsAt, names: held.names }).toEqual({ pointsAt: directory, names: ["inside.txt"] })
    expect(held.path).toMatch(/^\/proc\/self\/fd\/\d+$/)
    expect(whatItPointsAt(held.path)).not.toBe(directory)
  }))

live("only a regular file is held open for a read, without a wait: a link, a directory, a named pipe without a writer and nothing are refused", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const at = (name: string): string => join(directory, name)
    yield* fs.writeFileString(at("file"), "12345")
    yield* fs.symlink(at("file"), at("link"))
    yield* Effect.sync(() => execFileSync("mkfifo", [at("pipe")]))
    const read = yield* Effect.scoped(Effect.flatMap(regularFileHeldOpen(at("file")), (held) => Effect.map(fs.readFileString(held.path), (text) => ({ text, size: held.size }))))
    expect(read).toEqual({ text: "12345", size: 5 })
    const refused = yield* Effect.forEach(["link", "file/", "pipe", "nothing"], (name) => Effect.result(Effect.scoped(regularFileHeldOpen(name === "file/" ? directory : at(name)))), { concurrency: 1 })
    expect(refused.map((result) => Result.isFailure(result) ? result.failure.code ?? result.failure.reason : "held")).toEqual([
      "ELOOP",
      `Refused to open what is no regular file: ${directory}`,
      `Refused to open what is no regular file: ${at("pipe")}`,
      "ENOENT"
    ])
  }))

unlessRoot("a new file that cannot get the owner of the old one gets the access bits of its mode and no set-ID bit, and a new file that gets the owner gets the whole mode", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* temporaryDirectory
    const own = yield* fs.stat(directory)
    const content = Buffer.from("text of the old file\n")
    const modeOf = (name: string) => Effect.map(fs.stat(join(directory, name)), (info) => info.mode & 0o7777)
    yield* newFileWithOwnerAndMode(join(directory, "of-another-owner"), { content, like: { uid: 0, gid: 0, mode: 0o106755 } })
    yield* newFileWithOwnerAndMode(join(directory, "of-this-owner"), { content, like: { uid: Option.getOrThrow(own.uid), gid: Option.getOrThrow(own.gid), mode: 0o104750 } })
    expect((yield* modeOf("of-another-owner")).toString(8)).toBe("755")
    expect((yield* modeOf("of-this-owner")).toString(8)).toBe("4750")
    expect(yield* fs.readFileString(join(directory, "of-another-owner"))).toBe("text of the old file\n")
  }))
