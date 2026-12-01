import { cp } from "node:fs/promises"
import { Effect, FileSystem, PlatformError, Predicate, Schema } from "effect"

export class FileSystemFailure extends Schema.TaggedError<FileSystemFailure>()("FileSystemFailure", {
  reason: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return this.reason
  }
}

const systemCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : undefined

const inSystemWords = (error: PlatformError.PlatformError): FileSystemFailure => {
  const cause = error.reason.cause
  return cause instanceof Error
    ? new FileSystemFailure({ reason: cause.message, code: systemCode(cause), cause })
    : new FileSystemFailure({ reason: error.message, cause: error })
}

const utf8WithoutMarkRemoval = new TextDecoder("utf-8", { ignoreBOM: true })

export const textWithByteOrderMarkKept = (bytes: Uint8Array): string => utf8WithoutMarkRemoval.decode(bytes)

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
    catch: (cause) => new FileSystemFailure({ reason: cause instanceof Error ? cause.message : String(cause), code: systemCode(cause), cause })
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
