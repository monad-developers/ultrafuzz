import { Effect, type Option, PlatformError, Predicate, Schema } from "effect"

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

export const ifPresent = <A, R>(found: Effect.Effect<A, PlatformError.PlatformError, R>): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  Effect.catchIf(Effect.asSome(found), isMissing, () => Effect.succeedNone)

function inWordsIfFromSystem<E>(failure: E): Exclude<E, PlatformError.PlatformError> | FileSystemFailure
function inWordsIfFromSystem(failure: unknown): unknown {
  return PlatformError.isPlatformError(failure) ? inSystemWords(failure) : failure
}

export const failInSystemWords = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, PlatformError.PlatformError> | FileSystemFailure, R> =>
  Effect.mapError(self, (failure) => inWordsIfFromSystem(failure))
