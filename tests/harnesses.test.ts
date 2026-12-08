import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, FileSystem } from "effect"
import { parse as parseToml } from "smol-toml"
import { adapterOf } from "../src/harness-adapters"
import { harnessCommand, harnessUser, WorkerEnvironment } from "../src/harnesses"
import { type Harness, HARNESSES } from "../src/types"
import { chatGptLogin, LOGIN_TOKENS } from "./support/codex-login"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { objectIn } from "./support/json"
import { preparedHarness, routeFor, stagedJob } from "./support/worker"
import { bundledProfiles, catalogAt } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const namesBelow: (directory: string) => Effect.Effect<Array<string>, never, FileSystem.FileSystem> = Effect.fn("namesBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* Effect.orDie(fs.readDirectory(directory, { recursive: true }))).sort()
})

live("the task guard is registered once, outside the plugins directory that OpenCode scans", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("opencode")
    const context = yield* preparedHarness(staged, "secret")
    const registered = join(context.nativeHome, "ultrafuzz-task-guard.js")
    const config = objectIn(yield* fs.readFileString(context.configPath))
    expect(config.plugin).toEqual([pathToFileURL(registered).href])
    expect(yield* fs.readFileString(registered)).toBe(yield* fs.readFileString(resolve(import.meta.dir, "../plugins/ultrafuzz-task-guard.js")))
    expect((yield* fs.stat(registered)).mode & 0o777).toBe(0o600)
    expect(yield* namesBelow(context.nativeHome)).toEqual(["opencode.json", "ultrafuzz-task-guard.js"])
    expect(context.configPath).toBe(join(context.nativeHome, "opencode.json"))
  }))

live("a profile adds its plugins before the task guard, and its lists replace the generated ones", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("opencode")
    yield* fs.makeDirectory(join(staged.job.profile_dir, "config"))
    yield* fs.writeFileString(
      join(staged.job.profile_dir, "config/opencode.json"),
      '{"plugin":["file:///profile/plugin.js"],"provider":{"openrouter":{"options":{"headers":["a","b"]}}},"instructions":["one"]}'
    )
    const context = yield* preparedHarness(staged, "secret")
    const config = objectIn(yield* fs.readFileString(context.configPath))
    expect(config.plugin).toEqual(["file:///profile/plugin.js", pathToFileURL(join(context.nativeHome, "ultrafuzz-task-guard.js")).href])
    expect(config.provider).toEqual({ openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}", headers: ["a", "b"] } } })
    expect(Object.keys(config)).toEqual(["model", "permission", "provider", "plugin", "instructions"])
  }))

live("a profile fragment cannot set a key of the object prototype at any depth that the generated configuration has", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("claude-code")
    yield* fs.makeDirectory(join(staged.job.profile_dir, "config"))
    yield* fs.writeFileString(
      join(staged.job.profile_dir, "config/claude-code.json"),
      '{"__proto__":{"polluted":true},"constructor":{"name":"x"},"prototype":{"y":2},"permissions":{"__proto__":{"deep":true},"constructor":1,"allow":["Bash"]},"env":{"A":"1"}}'
    )
    const context = yield* preparedHarness(staged, "secret")
    const written = yield* fs.readFileString(context.configPath)
    expect(written).toBe(`${JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow: ["Bash"] }, env: { A: "1" } }, null, 2)}\n`)
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false)
    expect((yield* fs.stat(context.configPath)).mode & 0o777).toBe(0o600)
  }))

live("each harness has its whole command line: the model, the effort and the session to continue", () =>
  Effect.gen(function*() {
    const lines: Record<string, ReadonlyArray<string>> = {}
    for (const harness of HARNESSES) {
      const staged = yield* stagedJob(harness)
      staged.job.record.harness.effort = "high"
      const context = yield* preparedHarness(staged, "secret")
      lines[harness] = [harnessCommand(context).join(" "), harnessCommand({ ...context, effort: undefined }, "ses_1").join(" ")]
      expect(adapterOf(harness).name).toBe(harness)
    }
    expect(lines).toEqual({
      "claude-code": [
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model claude-example --effort high",
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model claude-example --resume ses_1"
      ],
      opencode: ["opencode run --format json --model openrouter/vendor/model --variant high", "opencode run --format json --model openrouter/vendor/model --session ses_1"],
      codex: ["codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -", "codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox resume ses_1 -"]
    })
  }))

live("a root worker starts every harness command as the harness user, and another user starts it as itself", () =>
  Effect.sync(() => {
    expect(harnessUser(0)).toEqual({ uid: 10001, gid: 10001 })
    expect(harnessUser(10001)).toEqual({})
    expect(harnessUser(1000)).toEqual({})
  }))

const CREDENTIALS_OF_THE_HOST = {
  MODAL_TOKEN_ID: "sentinel-modal-token-id",
  MODAL_TOKEN_SECRET: "sentinel-modal-token-secret",
  GITHUB_TOKEN: "sentinel-github-token",
  GH_TOKEN: "sentinel-gh-token"
}

const CREDENTIAL_VARIABLES = ["OPENROUTER_API_KEY", "CODEX_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]

const textsBelow = Effect.fn("textsBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const texts: Array<string> = []
  for (const name of yield* fs.readDirectory(directory, { recursive: true })) {
    const path = join(directory, name)
    if ((yield* fs.lstat(path)).type === "File") texts.push(Buffer.from(yield* fs.readFile(path)).toString("latin1"))
  }
  return texts.join("\n")
})

for (const harness of HARNESSES) {
  live(`the environment and the files that the worker makes for ${harness} hold the PATH of the worker and no credential of the host, and the key is not in the configuration file`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      yield* withEnvironment(CREDENTIALS_OF_THE_HOST)
      const staged = yield* stagedJob(harness)
      const context = yield* preparedHarness(staged, "secret")
      expect([context.env["MODAL_TOKEN_SECRET"], context.env["GITHUB_TOKEN"]]).toEqual([undefined, undefined])
      const written = `${Object.values(context.env).join("\n")}\n${yield* textsBelow(staged.root)}`
      expect(Object.values(CREDENTIALS_OF_THE_HOST).filter((value) => written.includes(value))).toEqual([])
      expect(context.env["PATH"]).toBe("/bin/of/the/worker")
      expect(yield* fs.readFileString(context.configPath)).not.toContain("secret")
      expect(CREDENTIAL_VARIABLES.filter((variable) => context.env[variable] !== undefined)).toEqual([routeFor(harness).variable])
      expect(context.env[routeFor(harness).variable]).toBe("secret")
    }).pipe(Effect.provideService(WorkerEnvironment, { ...CREDENTIALS_OF_THE_HOST, PATH: "/bin/of/the/worker" })))
}

for (const harness of HARNESSES) {
  live(`the environment that the worker makes for ${harness} switches the dynamic test linking of Forge off, whatever value the worker holds for that variable`, () =>
    Effect.gen(function*() {
      for (const ofTheWorker of [{}, { FOUNDRY_DYNAMIC_TEST_LINKING: "true" }, { FOUNDRY_DYNAMIC_TEST_LINKING: "" }]) {
        const staged = yield* stagedJob(harness)
        const context = yield* Effect.provideService(preparedHarness(staged, "secret"), WorkerEnvironment, { ...ofTheWorker, PATH: "/bin/of/the/worker" })
        expect(Object.entries(context.env).filter(([name]) => name.startsWith("FOUNDRY_"))).toEqual([["FOUNDRY_DYNAMIC_TEST_LINKING", "false"]])
      }
    }))
}

live("a profile config fragment wins over the generated configuration, as docs/profiles.md says", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("opencode")
    yield* fs.makeDirectory(join(staged.job.profile_dir, "config"))
    yield* fs.writeFileString(
      join(staged.job.profile_dir, "config/opencode.json"),
      JSON.stringify({ model: "other/model", provider: { openrouter: { options: { baseURL: "https://example.invalid/v1" } } } })
    )
    const config = JSON.parse(yield* fs.readFileString((yield* preparedHarness(staged, "secret")).configPath))
    expect(config).toMatchObject({
      model: "other/model",
      permission: "allow",
      provider: { openrouter: { options: { baseURL: "https://example.invalid/v1", apiKey: "{env:OPENROUTER_API_KEY}" } } }
    })
  }))

const stagedWithPareto = Effect.fn("stagedWithPareto")(function*(harness: Harness) {
  const fs = yield* FileSystem.FileSystem
  const staged = yield* stagedJob(harness)
  const catalog = yield* catalogAt(bundledProfiles)
  yield* fs.remove(staged.job.profile_dir, { recursive: true })
  yield* catalog.stage(yield* catalog.load("v2/pareto", harness), staged.job.profile_dir)
  return staged
})

live("the bundled Pareto profile gives Claude Code its four subagent flags in the environment and the two Bash time limits in the settings, beside the generated values", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const context = yield* preparedHarness(yield* stagedWithPareto("claude-code"), "secret")
    expect(Object.entries(context.env).filter(([name]) => name.startsWith("CLAUDE_CODE_"))).toEqual([
      ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"],
      ["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1"],
      ["CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", "1"],
      ["CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "20"],
      ["CLAUDE_CODE_FORK_SUBAGENT", "0"]
    ])
    expect(context.env).toMatchObject({ CLAUDE_CONFIG_DIR: context.nativeHome, ANTHROPIC_API_KEY: "secret" })
    const settings = { permissions: { defaultMode: "bypassPermissions" }, env: { BASH_DEFAULT_TIMEOUT_MS: "1800000", BASH_MAX_TIMEOUT_MS: "7200000" } }
    expect(yield* fs.readFileString(context.configPath)).toBe(`${JSON.stringify(settings, null, 2)}\n`)
    expect(context.configPath).toBe(join(context.nativeHome, "settings.json"))
  }))

live("the bundled Pareto profile gives Codex 20 agent threads, one level of agents and the multi-agent feature in config.toml, beside every generated key, and no agent role file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedWithPareto("codex")
    const context = yield* preparedHarness(staged, "secret")
    expect({ ...parseToml(yield* fs.readFileString(context.configPath)) }).toEqual({
      model: "gpt-example",
      approval_policy: "never",
      sandbox_mode: "danger-full-access",
      project_doc_max_bytes: 0,
      check_for_update_on_startup: false,
      cli_auth_credentials_store: "file",
      projects: { [resolve(staged.job.workspace)]: { trust_level: "untrusted" } },
      shell_environment_policy: { exclude: ["CODEX_API_KEY"] },
      features: { multi_agent: true },
      agents: { max_threads: 20, max_depth: 1 }
    })
    expect((yield* namesBelow(context.nativeHome)).filter((name) => name.startsWith("agents"))).toEqual([])
    expect(context.env["CODEX_HOME"]).toBe(context.nativeHome)
  }))

live("Codex runs on the built-in OpenAI provider: its configuration names no provider, keeps the login in a file, hides the key from shell commands and takes the effort of the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("codex")
    staged.job.record.harness.effort = "high"
    const context = yield* preparedHarness(staged, "secret")
    const written = yield* fs.readFileString(context.configPath)
    expect({ ...parseToml(written) }).toEqual({
      model: "gpt-example",
      approval_policy: "never",
      sandbox_mode: "danger-full-access",
      project_doc_max_bytes: 0,
      check_for_update_on_startup: false,
      cli_auth_credentials_store: "file",
      model_reasoning_effort: "high",
      projects: { [resolve(staged.job.workspace)]: { trust_level: "untrusted" } },
      shell_environment_policy: { exclude: ["CODEX_API_KEY"] }
    })
    expect(["model_provider", "model_providers", "forced_login_method", "openrouter"].filter((word) => written.includes(word))).toEqual([])
    expect(Object.entries(context.env).filter(([name]) => /CODEX|OPENAI|OPENROUTER|ANTHROPIC/.test(name))).toEqual([["CODEX_API_KEY", "secret"], ["CODEX_HOME", context.nativeHome]])
    expect(yield* fs.exists(join(context.nativeHome, "auth.json"))).toBe(false)
  }))

live("Codex runs on a ChatGPT subscription with the login as auth.json in its home, written for the owner alone after the copy of the profile, and with no credential in its environment", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const login = chatGptLogin({ refreshedAt: "2026-12-03T11:00:00.000Z" })
    const staged = yield* stagedJob("codex", "subscription")
    staged.job.record.harness.effort = "high"
    const context = yield* preparedHarness(staged, login)
    const written = yield* fs.readFileString(context.configPath)
    expect({ ...parseToml(written) }).toEqual({
      model: "gpt-example",
      approval_policy: "never",
      sandbox_mode: "danger-full-access",
      project_doc_max_bytes: 0,
      check_for_update_on_startup: false,
      cli_auth_credentials_store: "file",
      forced_login_method: "chatgpt",
      model_reasoning_effort: "high",
      projects: { [resolve(staged.job.workspace)]: { trust_level: "untrusted" } },
      shell_environment_policy: { exclude: ["ULTRAFUZZ_CODEX_AUTH_JSON"] }
    })
    expect(["model_provider", "model_providers", "openrouter", ...Object.values(LOGIN_TOKENS)].filter((word) => written.includes(word))).toEqual([])
    expect(Object.entries(context.env).filter(([name]) => /CODEX|OPENAI|OPENROUTER|ANTHROPIC|KEY|TOKEN|AUTH|SECRET/.test(name))).toEqual([["CODEX_HOME", context.nativeHome]])
    expect(Object.values(context.env).filter((value) => Object.values(LOGIN_TOKENS).some((token) => value.includes(token)))).toEqual([])
    const placed = join(context.nativeHome, "auth.json")
    expect(yield* fs.readFileString(placed)).toBe(login)
    expect((yield* fs.stat(placed)).mode & 0o777).toBe(0o600)
    expect(placed).toBe(join(staged.root, "state/home/.codex/auth.json"))
    const snapshot = join(staged.raw, "profile/installed/codex")
    expect(yield* namesBelow(snapshot)).toEqual(["config.toml"])
    const everywhereElse = (yield* namesBelow(staged.root)).filter((name) => name.endsWith("auth.json"))
    expect(everywhereElse).toEqual(["state/home/.codex/auth.json"])
  }).pipe(Effect.provideService(WorkerEnvironment, { ULTRAFUZZ_CODEX_AUTH_JSON: "login-of-the-worker", CODEX_API_KEY: "key-of-the-worker", OPENAI_API_KEY: "key-of-the-host", PATH: "/bin/of/the/worker" })))

live("Claude Code runs on the Anthropic API with the key as ANTHROPIC_API_KEY, without a base address and without a bearer token", () =>
  Effect.gen(function*() {
    const staged = yield* stagedJob("claude-code")
    const context = yield* preparedHarness(staged, "secret")
    expect(Object.entries(context.env).filter(([name]) => /ANTHROPIC|OPENROUTER|CODEX|OPENAI|CLAUDE/.test(name))).toEqual([
      ["ANTHROPIC_API_KEY", "secret"],
      ["CLAUDE_CONFIG_DIR", context.nativeHome],
      ["ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-example"],
      ["ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-example"],
      ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-example"],
      ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"]
    ])
    expect([context.env["DISABLE_AUTOUPDATER"], context.env["DISABLE_TELEMETRY"]]).toEqual(["1", "1"])
  }))

live("Claude Code runs on a Claude subscription with the token as CLAUDE_CODE_OAUTH_TOKEN, without an API key, a bearer token or a base address, and the token is in no file that the worker makes", () =>
  Effect.gen(function*() {
    const token = `sk-ant-oat01-${"tK7_".repeat(24)}`
    const staged = yield* stagedJob("claude-code", "subscription")
    const context = yield* preparedHarness(staged, token)
    expect(Object.entries(context.env).filter(([name]) => /ANTHROPIC|OPENROUTER|CODEX|OPENAI|CLAUDE|KEY|TOKEN|AUTH/.test(name))).toEqual([
      ["CLAUDE_CODE_OAUTH_TOKEN", token],
      ["CLAUDE_CONFIG_DIR", context.nativeHome],
      ["ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-example"],
      ["ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-example"],
      ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-example"],
      ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"]
    ])
    expect(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"].filter((variable) => variable in context.env)).toEqual([])
    expect(yield* textsBelow(staged.root)).not.toContain(token)
    expect(yield* (yield* FileSystem.FileSystem).exists(join(context.nativeHome, ".credentials.json"))).toBe(false)
  }).pipe(Effect.provideService(WorkerEnvironment, { ANTHROPIC_API_KEY: "key-of-the-worker", ANTHROPIC_AUTH_TOKEN: "bearer-of-the-worker", ANTHROPIC_BASE_URL: "https://gateway.invalid", PATH: "/bin/of/the/worker" })))

live("OpenCode runs on OpenRouter with the key as OPENROUTER_API_KEY, which its configuration reads from the environment", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const context = yield* preparedHarness(yield* stagedJob("opencode"), "secret")
    expect(Object.entries(context.env).filter(([name]) => /ANTHROPIC|OPENROUTER|CODEX|OPENAI/.test(name))).toEqual([["OPENROUTER_API_KEY", "secret"]])
    expect(JSON.parse(yield* fs.readFileString(context.configPath))).toMatchObject({
      model: "openrouter/vendor/model",
      provider: { openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}" } } }
    })
  }))
