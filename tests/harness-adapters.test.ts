import { expect } from "bun:test"
import { Effect, Result } from "effect"
import { profileEnvironment, usageFromEvents } from "../src/harness-adapters"
import * as it from "./support/effect"

const CLAUDE_ESTIMATE = "Claude Code latest cumulative result.total_cost_usd per session; estimate"

const NO_TOKEN_IS_COUNTED = {
  input_tokens: null,
  uncached_input_tokens: null,
  cached_input_tokens: null,
  cache_write_input_tokens: null,
  output_tokens: null,
  reasoning_output_tokens: null
}

const WITHOUT_A_SPLIT = { cached_input_tokens: null, cache_write_input_tokens: null, reasoning_output_tokens: null }

it.live("an accounting event of an unexpected shape counts as unknown and does not end the worker", () =>
  Effect.sync(() => {
    const unknownTotals = { ...NO_TOKEN_IS_COUNTED, cost_usd: null }
    expect(usageFromEvents({ name: "opencode", model: "vendor/model" }, [{ type: "step_finish" }, { type: "step_finish", part: "text" }])).toEqual({
      ...unknownTotals,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
    expect(usageFromEvents({ name: "claude-code", model: "claude-example" }, [{ type: "result", modelUsage: { "vendor/model": null }, total_cost_usd: 1 }])).toEqual({
      ...NO_TOKEN_IS_COUNTED,
      cost_usd: 1,
      cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate"
    })
    expect(usageFromEvents({ name: "codex", model: "gpt-example" }, [{ type: "turn.completed", usage: null }])).toEqual({
      ...unknownTotals,
      cost_provenance: "Codex completed lead turns; subagents may be absent; no cost estimate: the price table has no price for the model ID gpt-example"
    })
  }))

it.live("the tokens of an OpenCode run include the cached and the reasoning tokens", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "opencode", model: "vendor/model" }, [
      { type: "step_finish", part: { id: "step", cost: 0.1, tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } } } }
    ])
    expect([usage.input_tokens, usage.output_tokens, usage.cost_usd]).toEqual([100, 50, 0.1])
    expect([usage.uncached_input_tokens, usage.cached_input_tokens, usage.cache_write_input_tokens, usage.reasoning_output_tokens]).toEqual([10, 40, 50, 30])
  }))

it.live("the usage of every harness has the same eight keys in the same order", () =>
  Effect.sync(() => {
    const keys = ["input_tokens", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "cost_usd", "cost_provenance"]
    for (const name of ["opencode", "claude-code", "codex"] as const) {
      for (const auth of ["api-key", "subscription", undefined] as const) {
        expect(Object.keys(usageFromEvents({ name, model: "example", auth }, []))).toEqual(keys)
        expect(Object.keys(usageFromEvents({ name, model: "example", auth }, [{ type: "result" }, { type: "step_finish" }, { type: "turn.completed" }]))).toEqual(keys)
      }
    }
  }))

it.live("a step of OpenCode without cache counts or without a reasoning count keeps its totals, and the part that it does not report is unknown", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "opencode", model: "vendor/model" }, [
      { type: "step_finish", part: { id: "full", cost: 0.5, tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } } } },
      { type: "step_finish", part: { id: "bare", cost: 0.25, tokens: { input: 1, output: 2 } } }
    ])
    expect(usage).toEqual({
      input_tokens: 101,
      uncached_input_tokens: 11,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: 52,
      reasoning_output_tokens: null,
      cost_usd: 0.75,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
  }))

it.live("a step of OpenCode that is printed again counts once, with its last numbers", () =>
  Effect.sync(() => {
    const step = (input: number) => ({ type: "step_finish", part: { id: "same", cost: 0.5, tokens: { input, output: 2, reasoning: 1, cache: { read: 4, write: 0 } } } })
    const usage = usageFromEvents({ name: "opencode", model: "vendor/model" }, [step(10), step(30)])
    expect([usage.input_tokens, usage.uncached_input_tokens, usage.cached_input_tokens, usage.output_tokens, usage.cost_usd]).toEqual([34, 30, 4, 3, 0.5])
  }))

it.live("the input tokens of a Claude Code run are the sum of the tokens that were not cached, the cache reads and the cache writes, over every model of a session", () =>
  Effect.sync(() => {
    const modelUsage = {
      "claude-example": { inputTokens: 120, outputTokens: 9000, cacheReadInputTokens: 700_000, cacheCreationInputTokens: 50_000, thinkingTokens: 4000, costUSD: 2.5 },
      "claude-small": { inputTokens: 30, outputTokens: 1000, cacheReadInputTokens: 100_000, cacheCreationInputTokens: 10_000, thinkingTokens: 0, costUSD: 0.25 }
    }
    const ofTheLeadAlone = { input_tokens: 20, cache_creation_input_tokens: 1000, cache_read_input_tokens: 3000, output_tokens: 400, output_tokens_details: { thinking_tokens: 50 } }
    const counts = {
      input_tokens: 860_150,
      uncached_input_tokens: 150,
      cached_input_tokens: 800_000,
      cache_write_input_tokens: 60_000,
      output_tokens: 10_000,
      reasoning_output_tokens: 4000
    }
    expect(usageFromEvents({ name: "claude-code", model: "claude-example" }, [{ type: "result", session_id: "lead", total_cost_usd: 2.75, usage: ofTheLeadAlone, modelUsage }])).toEqual({
      ...counts,
      cost_usd: 2.75,
      cost_provenance: CLAUDE_ESTIMATE
    })
    expect(usageFromEvents({ name: "claude-code", model: "claude-example" }, [{ type: "result", session_id: "lead", total_cost_usd: 0.5, usage: ofTheLeadAlone }])).toEqual({
      input_tokens: 4020,
      uncached_input_tokens: 20,
      cached_input_tokens: 3000,
      cache_write_input_tokens: 1000,
      output_tokens: 400,
      reasoning_output_tokens: 50,
      cost_usd: 0.5,
      cost_provenance: CLAUDE_ESTIMATE
    })
  }))

it.live("the input tokens of a Codex turn hold the cached ones and the cache writes, and the part that was not cached is what is left", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "codex", model: "gpt-example" }, [
      { type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 900, output_tokens: 50, reasoning_output_tokens: 10 } },
      { type: "turn.completed", usage: { input_tokens: 3000, cached_input_tokens: 2500, cache_write_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 60 } }
    ])
    expect([usage.input_tokens, usage.uncached_input_tokens, usage.cached_input_tokens, usage.cache_write_input_tokens, usage.output_tokens, usage.reasoning_output_tokens]).toEqual([
      4000,
      200,
      2500,
      1300,
      200,
      70
    ])
    const withoutWrites = usageFromEvents({ name: "codex", model: "gpt-example" }, [{ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } }])
    expect([withoutWrites.input_tokens, withoutWrites.uncached_input_tokens, withoutWrites.cached_input_tokens, withoutWrites.cache_write_input_tokens]).toEqual([1000, 400, 600, null])
    const moreCachedThanRead = usageFromEvents({ name: "codex", model: "gpt-example" }, [{ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 600, output_tokens: 50 } }])
    expect([moreCachedThanRead.input_tokens, moreCachedThanRead.uncached_input_tokens, moreCachedThanRead.cached_input_tokens]).toEqual([10, null, 600])
  }))

it.live("the cost of a resumed Claude Code session is its last cumulative cost, not the sum of its results", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "claude-code", model: "claude-example" }, [
      { type: "result", session_id: "same", total_cost_usd: 2, usage: { input_tokens: 4, output_tokens: 2 } },
      { type: "result", session_id: "same", total_cost_usd: 3, usage: { input_tokens: 6, output_tokens: 3 } }
    ])
    expect(usage.cost_usd).toBe(3)
  }))

const CLAUDE_RESULTS = [
  { type: "result", session_id: "lead", total_cost_usd: 1.25, usage: { input_tokens: 6, output_tokens: 3 } },
  { type: "result", session_id: "other", total_cost_usd: 0.5, usage: { input_tokens: 4, output_tokens: 1 } }
]

it.live("the cost of a Claude Code run on a subscription is kept, never zero, and its source says first that it is a token-price estimate and no charge", () =>
  Effect.sync(() => {
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: "subscription" }, CLAUDE_RESULTS)).toEqual({
      ...WITHOUT_A_SPLIT,
      input_tokens: 10,
      uncached_input_tokens: 10,
      output_tokens: 4,
      cost_usd: 1.75,
      cost_provenance: `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. ${CLAUDE_ESTIMATE}`
    })
    const withoutACost = usageFromEvents({ name: "claude-code", model: "claude-example", auth: "subscription" }, [{ type: "result", session_id: "lead", usage: { input_tokens: 6, output_tokens: 3 } }])
    expect([withoutACost.cost_usd, withoutACost.cost_provenance]).toEqual([
      null,
      `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. ${CLAUDE_ESTIMATE}`
    ])
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: "subscription" }, [{ type: "result", session_id: "lead", total_cost_usd: 0, usage: { input_tokens: 6, output_tokens: 3 } }])).toEqual({
      ...WITHOUT_A_SPLIT,
      input_tokens: 6,
      uncached_input_tokens: 6,
      output_tokens: 3,
      cost_usd: null,
      cost_provenance:
        "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code reported a cost of zero, which is recorded as unknown"
    })
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: "api-key" }, [{ type: "result", session_id: "lead", total_cost_usd: 0 }]).cost_usd).toBe(0)
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: "subscription" }, [])).toEqual({ ...NO_TOKEN_IS_COUNTED, cost_usd: null, cost_provenance: "unavailable" })
  }))

it.live("the cost of a Claude Code run with an API key, or of a record without an auth mode, keeps its source as it was", () =>
  Effect.sync(() => {
    const expected = { ...WITHOUT_A_SPLIT, input_tokens: 10, uncached_input_tokens: 10, output_tokens: 4, cost_usd: 1.75, cost_provenance: CLAUDE_ESTIMATE }
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: "api-key" }, CLAUDE_RESULTS)).toEqual(expected)
    expect(usageFromEvents({ name: "claude-code", model: "claude-example" }, CLAUDE_RESULTS)).toEqual(expected)
    expect(usageFromEvents({ name: "claude-code", model: "claude-example", auth: undefined }, CLAUDE_RESULTS)).toEqual(expected)
  }))

it.live("a profile may set the knobs of its harness, and not the routing, a credential or a home", () =>
  Effect.sync(() => {
    const refusedKey = (harness: "opencode" | "claude-code", key: string) =>
      Result.match(profileEnvironment(harness, { [key]: "x" }), { onSuccess: () => "accepted", onFailure: (failure) => failure.message })
    expect(profileEnvironment("opencode", { OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: "64000" })).toEqual(Result.succeed({ OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX: "64000" }))
    expect(profileEnvironment("claude-code", { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" })).toEqual(Result.succeed({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" }))
    for (const key of ["OPENROUTER_API_KEY", "HOME", "OPENCODE_CONFIG", "OPENCODE_DISABLE_PROJECT_CONFIG"]) {
      expect(refusedKey("opencode", key)).toBe(`Unsupported native profile environment entry: ${key}`)
    }
    expect(refusedKey("claude-code", "CLAUDE_CODE_OAUTH_TOKEN")).toBe("Unsupported native profile environment entry: CLAUDE_CODE_OAUTH_TOKEN")
  }))

const CODEX_TURNS = [
  { type: "turn.completed", usage: { input_tokens: 30, output_tokens: 4 } },
  { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 3 } }
]

it.live("a Codex run on a ChatGPT subscription has its tokens and no cost, never zero, and its source says that the subscription is not charged per token", () =>
  Effect.sync(() => {
    expect(usageFromEvents({ name: "codex", model: "gpt-example", auth: "subscription" }, CODEX_TURNS)).toEqual({
      ...NO_TOKEN_IS_COUNTED,
      input_tokens: 42,
      output_tokens: 7,
      cost_usd: null,
      cost_provenance: "ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent."
    })
    expect(usageFromEvents({ name: "codex", model: "gpt-example", auth: "subscription" }, [])).toEqual({
      ...NO_TOKEN_IS_COUNTED,
      cost_usd: null,
      cost_provenance: "ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent."
    })
    for (const auth of ["api-key", undefined] as const) {
      expect(usageFromEvents({ name: "codex", model: "gpt-example", auth }, CODEX_TURNS)).toEqual({
        ...NO_TOKEN_IS_COUNTED,
        input_tokens: 42,
        output_tokens: 7,
        cost_usd: null,
        cost_provenance: "Codex completed lead turns; subagents may be absent; no cost estimate: the price table has no price for the model ID gpt-example"
      })
    }
  }))

const turnOf = (usage: object) => ({ type: "turn.completed", usage })

const PRICES_READ = "Estimate from list prices of 2026-12-07 (https://developers.openai.com/api/docs/pricing), not the charge"

it.live("the cost of a Codex run with an API key is an estimate from the list prices of its model: each part of the tokens at its own price, in dollars for a million tokens", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "codex", model: "gpt-5.6-luna", auth: "api-key" }, [
      turnOf({ input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 900, output_tokens: 50, reasoning_output_tokens: 10 }),
      turnOf({ input_tokens: 3000, cached_input_tokens: 2500, cache_write_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 60 })
    ])
    const byHand = (200 * 0.2 + 2500 * 0.02 + 1300 * 0.25 + 200 * 1.2) / 1_000_000
    expect(byHand).toBe(0.000655)
    expect(usage).toEqual({
      input_tokens: 4000,
      uncached_input_tokens: 200,
      cached_input_tokens: 2500,
      cache_write_input_tokens: 1300,
      output_tokens: 200,
      reasoning_output_tokens: 70,
      cost_usd: 0.000655,
      cost_provenance: `${PRICES_READ}; Codex completed lead turns at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price; subagents may be absent`
    })
  }))

it.live("the price table has four models, and a model without a price for a cache write has its cache writes at the input price", () =>
  Effect.sync(() => {
    const aMillionOfEach = turnOf({ input_tokens: 3_000_000, cached_input_tokens: 1_000_000, cache_write_input_tokens: 1_000_000, output_tokens: 1_000_000 })
    const estimated = (model: string) => {
      const usage = usageFromEvents({ name: "codex", model }, [aMillionOfEach])
      return [usage.cost_usd, usage.cost_provenance]
    }
    const atTheInputPrice = (model: string) => `${PRICES_READ}; Codex completed lead turns at the prices of ${model}, cache writes at the input price; subagents may be absent`
    expect(estimated("gpt-5.6-luna")).toEqual([
      1.67,
      `${PRICES_READ}; Codex completed lead turns at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price; subagents may be absent`
    ])
    expect(estimated("gpt-6-luna")).toEqual([0.71, atTheInputPrice("gpt-6-luna")])
    expect(estimated("gpt-5.6-terra")).toEqual([16.2, atTheInputPrice("gpt-5.6-terra")])
    expect(estimated("gpt-5.6-sol")).toEqual([40.5, atTheInputPrice("gpt-5.6-sol")])
  }))

it.live("a Codex turn that does not report its cache writes has them in the part that was not cached, at the input price, and the estimate is rounded to a millionth of a dollar", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, [turnOf({ input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 })])
    expect((400 * 0.2 + 600 * 0.02 + 50 * 1.2) / 1_000_000).toBe(0.000152)
    expect([usage.uncached_input_tokens, usage.cache_write_input_tokens, usage.cost_usd]).toEqual([400, null, 0.000152])
    expect(usage.cost_provenance).toBe(`${PRICES_READ}; Codex completed lead turns at the prices of gpt-5.6-luna, cache writes at the input price; subagents may be absent`)
    const small = usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, [turnOf({ input_tokens: 2, cached_input_tokens: 1, output_tokens: 1 })])
    expect([(0.2 + 0.02 + 1.2) / 1_000_000, small.cost_usd]).toEqual([0.00000142, 0.000001])
  }))

it.live("a Codex run in which one turn reports its cache writes and another does not keeps the reported writes in its estimate at the cache-write price, and the count of its cache writes stays unknown", () =>
  Effect.sync(() => {
    const turns = [
      turnOf({ input_tokens: 1_000_000, cached_input_tokens: 0, cache_write_input_tokens: 900_000, output_tokens: 50_000 }),
      turnOf({ input_tokens: 1_000_000, cached_input_tokens: 600_000, output_tokens: 50_000 })
    ]
    const usage = usageFromEvents({ name: "codex", model: "gpt-5.6-luna", auth: "api-key" }, turns)
    const byHand = (500_000 * 0.2 + 600_000 * 0.02 + 900_000 * 0.25 + 100_000 * 1.2) / 1_000_000
    expect(byHand).toBe(0.457)
    expect([usage.cache_write_input_tokens, usage.cost_usd]).toEqual([null, 0.457])
    expect(usage).toEqual({
      input_tokens: 2_000_000,
      uncached_input_tokens: 500_000,
      cached_input_tokens: 600_000,
      cache_write_input_tokens: null,
      output_tokens: 100_000,
      reasoning_output_tokens: null,
      cost_usd: 0.457,
      cost_provenance:
        `${PRICES_READ}; Codex completed lead turns at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price where a response reports them and at the input price where it does not; subagents may be absent`
    })
    expect(usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, [...turns].reverse()).cost_usd).toBe(0.457)
    const withoutAWritePrice = usageFromEvents({ name: "codex", model: "gpt-6-luna" }, turns)
    expect((500_000 * 0.1 + 600_000 * 0.01 + 900_000 * 0.1 + 100_000 * 0.5) / 1_000_000).toBe(0.196)
    expect([withoutAWritePrice.cache_write_input_tokens, withoutAWritePrice.cost_usd, withoutAWritePrice.cost_provenance]).toEqual([
      null,
      0.196,
      `${PRICES_READ}; Codex completed lead turns at the prices of gpt-6-luna, cache writes at the input price; subagents may be absent`
    ])
  }))

it.live("a model ID that the price table does not hold has no estimate, and the source names the model ID: only the exact ID has a price", () =>
  Effect.sync(() => {
    const turn = turnOf({ input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 50 })
    for (const model of ["gpt-example", "GPT-5.6-LUNA", "openai/gpt-5.6-luna", "gpt-5.6-luna-2026-12-01", "gpt-5.6", "constructor", "__proto__", ""]) {
      const usage = usageFromEvents({ name: "codex", model }, [turn])
      expect([usage.input_tokens, usage.cost_usd, usage.cost_provenance]).toEqual([
        1000,
        null,
        `Codex completed lead turns; subagents may be absent; no cost estimate: the price table has no price for the model ID ${model}`
      ])
    }
  }))

it.live("a Codex run whose turns do not report the cached tokens has no estimate, because the part at the cached price is unknown", () =>
  Effect.sync(() => {
    const missing = "Codex completed lead turns; subagents may be absent; no cost estimate: a token count is missing"
    const withoutCached = usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, CODEX_TURNS)
    expect([withoutCached.input_tokens, withoutCached.output_tokens, withoutCached.cost_usd, withoutCached.cost_provenance]).toEqual([42, 7, null, missing])
    const withoutOutput = usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, [turnOf({ input_tokens: 1000, cached_input_tokens: 600 })])
    expect([withoutOutput.cost_usd, withoutOutput.cost_provenance]).toEqual([null, missing])
    const withoutATurn = usageFromEvents({ name: "codex", model: "gpt-5.6-luna" }, [])
    expect([withoutATurn.cost_usd, withoutATurn.cost_provenance]).toEqual([null, missing])
  }))

it.live("a Codex run on a ChatGPT subscription has no estimate, also for a model that the price table holds", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "codex", model: "gpt-5.6-luna", auth: "subscription" }, [
      turnOf({ input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 5 })
    ])
    expect(usage).toEqual({
      input_tokens: 1000,
      uncached_input_tokens: 300,
      cached_input_tokens: 600,
      cache_write_input_tokens: 100,
      output_tokens: 50,
      reasoning_output_tokens: 5,
      cost_usd: null,
      cost_provenance: "ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent."
    })
  }))
