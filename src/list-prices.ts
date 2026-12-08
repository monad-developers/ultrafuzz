import { Option } from "effect"

export interface ListPrice {
  readonly input: number
  readonly cachedInput: number
  readonly cacheWrite?: number
  readonly output: number
  readonly source: string
  readonly readOn: string
}

const OPENAI_PRICING_PAGE = "https://developers.openai.com/api/docs/pricing"

const READ_ON_7_DECEMBER_2026 = { source: OPENAI_PRICING_PAGE, readOn: "2026-12-07" } as const

const USD_PER_MILLION_TOKENS: ReadonlyMap<string, ListPrice> = new Map<string, ListPrice>([
  ["gpt-5.6-luna", { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2, ...READ_ON_7_DECEMBER_2026 }],
  ["gpt-6-luna", { input: 0.1, cachedInput: 0.01, output: 0.5, ...READ_ON_7_DECEMBER_2026 }],
  ["gpt-5.6-terra", { input: 2, cachedInput: 0.2, output: 12, ...READ_ON_7_DECEMBER_2026 }],
  ["gpt-5.6-sol", { input: 5, cachedInput: 0.5, output: 30, ...READ_ON_7_DECEMBER_2026 }]
])

export const listPriceOf = (model: string): Option.Option<ListPrice> => Option.fromUndefinedOr(USD_PER_MILLION_TOKENS.get(model))
