import { resolve } from "node:path"
import { absurd, Option, Predicate, Result, Schema } from "effect"
import type { Harness, Usage } from "./types"

export type JsonObject = { [key: PropertyKey]: unknown }

export type HarnessEvent = JsonObject

export const fieldOf = (value: unknown, key: string): unknown => Predicate.isObject(value) ? value[key] : undefined

export const jsonObjectOfLine = (line: string): Option.Option<JsonObject> => {
  try {
    const parsed: unknown = JSON.parse(line)
    return Predicate.isObject(parsed) ? Option.some(parsed) : Option.none()
  } catch {
    return Option.none()
  }
}

const countOrNull = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null

const isCounted = (value: number | null): value is number => value !== null

const totalWhenAllCounted = (values: ReadonlyArray<number | null>): number | null =>
  values.length > 0 && values.every(isCounted) ? values.reduce((total, value) => total + value, 0) : null

export const withoutProviderPrefix = (model: string): string => model.replace(/^openrouter\//, "")

export const usageOfOpenCodeSteps = (steps: ReadonlyArray<unknown>, provenance: string): Usage => {
  const tokens = (step: unknown) => fieldOf(step, "tokens")
  const cache = (step: unknown) => fieldOf(tokens(step), "cache")
  const incoming = (step: unknown) =>
    totalWhenAllCounted([countOrNull(fieldOf(tokens(step), "input")), countOrNull(fieldOf(cache(step), "read") ?? 0), countOrNull(fieldOf(cache(step), "write") ?? 0)])
  const outgoing = (step: unknown) => totalWhenAllCounted([countOrNull(fieldOf(tokens(step), "output")), countOrNull(fieldOf(tokens(step), "reasoning") ?? 0)])
  return {
    input_tokens: totalWhenAllCounted(steps.map(incoming)),
    output_tokens: totalWhenAllCounted(steps.map(outgoing)),
    cost_usd: totalWhenAllCounted(steps.map((step) => countOrNull(fieldOf(step, "cost")))),
    cost_provenance: steps.length > 0 ? provenance : "unavailable"
  }
}

const usageOfOpenCodeEvents = (events: ReadonlyArray<HarnessEvent>): Usage => {
  const lastOfEachStep = new Map<unknown, unknown>()
  for (const [index, event] of events.entries()) {
    if (event["type"] === "step_finish") lastOfEachStep.set(fieldOf(event["part"], "id") ?? String(index), event["part"])
  }
  return usageOfOpenCodeSteps([...lastOfEachStep.values()], "OpenCode completed lead step_finish.cost; estimate, subagents may be absent")
}

const usageOfClaudeEvents = (events: ReadonlyArray<HarnessEvent>): Usage => {
  const lastResultOfEachSession = new Map<unknown, HarnessEvent>()
  for (const event of events) if (event["type"] === "result") lastResultOfEachSession.set(event["session_id"] ?? "main", event)
  const results = [...lastResultOfEachSession.values()]
  const tokens = (result: HarnessEvent, names: { readonly perModel: string; readonly total: string }): number | null => {
    const perModel = result["modelUsage"]
    return Predicate.isObject(perModel) && Object.keys(perModel).length > 0
      ? totalWhenAllCounted(Object.values(perModel).map((model) => countOrNull(fieldOf(model, names.perModel))))
      : countOrNull(fieldOf(result["usage"], names.total))
  }
  return {
    input_tokens: totalWhenAllCounted(results.map((result) => tokens(result, { perModel: "inputTokens", total: "input_tokens" }))),
    output_tokens: totalWhenAllCounted(results.map((result) => tokens(result, { perModel: "outputTokens", total: "output_tokens" }))),
    cost_usd: totalWhenAllCounted(results.map((result) => countOrNull(result["total_cost_usd"]))),
    cost_provenance: results.length > 0 ? "Claude Code latest cumulative result.total_cost_usd per session; estimate" : "unavailable"
  }
}

const usageOfCodexEvents = (events: ReadonlyArray<HarnessEvent>): Usage => {
  const turns = events.filter((event) => event["type"] === "turn.completed")
  return {
    input_tokens: totalWhenAllCounted(turns.map((turn) => countOrNull(fieldOf(turn["usage"], "input_tokens")))),
    output_tokens: totalWhenAllCounted(turns.map((turn) => countOrNull(fieldOf(turn["usage"], "output_tokens")))),
    cost_usd: null,
    cost_provenance: "Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent"
  }
}

export interface CodexResponseUsage {
  readonly tokens: Usage
  readonly cachedInputTokens: number
}

export const usageOfCodexResponses = (responses: ReadonlyArray<unknown>): CodexResponseUsage => ({
  tokens: {
    input_tokens: totalWhenAllCounted(responses.map((response) => countOrNull(fieldOf(response, "input_tokens")))),
    output_tokens: totalWhenAllCounted(responses.map((response) => countOrNull(fieldOf(response, "output_tokens")))),
    cost_usd: null,
    cost_provenance: "Codex native response usage across sessions; catalog cost unavailable"
  },
  cachedInputTokens: totalWhenAllCounted(responses.map((response) => countOrNull(fieldOf(response, "cached_input_tokens")))) ?? 0
})

export const priceOrNull = (prices: unknown, name: string): number | null => {
  const listed = fieldOf(prices, name)
  return listed === undefined ? null : countOrNull(Number(listed))
}

export const codexPricingModelMatches = (seen: {
  readonly selected: string
  readonly configs: ReadonlyArray<unknown>
  readonly observed: ReadonlyArray<string>
}): boolean => {
  const selected = withoutProviderPrefix(seen.selected)
  const namesOnlyTheSelectedModel = (value: unknown): boolean =>
    !Predicate.isObject(value) ||
    Object.entries(value).every(([key, child]) =>
      key === "model" && typeof child === "string"
        ? withoutProviderPrefix(child) === selected
        : Array.isArray(child)
        ? child.every(namesOnlyTheSelectedModel)
        : namesOnlyTheSelectedModel(child)
    )
  return seen.configs.every(namesOnlyTheSelectedModel) && seen.observed.every((model) => withoutProviderPrefix(model) === selected)
}

export interface HarnessSettings {
  readonly model: string
  readonly effort: string | undefined
}

export interface HarnessPlaces {
  readonly nativeHome: string
  readonly configPath: string
  readonly workspace: string
}

export type SessionExport =
  | { readonly _tag: "CopiedFromNativeHome"; readonly directory: string; readonly usage: "from-events" | "from-codex-rollouts" }
  | { readonly _tag: "ExportedFromOpenCodeDatabase" }

export interface HarnessAdapter {
  readonly name: Harness
  readonly executable: string
  readonly nativeHomeBelowHome: string
  readonly config: { readonly file: string; readonly fragment: string; readonly format: "json" | "toml" }
  readonly baseConfig: (settings: HarnessSettings, places: HarnessPlaces) => JsonObject
  readonly environment: (settings: HarnessSettings & { readonly key: string }, places: HarnessPlaces) => Readonly<Record<string, string>>
  readonly profileEnvironmentPrefix: string | undefined
  readonly skillsAlsoBelowHome: string | undefined
  readonly taskGuard: "registered-in-config" | "not-used"
  readonly arguments: (settings: HarnessSettings, sessionId: string | undefined) => ReadonlyArray<string>
  readonly sessionIdOf: (event: HarnessEvent) => unknown
  readonly usageOf: (events: ReadonlyArray<HarnessEvent>) => Usage
  readonly sessionExport: SessionExport
}

const claudeCode: HarnessAdapter = {
  name: "claude-code",
  executable: "claude",
  nativeHomeBelowHome: ".claude",
  config: { file: "settings.json", fragment: "claude-code.json", format: "json" },
  baseConfig: () => ({ permissions: { defaultMode: "bypassPermissions" } }),
  environment: ({ model, key }, { nativeHome }) => ({
    CLAUDE_CONFIG_DIR: nativeHome,
    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
  }),
  profileEnvironmentPrefix: "CLAUDE_CODE_",
  skillsAlsoBelowHome: undefined,
  taskGuard: "not-used",
  arguments: ({ model, effort }, sessionId) => [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "bypassPermissions",
    "--strict-mcp-config",
    "--setting-sources",
    "user",
    "--model",
    model,
    ...(effort ? ["--effort", effort] : []),
    ...(sessionId ? ["--resume", sessionId] : [])
  ],
  sessionIdOf: (event) => event["session_id"],
  usageOf: usageOfClaudeEvents,
  sessionExport: { _tag: "CopiedFromNativeHome", directory: "projects", usage: "from-events" }
}

const codex: HarnessAdapter = {
  name: "codex",
  executable: "codex",
  nativeHomeBelowHome: ".codex",
  config: { file: "config.toml", fragment: "codex.toml", format: "toml" },
  baseConfig: ({ model, effort }, { workspace }) => ({
    model,
    model_provider: "openrouter",
    approval_policy: "never",
    sandbox_mode: "danger-full-access",
    project_doc_max_bytes: 0,
    check_for_update_on_startup: false,
    model_providers: { openrouter: { name: "OpenRouter", base_url: "https://openrouter.ai/api/v1", env_key: "OPENROUTER_API_KEY", wire_api: "responses" } },
    projects: { [resolve(workspace)]: { trust_level: "untrusted" } },
    shell_environment_policy: { exclude: ["OPENROUTER_API_KEY"] },
    ...(effort ? { model_reasoning_effort: effort } : {})
  }),
  environment: (_settings, { nativeHome }) => ({ CODEX_HOME: nativeHome }),
  profileEnvironmentPrefix: undefined,
  skillsAlsoBelowHome: ".agents",
  taskGuard: "not-used",
  arguments: (_settings, sessionId) => [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    ...(sessionId ? ["resume", sessionId] : []),
    "-"
  ],
  sessionIdOf: (event) => event["thread_id"] ?? (event["type"] === "session_meta" ? fieldOf(event["payload"], "id") : null),
  usageOf: usageOfCodexEvents,
  sessionExport: { _tag: "CopiedFromNativeHome", directory: "sessions", usage: "from-codex-rollouts" }
}

const openCode: HarnessAdapter = {
  name: "opencode",
  executable: "opencode",
  nativeHomeBelowHome: ".config/opencode",
  config: { file: "opencode.json", fragment: "opencode.json", format: "json" },
  baseConfig: ({ model }) => ({
    model: `openrouter/${model}`,
    permission: "allow",
    provider: { openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}" } } }
  }),
  environment: (_settings, { nativeHome, configPath }) => ({
    OPENCODE_CONFIG: configPath,
    OPENCODE_CONFIG_DIR: nativeHome,
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_CLAUDE_CODE: "true",
    OPENCODE_DISABLE_TERMINAL_TITLE: "true"
  }),
  profileEnvironmentPrefix: "OPENCODE_",
  skillsAlsoBelowHome: undefined,
  taskGuard: "registered-in-config",
  arguments: ({ model, effort }, sessionId) => [
    "run",
    "--format",
    "json",
    "--model",
    `openrouter/${model}`,
    ...(effort ? ["--variant", effort] : []),
    ...(sessionId ? ["--session", sessionId] : [])
  ],
  sessionIdOf: (event) => event["sessionID"],
  usageOf: usageOfOpenCodeEvents,
  sessionExport: { _tag: "ExportedFromOpenCodeDatabase" }
}

export const adapterOf = (name: Harness): HarnessAdapter => {
  switch (name) {
    case "claude-code":
      return claudeCode
    case "codex":
      return codex
    case "opencode":
      return openCode
    default:
      return absurd(name)
  }
}

const SESSION_ID_SAFE_AS_AN_ARGUMENT = /^[a-zA-Z0-9_-]{1,200}$/

export const sessionFromEvent = (harness: Harness, event: HarnessEvent): string | null => {
  const id = adapterOf(harness).sessionIdOf(event)
  return typeof id === "string" && SESSION_ID_SAFE_AS_AN_ARGUMENT.test(id) ? id : null
}

export const usageFromEvents = (harness: Harness, events: ReadonlyArray<HarnessEvent>): Usage => adapterOf(harness).usageOf(events)

const ACCOUNTING_EVENT_TYPES: ReadonlyArray<unknown> = ["result", "step_finish", "turn.completed"]

export const isAccountingEvent = (event: HarnessEvent): boolean => ACCOUNTING_EVENT_TYPES.includes(event["type"])

const KEYS_OF_THE_OBJECT_PROTOTYPE = ["__proto__", "constructor", "prototype"]

export const mergeConfig = (base: JsonObject, fragment: JsonObject): JsonObject => {
  const merged: JsonObject = { ...base }
  for (const [key, value] of Object.entries(fragment)) {
    if (KEYS_OF_THE_OBJECT_PROTOTYPE.includes(key)) continue
    const generated = merged[key]
    merged[key] = Predicate.isObject(value) && Predicate.isObject(generated) ? mergeConfig(generated, value) : value
  }
  return merged
}

export class UnsupportedProfileEnvironmentEntry extends Schema.TaggedError<UnsupportedProfileEnvironmentEntry>()("UnsupportedProfileEnvironmentEntry", {
  key: Schema.String
}) {
  override get message() {
    return `Unsupported native profile environment entry: ${this.key}`
  }
}

const NAMES_A_CREDENTIAL = /(?:AUTH|API_KEY|SERVER_PASSWORD)/
const SET_BY_THE_WORKER_FOR_OPENCODE = /^OPENCODE_(?:CONFIG|DB|MODELS_PATH|DISABLE_PROJECT_CONFIG|DISABLE_CLAUDE_CODE)/

export const profileEnvironment = (harness: Harness, fragment: JsonObject): Result.Result<Record<string, string>, UnsupportedProfileEnvironmentEntry> => {
  const prefix = adapterOf(harness).profileEnvironmentPrefix
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(fragment)) {
    const reserved = NAMES_A_CREDENTIAL.test(key) || SET_BY_THE_WORKER_FOR_OPENCODE.test(key)
    if (prefix === undefined || !key.startsWith(prefix) || reserved || typeof value !== "string") {
      return Result.fail(new UnsupportedProfileEnvironmentEntry({ key }))
    }
    environment[key] = value
  }
  return Result.succeed(environment)
}
