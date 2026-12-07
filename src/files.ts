import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, openSync } from "node:fs"
import { cp, type FileHandle, open } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"
import { type Duration, Effect, FileSystem, Option, PlatformError, Schema, Stream } from "effect"
import { sentenceOf, systemCode } from "./thrown"

export const OWNER_ONLY_DIRECTORY = 0o700
export const OWNER_ONLY_FILE = 0o600
export const ANY_EXECUTE_BIT = 0o111
export const BYTES_PER_MEBIBYTE = 1024 * 1024
export const TEMPORARY_FILE_REMOVAL_LIMIT: Duration.Input = "10 seconds"
export const TREE_REMOVAL_LIMIT: Duration.Input = "5 minutes"

export class FileSystemFailure extends Schema.TaggedError<FileSystemFailure>()("FileSystemFailure", {
  reason: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return this.reason
  }
}

const inSystemWords = (error: PlatformError.PlatformError): FileSystemFailure => {
  const cause = error.reason.cause
  return cause instanceof Error
    ? new FileSystemFailure({ reason: cause.message, code: systemCode(cause), cause })
    : new FileSystemFailure({ reason: error.message, cause: error })
}

const utf8WithoutMarkRemoval = new TextDecoder("utf-8", { ignoreBOM: true })

export const textWithByteOrderMarkKept = (bytes: Uint8Array): string => utf8WithoutMarkRemoval.decode(bytes)

export const isText = (bytes: Uint8Array): boolean => !bytes.includes(0) && isUtf8(bytes)

export const isInside = (root: string, path: string): boolean => {
  const fromRoot = relative(root, path)
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

export const byName = (a: { readonly name: string }, b: { readonly name: string }): number => a.name < b.name ? -1 : a.name > b.name ? 1 : 0

export const notRegularFile = (path: string): FileSystemFailure => {
  const reason = `Refused to open what is no regular file: ${path}`
  return new FileSystemFailure({ reason, cause: new Error(reason) })
}

export const isMissing = (error: PlatformError.PlatformError): boolean => error.reason._tag === "NotFound"

export const ifPresent = Effect.fn("Files.ifPresent")(<A, R>(found: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  Effect.catchIf(Effect.asSome(found), isMissing, () => Effect.succeedNone)
)

function inWordsIfFromSystem<E>(failure: E): Exclude<E, PlatformError.PlatformError> | FileSystemFailure
function inWordsIfFromSystem(failure: unknown): unknown {
  return PlatformError.isPlatformError(failure) ? inSystemWords(failure) : failure
}

export const failInSystemWords = Effect.fn("Files.failInSystemWords")(<A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.mapError(self, (failure) => inWordsIfFromSystem(failure))
)

export const copyOneFileOrLink = Effect.fn("Files.copyOneFileOrLink")((from: string, to: string) =>
  Effect.tryPromise({
    try: () => cp(from, to),
    catch: (cause) => new FileSystemFailure({ reason: sentenceOf(cause), code: systemCode(cause), cause })
  })
)

export const copyWholeTree = Effect.fn("Files.copyWholeTree")(function*(tree: {
  readonly from: string
  readonly to: string
  readonly existingFiles: "kept" | "replaced"
}) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.copy(tree.from, tree.to, { overwrite: tree.existingFiles === "replaced" })
})

export const removeWholeTree = Effect.fn("Files.removeWholeTree")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(path, { recursive: true, force: true })
})

export const existsFollowingLinks = Effect.fn("Files.existsFollowingLinks")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.exists(path)
})

export const readTextWithoutByteOrderMark = Effect.fn("Files.readTextWithoutByteOrderMark")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(path)
})

export const namesInAnyOrder = Effect.fn("Files.namesInAnyOrder")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readDirectory(directory)
})

export const sortedNamesIn = Effect.fn("Files.sortedNamesIn")(function*(directory: string) {
  return [...(yield* namesInAnyOrder(directory))].sort()
})

const DIRECTORY_ITSELF = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const FILE_ITSELF_WITHOUT_A_WAIT = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW

const inWordsOfTheSystem = (cause: unknown): FileSystemFailure => new FileSystemFailure({ reason: sentenceOf(cause), code: systemCode(cause), cause })

const descriptorHeldOpen = (path: string, flags: number) =>
  Effect.acquireRelease(
    Effect.try({ try: () => openSync(path, flags), catch: inWordsOfTheSystem }),
    (held) => Effect.ignore(Effect.try(() => closeSync(held)))
  )

export const directoryHeldOpen = Effect.fn("Files.directoryHeldOpen")(function*(path: string) {
  const descriptor = yield* descriptorHeldOpen(path, DIRECTORY_ITSELF)
  return `/proc/self/fd/${descriptor}`
})

export const namedByItsPath = (path: string, below: string) => (failure: FileSystemFailure): FileSystemFailure => {
  if (!failure.reason.includes(below)) return failure
  const reason = failure.reason.replaceAll(below, path)
  return new FileSystemFailure({ reason, code: failure.code, cause: new Error(reason) })
}

export interface OwnerAndMode {
  readonly uid: number
  readonly gid: number
  readonly mode: number
}

export const fileHeldOpenIfRegular = Effect.fn("Files.fileHeldOpenIfRegular")(function*(path: string) {
  const descriptor = yield* descriptorHeldOpen(path, FILE_ITSELF_WITHOUT_A_WAIT)
  const opened = yield* Effect.try({ try: () => fstatSync(descriptor), catch: inWordsOfTheSystem })
  if (!opened.isFile()) return Option.none()
  return Option.some({ path: `/proc/self/fd/${descriptor}`, size: opened.size, uid: opened.uid, gid: opened.gid, mode: opened.mode })
})

export const regularFileHeldOpen = Effect.fn("Files.regularFileHeldOpen")(function*(path: string) {
  const held = yield* fileHeldOpenIfRegular(path)
  if (Option.isNone(held)) return yield* notRegularFile(path)
  return held.value
})

const NEW_FILE_ITSELF = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
const PERMISSION_BITS = 0o7777
const ACCESS_BITS_ONLY = 0o777

interface NewFile {
  readonly content: Uint8Array
  readonly like: OwnerAndMode
}

const filledThroughItsHandle = async (handle: FileHandle, file: NewFile): Promise<void> => {
  await handle.writeFile(file.content)
  const kept = await handle.chown(file.like.uid, file.like.gid).then(() => PERMISSION_BITS, () => ACCESS_BITS_ONLY)
  await handle.chmod(file.like.mode & kept)
}

export const newFileWithOwnerAndMode = Effect.fn("Files.newFileWithOwnerAndMode")((path: string, file: NewFile) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => open(path, NEW_FILE_ITSELF, OWNER_ONLY_FILE), catch: inWordsOfTheSystem }),
    (handle) => Effect.tryPromise({ try: () => filledThroughItsHandle(handle, file), catch: inWordsOfTheSystem }),
    (handle) => Effect.ignore(Effect.tryPromise(() => handle.close()))
  )
)

export const isFile = Effect.fn("Files.isFile")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.match(fs.stat(path), { onFailure: () => false, onSuccess: (info) => info.type === "File" })
})

export const isNonemptyFile = Effect.fn("Files.isNonemptyFile")(function*(path: string) {
  return (yield* isFile(path)) && (yield* readTextWithoutByteOrderMark(path)).trim().length > 0
})

export const sizeOfRegularFile = Effect.fn("Files.sizeOfRegularFile")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.match(fs.lstat(path), { onFailure: () => undefined, onSuccess: (info) => info.type === "File" ? Number(info.size) : undefined })
})

export const sha256OfFile = Effect.fn("Files.sha256OfFile")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const hash = createHash("sha256")
  yield* Stream.runForEach(fs.stream(path), (chunk) => Effect.sync(() => hash.update(chunk)))
  return hash.digest("hex")
}, failInSystemWords)

type SmallFile =
  | { readonly _tag: "Read"; readonly bytes: Buffer }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Refused"; readonly reason: string }

const refusedFile = (reason: string): SmallFile => ({ _tag: "Refused", reason })

const WITHOUT_FOLLOWING_OR_WAITING = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

const readUpTo = async (handle: FileHandle, limitBytes: number): Promise<SmallFile> => {
  if (!(await handle.stat()).isFile()) return refusedFile("it is not a regular file")
  const buffer = Buffer.alloc(limitBytes + 1)
  const filled = { bytes: 0 }
  while (filled.bytes < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled.bytes, buffer.length - filled.bytes, filled.bytes)
    if (bytesRead === 0) return { _tag: "Read", bytes: buffer.subarray(0, filled.bytes) }
    filled.bytes += bytesRead
  }
  return refusedFile(`it is larger than ${limitBytes} bytes`)
}

export const readSmallRegularFile = Effect.fn("Files.readSmallRegularFile")(function*(path: string, limitBytes: number) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* failInSystemWords(ifPresent(fs.lstat(path)))
  if (Option.isNone(info)) return { _tag: "Absent" } satisfies SmallFile
  if (info.value.type !== "File") return refusedFile("it is not a regular file")
  const inSystemWordsAsRefusal = (cause: unknown): SmallFile => refusedFile(sentenceOf(cause))
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => open(path, WITHOUT_FOLLOWING_OR_WAITING), catch: inSystemWordsAsRefusal }),
    (handle) => Effect.tryPromise({ try: () => readUpTo(handle, limitBytes), catch: inSystemWordsAsRefusal }),
    (handle) => Effect.ignore(Effect.tryPromise(() => handle.close()))
  ).pipe(Effect.catch((refusal) => Effect.succeed(refusal)))
})
