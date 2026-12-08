import { homedir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, FileSystem, Option, type PlatformError, Predicate, Schema } from "effect"
import { ifPresent, readTextWithoutByteOrderMark } from "./files"
import { isLoginFile, type Route } from "./routes"
import { sentenceOf } from "./thrown"

export const LOGIN_FILE = "auth.json"
export const LOGIN_FILE_LIMIT_BYTES = 64 * 1024
export const TOKENS_MAY_REMAIN = "Token values that the harness wrote into its login file may remain"

const REFRESHED_WITHIN_DAYS = 6
const MILLIS_PER_DAY = 24 * 3600 * 1000
const SHORTEST_TOKEN_REPLACED = 8

class LoginRefused extends Schema.TaggedError<LoginRefused>()("LoginRefused", { message: Schema.String }) {}

const ChatGptLogin = Schema.fromJsonString(Schema.Struct({
  auth_mode: Schema.Literal("chatgpt"),
  tokens: Schema.Struct({ refresh_token: Schema.NonEmptyString }),
  last_refresh: Schema.DateTimeUtcFromString
}))

const ApiKeyLogin = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ auth_mode: Schema.Literal("apikey") }),
  Schema.Struct({ OPENAI_API_KEY: Schema.NonEmptyString, tokens: Schema.optional(Schema.Null) })
]))

const LoginTokens = Schema.fromJsonString(Schema.Struct({ tokens: Schema.Record(Schema.String, Schema.Unknown) }))

const asChatGptLogin = Schema.decodeUnknownOption(ChatGptLogin)
const isApiKeyLogin = (text: string): boolean => Option.isSome(Schema.decodeUnknownOption(ApiKeyLogin)(text))
const asLoginTokens = Schema.decodeUnknownOption(LoginTokens)

const stringsAtAnyDepth = (value: unknown): ReadonlyArray<string> => {
  const found: Array<string> = []
  const pending: Array<unknown> = [value]
  while (pending.length > 0) {
    const next = pending.pop()
    if (Predicate.isString(next)) found.push(next)
    else if (Predicate.isObjectOrArray(next)) pending.push(...Object.values(next))
  }
  return found
}

export const tokenValuesOf = (login: string): ReadonlyArray<string> =>
  Option.match(asLoginTokens(login), {
    onNone: () => [],
    onSome: ({ tokens }) => stringsAtAnyDepth(tokens).filter((token) => token.length >= SHORTEST_TOKEN_REPLACED)
  })

export const secretValuesOf = (route: Route, credential: string): Array<string> =>
  isLoginFile(route) ? [credential, ...tokenValuesOf(credential)] : [credential]

export const valuesReplacedLive = (route: Route, credential: string): ReadonlyArray<string> => {
  const tokens = isLoginFile(route) ? tokenValuesOf(credential) : []
  return tokens.length > 0 ? tokens : [credential]
}

type Environment = Readonly<Record<string, string | undefined>>

const pathOnHost = (named: string, environment: Environment): string =>
  named.startsWith("~/") ? join(environment["HOME"] || homedir(), named.slice(2)) : named

type FileOnHost =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "NotAFile" }
  | { readonly _tag: "TooLarge" }

const smallFileOnHost = Effect.fn("CodexLogin.smallFileOnHost")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* ifPresent(fs.stat(path))
  if (Option.isNone(info)) return { _tag: "Absent" } satisfies FileOnHost
  if (info.value.type !== "File") return { _tag: "NotAFile" } satisfies FileOnHost
  if (Number(info.value.size) > LOGIN_FILE_LIMIT_BYTES) return { _tag: "TooLarge" } satisfies FileOnHost
  const text = yield* readTextWithoutByteOrderMark(path)
  return (Buffer.byteLength(text) > LOGIN_FILE_LIMIT_BYTES ? { _tag: "TooLarge" } : { _tag: "Text", text }) satisfies FileOnHost
})

export const tokenValuesOnHost = Effect.fn("CodexLogin.tokenValuesOnHost")(function*(file: { readonly named: string; readonly environment: Environment }) {
  const found = yield* Effect.option(smallFileOnHost(pathOnHost(file.named, file.environment)))
  return Option.isSome(found) && found.value._tag === "Text" ? tokenValuesOf(found.value.text) : []
})

const refused = (message: string): LoginRefused => new LoginRefused({ message })

export const freshLoginText = Effect.fn("CodexLogin.freshLoginText")(function*(file: { readonly named: string; readonly environment: Environment }) {
  const path = pathOnHost(file.named, file.environment)
  const unreadable = (failure: PlatformError.PlatformError) =>
    refused(`The Codex login at ${path} could not be read: ${sentenceOf(failure.reason.cause ?? failure)}. Set auth_file under [openai] in ultrafuzz.toml to a file that this user can read.`)
  const found = yield* Effect.mapError(smallFileOnHost(path), unreadable)
  if (found._tag === "Absent") return yield* refused(`No Codex login at ${path}. Run codex login on this machine first.`)
  if (found._tag === "NotAFile") {
    return yield* refused(`The path ${path} is not a file, so it is not read as a Codex login. Set auth_file under [openai] in ultrafuzz.toml to the auth.json of the Codex CLI.`)
  }
  if (found._tag === "TooLarge") {
    return yield* refused(`The file ${path} is larger than 64 KiB, so it is not handed to a run as a Codex login.`)
  }
  const { text } = found
  const login = asChatGptLogin(text)
  if (Option.isNone(login)) {
    return yield* refused(
      isApiKeyLogin(text)
        ? `The Codex login at ${path} is an API-key login, and the auth mode subscription needs a ChatGPT login. Run codex login on this machine first, or launch with --auth api-key.`
        : `The file ${path} is not a ChatGPT login of the Codex CLI. Run codex login on this machine first.`
    )
  }
  const refreshedAt = login.value.last_refresh
  const age = DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(refreshedAt)
  if (age > REFRESHED_WITHIN_DAYS * MILLIS_PER_DAY) {
    return yield* refused(
      `The ChatGPT login at ${path} was last refreshed at ${DateTime.formatIso(refreshedAt)}, more than ${REFRESHED_WITHIN_DAYS} days ago. Run codex login or any Codex command on this machine first: a run that has to refresh the login ends the login of this machine.`
    )
  }
  return text
})
