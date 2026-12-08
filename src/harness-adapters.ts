import { resolve } from "node:path"
import { absurd, Option, Predicate, Result, Schema } from "effect"
import { type ListPrice, listPriceOf } from "./list-prices"
import type { AuthMode } from "./routes"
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

interface Tokens {
  readonly input: number | null
  readonly uncached: number | null
  readonly cached: number | null
  readonly cacheWrite: number | null
  readonly output: number | null
  readonly reasoning: number | null
}

type Cost = Pick<Usage, "cost_usd" | "cost_provenance">

const totalOfEach = (parts: ReadonlyArray<Tokens>): Tokens => ({
  input: totalWhenAllCounted(parts.map((part) => part.input)),
  uncached: totalWhenAllCounted(parts.map((part) => part.uncached)),
  cached: totalWhenAllCounted(parts.map((part) => part.cached)),
  cacheWrite: totalWhenAllCounted(parts.map((part) => part.cacheWrite)),
  output: totalWhenAllCounted(parts.map((part) => part.output)),
  reasoning: totalWhenAllCounted(parts.map((part) => part.reasoning))
})

const usageWith = (tokens: Tokens, cost: Cost): Usage => ({
  input_tokens: tokens.input,
  uncached_input_tokens: tokens.uncached,
  cached_input_tokens: tokens.cached,
  cache_write_input_tokens: tokens.cacheWrite,
  output_tokens: tokens.output,
  reasoning_output_tokens: tokens.reasoning,
  cost_usd: cost.cost_usd,
  cost_provenance: cost.cost_provenance
})

const tokensOfOpenCodeStep = (step: unknown): Tokens => {
  const tokens = fieldOf(step, "tokens")
  const cache = fieldOf(tokens, "cache")
  const uncached = countOrNull(fieldOf(tokens, "input"))
  const output = countOrNull(fieldOf(tokens, "output"))
  return {
    input: totalWhenAllCounted([uncached, countOrNull(fieldOf(cache, "read") ?? 0), countOrNull(fieldOf(cache, "write") ?? 0)]),
    uncached,
    cached: countOrNull(fieldOf(cache, "read")),
    cacheWrite: countOrNull(fieldOf(cache, "write")),
    output: totalWhenAllCounted([output, countOrNull(fieldOf(tokens, "reasoning") ?? 0)]),
    reasoning: countOrNull(fieldOf(tokens, "reasoning"))
  }
}

export const usageOfOpenCodeSteps = (steps: ReadonlyArray<unknown>, provenance: string): Usage =>
  usageWith(totalOfEach(steps.map(tokensOfOpenCodeStep)), {
    cost_usd: totalWhenAllCounted(steps.map((step) => countOrNull(fieldOf(step, "cost")))),
    cost_provenance: steps.length > 0 ? provenance : "unavailable"
  })

const usageOfOpenCodeEvents = (events: ReadonlyArray<HarnessEvent>): Usage => {
  const lastOfEachStep = new Map<unknown, unknown>()
  for (const [index, event] of events.entries()) {
    if (event["type"] === "step_finish") lastOfEachStep.set(fieldOf(event["part"], "id") ?? String(index), event["part"])
  }
  return usageOfOpenCodeSteps([...lastOfEachStep.values()], "OpenCode completed lead step_finish.cost; estimate, subagents may be absent")
}

const CLAUDE_ESTIMATE = "Claude Code latest cumulative result.total_cost_usd per session; estimate"
const NOT_A_CHARGE = "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token."
const ZERO_IS_UNKNOWN = "Claude Code reported a cost of zero, which is recorded as unknown"

const costOfClaudeResults = (results: ReadonlyArray<HarnessEvent>, auth: AuthMode | undefined): Cost => {
  const reported = totalWhenAllCounted(results.map((result) => countOrNull(result["total_cost_usd"])))
  if (results.length === 0) return { cost_usd: reported, cost_provenance: "unavailable" }
  if (auth !== "subscription") return { cost_usd: reported, cost_provenance: CLAUDE_ESTIMATE }
  if (reported === 0) return { cost_usd: null, cost_provenance: `${NOT_A_CHARGE} ${ZERO_IS_UNKNOWN}` }
  return { cost_usd: reported, cost_provenance: `${NOT_A_CHARGE} ${CLAUDE_ESTIMATE}` }
}

const tokensOfClaudeResult = (result: HarnessEvent): Tokens => {
  const perModel = result["modelUsage"]
  const ofTheLead = result["usage"]
  const counted = (ofEachModel: string, reportedForTheLead: unknown): number | null =>
    Predicate.isObject(perModel) && Object.keys(perModel).length > 0
      ? totalWhenAllCounted(Object.values(perModel).map((model) => countOrNull(fieldOf(model, ofEachModel))))
      : countOrNull(reportedForTheLead)
  const uncached = counted("inputTokens", fieldOf(ofTheLead, "input_tokens"))
  const cached = counted("cacheReadInputTokens", fieldOf(ofTheLead, "cache_read_input_tokens"))
  const cacheWrite = counted("cacheCreationInputTokens", fieldOf(ofTheLead, "cache_creation_input_tokens"))
  return {
    input: uncached === null ? null : uncached + (cached ?? 0) + (cacheWrite ?? 0),
    uncached,
    cached,
    cacheWrite,
    output: counted("outputTokens", fieldOf(ofTheLead, "output_tokens")),
    reasoning: counted("thinkingTokens", fieldOf(fieldOf(ofTheLead, "output_tokens_details"), "thinking_tokens"))
  }
}

const usageOfClaudeEvents = (events: ReadonlyArray<HarnessEvent>, { auth }: AccountedHarness): Usage => {
  const lastResultOfEachSession = new Map<unknown, HarnessEvent>()
  for (const event of events) if (event["type"] === "result") lastResultOfEachSession.set(event["session_id"] ?? "main", event)
  const results = [...lastResultOfEachSession.values()]
  return usageWith(totalOfEach(results.map(tokensOfClaudeResult)), costOfClaudeResults(results, auth))
}

const tokensOfCodexResponse = (reported: unknown): Tokens => {
  const input = countOrNull(fieldOf(reported, "input_tokens"))
  const cached = countOrNull(fieldOf(reported, "cached_input_tokens"))
  const cacheWrite = countOrNull(fieldOf(reported, "cache_write_input_tokens"))
  return {
    input,
    uncached: input === null || cached === null ? null : countOrNull(input - cached - (cacheWrite ?? 0)),
    cached,
    cacheWrite,
    output: countOrNull(fieldOf(reported, "output_tokens")),
    reasoning: countOrNull(fieldOf(reported, "reasoning_output_tokens"))
  }
}

const TOKENS_IN_A_MILLION = 1_000_000
const MICRODOLLARS_IN_A_DOLLAR = 1_000_000

interface PricedTokens {
  readonly uncached: number
  readonly cached: number
  readonly cacheWrite: number
  readonly output: number
}

const atListPrice = (tokens: PricedTokens, price: ListPrice): number => {
  const ofTheInput = tokens.uncached * price.input + tokens.cached * price.cachedInput + tokens.cacheWrite * (price.cacheWrite ?? price.input)
  const dollars = (ofTheInput + tokens.output * price.output) / TOKENS_IN_A_MILLION
  return Math.round(dollars * MICRODOLLARS_IN_A_DOLLAR) / MICRODOLLARS_IN_A_DOLLAR
}

interface CountedByCodex {
  readonly responses: ReadonlyArray<Tokens>
  readonly source: string
  readonly caveat: string
}

const WRITE_PRICE = "the lowest listed cache-write price"
const INPUT_PRICE = "the input price"
const WRITE_PRICE_WHERE_REPORTED = `${WRITE_PRICE} where a response reports them and at ${INPUT_PRICE} where it does not`

const estimateOfCodexCost = ({ responses, source, caveat }: CountedByCodex, model: string): Cost => {
  const price = Option.getOrUndefined(listPriceOf(model))
  if (price === undefined) return { cost_usd: null, cost_provenance: `${source}${caveat}; no cost estimate: the price table has no price for the model ID ${model}` }
  const { uncached, cached, output } = totalOfEach(responses)
  if (uncached === null || cached === null || output === null) return { cost_usd: null, cost_provenance: `${source}${caveat}; no cost estimate: a token count is missing` }
  const reportedWrites = responses.map((response) => response.cacheWrite).filter(isCounted)
  const cacheWrite = reportedWrites.reduce((total, written) => total + written, 0)
  const whereReported = reportedWrites.length === responses.length ? WRITE_PRICE : WRITE_PRICE_WHERE_REPORTED
  const priceOfAWrite = price.cacheWrite === undefined || reportedWrites.length === 0 ? INPUT_PRICE : whereReported
  return {
    cost_usd: atListPrice({ uncached, cached, cacheWrite, output }, price),
    cost_provenance: `Estimate from list prices of ${price.readOn} (${price.source}), not the charge; ${source} at the prices of ${model}, cache writes at ${priceOfAWrite}${caveat}`
  }
}

const CHATGPT_SUBSCRIPTION = "ChatGPT subscription; no charge per token;"

const usageOfCodexEvents = (events: ReadonlyArray<HarnessEvent>, { auth, model }: AccountedHarness): Usage => {
  const turns = events.filter((event) => event["type"] === "turn.completed")
  const responses = turns.map((turn) => tokensOfCodexResponse(turn["usage"]))
  return usageWith(
    totalOfEach(responses),
    auth === "subscription"
      ? { cost_usd: null, cost_provenance: `${CHATGPT_SUBSCRIPTION} token counts from the completed lead turns; subagents may be absent.` }
      : estimateOfCodexCost({ responses, source: "Codex completed lead turns", caveat: "; subagents may be absent" }, model)
  )
}

export const usageOfCodexResponses = (responses: ReadonlyArray<unknown>, { auth, model }: AccountedHarness): Usage => {
  const counted = responses.map(tokensOfCodexResponse)
  return usageWith(
    totalOfEach(counted),
    auth === "subscription"
      ? { cost_usd: null, cost_provenance: `${CHATGPT_SUBSCRIPTION} token counts from the native rollouts.` }
      : estimateOfCodexCost({ responses: counted, source: "Codex native response tokens", caveat: "" }, model)
  )
}

export interface AccountedHarness {
  readonly model: string
  readonly auth?: AuthMode | undefined
}

interface HarnessSettings {
  readonly model: string
  readonly effort: string | undefined
  readonly auth: AuthMode | undefined
}

interface HarnessPlaces {
  readonly nativeHome: string
  readonly configPath: string
  readonly workspace: string
  readonly credentialVariable: string
}

type SessionExport =
  | { readonly _tag: "CopiedFromNativeHome"; readonly directory: string; readonly usage: "from-events" | "from-codex-rollouts" }
  | { readonly _tag: "ExportedFromOpenCodeDatabase" }

export interface HarnessAdapter {
  readonly name: Harness
  readonly executable: string
  readonly nativeHomeBelowHome: string
  readonly config: { readonly file: string; readonly fragment: string; readonly format: "json" | "toml" }
  readonly baseConfig: (settings: HarnessSettings, places: HarnessPlaces) => JsonObject
  readonly environment: (settings: HarnessSettings, places: HarnessPlaces) => Readonly<Record<string, string>>
  readonly profileEnvironmentPrefix: string | undefined
  readonly skillsAlsoBelowHome: string | undefined
  readonly taskGuard: "registered-in-config" | "not-used"
  readonly arguments: (settings: HarnessSettings, sessionId: string | undefined) => ReadonlyArray<string>
  readonly sessionIdOf: (event: HarnessEvent) => unknown
  readonly usageOf: (events: ReadonlyArray<HarnessEvent>, harness: AccountedHarness) => Usage
  readonly sessionExport: SessionExport
}

const claudeCode: HarnessAdapter = {
  name: "claude-code",
  executable: "claude",
  nativeHomeBelowHome: ".claude",
  config: { file: "settings.json", fragment: "claude-code.json", format: "json" },
  baseConfig: () => ({ permissions: { defaultMode: "bypassPermissions" } }),
  environment: ({ model }, { nativeHome }) => ({
    CLAUDE_CONFIG_DIR: nativeHome,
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
  baseConfig: ({ model, effort, auth }, { workspace, credentialVariable }) => ({
    model,
    approval_policy: "never",
    sandbox_mode: "danger-full-access",
    project_doc_max_bytes: 0,
    check_for_update_on_startup: false,
    cli_auth_credentials_store: "file",
    ...(auth === "subscription" ? { forced_login_method: "chatgpt" } : {}),
    projects: { [resolve(workspace)]: { trust_level: "untrusted" } },
    shell_environment_policy: { exclude: [credentialVariable] },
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
  baseConfig: ({ model }, { credentialVariable }) => ({
    model: `openrouter/${model}`,
    permission: "allow",
    provider: { openrouter: { options: { apiKey: `{env:${credentialVariable}}` } } }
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

export const usageFromEvents = (harness: AccountedHarness & { readonly name: Harness }, events: ReadonlyArray<HarnessEvent>): Usage =>
  adapterOf(harness.name).usageOf(events, harness)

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

class UnsupportedProfileEnvironmentEntry extends Schema.TaggedError<UnsupportedProfileEnvironmentEntry>()("UnsupportedProfileEnvironmentEntry", {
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
