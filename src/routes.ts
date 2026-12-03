import { Result } from "effect"
import type { Harness } from "./types"

export const PROVIDERS = ["openrouter", "openai", "anthropic"] as const
type Provider = (typeof PROVIDERS)[number]

export const AUTH_MODES = ["api-key", "subscription"] as const
export type AuthMode = (typeof AUTH_MODES)[number]

const AUTH_WHEN_OMITTED: AuthMode = "api-key"

export interface Credential {
  readonly variable: string
  readonly value: string
}

export type CredentialSource =
  | { readonly table: Provider; readonly key: "key_env" }
  | { readonly table: "anthropic"; readonly key: "token_env" }
  | { readonly table: "openai"; readonly key: "auth_file" }

export interface Route {
  readonly harness: Harness
  readonly provider: Provider
  readonly auth: AuthMode
  readonly source: CredentialSource
  readonly variable: string
  readonly credential: string
}

const ROUTES: ReadonlyArray<Route> = [
  {
    harness: "opencode",
    provider: "openrouter",
    auth: "api-key",
    source: { table: "openrouter", key: "key_env" },
    variable: "OPENROUTER_API_KEY",
    credential: "an OpenRouter API key"
  },
  {
    harness: "codex",
    provider: "openai",
    auth: "api-key",
    source: { table: "openai", key: "key_env" },
    variable: "CODEX_API_KEY",
    credential: "an OpenAI API key"
  },
  {
    harness: "claude-code",
    provider: "anthropic",
    auth: "api-key",
    source: { table: "anthropic", key: "key_env" },
    variable: "ANTHROPIC_API_KEY",
    credential: "an Anthropic API key"
  },
  {
    harness: "claude-code",
    provider: "anthropic",
    auth: "subscription",
    source: { table: "anthropic", key: "token_env" },
    variable: "CLAUDE_CODE_OAUTH_TOKEN",
    credential: "a token from claude setup-token"
  },
  {
    harness: "codex",
    provider: "openai",
    auth: "subscription",
    source: { table: "openai", key: "auth_file" },
    variable: "ULTRAFUZZ_CODEX_AUTH_JSON",
    credential: "a ChatGPT login of the Codex CLI"
  }
]

export const isLoginFile = (route: Route): boolean => route.source.key === "auth_file"

export const CREDENTIAL_SOURCES: ReadonlyArray<CredentialSource> = ROUTES.map((route) => route.source)

export const routeOf = (selected: { readonly harness: Harness; readonly auth?: AuthMode | undefined }): Result.Result<Route, string> => {
  const auth = selected.auth ?? AUTH_WHEN_OMITTED
  const offered = ROUTES.filter((route) => route.harness === selected.harness)
  const route = offered.find((candidate) => candidate.auth === auth)
  if (route !== undefined) return Result.succeed(route)
  const modes = [...new Set(offered.map((candidate) => candidate.auth))].join(", ")
  return Result.fail(`The harness ${selected.harness} does not offer the auth mode ${auth}. It offers: ${modes}.`)
}

const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { openrouter: "OpenRouter", openai: "OpenAI", anthropic: "Anthropic" }

const ID_NAMES_ITS_VENDOR: Provider = "openrouter"

const harnessesOf = (provider: Provider): string => [...new Set(ROUTES.flatMap((route) => route.provider === provider ? [route.harness] : []))].join(", ")

const runsWith = (provider: Provider): string => `${PROVIDER_NAMES[provider]} models run with the harness ${harnessesOf(provider)}`

const OPTIONAL_PREFIX_OF_THE_ID = /^openrouter\//
const VENDOR_THEN_MODEL = /^[^/]+\/[^/]/

export const modelRefusal = (route: Route, model: string): string | undefined => {
  const namesItsVendor = model.includes("/")
  const vendor = PROVIDER_NAMES[ID_NAMES_ITS_VENDOR]
  if (route.provider === ID_NAMES_ITS_VENDOR) {
    if (VENDOR_THEN_MODEL.test(model.replace(OPTIONAL_PREFIX_OF_THE_ID, ""))) return undefined
    const others = PROVIDERS.filter((provider) => provider !== ID_NAMES_ITS_VENDOR).map(runsWith).join(", and ")
    const refusal = `Model ${model} is not an ${vendor} model ID: ${vendor} IDs have the form vendor/model. ${others}.`
    if (!OPTIONAL_PREFIX_OF_THE_ID.test(model) || !VENDOR_THEN_MODEL.test(model)) return refusal
    return `${refusal} The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written openrouter/${model}.`
  }
  if (!namesItsVendor) return undefined
  const provider = PROVIDER_NAMES[route.provider]
  return `Model ${model} is an ${vendor} model ID. ${runsWith(ID_NAMES_ITS_VENDOR)}. The harness ${route.harness} runs ${provider} models: give the model ID as the ${provider} API names it.`
}
