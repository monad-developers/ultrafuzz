import { expect } from "bun:test"
import { Effect, Result } from "effect"
import { profileEnvironment, usageFromEvents } from "../src/harness-adapters"
import * as it from "./support/effect"

it.live("an accounting event of an unexpected shape counts as unknown and does not end the worker", () =>
  Effect.sync(() => {
    const unknownTotals = { input_tokens: null, output_tokens: null, cost_usd: null }
    expect(usageFromEvents({ name: "opencode" }, [{ type: "step_finish" }, { type: "step_finish", part: "text" }])).toEqual({
      ...unknownTotals,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
    expect(usageFromEvents({ name: "claude-code" }, [{ type: "result", modelUsage: { "vendor/model": null }, total_cost_usd: 1 }])).toEqual({
      input_tokens: null,
      output_tokens: null,
      cost_usd: 1,
      cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate"
    })
    expect(usageFromEvents({ name: "codex" }, [{ type: "turn.completed", usage: null }])).toEqual({
      ...unknownTotals,
      cost_provenance: "Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent"
    })
  }))

it.live("the tokens of an OpenCode run include the cached and the reasoning tokens", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "opencode" }, [
      { type: "step_finish", part: { id: "step", cost: 0.1, tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } } } }
    ])
    expect([usage.input_tokens, usage.output_tokens, usage.cost_usd]).toEqual([100, 50, 0.1])
  }))

it.live("the cost of a resumed Claude Code session is its last cumulative cost, not the sum of its results", () =>
  Effect.sync(() => {
    const usage = usageFromEvents({ name: "claude-code" }, [
      { type: "result", session_id: "same", total_cost_usd: 2, usage: { input_tokens: 4, output_tokens: 2 } },
      { type: "result", session_id: "same", total_cost_usd: 3, usage: { input_tokens: 6, output_tokens: 3 } }
    ])
    expect(usage.cost_usd).toBe(3)
  }))

const CLAUDE_RESULTS = [
  { type: "result", session_id: "lead", total_cost_usd: 1.25, usage: { input_tokens: 6, output_tokens: 3 } },
  { type: "result", session_id: "other", total_cost_usd: 0.5, usage: { input_tokens: 4, output_tokens: 1 } }
]

const CLAUDE_ESTIMATE = "Claude Code latest cumulative result.total_cost_usd per session; estimate"

it.live("the cost of a Claude Code run on a subscription is kept, never zero, and its source says first that it is a token-price estimate and no charge", () =>
  Effect.sync(() => {
    expect(usageFromEvents({ name: "claude-code", auth: "subscription" }, CLAUDE_RESULTS)).toEqual({
      input_tokens: 10,
      output_tokens: 4,
      cost_usd: 1.75,
      cost_provenance: `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. ${CLAUDE_ESTIMATE}`
    })
    const withoutACost = usageFromEvents({ name: "claude-code", auth: "subscription" }, [{ type: "result", session_id: "lead", usage: { input_tokens: 6, output_tokens: 3 } }])
    expect([withoutACost.cost_usd, withoutACost.cost_provenance]).toEqual([
      null,
      `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. ${CLAUDE_ESTIMATE}`
    ])
    expect(usageFromEvents({ name: "claude-code", auth: "subscription" }, [{ type: "result", session_id: "lead", total_cost_usd: 0, usage: { input_tokens: 6, output_tokens: 3 } }])).toEqual({
      input_tokens: 6,
      output_tokens: 3,
      cost_usd: null,
      cost_provenance:
        "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code reported a cost of zero, which is recorded as unknown"
    })
    expect(usageFromEvents({ name: "claude-code", auth: "api-key" }, [{ type: "result", session_id: "lead", total_cost_usd: 0 }]).cost_usd).toBe(0)
    expect(usageFromEvents({ name: "claude-code", auth: "subscription" }, [])).toEqual({ input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unavailable" })
  }))

it.live("the cost of a Claude Code run with an API key, or of a record without an auth mode, keeps its source as it was", () =>
  Effect.sync(() => {
    const expected = { input_tokens: 10, output_tokens: 4, cost_usd: 1.75, cost_provenance: CLAUDE_ESTIMATE }
    expect(usageFromEvents({ name: "claude-code", auth: "api-key" }, CLAUDE_RESULTS)).toEqual(expected)
    expect(usageFromEvents({ name: "claude-code" }, CLAUDE_RESULTS)).toEqual(expected)
    expect(usageFromEvents({ name: "claude-code", auth: undefined }, CLAUDE_RESULTS)).toEqual(expected)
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
    expect(usageFromEvents({ name: "codex", auth: "subscription" }, CODEX_TURNS)).toEqual({
      input_tokens: 42,
      output_tokens: 7,
      cost_usd: null,
      cost_provenance: "ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent."
    })
    expect(usageFromEvents({ name: "codex", auth: "subscription" }, [])).toEqual({
      input_tokens: null,
      output_tokens: null,
      cost_usd: null,
      cost_provenance: "ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent."
    })
    for (const auth of ["api-key", undefined] as const) {
      expect(usageFromEvents({ name: "codex", auth }, CODEX_TURNS)).toEqual({
        input_tokens: 42,
        output_tokens: 7,
        cost_usd: null,
        cost_provenance: "Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent"
      })
    }
  }))
