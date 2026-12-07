import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { homedir } from "node:os"
import { join } from "node:path"
import { Effect, FileSystem, type PlatformError, Result } from "effect"
import { statusLines } from "../src/commands/render"
import { HostEnvironment } from "../src/engine"
import { modelRefusal, routeOf } from "../src/routes"
import { type Harness, HARNESSES, type LaunchOptions } from "../src/types"
import {
  ANTHROPIC_KEY,
  ANTHROPIC_VARIABLE,
  API_KEY,
  DOCKER_TABLE,
  engineOnCloud,
  hostEnvironment,
  KEY_VARIABLE,
  OPENAI_KEY,
  OPENAI_VARIABLE,
  systemTimeFrom,
  timePasses,
  unanswered
} from "./support/cloud"
import { apiKeyLogin, chatGptLogin, LOGIN_TOKENS, LOGIN_VARIABLE } from "./support/codex-login"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { objectIn, workerJobIn } from "./support/json"
import { routeFor } from "./support/worker"
import { temporaryDirectory } from "./support/workspace"

const timed = it.layer(BunFileSystem.layer)

const ROUTES = {
  opencode: {
    harness: "opencode",
    provider: "openrouter",
    auth: "api-key",
    source: { table: "openrouter", key: "key_env" },
    variable: "OPENROUTER_API_KEY",
    credential: "an OpenRouter API key"
  },
  codex: {
    harness: "codex",
    provider: "openai",
    auth: "api-key",
    source: { table: "openai", key: "key_env" },
    variable: "CODEX_API_KEY",
    credential: "an OpenAI API key"
  },
  "claude-code": {
    harness: "claude-code",
    provider: "anthropic",
    auth: "api-key",
    source: { table: "anthropic", key: "key_env" },
    variable: "ANTHROPIC_API_KEY",
    credential: "an Anthropic API key"
  }
} as const satisfies Record<Harness, unknown>

const MODELS = { opencode: "vendor/model", codex: "gpt-example", "claude-code": "claude-sonnet-5-5" } as const satisfies Record<Harness, string>

const KEYS = { opencode: API_KEY, codex: OPENAI_KEY, "claude-code": ANTHROPIC_KEY } as const satisfies Record<Harness, string>

const HOST_VARIABLES = { opencode: KEY_VARIABLE, codex: OPENAI_VARIABLE, "claude-code": ANTHROPIC_VARIABLE } as const satisfies Record<Harness, string>

test("each harness has a route with an API key: its provider, the table of the configuration that names the key and the one variable that carries it into the worker", () => {
  for (const harness of HARNESSES) {
    expect(routeOf({ harness, auth: "api-key" })).toEqual(Result.succeed(ROUTES[harness]))
    expect(routeOf({ harness })).toEqual(Result.succeed(ROUTES[harness]))
    expect(routeOf({ harness, auth: undefined })).toEqual(Result.succeed(ROUTES[harness]))
  }
})

const CLAUDE_SUBSCRIPTION = {
  harness: "claude-code",
  provider: "anthropic",
  auth: "subscription",
  source: { table: "anthropic", key: "token_env" },
  variable: "CLAUDE_CODE_OAUTH_TOKEN",
  credential: "a token from claude setup-token"
} as const

const CHATGPT_SUBSCRIPTION = {
  harness: "codex",
  provider: "openai",
  auth: "subscription",
  source: { table: "openai", key: "auth_file" },
  variable: "ULTRAFUZZ_CODEX_AUTH_JSON",
  credential: "a ChatGPT login of the Codex CLI"
} as const

test("Codex has a second route, a ChatGPT subscription: the login file that the openai table names, carried into the worker as ULTRAFUZZ_CODEX_AUTH_JSON", () => {
  expect(routeOf({ harness: "codex", auth: "subscription" })).toEqual(Result.succeed(CHATGPT_SUBSCRIPTION))
  expect(LOGIN_VARIABLE).toBe(CHATGPT_SUBSCRIPTION.variable)
})

const WITHOUT_A_SUBSCRIPTION = ["opencode"] as const satisfies ReadonlyArray<Harness>

test("Claude Code has a second route, a Claude subscription: the token variable of the anthropic table, carried into the worker as CLAUDE_CODE_OAUTH_TOKEN", () => {
  expect(routeOf({ harness: "claude-code", auth: "subscription" })).toEqual(Result.succeed(CLAUDE_SUBSCRIPTION))
})

test("a subscription is refused for OpenCode, in a sentence with the harness, the mode that was asked for and the modes that the harness offers", () => {
  for (const harness of WITHOUT_A_SUBSCRIPTION) {
    expect(routeOf({ harness, auth: "subscription" })).toEqual(Result.fail(`The harness ${harness} does not offer the auth mode subscription. It offers: api-key.`))
  }
})

const OPENROUTER_ID_REFUSED = {
  codex:
    "Model openai/gpt-example is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness codex runs OpenAI models: give the model ID as the OpenAI API names it.",
  "claude-code":
    "Model anthropic/claude-sonnet-5-5 is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness claude-code runs Anthropic models: give the model ID as the Anthropic API names it."
}

const NATIVE_ID_REFUSED = (model: string): string =>
  `Model ${model} is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code.`

test("the form of a model ID is checked against the provider of the harness, by its form alone", () => {
  expect(modelRefusal(routeFor("opencode"), "vendor/model")).toBeUndefined()
  expect(modelRefusal(routeFor("opencode"), "openrouter/vendor/model")).toBeUndefined()
  expect(modelRefusal(routeFor("opencode"), "vendor/model:free")).toBeUndefined()
  expect(modelRefusal(routeFor("codex"), "gpt-example")).toBeUndefined()
  expect(modelRefusal(routeFor("codex"), "a-name-that-no-catalog-has")).toBeUndefined()
  expect(modelRefusal(routeFor("claude-code"), "claude-sonnet-5-5")).toBeUndefined()
  expect(modelRefusal(routeFor("claude-code"), "sonnet")).toBeUndefined()
  expect(modelRefusal(routeFor("codex"), "openai/gpt-example")).toBe(OPENROUTER_ID_REFUSED.codex)
  expect(modelRefusal(routeFor("claude-code"), "anthropic/claude-sonnet-5-5")).toBe(OPENROUTER_ID_REFUSED["claude-code"])
  expect(modelRefusal(routeFor("opencode"), "gpt-example")).toBe(NATIVE_ID_REFUSED("gpt-example"))
  expect(modelRefusal(routeFor("opencode"), "claude-sonnet-5-5")).toBe(NATIVE_ID_REFUSED("claude-sonnet-5-5"))
  for (const withoutVendor of ["openrouter/", "openrouter//model", "/model", "vendor/", "/"]) {
    expect([withoutVendor, modelRefusal(routeFor("opencode"), withoutVendor)]).toEqual([withoutVendor, NATIVE_ID_REFUSED(withoutVendor)])
  }
  expect(modelRefusal(routeFor("opencode"), "openrouter/openrouter/auto")).toBeUndefined()
})

test("an ID that has only the prefix openrouter/ before its model is refused with the way to write a model of the vendor openrouter, and that way passes", () => {
  for (const onlyThePrefix of ["openrouter/auto", "openrouter/gpt-example", "openrouter/auto:free"]) {
    const written = `openrouter/${onlyThePrefix}`
    expect([onlyThePrefix, modelRefusal(routeFor("opencode"), onlyThePrefix)]).toEqual([
      onlyThePrefix,
      `${NATIVE_ID_REFUSED(onlyThePrefix)} The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written ${written}.`
    ])
    expect([written, modelRefusal(routeFor("opencode"), written)]).toEqual([written, undefined])
  }
  expect(modelRefusal(routeFor("opencode"), "openrouter/auto")).toBe(
    "Model openrouter/auto is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code. The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written openrouter/openrouter/auto."
  )
})

const everyRoute = engineOnCloud({ results: "none" })

const storedJob = Effect.fn("storedJob")(function*(home: string, id: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(home, "runs", id, "staging/job.json"))
})

for (const harness of HARNESSES) {
  timed(`a ${harness} launch records its provider and its auth mode after the other keys of the harness, and hands over the key of its provider under the variable of its route`, () =>
    Effect.gen(function*() {
      const { home, cloud, launch, registry } = yield* everyRoute
      const { provider, variable } = ROUTES[harness]
      const run = yield* launch({ repository: "example", label: "route", harness, model: MODELS[harness], effort: "high" })
      expect(run.harness).toEqual({ name: harness, model: MODELS[harness], effort: "high", provider, auth: "api-key" })
      expect(Object.keys(run.harness)).toEqual(["name", "model", "effort", "provider", "auth"])
      const stored = yield* registry.read(run.id)
      expect(stored.harness).toEqual(run.harness)
      expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable, value: KEYS[harness] }])
      expect(cloud.submissions.map((submission) => submission.record.harness)).toEqual([run.harness])
      const job = yield* storedJob(home, run.id)
      expect(workerJobIn(job).record.harness).toEqual(run.harness)
      expect(Object.values(KEYS).filter((key) => job.includes(key) || JSON.stringify(stored).includes(key))).toEqual([])
    }))

  timed(`a ${harness} launch reads the variable that --key-env names in place of the variable of the configuration, and a configuration without the table of its provider is then enough`, () =>
    Effect.gen(function*() {
      const { cloud, engine } = yield* engineOnCloud({ results: "none", sources: "" })
      const launch = engine.launch({ repository: "example", label: "named", harness, model: MODELS[harness], key_env: "NAMED_AT_LAUNCH" })
      const run = yield* Effect.provideService(launch, HostEnvironment, { ...hostEnvironment, NAMED_AT_LAUNCH: "key-that-the-launch-named" })
      expect(run.harness).toMatchObject({ provider: ROUTES[harness].provider, auth: "api-key" })
      expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: ROUTES[harness].variable, value: "key-that-the-launch-named" }])
    }))
}

interface Refusal {
  readonly title: string
  readonly sentence: string
  readonly request: Partial<LaunchOptions>
  readonly defaults?: string
  readonly sources?: string
  readonly environment?: Readonly<Record<string, string>>
}

const table = (provider: string, variable: string): string => `[${provider}]\nkey_env="${variable}"\n`

const TOKEN_VARIABLE = "ULTRAFUZZ_TEST_CLAUDE_TOKEN"

const TOKEN = `sk-ant-oat01-${"tK7_".repeat(24)}`

const SOURCES = {
  openrouter: table("openrouter", KEY_VARIABLE),
  openai: table("openai", OPENAI_VARIABLE),
  anthropic: table("anthropic", ANTHROPIC_VARIABLE),
  subscription: `${table("openrouter", KEY_VARIABLE)}${table("anthropic", ANTHROPIC_VARIABLE)}token_env="${TOKEN_VARIABLE}"\n`,
  tokenOnly: `[anthropic]\ntoken_env="${TOKEN_VARIABLE}"\n`
}

const SUBSCRIBED = { harness: "claude-code", model: MODELS["claude-code"], auth: "subscription" } as const

const TOKEN_NOT_CONFIGURED =
  "Credential source anthropic.token_env is not configured. Add an [anthropic] table with token_env to ultrafuzz.toml, or pass --key-env at launch."

const subscribedEnvironment = { ...hostEnvironment, [TOKEN_VARIABLE]: TOKEN }

const notConfigured = (provider: string): string =>
  `Credential source ${provider}.key_env is not configured. Add an [${provider}] table with key_env to ultrafuzz.toml, or pass --key-env at launch.`

const withoutVariable = (name: string): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(hostEnvironment).filter(([variable]) => variable !== name))

const refusals: ReadonlyArray<Refusal> = [
  ...WITHOUT_A_SUBSCRIPTION.map((harness): Refusal => ({
    title: `${harness} with a subscription that the launch names`,
    sentence: `The harness ${harness} does not offer the auth mode subscription. It offers: api-key.`,
    request: { harness, model: MODELS[harness], auth: "subscription" }
  })),
  ...WITHOUT_A_SUBSCRIPTION.map((harness): Refusal => ({
    title: `${harness} with a subscription that the configuration names`,
    sentence: `The harness ${harness} does not offer the auth mode subscription. It offers: api-key.`,
    request: { harness, model: MODELS[harness] },
    defaults: 'auth="subscription"\n'
  })),
  {
    title: "opencode in a configuration without the openrouter table",
    sentence: notConfigured("openrouter"),
    request: {},
    sources: SOURCES.openai + SOURCES.anthropic
  },
  {
    title: "codex in a configuration without the openai table",
    sentence: notConfigured("openai"),
    request: { harness: "codex", model: MODELS.codex },
    sources: SOURCES.openrouter + SOURCES.anthropic
  },
  {
    title: "claude-code in a configuration without the anthropic table",
    sentence: notConfigured("anthropic"),
    request: { harness: "claude-code", model: MODELS["claude-code"] },
    sources: SOURCES.openrouter + SOURCES.openai
  },
  ...HARNESSES.map((harness): Refusal => ({
    title: `${harness} when the variable of its provider is unset and the keys of the other providers are set`,
    sentence: `Set ${HOST_VARIABLES[harness]} to ${ROUTES[harness].credential}.`,
    request: { harness, model: MODELS[harness] },
    environment: withoutVariable(HOST_VARIABLES[harness])
  })),
  ...HARNESSES.map((harness): Refusal => ({
    title: `${harness} when the variable that --key-env names is unset`,
    sentence: `Set NAMED_AT_LAUNCH to ${ROUTES[harness].credential}.`,
    request: { harness, model: MODELS[harness], key_env: "NAMED_AT_LAUNCH" }
  })),
  {
    title: "claude-code with a subscription in a configuration whose anthropic table names only the API key",
    sentence: TOKEN_NOT_CONFIGURED,
    request: SUBSCRIBED
  },
  {
    title: "claude-code with a subscription that the configuration names, in a configuration without the anthropic table",
    sentence: TOKEN_NOT_CONFIGURED,
    request: { harness: "claude-code", model: MODELS["claude-code"] },
    defaults: 'auth="subscription"\n',
    sources: SOURCES.openrouter + SOURCES.openai
  },
  {
    title: "claude-code with a subscription when the token variable is unset and the API key of Anthropic is set",
    sentence: `Set ${TOKEN_VARIABLE} to a token from claude setup-token.`,
    request: SUBSCRIBED,
    sources: SOURCES.subscription
  },
  {
    title: "claude-code with a subscription when the token variable is empty",
    sentence: `Set ${TOKEN_VARIABLE} to a token from claude setup-token.`,
    request: SUBSCRIBED,
    sources: SOURCES.subscription,
    environment: { ...hostEnvironment, [TOKEN_VARIABLE]: "" }
  },
  {
    title: "claude-code with a subscription when the variable that --key-env names is unset and the token variable of the configuration is set",
    sentence: "Set NAMED_AT_LAUNCH to a token from claude setup-token.",
    request: { ...SUBSCRIBED, key_env: "NAMED_AT_LAUNCH" },
    sources: SOURCES.subscription,
    environment: subscribedEnvironment
  },
  {
    title: "claude-code with a subscription and an OpenRouter model ID",
    sentence: OPENROUTER_ID_REFUSED["claude-code"],
    request: { ...SUBSCRIBED, model: "anthropic/claude-sonnet-5-5" },
    sources: SOURCES.subscription,
    environment: subscribedEnvironment
  },
  { title: "codex with an OpenRouter model ID", sentence: OPENROUTER_ID_REFUSED.codex, request: { harness: "codex", model: "openai/gpt-example" } },
  { title: "codex with the OpenRouter model of the configuration", sentence: OPENROUTER_ID_REFUSED.codex.replace("openai/gpt-example", "provider/example"), request: { harness: "codex" } },
  {
    title: "claude-code with an OpenRouter model ID",
    sentence: OPENROUTER_ID_REFUSED["claude-code"],
    request: { harness: "claude-code", model: "anthropic/claude-sonnet-5-5" }
  },
  { title: "opencode with an OpenAI model ID", sentence: NATIVE_ID_REFUSED("gpt-example"), request: { harness: "opencode", model: "gpt-example" } },
  { title: "opencode with an Anthropic model ID", sentence: NATIVE_ID_REFUSED("claude-sonnet-5-5"), request: { model: "claude-sonnet-5-5" } }
]

for (const refusal of refusals) {
  timed(`a launch is refused before a run is recorded and before an executor is asked: ${refusal.title}`, () =>
    Effect.gen(function*() {
      const { cloud, modal, engine, requested } = yield* engineOnCloud({
        results: "none",
        ...(refusal.defaults === undefined ? {} : { defaults: refusal.defaults }),
        ...(refusal.sources === undefined ? {} : { sources: refusal.sources })
      })
      const prepared: Array<string> = []
      cloud.onPrepare = (record) =>
        Effect.sync(() => {
          prepared.push(record.id)
        })
      const launch = engine.launch({ repository: "example", label: "refused", ...refusal.request })
      const refused = yield* Effect.flip(Effect.provideService(launch, HostEnvironment, refusal.environment ?? hostEnvironment))
      expect(refused.message).toBe(refusal.sentence)
      expect([prepared, requested, cloud.launches + modal.launches]).toEqual([[], [], 0])
      expect(yield* engine.list).toEqual([])
    }))
}

const everyFileBelow = Effect.fn("everyFileBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const texts: Array<string> = []
  for (const name of yield* fs.readDirectory(directory, { recursive: true })) {
    if ((yield* fs.stat(join(directory, name))).type === "File") texts.push(yield* fs.readFileString(join(directory, name)))
  }
  return texts.join("\n")
})

for (const sources of [SOURCES.subscription, SOURCES.tokenOnly]) {
  timed(`a claude-code launch with a subscription records the provider anthropic and the auth mode subscription, and hands over the token as CLAUDE_CODE_OAUTH_TOKEN and nothing of the API key: ${sources === SOURCES.tokenOnly ? "a table with the token variable alone" : "a table with both variables"}`, () =>
    Effect.gen(function*() {
      const { home, cloud, engine, registry } = yield* engineOnCloud({ results: "none", sources })
      const run = yield* Effect.provideService(engine.launch({ repository: "example", label: "subscribed", effort: "high", ...SUBSCRIBED }), HostEnvironment, subscribedEnvironment)
      expect(run.harness).toEqual({ name: "claude-code", model: MODELS["claude-code"], effort: "high", provider: "anthropic", auth: "subscription" })
      expect((yield* registry.read(run.id)).harness).toEqual(run.harness)
      expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN }])
      expect(cloud.submissions.map((submission) => submission.record.harness)).toEqual([run.harness])
      const written = yield* everyFileBelow(join(home, "runs", run.id))
      expect(workerJobIn(yield* storedJob(home, run.id)).record.harness).toEqual(run.harness)
      expect([TOKEN, ANTHROPIC_KEY, TOKEN_VARIABLE].filter((secret) => written.includes(secret))).toEqual([])
    }))
}

timed("the auth mode subscription of the configuration selects the Claude subscription route, and a launch with api-key over it reads the API key", () =>
  Effect.gen(function*() {
    const { cloud, engine } = yield* engineOnCloud({ results: "none", sources: SOURCES.subscription, defaults: 'auth="subscription"\n' })
    const launch = (request: Partial<LaunchOptions>) =>
      Effect.provideService(engine.launch({ repository: "example", label: "configured", harness: "claude-code", model: "sonnet", ...request }), HostEnvironment, subscribedEnvironment).pipe(Effect.ensuring(timePasses(1000)))
    expect((yield* launch({})).harness).toMatchObject({ provider: "anthropic", auth: "subscription" })
    expect((yield* launch({ auth: "api-key" })).harness).toMatchObject({ provider: "anthropic", auth: "api-key" })
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([
      { variable: "CLAUDE_CODE_OAUTH_TOKEN", value: TOKEN },
      { variable: "ANTHROPIC_API_KEY", value: ANTHROPIC_KEY }
    ])
  }))

timed("a claude-code launch with a subscription reads the variable that --key-env names in place of the token variable of the configuration, and a configuration without the anthropic table is then enough", () =>
  Effect.gen(function*() {
    const { cloud, engine } = yield* engineOnCloud({ results: "none", sources: "" })
    const launch = engine.launch({ repository: "example", label: "named", key_env: "NAMED_AT_LAUNCH", ...SUBSCRIBED })
    const run = yield* Effect.provideService(launch, HostEnvironment, { ...subscribedEnvironment, NAMED_AT_LAUNCH: "token-that-the-launch-named" })
    expect(run.harness).toMatchObject({ provider: "anthropic", auth: "subscription" })
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: "CLAUDE_CODE_OAUTH_TOKEN", value: "token-that-the-launch-named" }])
  }))

timed("the checks of a launch that were there before keep their order: the name of the key variable, then the key, then the model, and the form of the model comes last", () =>
  Effect.gen(function*() {
    const { engine } = yield* engineOnCloud({ results: "none", tables: DOCKER_TABLE })
    const refusedWith = (request: Partial<LaunchOptions>, environment: Readonly<Record<string, string>> = hostEnvironment) =>
      Effect.map(Effect.flip(Effect.provideService(engine.launch({ repository: "example", label: "order", ...request }), HostEnvironment, environment)), (failure) => failure.message)
    expect(yield* refusedWith({ auth: "subscription", key_env: "NOT A NAME", model: " " }, {})).toBe("The harness opencode does not offer the auth mode subscription. It offers: api-key.")
    expect(yield* refusedWith({ key_env: "NOT A NAME", model: " " }, {})).toBe("Invalid key environment variable name")
    expect(yield* refusedWith({ model: " " }, {})).toBe(`Set ${KEY_VARIABLE} to an OpenRouter API key.`)
    expect(yield* refusedWith({ model: " " })).toBe("A model is required")
    expect(yield* refusedWith({ harness: "codex", model: "" })).toBe("A model is required")
    expect(yield* refusedWith({ harness: "codex", model: "a/b" }, {})).toBe(`Set ${OPENAI_VARIABLE} to an OpenAI API key.`)
    expect(yield* refusedWith({ timeout_seconds: 5, auth: "subscription" })).toBe("Timeout must be between 3600 and 86400 seconds, including continuation and export time.")
  }))

timed("the auth mode that a launch names comes before the auth mode of the configuration: a launch with api-key over a configuration with subscription is recorded with api-key", () =>
  Effect.gen(function*() {
    const { cloud, launch, registry } = yield* engineOnCloud({ results: "none", defaults: 'auth="subscription"\n' })
    const run = yield* launch({ repository: "example", label: "flag", auth: "api-key" })
    expect(run.harness).toEqual({ name: "opencode", model: "provider/example", effort: undefined, provider: "openrouter", auth: "api-key" })
    expect((yield* registry.read(run.id)).harness).toEqual(run.harness)
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: "OPENROUTER_API_KEY", value: API_KEY }])
  }))

timed("the model of a run is recorded as it was given: a launch changes neither the model nor the harness nor the auth mode on the way to the record", () =>
  Effect.gen(function*() {
    const { launch } = yield* everyRoute
    const prefixed = yield* launch({ repository: "example", label: "prefixed", model: "openrouter/vendor/model:free" })
    expect(prefixed.harness).toEqual({ name: "opencode", model: "openrouter/vendor/model:free", effort: undefined, provider: "openrouter", auth: "api-key" })
    const alias = yield* launch({ repository: "example", label: "alias", harness: "claude-code", model: "sonnet", auth: "api-key" })
    expect(alias.harness).toEqual({ name: "claude-code", model: "sonnet", effort: undefined, provider: "anthropic", auth: "api-key" })
  }))

const VARIABLE_WITHOUT_A_CREDENTIAL_WORD = "ULTRAFUZZ_TEST_OPENAI_ACCESS"

const VARIABLE_THAT_NO_TABLE_NAMES = "ULTRAFUZZ_TEST_OTHER_ACCESS"

timed("the collection replaces the value of a variable that a key_env of the configuration names, also when its name has no word of a credential and the run used another provider", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const configured = "value-of-the-configured-variable"
    const other = "value-of-another-variable"
    yield* withEnvironment({ [VARIABLE_WITHOUT_A_CREDENTIAL_WORD]: configured, [VARIABLE_THAT_NO_TABLE_NAMES]: other })
    const { home, cloud, engine, launch } = yield* engineOnCloud({ results: "none", sources: SOURCES.openrouter + table("openai", VARIABLE_WITHOUT_A_CREDENTIAL_WORD) })
    const run = yield* launch({ repository: "example", label: "collected" })
    cloud.outputs.set(run.id, { "raw/transcript.jsonl": `{"text":"${configured} and ${other}"}\n` })
    cloud.finish(run.id, { report: `# Report\n${configured}\n` })
    const collected = yield* engine.status(run.id)
    expect(collected.collection.state).toBe("collected")
    const artifacts = join(home, "runs", run.id, "artifacts")
    expect(yield* fs.readFileString(join(artifacts, "raw/transcript.jsonl"))).toBe(`{"text":"[REDACTED] and ${other}"}\n`)
    expect(yield* fs.readFileString(join(artifacts, "raw/report.md"))).toBe("# Report\n[REDACTED]\n")
  }))

const TOKEN_VARIABLE_WITHOUT_A_CREDENTIAL_WORD = "ULTRAFUZZ_TEST_CLAUDE_ACCESS"

timed("the collection of a subscription run replaces the token in the transcript, the report, the record and the package, also when the name of its variable has no word of a credential and the token has no known shape", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const token = "value-of-the-subscription-token"
    yield* withEnvironment({ [TOKEN_VARIABLE_WITHOUT_A_CREDENTIAL_WORD]: token })
    const sources = `${SOURCES.openrouter}[anthropic]\ntoken_env="${TOKEN_VARIABLE_WITHOUT_A_CREDENTIAL_WORD}"\n`
    const { home, cloud, engine } = yield* engineOnCloud({ results: "none", sources })
    const launch = engine.launch({ repository: "example", label: "collected", ...SUBSCRIBED })
    const run = yield* Effect.provideService(launch, HostEnvironment, { ...hostEnvironment, [TOKEN_VARIABLE_WITHOUT_A_CREDENTIAL_WORD]: token })
    cloud.outputs.set(run.id, {
      "raw/transcript.jsonl": `{"text":"${token}"}\n`,
      "raw/stderr.log": `refused: ${token}\n`,
      "raw/sessions/projects/session.jsonl": `{"token":"${token}"}\n`
    })
    cloud.finish(run.id, { report: `# Report\n${token}\n` })
    const ended = cloud.records.get(run.id)
    if (ended !== undefined) ended.error = `The harness printed ${token}`
    const collected = yield* engine.status(run.id)
    expect(collected.collection.state).toBe("collected")
    expect(collected.harness).toMatchObject({ provider: "anthropic", auth: "subscription" })
    const artifacts = join(home, "runs", run.id, "artifacts")
    expect(yield* fs.readFileString(join(artifacts, "raw/transcript.jsonl"))).toBe('{"text":"[REDACTED]"}\n')
    expect(yield* fs.readFileString(join(artifacts, "raw/stderr.log"))).toBe("refused: [REDACTED]\n")
    expect(yield* fs.readFileString(join(artifacts, "raw/sessions/projects/session.jsonl"))).toBe('{"token":"[REDACTED]"}\n')
    expect(yield* fs.readFileString(join(artifacts, "raw/report.md"))).toBe("# Report\n[REDACTED]\n")
    expect(yield* fs.readFileString(join(artifacts, "run.yml"))).toContain("error: The harness printed [REDACTED]\n")
    expect(yield* everyFileBelow(artifacts)).not.toContain(token)
  }))

const NOW = "2026-12-03T12:00:00.000Z"
const SIX_DAYS_BEFORE = "2026-11-27T12:00:00.000Z"
const A_MOMENT_MORE_THAN_SIX_DAYS_BEFORE = "2026-11-27T11:59:59.999Z"
const AN_HOUR_BEFORE = "2026-12-03T11:00:00.000Z"

const ON_CHATGPT = { harness: "codex", model: MODELS.codex, auth: "subscription" } as const

const withLoginFile = (path: string): string => `${SOURCES.openrouter}[openai]\nkey_env="${OPENAI_VARIABLE}"\nauth_file=${JSON.stringify(path)}\n`

interface LoginOnTheHost {
  readonly text?: string
  readonly isDirectory?: true
  readonly named?: (path: string) => string
  readonly sources?: (path: string) => string
  readonly defaults?: string
}

const hostWithLogin = Effect.fn("hostWithLogin")(function*(login: LoginOnTheHost) {
  const fs = yield* FileSystem.FileSystem
  yield* systemTimeFrom(NOW)
  const directory = yield* temporaryDirectory
  const path = join(directory, "codex", "auth.json")
  yield* fs.makeDirectory(join(directory, "codex"))
  if (login.text !== undefined) yield* fs.writeFileString(path, login.text, { mode: 0o600 })
  if (login.isDirectory) yield* fs.makeDirectory(path)
  const world = yield* engineOnCloud({
    results: "none",
    sources: (login.sources ?? withLoginFile)(login.named?.(path) ?? path),
    ...(login.defaults === undefined ? {} : { defaults: login.defaults })
  })
  const launch = (request: Partial<LaunchOptions> = {}, environment: Readonly<Record<string, string>> = hostEnvironment) =>
    Effect.provideService(world.engine.launch({ repository: "example", label: "chatgpt", ...ON_CHATGPT, ...request }), HostEnvironment, environment)
  return { ...world, directory, path, launch }
})

const TELLS_TO_LOG_IN = "Run codex login on this machine first."

const notALogin = (path: string): string => `The file ${path} is not a ChatGPT login of the Codex CLI. ${TELLS_TO_LOG_IN}`

const apiKeyLoginRefused = (path: string): string =>
  `The Codex login at ${path} is an API-key login, and the auth mode subscription needs a ChatGPT login. Run codex login on this machine first, or launch with --auth api-key.`

const staleLoginRefused = (path: string, refreshedAt: string): string =>
  `The ChatGPT login at ${path} was last refreshed at ${refreshedAt}, more than 6 days ago. Run codex login or any Codex command on this machine first: a run that has to refresh the login ends the login of this machine.`

interface LoginRefusal {
  readonly title: string
  readonly login: LoginOnTheHost
  readonly sentence: (path: string) => string
  readonly request?: Partial<LaunchOptions>
}

const withoutAKey = (login: string, key: string): string => JSON.stringify(Object.fromEntries(Object.entries(objectIn(login)).filter(([name]) => name !== key)))

const withTokens = (tokens: unknown): string => JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens, last_refresh: AN_HOUR_BEFORE })

const loginRefusals: ReadonlyArray<LoginRefusal> = [
  { title: "there is no file at the path", login: {}, sentence: (path) => `No Codex login at ${path}. ${TELLS_TO_LOG_IN}` },
  {
    title: "the path is a directory",
    login: { isDirectory: true },
    sentence: (path) => `The path ${path} is not a file, so it is not read as a Codex login. Set auth_file under [openai] in ultrafuzz.toml to the auth.json of the Codex CLI.`
  },
  { title: "the file is the login of an API key", login: { text: apiKeyLogin("sk-made-up-key-of-a-codex-login") }, sentence: apiKeyLoginRefused },
  {
    title: "the file holds an API key and no tokens, without an auth mode",
    login: { text: JSON.stringify({ OPENAI_API_KEY: "sk-made-up-key-of-a-codex-login", tokens: null, last_refresh: null }) },
    sentence: apiKeyLoginRefused
  },
  {
    title: "the last refresh is one millisecond more than 6 days ago",
    login: { text: chatGptLogin({ refreshedAt: A_MOMENT_MORE_THAN_SIX_DAYS_BEFORE }) },
    sentence: (path) => staleLoginRefused(path, A_MOMENT_MORE_THAN_SIX_DAYS_BEFORE)
  },
  {
    title: "the last refresh is weeks ago, written with nanoseconds as Codex writes it",
    login: { text: chatGptLogin({ refreshedAt: "2026-11-01T08:30:00.123456789Z" }) },
    sentence: (path) => staleLoginRefused(path, "2026-11-01T08:30:00.123Z")
  },
  { title: "the file is not JSON", login: { text: "not a login\n" }, sentence: notALogin },
  { title: "the file is empty", login: { text: "" }, sentence: notALogin },
  { title: "the login has no refresh token", login: { text: withTokens({ access_token: LOGIN_TOKENS.access_token }) }, sentence: notALogin },
  { title: "the refresh token of the login is empty", login: { text: withTokens({ ...LOGIN_TOKENS, refresh_token: "" }) }, sentence: notALogin },
  { title: "the login has no tokens and no API key", login: { text: withTokens(null) }, sentence: notALogin },
  { title: "the last refresh of the login is not a date", login: { text: chatGptLogin({ refreshedAt: "yesterday" }) }, sentence: notALogin },
  { title: "the login has no last refresh", login: { text: withoutAKey(chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }), "last_refresh") }, sentence: notALogin },
  { title: "the login has no auth mode", login: { text: withoutAKey(chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }), "auth_mode") }, sentence: notALogin },
  {
    title: "the login has another auth mode",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }).replace('"chatgpt"', '"chatgptAuthTokens"') },
    sentence: notALogin
  },
  {
    title: "the file is larger than 64 KiB",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE, tokens: { ...LOGIN_TOKENS, id_token: "t".repeat(64 * 1024) } }) },
    sentence: (path) => `The file ${path} is larger than 64 KiB, so it is not handed to a run as a Codex login.`
  },
  {
    title: "the openai table names only the API key",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }), sources: () => SOURCES.openrouter + SOURCES.openai },
    sentence: () => "Credential source openai.auth_file is not configured. Add an [openai] table with auth_file to ultrafuzz.toml."
  },
  {
    title: "the configuration has no openai table",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }), sources: () => SOURCES.openrouter },
    sentence: () => "Credential source openai.auth_file is not configured. Add an [openai] table with auth_file to ultrafuzz.toml."
  },
  {
    title: "the launch names a key variable, also one that is set",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) },
    sentence: () =>
      "--key-env names an environment variable, and a ChatGPT subscription is read from a file. Set auth_file under [openai] in ultrafuzz.toml and launch without --key-env.",
    request: { key_env: OPENAI_VARIABLE }
  },
  {
    title: "the login is fresh and the model is an OpenRouter model ID",
    login: { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) },
    sentence: () => OPENROUTER_ID_REFUSED.codex,
    request: { model: "openai/gpt-example" }
  }
]

for (const refusal of loginRefusals) {
  timed(`a codex launch with a subscription is refused before a run is recorded and before an executor is asked: ${refusal.title}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { cloud, modal, engine, requested, path, launch } = yield* hostWithLogin(refusal.login)
      const prepared: Array<string> = []
      cloud.onPrepare = (record) =>
        Effect.sync(() => {
          prepared.push(record.id)
        })
      const refused = yield* Effect.flip(launch(refusal.request))
      expect(refused.message).toBe(refusal.sentence(path))
      expect([prepared, requested, cloud.launches + modal.launches]).toEqual([[], [], 0])
      expect(yield* engine.list).toEqual([])
      if (refusal.login.text !== undefined) expect(yield* fs.readFileString(path)).toBe(refusal.login.text)
    }))
}

const unlessRoot = process.getuid?.() === 0 ? timed.skip : timed

unlessRoot("a codex launch with a subscription is refused before a run is recorded and before an executor is asked: this user may not read the file, and the sentence names the file and the key of the configuration", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { cloud, modal, engine, requested, path, launch } = yield* hostWithLogin({ text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) })
    yield* fs.chmod(path, 0)
    const refused = yield* Effect.flip(launch())
    expect(refused.message).toBe(
      `The Codex login at ${path} could not be read: EACCES: permission denied, open '${path}'. Set auth_file under [openai] in ultrafuzz.toml to a file that this user can read.`
    )
    expect([requested, cloud.launches + modal.launches]).toEqual([[], 0])
    expect(yield* engine.list).toEqual([])
  }))

unlessRoot("a codex launch with a subscription refuses a file above 64 KiB by its size, before it opens the file: a file that this user may not read is refused for its size", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { requested, path, launch } = yield* hostWithLogin({ text: "t".repeat(64 * 1024 + 1) })
    yield* fs.chmod(path, 0)
    const refused = yield* Effect.flip(launch())
    expect(refused.message).toBe(`The file ${path} is larger than 64 KiB, so it is not handed to a run as a Codex login.`)
    expect(requested).toEqual([])
  }))

timed("a codex launch with a subscription and a login that was refreshed exactly 6 days ago records the provider openai and the auth mode subscription, and hands over the text of the file as ULTRAFUZZ_CODEX_AUTH_JSON", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const text = chatGptLogin({ refreshedAt: SIX_DAYS_BEFORE })
    const { home, cloud, registry, path, launch } = yield* hostWithLogin({ text })
    const before = yield* fs.stat(path)
    const run = yield* launch({ effort: "high" })
    expect(run.harness).toEqual({ name: "codex", model: MODELS.codex, effort: "high", provider: "openai", auth: "subscription" })
    expect((yield* registry.read(run.id)).harness).toEqual(run.harness)
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: "ULTRAFUZZ_CODEX_AUTH_JSON", value: text }])
    expect(cloud.submissions.map((submission) => submission.record.harness)).toEqual([run.harness])
    expect(workerJobIn(yield* storedJob(home, run.id)).record.harness).toEqual(run.harness)
    const written = yield* everyFileBelow(join(home, "runs", run.id))
    expect([...Object.values(LOGIN_TOKENS), OPENAI_KEY, path].filter((secret) => written.includes(secret))).toEqual([])
    const after = yield* fs.stat(path)
    expect(yield* fs.readFileString(path)).toBe(text)
    expect([after.mode, after.mtime, after.size]).toEqual([before.mode, before.mtime, before.size])
  }))

timed("a path of auth_file that starts with ~/ is read below the home directory of the host, and a login with a last refresh in the future is taken", () =>
  Effect.gen(function*() {
    const text = chatGptLogin({ refreshedAt: "2026-12-03T12:05:00.000Z" })
    const { cloud, directory, launch } = yield* hostWithLogin({ text, named: () => "~/codex/auth.json" })
    yield* launch({}, { ...hostEnvironment, HOME: directory })
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([{ variable: "ULTRAFUZZ_CODEX_AUTH_JSON", value: text }])
    const elsewhere = yield* Effect.flip(launch({}, { ...hostEnvironment, HOME: join(directory, "nobody") }))
    expect(elsewhere.message).toBe(`No Codex login at ${join(directory, "nobody", "codex", "auth.json")}. ${TELLS_TO_LOG_IN}`)
  }))

timed("a path of auth_file that starts with ~/ is read below the home directory of this user when HOME is empty, never below the working directory", () =>
  Effect.gen(function*() {
    const { launch } = yield* hostWithLogin({ named: () => "~/a-directory-that-ultrafuzz-tests-never-make/auth.json" })
    const refused = yield* Effect.flip(launch({}, { ...hostEnvironment, HOME: "" }))
    expect(refused.message).toBe(`No Codex login at ${join(homedir(), "a-directory-that-ultrafuzz-tests-never-make/auth.json")}. ${TELLS_TO_LOG_IN}`)
  }))

timed("the auth mode subscription of the configuration selects the ChatGPT subscription route for codex, and a launch with api-key over it reads the API key and no file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const text = chatGptLogin({ refreshedAt: AN_HOUR_BEFORE })
    const { cloud, path, launch } = yield* hostWithLogin({ text, defaults: 'auth="subscription"\n' })
    const launched = (request: Partial<LaunchOptions>) => Effect.ensuring(launch({ auth: undefined, ...request }), timePasses(1000))
    expect((yield* launched({})).harness).toMatchObject({ provider: "openai", auth: "subscription" })
    yield* fs.remove(path)
    expect((yield* launched({ auth: "api-key" })).harness).toMatchObject({ provider: "openai", auth: "api-key" })
    expect(cloud.submissions.map((submission) => submission.credential)).toEqual([
      { variable: "ULTRAFUZZ_CODEX_AUTH_JSON", value: text },
      { variable: "CODEX_API_KEY", value: OPENAI_KEY }
    ])
  }))

timed("a launch on a ChatGPT subscription that the executor refuses records the failure without a token value of the login", () =>
  Effect.gen(function*() {
    const { cloud, registry, launch } = yield* hostWithLogin({ text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) })
    cloud.onPrepare = () => Effect.fail(unanswered(`the platform printed ${LOGIN_TOKENS.refresh_token} and ${LOGIN_TOKENS.access_token}`))
    const refused = yield* Effect.flip(launch())
    expect(refused.message).toMatch(/^Run \S+: the platform printed \[REDACTED\] and \[REDACTED\]$/)
    const [recorded] = yield* registry.list
    expect(recorded?.error).toBe("the platform printed [REDACTED] and [REDACTED]")
    expect(recorded?.harness).toMatchObject({ provider: "openai", auth: "subscription" })
  }))

for (const named of ["an absolute path", "a path below ~/"] as const) {
  timed(`the collection of a run on a ChatGPT subscription replaces each token value that the login file of the host holds, in the transcript, the error output, the sessions, the report, the record and the package, and status names the route: ${named}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const login: LoginOnTheHost = { text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) }
      const { home, directory, cloud, engine, launch } = yield* hostWithLogin(named === "an absolute path" ? login : { ...login, named: () => "~/codex/auth.json" })
      const run = yield* launch({}, { ...hostEnvironment, HOME: directory })
      const tokens = Object.values(LOGIN_TOKENS)
      cloud.outputs.set(run.id, {
        "raw/transcript.jsonl": `{"text":"${tokens.join(" ")}"}\n`,
        "raw/stderr.log": `refused: ${LOGIN_TOKENS.refresh_token}\n`,
        "raw/sessions/rollout.jsonl": `{"token":"${LOGIN_TOKENS.access_token}"}\n`
      })
      cloud.finish(run.id, { report: `# Report\n${LOGIN_TOKENS.id_token}\n` })
      const ended = cloud.records.get(run.id)
      if (ended !== undefined) ended.error = `The harness printed ${LOGIN_TOKENS.refresh_token}`
      const collected = yield* Effect.scoped(Effect.andThen(withEnvironment({ HOME: directory }), engine.status(run.id)))
      expect(collected.collection.state).toBe("collected")
      const artifacts = join(home, "runs", run.id, "artifacts")
      expect(yield* fs.readFileString(join(artifacts, "raw/transcript.jsonl"))).toBe('{"text":"[REDACTED] [REDACTED] [REDACTED] [REDACTED]"}\n')
      expect(yield* fs.readFileString(join(artifacts, "raw/stderr.log"))).toBe("refused: [REDACTED]\n")
      expect(yield* fs.readFileString(join(artifacts, "raw/sessions/rollout.jsonl"))).toBe('{"token":"[REDACTED]"}\n')
      expect(yield* fs.readFileString(join(artifacts, "raw/report.md"))).toBe("# Report\n[REDACTED]\n")
      expect(yield* fs.readFileString(join(artifacts, "run.yml"))).toContain("error: The harness printed [REDACTED]\n")
      const packaged = yield* everyFileBelow(artifacts)
      expect(tokens.filter((token) => packaged.includes(token))).toEqual([])
      expect(statusLines(collected).split("\n").slice(0, 2)).toEqual([`${run.id}  chatgpt  succeeded (completed)`, "Model route: openai, subscription"])
      expect(statusLines(collected)).not.toContain("Cost:")
    }))
}

const mkfifo = (path: string) => Effect.sync(() => expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0))

const HOST_FILES_THAT_ADD_NOTHING: ReadonlyArray<{ readonly title: string; readonly put: (path: string) => Effect.Effect<unknown, PlatformError.PlatformError, FileSystem.FileSystem> }> = [
  { title: "a file that is gone", put: () => Effect.void },
  { title: "a file that is no login", put: (path) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(path, '{"tokens":"login"}')) },
  {
    title: "a login above 64 KiB",
    put: (path) =>
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(path, chatGptLogin({ refreshedAt: AN_HOUR_BEFORE, tokens: { ...LOGIN_TOKENS, padding: "p".repeat(64 * 1024) } })))
  },
  { title: "a named pipe that nothing writes to", put: mkfifo },
  { title: "a directory", put: (path) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(path)) }
]

for (const { title, put } of HOST_FILES_THAT_ADD_NOTHING) {
  timed(`a collection goes on without the login file of the host: ${title} adds no secret value and stops nothing`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { home, path, cloud, engine, launch } = yield* hostWithLogin({ text: chatGptLogin({ refreshedAt: AN_HOUR_BEFORE }) })
      const run = yield* launch()
      const transcript = `{"text":"${LOGIN_TOKENS.account_id} login"}\n`
      yield* fs.remove(path)
      yield* put(path)
      cloud.outputs.set(run.id, { "raw/transcript.jsonl": transcript })
      cloud.finish(run.id, { report: "# Report\n" })
      expect((yield* engine.status(run.id)).collection.state).toBe("collected")
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/raw/transcript.jsonl"))).toBe(transcript)
    }))
}
