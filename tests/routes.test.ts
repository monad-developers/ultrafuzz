import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect, test } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Result } from "effect"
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
  OPENAI_VARIABLE
} from "./support/cloud"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { routeFor } from "./support/worker"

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

test("each harness has one route: its provider, an API key, the table of the configuration that names the key and the one variable that carries it into the worker", () => {
  for (const harness of HARNESSES) {
    expect(routeOf({ harness, auth: "api-key" })).toEqual(Result.succeed(ROUTES[harness]))
    expect(routeOf({ harness })).toEqual(Result.succeed(ROUTES[harness]))
    expect(routeOf({ harness, auth: undefined })).toEqual(Result.succeed(ROUTES[harness]))
  }
})

test("a subscription is refused for every harness, in a sentence with the harness, the mode that was asked for and the modes that the harness offers", () => {
  for (const harness of HARNESSES) {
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
      expect(JSON.parse(job).record.harness).toEqual(run.harness)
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

const SOURCES = { openrouter: table("openrouter", KEY_VARIABLE), openai: table("openai", OPENAI_VARIABLE), anthropic: table("anthropic", ANTHROPIC_VARIABLE) }

const notConfigured = (provider: string): string =>
  `Credential source ${provider}.key_env is not configured. Add an [${provider}] table with key_env to ultrafuzz.toml, or pass --key-env at launch.`

const withoutVariable = (name: string): Readonly<Record<string, string>> => Object.fromEntries(Object.entries(hostEnvironment).filter(([variable]) => variable !== name))

const refusals: ReadonlyArray<Refusal> = [
  ...HARNESSES.map((harness): Refusal => ({
    title: `${harness} with a subscription that the launch names`,
    sentence: `The harness ${harness} does not offer the auth mode subscription. It offers: api-key.`,
    request: { harness, model: MODELS[harness], auth: "subscription" }
  })),
  ...HARNESSES.map((harness): Refusal => ({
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
