import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Database } from "bun:sqlite"
import { expect, spyOn } from "bun:test"
import { join } from "node:path"
import { parse } from "yaml"
import { Effect, FileSystem, Layer } from "effect"
import { Subprocess } from "../src/subprocess"
import { chatGptLogin, LOGIN_VARIABLE } from "./support/codex-login"
import * as it from "./support/effect"
import { objectIn } from "./support/json"
import { type StagedRun, stagedRun, workerOn } from "./support/worker"

const live = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

const USAGE_KEYS = ["input_tokens", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "cost_usd", "cost_provenance"]

const printedLines = (lines: ReadonlyArray<object>): string => `printf '%s\\n' ${lines.map((line) => `'${JSON.stringify(line)}'`).join(" ")}`

const writtenTo = (path: string, lines: ReadonlyArray<object>): string => `mkdir -p "$(dirname "${path}")"\n${printedLines(lines)} > "${path}"`

const usageFilesOf = Effect.fn("usageFilesOf")(function*(staged: StagedRun) {
  const fs = yield* FileSystem.FileSystem
  const completion = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
  return {
    ofTheCompletionRecord: completion.usage,
    ofUsageYml: parse(yield* fs.readFileString(join(staged.job.output_dir, "usage.yml"))),
    ofRunYml: parse(yield* fs.readFileString(join(staged.job.output_dir, "run.yml"))).usage
  }
})

const expectTheSameUsageInEveryFile = Effect.fn("expectTheSameUsageInEveryFile")(function*(staged: StagedRun, usage: object) {
  const files = yield* usageFilesOf(staged)
  for (const written of [files.ofTheCompletionRecord, files.ofUsageYml, files.ofRunYml]) {
    expect(written).toEqual(usage)
    expect(Object.keys(written)).toEqual(USAGE_KEYS)
  }
})

interface CodexCounts {
  readonly input: number
  readonly cached: number
  readonly written: number
  readonly output: number
  readonly reasoning: number
}

const codexUsage = (counts: CodexCounts) => ({
  input_tokens: counts.input,
  cached_input_tokens: counts.cached,
  cache_write_input_tokens: counts.written,
  output_tokens: counts.output,
  reasoning_output_tokens: counts.reasoning,
  total_tokens: counts.input + counts.output
})

const sumOf = (a: CodexCounts, b: CodexCounts): CodexCounts => ({
  input: a.input + b.input,
  cached: a.cached + b.cached,
  written: a.written + b.written,
  output: a.output + b.output,
  reasoning: a.reasoning + b.reasoning
})

const STAMP = "2026-01-02T03:04:05.000Z"

const sessionMeta = (id: string) => ({ timestamp: STAMP, type: "session_meta", payload: { id, cwd: "/workspace", originator: "codex_exec", model_provider: "openai" } })

const responseRecord = (response: string, counted: { readonly ofTheResponse: CodexCounts; readonly ofTheSessionSoFar: CodexCounts }) => ({
  timestamp: STAMP,
  ordinal: 14,
  type: "token_usage_record",
  payload: {
    thread_id: "thread",
    turn_id: "turn",
    session_id: "session",
    root_turn_id: "turn",
    response_id: response,
    usage: codexUsage(counted.ofTheResponse),
    turn_token_usage: codexUsage(counted.ofTheSessionSoFar),
    thread_token_usage: codexUsage(counted.ofTheSessionSoFar)
  }
})

const tokenCount = (counted: { readonly ofTheResponse: CodexCounts; readonly ofTheSessionSoFar: CodexCounts }) => ({
  timestamp: STAMP,
  ordinal: 17,
  type: "event_msg",
  payload: {
    type: "token_count",
    info: { total_token_usage: codexUsage(counted.ofTheSessionSoFar), last_token_usage: codexUsage(counted.ofTheResponse), model_context_window: 258_400 },
    rate_limits: null
  }
})

const FIRST: CodexCounts = { input: 1_000_000, cached: 0, written: 900_000, output: 50_000, reasoning: 10_000 }
const SECOND: CodexCounts = { input: 3_000_000, cached: 2_500_000, written: 400_000, output: 150_000, reasoning: 60_000 }
const OF_THE_SUBAGENT: CodexCounts = { input: 2_000_000, cached: 1_500_000, written: 300_000, output: 100_000, reasoning: 20_000 }

const firstAlone = { ofTheResponse: FIRST, ofTheSessionSoFar: FIRST }
const secondAfterFirst = { ofTheResponse: SECOND, ofTheSessionSoFar: sumOf(FIRST, SECOND) }
const subagentAlone = { ofTheResponse: OF_THE_SUBAGENT, ofTheSessionSoFar: OF_THE_SUBAGENT }

const LEAD_SESSION = [
  sessionMeta("0199c0de-0000-7000-8000-00000000e902"),
  responseRecord("resp_lead_1", firstAlone),
  tokenCount(firstAlone),
  responseRecord("resp_lead_2", secondAfterFirst),
  tokenCount(secondAfterFirst)
]

const SUBAGENT_SESSION = [sessionMeta("0199c0de-0000-7000-8000-00000000e903"), responseRecord("resp_sub_1", subagentAlone), tokenCount(subagentAlone)]

const CODEX_THREAD = { type: "thread.started", thread_id: "0199c0de-0000-7000-8000-00000000e902" }

const LEAD_TURN = { type: "turn.completed", usage: { input_tokens: 7000, cached_input_tokens: 5000, cache_write_input_tokens: 1000, output_tokens: 3000, reasoning_output_tokens: 1000 } }

const codexRunWith = (auth: "api-key" | "subscription", sessions: Readonly<Record<string, ReadonlyArray<object>>>) =>
  stagedRun({
    harness: "codex",
    auth,
    afterVersion: ({ raw }) =>
      [
        "cat >/dev/null",
        printedLines([CODEX_THREAD]),
        ...Object.entries(sessions).map(([name, lines]) => writtenTo(`$CODEX_HOME/sessions/${name}`, lines)),
        printedLines([LEAD_TURN]),
        `echo '# Report' > '${raw}/report.md'`
      ].join("\n")
  })

const TWO_CODEX_SESSIONS = { "2026/01/02/rollout-lead.jsonl": LEAD_SESSION, "2026/01/02/rollout-subagent.jsonl": SUBAGENT_SESSION }

const TOKENS_OF_THE_TWO_CODEX_SESSIONS = {
  input_tokens: 6_000_000,
  uncached_input_tokens: 400_000,
  cached_input_tokens: 4_000_000,
  cache_write_input_tokens: 1_600_000,
  output_tokens: 300_000,
  reasoning_output_tokens: 90_000
}

const withModel = Effect.fn("withModel")(function*(staged: StagedRun, model: string) {
  const fs = yield* FileSystem.FileSystem
  const record = { ...staged.job.record, harness: { ...staged.job.record.harness, model } }
  yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify({ ...staged.job, record }))
})

const requestsToTheNetwork = Effect.acquireRelease(
  Effect.sync(() => {
    const urls: Array<string> = []
    const refused = (input: URL | RequestInfo): Promise<Response> => {
      urls.push(String(input))
      return Promise.reject(new Error("this test has no network"))
    }
    return { urls, spy: spyOn(globalThis, "fetch").mockImplementation(Object.assign(refused, { preconnect: fetch.preconnect })) }
  }),
  ({ spy }) => Effect.sync(() => spy.mockRestore())
)

const PRICES_READ = "Estimate from list prices of 2026-12-07 (https://developers.openai.com/api/docs/pricing), not the charge"

live("a Codex run with an API key records the token split of the responses of every session file, and its cost is an estimate from the list prices of its model, for which the worker asks nobody", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { urls } = yield* requestsToTheNetwork
    const staged = yield* codexRunWith("api-key", TWO_CODEX_SESSIONS)
    yield* withModel(staged, "gpt-5.6-luna")
    const record = yield* workerOn(staged)
    expect(urls).toEqual([])
    expect(yield* fs.exists(join(staged.raw, "pricing.json"))).toBe(false)
    const byHand = (400_000 * 0.2 + 4_000_000 * 0.02 + 1_600_000 * 0.25 + 300_000 * 1.2) / 1_000_000
    expect(byHand).toBe(0.92)
    const usage = {
      ...TOKENS_OF_THE_TWO_CODEX_SESSIONS,
      cost_usd: 0.92,
      cost_provenance: `${PRICES_READ}; Codex native response tokens at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price`
    }
    expect(record).toMatchObject({ state: "finished", status: "succeeded", harness: { name: "codex", model: "gpt-5.6-luna", provider: "openai", auth: "api-key" } })
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

live("a Codex run with a model whose list has no price for a cache write has its cache writes at the input price, and the source says so", () =>
  Effect.gen(function*() {
    const staged = yield* codexRunWith("api-key", TWO_CODEX_SESSIONS)
    yield* withModel(staged, "gpt-6-luna")
    const record = yield* workerOn(staged)
    const byHand = (400_000 * 0.1 + 4_000_000 * 0.01 + 1_600_000 * 0.1 + 300_000 * 0.5) / 1_000_000
    expect(byHand).toBe(0.39)
    expect(record.usage).toEqual({
      ...TOKENS_OF_THE_TWO_CODEX_SESSIONS,
      cost_usd: 0.39,
      cost_provenance: `${PRICES_READ}; Codex native response tokens at the prices of gpt-6-luna, cache writes at the input price`
    })
  }), 20_000)

live("a Codex run with a model that the price table does not hold records its token split and no cost, and the source names the model ID", () =>
  Effect.gen(function*() {
    const staged = yield* codexRunWith("api-key", TWO_CODEX_SESSIONS)
    const record = yield* workerOn(staged)
    const usage = {
      ...TOKENS_OF_THE_TWO_CODEX_SESSIONS,
      cost_usd: null,
      cost_provenance: "Codex native response tokens; no cost estimate: the price table has no price for the model ID gpt-example"
    }
    expect(record.harness.model).toBe("gpt-example")
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

const withChatGptLogin = { credentials: { [LOGIN_VARIABLE]: chatGptLogin({ refreshedAt: "2026-01-02T03:00:00.000Z" }) } }

live("a Codex run on a ChatGPT subscription records the same token split, and no cost, also for a model that has a list price, because a subscription is not charged per token", () =>
  Effect.gen(function*() {
    const staged = yield* codexRunWith("subscription", TWO_CODEX_SESSIONS)
    yield* withModel(staged, "gpt-5.6-luna")
    const record = yield* workerOn(staged, withChatGptLogin)
    const usage = { ...TOKENS_OF_THE_TWO_CODEX_SESSIONS, cost_usd: null, cost_provenance: "ChatGPT subscription; no charge per token; token counts from the native rollouts." }
    expect(record).toMatchObject({ state: "finished", status: "succeeded", harness: { name: "codex", provider: "openai", auth: "subscription" } })
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

live("a response that two Codex session files hold counts once, and the running totals of a session are not added to its responses", () =>
  Effect.gen(function*() {
    const forked = [sessionMeta("0199c0de-0000-7000-8000-00000000e903"), responseRecord("resp_lead_1", firstAlone), tokenCount(firstAlone), responseRecord("resp_sub_1", subagentAlone)]
    const staged = yield* codexRunWith("api-key", { "rollout-lead.jsonl": LEAD_SESSION, "rollout-fork.jsonl": forked })
    const record = yield* workerOn(staged)
    expect(record.usage).toMatchObject(TOKENS_OF_THE_TWO_CODEX_SESSIONS)
  }), 20_000)

live("a Codex session file without a token record counts by its last running total, a file with records and no total counts by its records, and a file with neither adds nothing", () =>
  Effect.gen(function*() {
    const onlyTotals = [sessionMeta("0199c0de-0000-7000-8000-00000000e902"), tokenCount(firstAlone), tokenCount(secondAfterFirst)]
    const onlyRecords = [sessionMeta("0199c0de-0000-7000-8000-00000000e903"), responseRecord("resp_sub_1", subagentAlone)]
    const neither = [sessionMeta("0199c0de-0000-7000-8000-00000000e904"), { timestamp: STAMP, type: "event_msg", payload: { type: "task_started" } }]
    const staged = yield* codexRunWith("api-key", { "rollout-totals.jsonl": onlyTotals, "rollout-records.jsonl": onlyRecords, "rollout-neither.jsonl": neither })
    const record = yield* workerOn(staged)
    expect(record.usage).toMatchObject(TOKENS_OF_THE_TWO_CODEX_SESSIONS)
    const withoutAnyCount = yield* codexRunWith("api-key", { "rollout-neither.jsonl": neither })
    expect((yield* workerOn(withoutAnyCount)).usage).toEqual({
      input_tokens: 7000,
      uncached_input_tokens: 1000,
      cached_input_tokens: 5000,
      cache_write_input_tokens: 1000,
      output_tokens: 3000,
      reasoning_output_tokens: 1000,
      cost_usd: null,
      cost_provenance: "Codex completed lead turns; subagents may be absent; no cost estimate: the price table has no price for the model ID gpt-example"
    })
    const priced = yield* codexRunWith("api-key", { "rollout-neither.jsonl": neither })
    yield* withModel(priced, "gpt-5.6-luna")
    const ofTheLeadTurns = (yield* workerOn(priced)).usage
    expect((1000 * 0.2 + 5000 * 0.02 + 1000 * 0.25 + 3000 * 1.2) / 1_000_000).toBe(0.00415)
    expect([ofTheLeadTurns.cost_usd, ofTheLeadTurns.cost_provenance]).toEqual([
      0.00415,
      `${PRICES_READ}; Codex completed lead turns at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price; subagents may be absent`
    ])
  }), 60_000)

live("a Codex session file whose running total does not report the cache writes does not take the cache writes that the responses of another file report out of the estimate", () =>
  Effect.gen(function*() {
    const totalWithoutWrites = {
      timestamp: STAMP,
      type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 600_000, output_tokens: 50_000, reasoning_output_tokens: 5000 } } }
    }
    const staged = yield* codexRunWith("api-key", {
      "rollout-records.jsonl": [sessionMeta("0199c0de-0000-7000-8000-00000000e902"), responseRecord("resp_lead_1", firstAlone)],
      "rollout-totals.jsonl": [sessionMeta("0199c0de-0000-7000-8000-00000000e903"), totalWithoutWrites]
    })
    yield* withModel(staged, "gpt-5.6-luna")
    const record = yield* workerOn(staged)
    const byHand = (500_000 * 0.2 + 600_000 * 0.02 + 900_000 * 0.25 + 100_000 * 1.2) / 1_000_000
    expect(byHand).toBe(0.457)
    expect([record.usage.cache_write_input_tokens, record.usage.cost_usd]).toEqual([null, 0.457])
    const usage = {
      input_tokens: 2_000_000,
      uncached_input_tokens: 500_000,
      cached_input_tokens: 600_000,
      cache_write_input_tokens: null,
      output_tokens: 100_000,
      reasoning_output_tokens: 15_000,
      cost_usd: 0.457,
      cost_provenance:
        `${PRICES_READ}; Codex native response tokens at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price where a response reports them and at the input price where it does not`
    }
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

const CLAUDE_LEAD = "c1a0de00-0000-4000-8000-0000000c0de2"
const CLAUDE_OTHER = "c1a0de00-0000-4000-8000-0000000c0de3"

interface ClaudeCounts {
  readonly input: number
  readonly read: number
  readonly created: number
  readonly output: number
  readonly thinking: number
  readonly cost: number
}

const ofOneModel = (counts: ClaudeCounts) => ({
  inputTokens: counts.input,
  outputTokens: counts.output,
  cacheReadInputTokens: counts.read,
  cacheCreationInputTokens: counts.created,
  webSearchRequests: 0,
  costUSD: counts.cost,
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  thinkingTokens: counts.thinking
})

const claudeResult = (session: string, models: Readonly<Record<string, ClaudeCounts>>) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: session,
  num_turns: 3,
  total_cost_usd: Object.values(models).reduce((total, counts) => total + counts.cost, 0),
  usage: {
    input_tokens: 20,
    cache_creation_input_tokens: 1000,
    cache_read_input_tokens: 3000,
    output_tokens: 400,
    output_tokens_details: { thinking_tokens: 50 },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 1000 }
  },
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, counts]) => [model, ofOneModel(counts)]))
})

const LARGE_MODEL: ClaudeCounts = { input: 120, read: 700_000, created: 50_000, output: 9000, thinking: 4000, cost: 2.5 }
const SMALL_MODEL: ClaudeCounts = { input: 30, read: 100_000, created: 10_000, output: 1000, thinking: 0, cost: 0.25 }

const claudeRunWith = (auth: "api-key" | "subscription", results: ReadonlyArray<object>) =>
  stagedRun({
    harness: "claude-code",
    auth,
    afterVersion: ({ raw }) =>
      ["cat >/dev/null", printedLines([{ type: "system", subtype: "init", session_id: CLAUDE_LEAD }, ...results]), `echo '# Report' > '${raw}/report.md'`].join("\n")
  })

const TOKENS_OF_THE_TWO_CLAUDE_MODELS = {
  input_tokens: 860_150,
  uncached_input_tokens: 150,
  cached_input_tokens: 800_000,
  cache_write_input_tokens: 60_000,
  output_tokens: 10_000,
  reasoning_output_tokens: 4000
}

const CLAUDE_ESTIMATE = "Claude Code latest cumulative result.total_cost_usd per session; estimate"

live("a Claude Code run with an API key records the token split over every model of its result, and the cost that Claude Code reports", () =>
  Effect.gen(function*() {
    const staged = yield* claudeRunWith("api-key", [claudeResult(CLAUDE_LEAD, { "claude-example": LARGE_MODEL, "claude-small": SMALL_MODEL })])
    const record = yield* workerOn(staged)
    const usage = { ...TOKENS_OF_THE_TWO_CLAUDE_MODELS, cost_usd: 2.75, cost_provenance: CLAUDE_ESTIMATE }
    expect(record).toMatchObject({ state: "finished", status: "succeeded", harness: { name: "claude-code", provider: "anthropic", auth: "api-key" } })
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

live("a Claude Code run on a subscription records the same token split and the same figure, and its source says first that the figure is no charge", () =>
  Effect.gen(function*() {
    const staged = yield* claudeRunWith("subscription", [claudeResult(CLAUDE_LEAD, { "claude-example": LARGE_MODEL, "claude-small": SMALL_MODEL })])
    const record = yield* workerOn(staged, { credentials: { CLAUDE_CODE_OAUTH_TOKEN: "made-up-token-of-a-subscription" } })
    const usage = {
      ...TOKENS_OF_THE_TWO_CLAUDE_MODELS,
      cost_usd: 2.75,
      cost_provenance: `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. ${CLAUDE_ESTIMATE}`
    }
    expect(record).toMatchObject({ state: "finished", status: "succeeded", harness: { name: "claude-code", provider: "anthropic", auth: "subscription" } })
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

live("two Claude Code sessions of one run are summed, and a session that printed two results counts by its last one, which is cumulative", () =>
  Effect.gen(function*() {
    const earlier: ClaudeCounts = { input: 100, read: 500_000, created: 40_000, output: 5000, thinking: 1000, cost: 1.5 }
    const staged = yield* claudeRunWith("api-key", [
      claudeResult(CLAUDE_LEAD, { "claude-example": earlier }),
      claudeResult(CLAUDE_OTHER, { "claude-small": SMALL_MODEL }),
      claudeResult(CLAUDE_LEAD, { "claude-example": LARGE_MODEL })
    ])
    const record = yield* workerOn(staged)
    expect(record.usage).toEqual({ ...TOKENS_OF_THE_TWO_CLAUDE_MODELS, cost_usd: 2.75, cost_provenance: CLAUDE_ESTIMATE })
  }), 20_000)

interface OpenCodeCounts {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly read: number
  readonly write: number
  readonly cost: number
}

const finishedStep = (session: string, counts: OpenCodeCounts) => ({
  reason: "tool-calls",
  messageID: "msg_made_up",
  sessionID: session,
  type: "step-finish",
  tokens: {
    total: counts.input + counts.output + counts.reasoning + counts.read + counts.write,
    input: counts.input,
    output: counts.output,
    reasoning: counts.reasoning,
    cache: { write: counts.write, read: counts.read }
  },
  cost: counts.cost
})

const stepEvent = (id: string, counts: OpenCodeCounts) => ({ type: "step_finish", timestamp: 1_767_322_245_000, sessionID: "ses_lead", part: { id, ...finishedStep("ses_lead", counts) } })

const sessionStoreOfOpenCode = Effect.fn("sessionStoreOfOpenCode")(function*(root: string, steps: ReadonlyArray<object>) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(root, "state/home/.local/share/opencode")
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* Effect.sync(() => {
    const database = new Database(join(directory, "opencode.db"))
    database.exec("CREATE TABLE session (id TEXT); CREATE TABLE part (data TEXT)")
    for (const id of ["ses_lead", "ses_subagent"]) database.query("INSERT INTO session (id) VALUES (?)").run(id)
    database.query("INSERT INTO part (data) VALUES (?)").run(JSON.stringify({ type: "text", text: "made up" }))
    for (const step of steps) database.query("INSERT INTO part (data) VALUES (?)").run(JSON.stringify(step))
    database.close()
  })
})

const openCodeRunThatPrints = (events: ReadonlyArray<object>) =>
  stagedRun({
    afterVersion: ({ raw }) =>
      [`if [ "$1" = "export" ]; then printf '{"id":"%s"}\\n' "$2"; exit 0; fi`, "cat >/dev/null", printedLines([{ type: "step_start", sessionID: "ses_lead" }, ...events]), `echo '# Report' > '${raw}/report.md'`]
        .join("\n")
  })

const FIRST_STEP: OpenCodeCounts = { input: 6000, output: 100, reasoning: 20, read: 2000, write: 0, cost: 0.25 }
const SECOND_STEP: OpenCodeCounts = { input: 500, output: 300, reasoning: 80, read: 9000, write: 100, cost: 0.5 }
const STEP_OF_THE_SUBAGENT: OpenCodeCounts = { input: 1000, output: 50, reasoning: 0, read: 4000, write: 0, cost: 0.125 }

live("an OpenCode run on OpenRouter records the token split and the cost of the finished steps of every session in its database, and not those of the events of the lead session", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRunThatPrints([stepEvent("prt_1", FIRST_STEP), stepEvent("prt_2", SECOND_STEP)])
    yield* sessionStoreOfOpenCode(staged.root, [finishedStep("ses_lead", FIRST_STEP), finishedStep("ses_lead", SECOND_STEP), finishedStep("ses_subagent", STEP_OF_THE_SUBAGENT)])
    const record = yield* workerOn(staged)
    const usage = {
      input_tokens: 22_600,
      uncached_input_tokens: 7500,
      cached_input_tokens: 15_000,
      cache_write_input_tokens: 100,
      output_tokens: 550,
      reasoning_output_tokens: 100,
      cost_usd: 0.875,
      cost_provenance: "OpenCode native completed step-finish.cost across all sessions; estimate, unfinished steps may be absent"
    }
    expect(record).toMatchObject({ state: "finished", status: "succeeded", session_id: "ses_lead", harness: { name: "opencode", provider: "openrouter", auth: "api-key" } })
    expect(record.usage).toEqual(usage)
    yield* expectTheSameUsageInEveryFile(staged, usage)
  }), 20_000)

live("an OpenCode run without a session database records the steps that the lead session printed, each step once", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRunThatPrints([stepEvent("prt_1", FIRST_STEP), stepEvent("prt_2", { ...SECOND_STEP, input: 1 }), stepEvent("prt_2", SECOND_STEP)])
    const record = yield* workerOn(staged)
    expect(record.usage).toEqual({
      input_tokens: 17_600,
      uncached_input_tokens: 6500,
      cached_input_tokens: 11_000,
      cache_write_input_tokens: 100,
      output_tokens: 500,
      reasoning_output_tokens: 100,
      cost_usd: 0.75,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
  }), 20_000)

const STEP_IN_THE_FAKE_DATABASE = '{ type: "step-finish", cost: 0.25, tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 2, write: 1 } } }'

live("the step that the fake OpenCode command of the two test images writes into its database gives the usage that the integration tests expect", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    for (const fixture of ["fixtures/docker/Dockerfile", "fixtures/modal/opencode"]) {
      expect(yield* fs.readFileString(join(import.meta.dir, fixture))).toContain(`JSON.stringify(${STEP_IN_THE_FAKE_DATABASE})`)
    }
    const staged = yield* openCodeRunThatPrints([{ type: "step_finish", sessionID: "ses_lead", part: { id: "step-1", cost: 0, tokens: { input: 1, output: 1 } } }])
    yield* sessionStoreOfOpenCode(staged.root, [{ type: "step-finish", cost: 0.25, tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 2, write: 1 } } }])
    const record = yield* workerOn(staged)
    expect(record.usage).toEqual({
      input_tokens: 10,
      uncached_input_tokens: 7,
      cached_input_tokens: 2,
      cache_write_input_tokens: 1,
      output_tokens: 5,
      reasoning_output_tokens: 2,
      cost_usd: 0.25,
      cost_provenance: "OpenCode native completed step-finish.cost across all sessions; estimate, unfinished steps may be absent"
    })
  }), 20_000)
