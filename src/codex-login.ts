import { homedir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, FileSystem, Option, Predicate, Schema } from "effect"
import { failInSystemWords, ifPresent } from "./files"
import { isLoginFile, type Route } from "./routes"

export const LOGIN_FILE = "auth.json"
export const LOGIN_FILE_LIMIT_BYTES = 64 * 1024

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

type Environment = Readonly<Record<string, string | undefined>>

const pathOnHost = (named: string, environment: Environment): string =>
  named.startsWith("~/") ? join(environment["HOME"] ?? homedir(), named.slice(2)) : named

export const tokenValuesOnHost = Effect.fn("CodexLogin.tokenValuesOnHost")(function*(file: { readonly named: string; readonly environment: Environment }) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* Effect.option(fs.readFileString(pathOnHost(file.named, file.environment)))
  return Option.isSome(text) && Buffer.byteLength(text.value) <= LOGIN_FILE_LIMIT_BYTES ? tokenValuesOf(text.value) : []
})

const refused = (message: string): LoginRefused => new LoginRefused({ message })

export const freshLoginText = Effect.fn("CodexLogin.freshLoginText")(function*(file: { readonly named: string; readonly environment: Environment }) {
  const fs = yield* FileSystem.FileSystem
  const path = pathOnHost(file.named, file.environment)
  const found = yield* ifPresent(fs.readFileString(path))
  if (Option.isNone(found)) return yield* refused(`No Codex login at ${path}. Run codex login on this machine first.`)
  const text = found.value
  if (Buffer.byteLength(text) > LOGIN_FILE_LIMIT_BYTES) {
    return yield* refused(`The file ${path} is larger than 64 KiB, so it is not handed to a run as a Codex login.`)
  }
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
}, failInSystemWords)
