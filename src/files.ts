import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { cp } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"
import { type Duration, Effect, FileSystem, PlatformError, Schema, Stream } from "effect"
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

export const isFile = Effect.fn("Files.isFile")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.match(fs.stat(path), { onFailure: () => false, onSuccess: (info) => info.type === "File" })
})

export const isNonemptyFile = Effect.fn("Files.isNonemptyFile")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* isFile(path)) && (yield* fs.readFileString(path)).trim().length > 0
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
