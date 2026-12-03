export const LOGIN_VARIABLE = "ULTRAFUZZ_CODEX_AUTH_JSON"

export const LOGIN_TOKENS = {
  id_token: "made-up-id-token-of-the-login",
  access_token: "made-up-access-token-of-the-login",
  refresh_token: "made-up-refresh-token-of-the-login",
  account_id: "made-up-account-of-the-login"
} as const

export const REFRESHED_TOKENS = {
  id_token: "id-token-that-the-harness-wrote",
  access_token: "access-token-that-the-harness-wrote",
  refresh_token: "refresh-token-that-the-harness-wrote",
  account_id: "account-that-the-harness-wrote"
} as const

interface MadeUpLogin {
  readonly refreshedAt: string
  readonly tokens?: Readonly<Record<string, string>>
}

export const chatGptLogin = (login: MadeUpLogin): string =>
  `${JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: login.tokens ?? LOGIN_TOKENS, last_refresh: login.refreshedAt }, null, 2)}\n`

export const apiKeyLogin = (key: string): string => `${JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: key, tokens: null, last_refresh: null })}\n`
