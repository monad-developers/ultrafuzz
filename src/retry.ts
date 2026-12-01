import { Context } from "effect"

export const FirstRetryDelayMs = Context.Reference<number>("ultrafuzz/FirstRetryDelayMs", { defaultValue: () => 2 * 60_000 })
