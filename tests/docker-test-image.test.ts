import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem } from "effect"
import { createSync as createArchive } from "tar"
import * as it from "./support/effect"
import { FIXTURE_KEY, stagedJob, workerOn } from "./support/worker"

const live = it.liveLayer(BunFileSystem.layer)

const fakeOpencodeOfDocker = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const dockerfile = yield* fs.readFileString(join(import.meta.dir, "fixtures/docker/Dockerfile"))
  return `${/^COPY <<'EOF' \/usr\/local\/bin\/opencode\n([\s\S]*?)\nEOF$/m.exec(dockerfile)?.[1] ?? ""}\n`
})

const fakeOpencodeOfModal = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(join(import.meta.dir, "fixtures/modal/opencode")))

const workerEndedOn = Effect.fn("workerEndedOn")(function*(script: string) {
  const fs = yield* FileSystem.FileSystem
  const { root, job } = yield* stagedJob()
  const bin = join(root, "bin")
  const source = join(root, "source")
  yield* fs.makeDirectory(bin)
  yield* fs.makeDirectory(source)
  yield* fs.writeFileString(join(source, "Vault.sol"), "contract Vault {}\n")
  createArchive({ gzip: true, cwd: source, file: join(root, "source.tar.gz") }, ["Vault.sol"])
  yield* fs.writeFileString(join(bin, "opencode"), script, { mode: 0o755 })
  yield* fs.writeFileString(join(bin, "sync"), "#!/bin/sh\n", { mode: 0o755 })
  yield* fs.writeFileString(join(root, "job.json"), JSON.stringify(job))
  return { root, job, ended: yield* workerOn({ root, bin }) }
})

live("the fake harness of the image of the Docker integration test gives the worker a session, a report and a link to drop", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const script = yield* fakeOpencodeOfDocker
    expect(script).toStartWith("#!/bin/sh\n")
    const { root, job, ended } = yield* workerEndedOn(script)
    expect(ended).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_dockertest", continuation: null })
    expect(ended.harness.version).toBe("0.0.0-test")
    const report = yield* fs.readFileString(join(job.output_dir, "raw/report.md"))
    expect(report).toContain("Solidity files: 1")
    expect(report).toContain("Vault.sol")
    expect(yield* fs.readLink(join(job.output_dir, "raw/outside-link"))).toBe("/etc/hostname")
    expect(yield* fs.exists(join(root, "complete.json"))).toBe(true)
  }))

const FAKE_OPENCODE_OF_EACH_IMAGE = [
  { test: "Docker", script: fakeOpencodeOfDocker },
  { test: "Modal", script: fakeOpencodeOfModal }
] as const

for (const image of FAKE_OPENCODE_OF_EACH_IMAGE) {
  live(`the fake harness of the image of the ${image.test} integration test leaves the key of the run in a file of mode 640 below a directory of the outputs, and the worker replaces the key there and keeps the mode`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { job, ended } = yield* workerEndedOn(yield* image.script)
      const left = join(job.output_dir, "raw/notes/key.txt")
      expect(ended).toMatchObject({ state: "finished", status: "succeeded", end: "completed", redactions: 1 })
      expect(ended.error).toBeUndefined()
      expect(yield* fs.readFileString(left)).toBe("[REDACTED]\n")
      expect((yield* fs.stat(left)).mode & 0o7777).toBe(0o640)
      expect(yield* fs.readDirectory(join(job.output_dir, "raw/notes"))).toEqual(["key.txt"])
    }))
}

const CODEX_TOKENS = { input_tokens: 30, uncached_input_tokens: 12, cached_input_tokens: 10, cache_write_input_tokens: 8, output_tokens: 4, reasoning_output_tokens: 1 } as const

const CLAUDE_TOKENS = { input_tokens: 20, uncached_input_tokens: 6, cached_input_tokens: 12, cache_write_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: null } as const

const ROUTE_HARNESSES = [
  {
    harness: "codex",
    auth: "api-key",
    command: "codex",
    variable: "CODEX_API_KEY",
    shown: "CODEX_API_KEY",
    session: "0199c0de-0000-7000-8000-0000000c0de1",
    usage: {
      ...CODEX_TOKENS,
      cost_usd: null,
      cost_provenance: "Codex native response tokens; no cost estimate: the price table has no price for the model ID gpt-example"
    },
    lines: [
      "Provider lines in config.toml: 0",
      'Credential store: cli_auth_credentials_store = "file"',
      "Forced login method: none",
      "Arguments: exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -"
    ]
  },
  {
    harness: "codex",
    auth: "subscription",
    command: "codex",
    variable: "ULTRAFUZZ_CODEX_AUTH_JSON",
    shown: "",
    session: "0199c0de-0000-7000-8000-0000000c0de1",
    usage: { ...CODEX_TOKENS, cost_usd: null, cost_provenance: "ChatGPT subscription; no charge per token; token counts from the native rollouts." },
    lines: [
      "Provider lines in config.toml: 0",
      'Credential store: cli_auth_credentials_store = "file"',
      'Forced login method: forced_login_method = "chatgpt"',
      "Arguments: exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -"
    ]
  },
  {
    harness: "claude-code",
    auth: "api-key",
    command: "claude",
    variable: "ANTHROPIC_API_KEY",
    shown: "ANTHROPIC_API_KEY",
    session: "c1a0de00-0000-4000-8000-0000000c0de2",
    usage: { ...CLAUDE_TOKENS, cost_usd: 0.5, cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate" },
    lines: ["Base address: none", "Arguments: --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model claude-example"]
  },
  {
    harness: "claude-code",
    auth: "subscription",
    command: "claude",
    variable: "CLAUDE_CODE_OAUTH_TOKEN",
    shown: "CLAUDE_CODE_OAUTH_TOKEN",
    session: "c1a0de00-0000-4000-8000-0000000c0de2",
    usage: {
      ...CLAUDE_TOKENS,
      cost_usd: 0.5,
      cost_provenance:
        "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code latest cumulative result.total_cost_usd per session; estimate"
    },
    lines: ["Base address: none", "Arguments: --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model claude-example"]
  }
] as const

for (const route of ROUTE_HARNESSES) {
  live(`the fake ${route.command} command of the test images reports to the worker ${route.shown === "" ? `no credential variable when its credential is ${route.variable}, a login file` : `that ${route.variable} is its one credential variable`}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const script = yield* fs.readFileString(join(import.meta.dir, "fixtures/routes", route.command))
      expect(script).toStartWith("#!/bin/sh\n")
      const dockerfile = yield* fs.readFileString(join(import.meta.dir, "fixtures/docker/Dockerfile"))
      expect(dockerfile).toContain(`COPY <<'EOF' /usr/local/bin/${route.command}\n${script}EOF\n`)
      const { root, job } = yield* stagedJob(route.harness, route.auth)
      const bin = join(root, "bin")
      const source = join(root, "source")
      yield* fs.makeDirectory(bin)
      yield* fs.makeDirectory(source)
      yield* fs.writeFileString(join(source, "Vault.sol"), "contract Vault {}\n")
      createArchive({ gzip: true, cwd: source, file: join(root, "source.tar.gz") }, ["Vault.sol"])
      yield* fs.writeFileString(join(bin, route.command), script, { mode: 0o755 })
      yield* fs.writeFileString(join(bin, "sync"), "#!/bin/sh\n", { mode: 0o755 })
      yield* fs.writeFileString(join(root, "job.json"), JSON.stringify(job))
      const others = { OPENROUTER_API_KEY: "key-of-another-route", OPENAI_API_KEY: "key-of-the-host", MODAL_TOKEN_SECRET: "as-of-the-executor" }
      const ofOtherRoutes = Object.fromEntries(ROUTE_HARNESSES.flatMap(({ variable }) => variable === route.variable ? [] : [[variable, "key-of-another-route"]]))
      const ended = yield* workerOn({ root, bin }, { credentials: { ...others, ...ofOtherRoutes, [route.variable]: FIXTURE_KEY } })
      expect(ended).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: route.session, continuation: null })
      expect(ended.harness.version).toBe("0.0.0-test")
      expect(ended.usage).toEqual(route.usage)
      const report = yield* fs.readFileString(join(job.output_dir, "raw/report.md"))
      expect(report.split("\n").filter((line) => /^(Harness|Credential variables|Length of the key): /.test(line))).toEqual([
        `Harness: ${route.harness}`,
        `Credential variables: ${route.shown}`,
        `Length of the key: ${FIXTURE_KEY.length}`
      ])
      for (const line of route.lines) expect(report).toContain(`${line}\n`)
    }))
}
