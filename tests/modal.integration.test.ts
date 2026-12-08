import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { afterAll, expect } from "bun:test"
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Clock, Console, Effect, Layer, Logger, Option } from "effect"
import type { ModalClient, Sandbox } from "modal"
import { ProcessConsole } from "../src/console"
import { Engine, HostEnvironment } from "../src/engine"
import { type Executor, ExecutorRegistry, PackageRoot, type RunResource } from "../src/executor"
import { makeModalExecutor, ModalFailure, ModalSdk } from "../src/modal"
import { sentenceOf } from "../src/thrown"
import type { RunRecord } from "../src/types"
import * as it from "./support/effect"
import { engineWith, retentionAt } from "./support/engine"
import { registryAt, workspaceAt } from "./support/workspace"

const sdk = await import("modal")

const enabled = process.env.ULTRAFUZZ_MODAL_TEST === "1"
const REPOSITORY = resolve(import.meta.dir, "..")
const APP = process.env.ULTRAFUZZ_MODAL_TEST_APP || "ultrafuzz-test"
const TARGET = { url: "https://github.com/rheo-xyz/very-liquid-vaults", revision: "e50384709a696c86ab0440bbbc3dd14a5f4ff6ec" }
const KEY = "fake-openrouter-key-for-the-modal-integration-test"
const KEY_VARIABLE = "ULTRAFUZZ_MODAL_TEST_KEY"
const OPENAI_KEY = "fake-openai-key-for-the-modal-integration-test"
const OPENAI_VARIABLE = "ULTRAFUZZ_MODAL_TEST_OPENAI_KEY"
const ANTHROPIC_KEY = "fake-anthropic-key-for-the-modal-integration-test"
const ANTHROPIC_VARIABLE = "ULTRAFUZZ_MODAL_TEST_ANTHROPIC_KEY"
const CLAUDE_TOKEN = "fake-claude-token-for-the-modal-integration-test"
const CHATGPT_TOKENS = {
  id_token: `fake-chatgpt-id-token-for-the-modal-integration-test-${"i".repeat(1500)}`,
  access_token: `fake-chatgpt-access-token-for-the-modal-integration-test-${"a".repeat(1500)}`,
  refresh_token: "fake-chatgpt-refresh-token-for-the-modal-integration-test",
  account_id: "fake-chatgpt-account-for-the-modal-integration-test"
}
const CHATGPT_LOGIN = JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: CHATGPT_TOKENS, last_refresh: new Date().toISOString() })
const KEYS = [KEY, OPENAI_KEY, ANTHROPIC_KEY, CLAUDE_TOKEN, ...Object.values(CHATGPT_TOKENS)]
const TESTS_OF_THIS_FILE = 9
const MINUTE = 60_000
const RUN_ID = /^\d{8}-\d{6}-[a-f0-9]{8}$/
const GIT_ENVIRONMENT = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
const CLAUDE_TOKEN_VARIABLE = "ULTRAFUZZ_MODAL_TEST_CLAUDE_TOKEN"
const HOST_ENVIRONMENT = {
  ...process.env,
  [KEY_VARIABLE]: KEY,
  [OPENAI_VARIABLE]: OPENAI_KEY,
  [ANTHROPIC_VARIABLE]: ANTHROPIC_KEY,
  [CLAUDE_TOKEN_VARIABLE]: CLAUDE_TOKEN
}

const root = enabled ? mkdtempSync(join(tmpdir(), "ultrafuzz-modal-integration-")) : ""
const home = join(root, "home")
const LOGIN_FILE = join(root, "made-up-codex-login.json")
const listingHome = join(root, "listing-home")
const cleanupHome = join(root, "cleanup-home")
const A_PART_OF_A_DAY = 0.00001
const launched: Array<string> = []
const progress: { passed: number; first?: RunRecord; cancelled?: RunRecord } = { passed: 0 }
const connection: { client?: ModalClient } = {}

const client = (): ModalClient => connection.client ??= new sdk.ModalClient()

const asked = <A>(request: () => Promise<A>): Effect.Effect<A, string> => Effect.tryPromise({ try: request, catch: String })

const git = Effect.fn("git")(function*(cwd: string, args: ReadonlyArray<string>) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: GIT_ENVIRONMENT })
  const [code, stdout, stderr] = yield* Effect.promise(() => Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]))
  if (code !== 0) return yield* Effect.die(new Error(`git ${args.join(" ")} failed (exit ${code}): ${stderr.slice(-2000)}`))
  return stdout.trim()
})

const files = (directory: string): Array<string> =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)])

const expectNoKey = (directory: string): void => {
  for (const path of files(directory)) {
    if (!lstatSync(path).isFile()) continue
    const text = readFileSync(path, "latin1")
    expect(KEYS.some((key) => text.includes(key)) ? path : "").toBe("")
  }
}

const runsInTheRegistry = (): Array<string> => existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")).filter((name) => RUN_ID.test(name)) : []

const sandboxOf = (run: RunRecord) => Effect.promise(() => client().sandboxes.fromId(run.executor.runtime_id ?? ""))

const exitCodeOf = (run: RunRecord) => Effect.flatMap(sandboxOf(run), (sandbox) => Effect.promise(() => sandbox.poll()))

const nameOfVolume = (id: string, params?: { readonly version: 2 }) => Effect.map(Effect.promise(() => client().volumes.fromName(id, params)), (volume) => volume.name)

const packageRoot = Effect.gen(function*() {
  const directory = join(root, "package")
  if (!existsSync(join(REPOSITORY, "dist/worker.js"))) {
    return yield* Effect.die(new Error("dist/worker.js is missing. Run bun run build before the Modal integration test."))
  }
  mkdirSync(join(directory, "dist"), { recursive: true })
  const base64Of = (fixture: string): string => readFileSync(join(REPOSITORY, "tests/fixtures", fixture)).toString("base64")
  const dockerfile = readFileSync(join(REPOSITORY, "tests/fixtures/modal/Dockerfile"), "utf8")
    .replace("@OPENCODE_BASE64@", base64Of("modal/opencode"))
    .replace("@CODEX_BASE64@", base64Of("routes/codex"))
    .replace("@CLAUDE_BASE64@", base64Of("routes/claude"))
  writeFileSync(join(directory, "Dockerfile"), dockerfile)
  cpSync(join(REPOSITORY, "dist/worker.js"), join(directory, "dist/worker.js"))
  cpSync(join(REPOSITORY, "plugins"), join(directory, "plugins"), { recursive: true })
  return directory
})

const pinnedTarget = Effect.gen(function*() {
  const directory = join(root, "target")
  yield* git(root, ["clone", "--quiet", TARGET.url, directory])
  yield* git(directory, ["fetch", "--quiet", "origin", TARGET.revision])
  yield* git(directory, ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"])
  expect(yield* git(directory, ["rev-parse", "HEAD"])).toBe(TARGET.revision)
  return directory
})

const smallTarget = Effect.gen(function*() {
  const directory = join(root, "small")
  mkdirSync(directory)
  writeFileSync(join(directory, "Counter.sol"), "contract Counter { uint256 public count; }\n")
  yield* git(directory, ["init", "-q"])
  yield* git(directory, ["add", "."])
  yield* git(directory, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"])
  return directory
})

const sdkOfThisAccount = Layer.succeed(
  ModalSdk,
  ModalSdk.of({ client: Effect.try({ try: client, catch: (cause) => new ModalFailure({ message: sentenceOf(cause) }) }), errors: sdk })
)

const engineAt = (workspace: string, executor: Executor) =>
  Effect.provide(Effect.map(Engine, (engine) => engine), engineWith({ home: workspace, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) }))

const configOf = (targets: { readonly pinned: string; readonly small: string }): string =>
  [
    "[defaults]",
    'executor = "modal"',
    'harness = "opencode"',
    'model = "fake/fast"',
    'audit_profile = "v2/property-specification-collaborative"',
    "[modal]",
    `app = ${JSON.stringify(APP)}`,
    "cpu = 1",
    "memory_mib = 1024",
    "timeout_seconds = 3600",
    "[openrouter]",
    `key_env = "${KEY_VARIABLE}"`,
    "[openai]",
    `key_env = "${OPENAI_VARIABLE}"`,
    `auth_file = ${JSON.stringify(LOGIN_FILE)}`,
    "[anthropic]",
    `key_env = "${ANTHROPIC_VARIABLE}"`,
    `token_env = "${CLAUDE_TOKEN_VARIABLE}"`,
    "[repositories.target]",
    `url = ${JSON.stringify(targets.pinned)}`,
    "[repositories.small]",
    `url = ${JSON.stringify(targets.small)}`,
    ""
  ].join("\n")

const twoWorkspacesOnOneExecutor = Effect.gen(function*() {
  const executor = yield* Effect.provideService(makeModalExecutor, PackageRoot, yield* packageRoot)
  const pinned = yield* pinnedTarget
  const small = yield* smallTarget
  yield* (yield* workspaceAt(home)).init
  writeFileSync(LOGIN_FILE, CHATGPT_LOGIN, { mode: 0o600 })
  writeFileSync(join(home, "ultrafuzz.toml"), configOf({ pinned, small }))
  yield* (yield* workspaceAt(listingHome)).init
  cpSync(join(home, "ultrafuzz.toml"), join(listingHome, "ultrafuzz.toml"))
  return { executor, ultrafuzz: yield* engineAt(home, executor), listing: yield* engineAt(listingHome, executor) }
}).pipe(Effect.provide(Layer.merge(BunFileSystem.layer, sdkOfThisAccount)))

const engines = Effect.runSync(Effect.cached(twoWorkspacesOnOneExecutor))

const lastOutputOf = Effect.fn("lastOutputOf")(function*(sandbox: Sandbox) {
  const printed: Array<string> = []
  const tail = asked(async () => {
    for await (const entry of sandbox.logs.tail({ entries: 80 })) printed.push(entry.message)
  })
  yield* Effect.catch(tail, (error) => Effect.sync(() => printed.push(`(no logs: ${error})\n`)))
  return printed.join("")
})

const reportOfUnfinishedRun = Effect.fn("reportOfUnfinishedRun")(function*(id: string, sandbox: Option.Option<Sandbox>) {
  const state = Option.isNone(sandbox) ? "no sandbox" : yield* Effect.match(asked(() => sandbox.value.poll()), {
    onFailure: (error) => `unknown: ${error}`,
    onSuccess: (code) => code === null ? "running" : `ended with code ${code}`
  })
  const printed = Option.isNone(sandbox) ? "" : yield* lastOutputOf(sandbox.value)
  const local = [join(home, "runs", id, "run.json"), join(home, "runs", id, "collected/raw/worker.log")]
    .filter((path) => existsSync(path))
    .map((path) => `${path}:\n${readFileSync(path, "utf8").slice(-4000)}`)
  yield* Console.error(`--- run ${id}, sandbox ${Option.isNone(sandbox) ? "none" : sandbox.value.sandboxId}: ${state}\n${printed}\n${local.join("\n")}`)
})

const stopped = Effect.fn("stopped")(function*(sandbox: Sandbox) {
  if ((yield* asked(() => sandbox.poll())) === null) yield* asked(() => sandbox.terminate())
})

const sandboxAndVolumeRemoved = Effect.fn("sandboxAndVolumeRemoved")(function*(id: string) {
  const sandbox = yield* Effect.option(asked(() => client().sandboxes.fromName(APP, id, { includeTerminated: true })))
  if (progress.passed < TESTS_OF_THIS_FILE) yield* reportOfUnfinishedRun(id, sandbox)
  if (Option.isSome(sandbox)) yield* Effect.catch(stopped(sandbox.value), (error) => Console.error(`Could not stop the sandbox of run ${id}: ${error}`))
  yield* Effect.catch(asked(() => client().volumes.delete(id, { allowMissing: true })), (error) => Console.error(`Could not delete Modal Volume ${id}: ${error}`))
})

const runsOfTheFirstWorkspaceRemoved = Effect.gen(function*() {
  yield* Effect.forEach(new Set([...launched, ...runsInTheRegistry()]), sandboxAndVolumeRemoved, { concurrency: 1 })
  rmSync(root, { recursive: true, force: true })
})

afterAll(async () => {
  if (enabled) await Effect.runPromise(runsOfTheFirstWorkspaceRemoved)
}, 10 * MINUTE)

const appears = Effect.fn("appears")(function*(sandbox: Sandbox, path: string) {
  for (let attempt = 0; attempt < 90; attempt++) {
    if (yield* Effect.promise(() => sandbox.filesystem.stat(path).then(() => true, () => false))) return true
    yield* Effect.sleep("2 seconds")
  }
  return false
})

const live = it.liveLayer(Layer.mergeAll(ProcessConsole, Layer.succeed(Logger.LogToStderr, true), Layer.succeed(HostEnvironment, HOST_ENVIRONMENT)))

const onModal = enabled ? live : live.skip

onModal("a run on a real public target ends with a local report and no publication", () =>
  Effect.gen(function*() {
    const { ultrafuzz } = yield* engines
    const run = yield* ultrafuzz.launch({ repository: "target", label: "smoke" })
    launched.push(run.id)
    expect(run.source.commit).toBe(TARGET.revision)
    expect(run).toMatchObject({ state: "running", executor: { name: "modal", app: APP, volume_name: run.id }, publication: { state: "disabled" } })
    expect(run.executor.runtime_id).toMatch(/^sb-/)
    expect(run.harness).toMatchObject({ name: "opencode", provider: "openrouter", auth: "api-key" })
    const named = yield* Effect.promise(() => client().sandboxes.fromName(APP, run.id, { includeTerminated: true }))
    expect<string | null>(named.sandboxId).toBe(run.executor.runtime_id)
    expect(yield* nameOfVolume(run.id, { version: 2 })).toBe(run.id)

    const done = yield* ultrafuzz.wait(run.id)
    progress.first = done
    expect(done).toMatchObject({
      state: "finished",
      status: "succeeded",
      end: "completed",
      exit_code: 0,
      session_id: "ses_modaltest",
      publication: { state: "disabled", pr_url: null }
    })
    expect(done.harness.version).toBe("0.0.0-test")
    expect(done.collection).toMatchObject({ state: "collected", path: join(home, "runs", run.id, "artifacts") })
    const report = readFileSync(done.collection.report ?? "", "utf8")
    expect(report).toContain("# Test report")
    expect(report).toContain("foundry.toml")
    expect(Number(report.match(/Solidity files: (\d+)/)?.[1])).toBeGreaterThan(0)
    expect(report).toContain("User: 10001")
    expect(report).toContain("Link: made")
    expect(done.omitted.map((item) => item.path)).toContain("raw/outside-link")
    expect(readdirSync(join(home, "runs", run.id, "collected/raw"))).not.toContain("outside-link")
    expect(readdirSync(join(home, "runs", run.id, "collected/raw"))).toContain("report.md")
    expect(report).toContain("Exec in workspace: ok")
    expect(report).toContain("Exec in home: ok")
    expect(report).toContain("Lock: ok")
    expect(report).toContain("Database: wal")
    expect(done.usage).toEqual({
      input_tokens: 10,
      uncached_input_tokens: 7,
      cached_input_tokens: 2,
      cache_write_input_tokens: 1,
      output_tokens: 5,
      reasoning_output_tokens: 2,
      cost_usd: 0.25,
      cost_provenance: expect.stringContaining("OpenCode native")
    })
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/sessions/ses_modaltest.json"), "utf8")).toContain('"type":"step-finish"')
    expect(done.omitted.map((item) => item.path).filter((path) => path.startsWith("raw/sessions"))).toEqual([])
    expectNoKey(join(home, "runs", run.id))
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/notes/key.txt"), "utf8")).toBe("[REDACTED]\n")
    expect(done.error).toBeUndefined()
    expect(done.redactions).toBeGreaterThanOrEqual(1)
    expect(yield* exitCodeOf(done)).toBe(0)
    expect(yield* nameOfVolume(run.id)).toBe(run.id)
    progress.passed++
  }), 30 * MINUTE)

onModal("recover rebuilds a lost registry entry from the Volume, and the listing form of recover finds the run from a second workspace", () =>
  Effect.gen(function*() {
    expect(progress.first).toBeDefined()
    const { listing, ultrafuzz } = yield* engines
    const id = progress.first?.id ?? ""
    rmSync(join(home, "runs", id), { recursive: true })
    expect((yield* ultrafuzz.list).map((run) => run.id)).not.toContain(id)
    const [recovered] = (yield* ultrafuzz.recover({ id })).runs
    expect(recovered).toMatchObject({ id, state: "finished", status: "succeeded", end: "completed", collection: { state: "pending", path: null, report: null } })
    const collected = yield* ultrafuzz.status(id)
    expect(collected.collection.state).toBe("collected")
    expect(readFileSync(collected.collection.report ?? "", "utf8")).toContain("foundry.toml")
    expect(collected.omitted.map((item) => item.path)).toContain("raw/outside-link")

    expect((yield* listing.recover()).runs.map((run) => run.id)).toContain(id)
    expect((yield* listing.list).map((run) => run.id)).toContain(id)
    expect(runsInTheRegistry().sort()).toEqual([...launched].sort())
    expect(yield* nameOfVolume(id)).toBe(id)
    progress.passed++
  }), 20 * MINUTE)

onModal("a run that is cancelled in flight ends as cancelled and still collects its evidence", () =>
  Effect.gen(function*() {
    const { ultrafuzz } = yield* engines
    const run = yield* ultrafuzz.launch({ repository: "small", label: "cancel", model: "fake/slow" })
    launched.push(run.id)
    expect(yield* appears(yield* sandboxOf(run), "/run-data/outputs/raw/notes.md")).toBe(true)
    expect((yield* ultrafuzz.status(run.id)).state).toBe("running")

    const requested = yield* Clock.currentTimeMillis
    expect((yield* ultrafuzz.cancel(run.id)).end).toBe("cancelled")
    const done = yield* ultrafuzz.wait(run.id)
    expect((yield* Clock.currentTimeMillis) - requested).toBeLessThan(4 * MINUTE)
    expect(done).toMatchObject({ state: "finished", status: "failed", end: "cancelled", continuation: null, collection: { state: "collected", report: null } })
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/notes.md"), "utf8")).toBe("started\n")
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/transcript.jsonl"), "utf8")).toContain("ses_modaltest")
    expectNoKey(join(home, "runs", run.id))
    expect(yield* exitCodeOf(done)).toBe(0)
    expect(yield* nameOfVolume(run.id)).toBe(run.id)
    progress.cancelled = done
    progress.passed++
  }), 20 * MINUTE)

const withRecordedVolume = (run: RunRecord, volumeId: string): RunRecord =>
  run.executor.name === "modal" ? { ...run, executor: { ...run.executor, volume_id: volumeId } } : run

onModal("the removal of a store deletes the Volume of the run by the ID that the launch recorded, and leaves the Volume alone for a record that names another ID", () =>
  Effect.gen(function*() {
    expect(progress.first).toBeDefined()
    const { executor, ultrafuzz } = yield* engines
    const run = yield* ultrafuzz.status(progress.first?.id ?? "")
    const store = Option.getOrThrow(yield* executor.inspectStore(run))
    const volume: RunResource = { kind: "modal-volume", name: run.id, id: store.id }
    expect(store).toEqual({ kind: "modal-volume", name: run.id, id: store.id, createdAt: null })
    expect(store.id).toMatch(/^vo-/)
    expect(run.executor).toMatchObject({ name: "modal", volume_id: store.id })

    const ofAnotherVolume = withRecordedVolume(run, "vo-not-the-volume-of-this-run")
    expect(yield* executor.removeStore({ record: ofAnotherVolume, expected: store })).toEqual([
      { ...volume, outcome: "retained", error: `Modal Volume ${run.id} has ID ${store.id}, not vo-not-the-volume-of-this-run. It is left alone.` }
    ])
    expect(yield* nameOfVolume(run.id)).toBe(run.id)

    expect(yield* executor.removeStore({ record: run, expected: store })).toEqual([{ ...volume, outcome: "deleted" }])
    expect(yield* executor.inspectStore(run)).toEqual(Option.none())
    expect(yield* executor.removeStore({ record: run, expected: store })).toEqual([{ ...volume, outcome: "absent" }])
    expect(readFileSync(run.collection.report ?? "", "utf8")).toContain("# Test report")
    progress.passed++
  }), 10 * MINUTE)

onModal("cleanup deletes the Volume of a run that ended longer ago than the retention period, by the ID in its record, keeps the local package, and has nothing left to remove in a second pass", () =>
  Effect.gen(function*() {
    expect(progress.cancelled).toBeDefined()
    const { executor, ultrafuzz } = yield* engines
    const run = yield* ultrafuzz.status(progress.cancelled?.id ?? "")
    expect(launched).toContain(run.id)
    expect(run).toMatchObject({ state: "finished", end: "cancelled", collection: { state: "collected" } })
    const volumeId = run.executor.name === "modal" ? run.executor.volume_id ?? "" : ""
    expect(volumeId).toMatch(/^vo-/)
    const volume = { kind: "modal-volume", name: run.id, id: volumeId } as const

    yield* (yield* workspaceAt(cleanupHome)).init
    writeFileSync(join(cleanupHome, "ultrafuzz.toml"), `${readFileSync(join(home, "ultrafuzz.toml"), "utf8")}[retention]\ndays = ${A_PART_OF_A_DAY}\n`)
    const registry = yield* registryAt(cleanupHome)
    yield* registry.write(run)
    expect(readdirSync(join(cleanupHome, "runs"))).toEqual([run.id])
    yield* Effect.sleep("2 seconds")
    const retention = yield* retentionAt({ home: cleanupHome, executors: ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor)) })

    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected).toMatchObject([{ id: run.id, executor: "modal", outcome: "would-delete", store: volume, report_lost: false, resources: [] }])
    expect(yield* nameOfVolume(run.id)).toBe(run.id)
    expect((yield* registry.read(run.id)).cleanup).toBeUndefined()

    const pass = yield* retention.cleanup({ dryRun: false })
    expect(pass.selected).toMatchObject([{ id: run.id, outcome: "deleted", store: volume, resources: [{ ...volume, outcome: "deleted" }] }])
    expect(yield* executor.inspectStore(run)).toEqual(Option.none())
    const recorded = yield* registry.read(run.id)
    expect(recorded.cleanup).toEqual({
      state: "deleted",
      attempted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      deleted_at: recorded.cleanup?.attempted_at ?? "",
      retention_days: A_PART_OF_A_DAY,
      resources: [{ ...volume, outcome: "deleted" }]
    })
    const { cleanup: _cleanup, ...rest } = recorded
    expect(rest).toEqual(run)

    expect((yield* retention.cleanup({ dryRun: false })).selected).toEqual([])
    expect(readFileSync(join(home, "runs", run.id, "collected/raw/notes.md"), "utf8")).toBe("started\n")
    expect(existsSync(join(home, "runs", run.id, "artifacts/run.yml"))).toBe(true)
    expectNoKey(join(home, "runs", run.id))
    progress.passed++
  }), 10 * MINUTE)

const CODEX_TOKENS = { input_tokens: 30, uncached_input_tokens: 12, cached_input_tokens: 10, cache_write_input_tokens: 8, output_tokens: 4, reasoning_output_tokens: 1 } as const

const CLAUDE_TOKENS = { input_tokens: 20, uncached_input_tokens: 6, cached_input_tokens: 12, cache_write_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: null } as const

const DIRECT_ROUTES = [
  {
    harness: "codex",
    provider: "openai",
    auth: "api-key",
    variable: "CODEX_API_KEY",
    shown: "CODEX_API_KEY",
    key: OPENAI_KEY,
    session: "0199c0de-0000-7000-8000-0000000c0de1",
    usage: {
      ...CODEX_TOKENS,
      cost_usd: null,
      cost_provenance: "Codex native response tokens; no cost estimate: the price table has no price for the model ID fake-fast"
    },
    lines: ["Provider lines in config.toml: 0", 'Credential store: cli_auth_credentials_store = "file"', "Forced login method: none"]
  },
  {
    harness: "codex",
    provider: "openai",
    auth: "subscription",
    variable: "ULTRAFUZZ_CODEX_AUTH_JSON",
    shown: "",
    key: CHATGPT_LOGIN,
    session: "0199c0de-0000-7000-8000-0000000c0de1",
    usage: { ...CODEX_TOKENS, cost_usd: null, cost_provenance: "ChatGPT subscription; no charge per token; token counts from the native rollouts." },
    lines: ["Provider lines in config.toml: 0", 'Credential store: cli_auth_credentials_store = "file"', 'Forced login method: forced_login_method = "chatgpt"']
  },
  {
    harness: "claude-code",
    provider: "anthropic",
    auth: "api-key",
    variable: "ANTHROPIC_API_KEY",
    shown: "ANTHROPIC_API_KEY",
    key: ANTHROPIC_KEY,
    session: "c1a0de00-0000-4000-8000-0000000c0de2",
    usage: { ...CLAUDE_TOKENS, cost_usd: 0.5, cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate" },
    lines: ["Base address: none"]
  },
  {
    harness: "claude-code",
    provider: "anthropic",
    auth: "subscription",
    variable: "CLAUDE_CODE_OAUTH_TOKEN",
    shown: "CLAUDE_CODE_OAUTH_TOKEN",
    key: CLAUDE_TOKEN,
    session: "c1a0de00-0000-4000-8000-0000000c0de2",
    usage: {
      ...CLAUDE_TOKENS,
      cost_usd: 0.5,
      cost_provenance:
        "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code latest cumulative result.total_cost_usd per session; estimate"
    },
    lines: ["Base address: none"]
  }
] as const

for (const route of DIRECT_ROUTES) {
  onModal(`a ${route.harness} run with the auth mode ${route.auth} gets its credential as ${route.variable} and no other credential, and its record names the route${route.shown === "" ? ": the harness finds it as a login file and has no credential variable" : ""}`, () =>
    Effect.gen(function*() {
      const { ultrafuzz } = yield* engines
      const run = yield* ultrafuzz.launch({ repository: "small", label: `route-${route.harness}-${route.auth}`, harness: route.harness, auth: route.auth, model: "fake-fast", effort: "high" })
      launched.push(run.id)
      expect(run.harness).toEqual({ name: route.harness, model: "fake-fast", effort: "high", provider: route.provider, auth: route.auth })

      const done = yield* ultrafuzz.wait(run.id)
      expect(done).toMatchObject({
        state: "finished",
        status: "succeeded",
        end: "completed",
        exit_code: 0,
        session_id: route.session,
        harness: { name: route.harness, provider: route.provider, auth: route.auth, version: "0.0.0-test" },
        collection: { state: "collected" }
      })
      expect(done.usage).toEqual(route.usage)
      const report = readFileSync(done.collection.report ?? "", "utf8")
      expect(report).toContain(`Harness: ${route.harness}\n`)
      expect(report).toContain(`Credential variables: ${route.shown}\n`)
      expect(report).toContain(`Length of the key: ${route.key.length}\n`)
      for (const line of route.lines) expect(report).toContain(`${line}\n`)
      expect(readFileSync(join(home, "runs", run.id, "artifacts/run.yml"), "utf8")).toContain(`provider: ${route.provider}\n`)
      expectNoKey(join(home, "runs", run.id))
      expect(yield* exitCodeOf(done)).toBe(0)
      expect(yield* nameOfVolume(run.id)).toBe(run.id)
      progress.passed++
    }), 20 * MINUTE)
}
