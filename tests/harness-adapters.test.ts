import { expect } from "bun:test"
import { Effect, Result } from "effect"
import { codexPricingModelMatches, profileEnvironment, usageFromEvents } from "../src/harness-adapters"
import * as it from "./support/effect"

it.live("an accounting event of an unexpected shape counts as unknown and does not end the worker", () =>
  Effect.sync(() => {
    const unknownTotals = { input_tokens: null, output_tokens: null, cost_usd: null }
    expect(usageFromEvents("opencode", [{ type: "step_finish" }, { type: "step_finish", part: "text" }])).toEqual({
      ...unknownTotals,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
    expect(usageFromEvents("claude-code", [{ type: "result", modelUsage: { "vendor/model": null }, total_cost_usd: 1 }])).toEqual({
      input_tokens: null,
      output_tokens: null,
      cost_usd: 1,
      cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate"
    })
    expect(usageFromEvents("codex", [{ type: "turn.completed", usage: null }])).toEqual({
      ...unknownTotals,
      cost_provenance: "Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent"
    })
  }))

it.live("the tokens of an OpenCode run include the cached and the reasoning tokens", () =>
  Effect.sync(() => {
    const usage = usageFromEvents("opencode", [
      { type: "step_finish", part: { id: "step", cost: 0.1, tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } } } }
    ])
    expect([usage.input_tokens, usage.output_tokens, usage.cost_usd]).toEqual([100, 50, 0.1])
  }))

it.live("the cost of a resumed Claude Code session is its last cumulative cost, not the sum of its results", () =>
  Effect.sync(() => {
    const usage = usageFromEvents("claude-code", [
      { type: "result", session_id: "same", total_cost_usd: 2, usage: { input_tokens: 4, output_tokens: 2 } },
      { type: "result", session_id: "same", total_cost_usd: 3, usage: { input_tokens: 6, output_tokens: 3 } }
    ])
    expect(usage.cost_usd).toBe(3)
  }))

it.live("a Codex run that used another model than the selected one is not priced at the rate of the selected model", () =>
  Effect.sync(() => {
    const selected = "vendor/model"
    expect(codexPricingModelMatches({ selected, configs: [{ agents: { reviewer: { model: "vendor/other" } } }], observed: [] })).toBe(false)
    expect(codexPricingModelMatches({ selected, configs: [], observed: ["vendor/other"] })).toBe(false)
    expect(codexPricingModelMatches({ selected, configs: [{ model: "openrouter/vendor/model" }], observed: ["vendor/model"] })).toBe(true)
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
