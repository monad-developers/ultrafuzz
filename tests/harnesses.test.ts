import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, FileSystem } from "effect"
import { parse as parseToml } from "smol-toml"
import { adapterOf, codexPricingModelMatches } from "../src/harness-adapters"
import { harnessCommand, harnessUser, WorkerEnvironment } from "../src/harnesses"
import { type Harness, HARNESSES } from "../src/types"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"
import { preparedHarness, stagedJob } from "./support/worker"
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
    const config = JSON.parse(yield* fs.readFileString(context.configPath))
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
    const config = JSON.parse(yield* fs.readFileString(context.configPath))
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
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model vendor/model --effort high",
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model vendor/model --resume ses_1"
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
      if (harness === "claude-code") expect(context.env["ANTHROPIC_AUTH_TOKEN"]).toBe("secret")
    }).pipe(Effect.provideService(WorkerEnvironment, { ...CREDENTIALS_OF_THE_HOST, PATH: "/bin/of/the/worker" })))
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
    expect(context.env).toMatchObject({ CLAUDE_CONFIG_DIR: context.nativeHome, ANTHROPIC_AUTH_TOKEN: "secret", ANTHROPIC_BASE_URL: "https://openrouter.ai/api" })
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
      model: "vendor/model",
      model_provider: "openrouter",
      approval_policy: "never",
      sandbox_mode: "danger-full-access",
      project_doc_max_bytes: 0,
      check_for_update_on_startup: false,
      model_providers: { openrouter: { name: "OpenRouter", base_url: "https://openrouter.ai/api/v1", env_key: "OPENROUTER_API_KEY", wire_api: "responses" } },
      projects: { [resolve(staged.job.workspace)]: { trust_level: "untrusted" } },
      shell_environment_policy: { exclude: ["OPENROUTER_API_KEY"] },
      features: { multi_agent: true },
      agents: { max_threads: 20, max_depth: 1 }
    })
    expect((yield* namesBelow(context.nativeHome)).filter((name) => name.startsWith("agents"))).toEqual([])
    expect(context.env["CODEX_HOME"]).toBe(context.nativeHome)
  }))

live("a Pareto run on Codex gets no cost estimate: the review settings of the skill lie below the Codex home and name another model than the model of the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const context = yield* preparedHarness(yield* stagedWithPareto("codex"), "secret")
    const settings = (yield* namesBelow(context.nativeHome)).filter((name) => name.endsWith(".toml"))
    expect(settings).toEqual(["config.toml", "skills/pareto-security-review/config.toml"])
    const configs = yield* Effect.forEach(settings, (name) => Effect.map(fs.readFileString(join(context.nativeHome, name)), (text) => ({ ...parseToml(text) })), { concurrency: 1 })
    expect(codexPricingModelMatches({ selected: context.model, configs, observed: [] })).toBe(false)
    expect(codexPricingModelMatches({ selected: context.model, configs: configs.slice(0, 1), observed: [] })).toBe(true)
  }))
