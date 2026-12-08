import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { afterAll, expect } from "bun:test"
import { randomBytes } from "node:crypto"
import { join, resolve } from "node:path"
import { Clock, Console, Effect, FileSystem, Layer, ManagedRuntime, Option } from "effect"
import { type DockerAnswer, type DockerArguments, DockerCli } from "../src/docker-cli"
import { Engine, HostEnvironment } from "../src/engine"
import { ExecutorRegistry } from "../src/executor"
import { WorkspaceHome } from "../src/home"
import { environmentOfThisProcessWith, Subprocess } from "../src/subprocess"
import { isRunId, type RunRecord } from "../src/types"
import { executorOver, listing } from "./support/docker"
import * as it from "./support/effect"
import { engineWith, retentionAt } from "./support/engine"
import { registryAt, workspaceAt } from "./support/workspace"

const integration = process.env["ULTRAFUZZ_DOCKER_TEST"] === "1" ? it.live : it.live.skip

const REPOSITORY = resolve(import.meta.dir, "..")
const TARGET = { url: "https://github.com/rheo-xyz/very-liquid-vaults", revision: "e50384709a696c86ab0440bbbc3dd14a5f4ff6ec" }
const KEY = "fake-openrouter-key-for-the-docker-integration-test"
const OPENAI_KEY = "fake-openai-key-for-the-docker-integration-test"
const ANTHROPIC_KEY = "fake-anthropic-key-for-the-docker-integration-test"
const CLAUDE_TOKEN = "fake-claude-token-for-the-docker-integration-test"
const CHATGPT_TOKENS = {
  id_token: `fake-chatgpt-id-token-for-the-docker-integration-test-${"i".repeat(1500)}`,
  access_token: `fake-chatgpt-access-token-for-the-docker-integration-test-${"a".repeat(1500)}`,
  refresh_token: "fake-chatgpt-refresh-token-for-the-docker-integration-test",
  account_id: "fake-chatgpt-account-for-the-docker-integration-test"
}
const CHATGPT_LOGIN = JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: CHATGPT_TOKENS, last_refresh: new Date().toISOString() })
const KEYS = [KEY, OPENAI_KEY, ANTHROPIC_KEY, CLAUDE_TOKEN, ...Object.values(CHATGPT_TOKENS)]
const ENVIRONMENT = {
  ULTRAFUZZ_DOCKER_TEST_KEY: KEY,
  ULTRAFUZZ_DOCKER_TEST_OPENAI_KEY: OPENAI_KEY,
  ULTRAFUZZ_DOCKER_TEST_ANTHROPIC_KEY: ANTHROPIC_KEY,
  ULTRAFUZZ_DOCKER_TEST_CLAUDE_TOKEN: CLAUDE_TOKEN
}
const TESTS_OF_THIS_FILE = 10
const NAME_OF_A_CREDENTIAL = /API_KEY|TOKEN|SECRET|AUTH/
const KEY_LEFT_BY_THE_HARNESS = "raw/notes/key.txt"
const MINUTE = 60_000

const launched: Array<string> = []
const broughtByRecoverFromOtherWorkspaces = new Set<string>()
const progress: { passed: number; first: RunRecord | undefined; cancelled: RunRecord | undefined } = { passed: 0, first: undefined, cancelled: undefined }
const ID_OF_NO_RUN = `20000101-000000-${randomBytes(4).toString("hex")}`

const exitOf = (answer: DockerAnswer): { readonly code: number; readonly stdout: string; readonly stderr: string } =>
  answer._tag === "Exited" ? answer : { code: 1, stdout: "", stderr: answer.stderr }

const docker = (...args: DockerArguments) => Effect.map(DockerCli.use((cli) => cli.run({ args })), exitOf)

const inspect = Effect.fn("inspect")(function*(...args: DockerArguments) {
  const result = yield* docker(...args)
  if (result.code !== 0) return yield* Effect.die(new Error(`docker ${args.join(" ")} failed (exit ${result.code}): ${result.stderr}`))
  return result.stdout.trim()
})

const git = Effect.fn("git")(function*(cwd: string, args: ReadonlyArray<string>) {
  const subprocess = yield* Subprocess
  const result = yield* subprocess.run(["git", ...args], { cwd, env: environmentOfThisProcessWith({ GIT_TERMINAL_PROMPT: "0" }) })
  if (result.ending._tag !== "Exited" || result.ending.code !== 0) {
    return yield* Effect.die(new Error(`git ${args.join(" ")} failed (${JSON.stringify(result.ending)}): ${result.stderr.slice(-2000)}`))
  }
  return result.stdout.trim()
})

const filesThatHoldTheKey = Effect.fn("filesThatHoldTheKey")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const found: Array<string> = []
  for (const path of yield* listing(directory)) {
    const file = join(directory, path)
    if ((yield* fs.lstat(file)).type !== "File") continue
    const text = Buffer.from(yield* fs.readFile(file)).toString("latin1")
    if (KEYS.some((key) => text.includes(key))) found.push(path)
  }
  return found
})

const credentialVariablesOf = Effect.fn("credentialVariablesOf")(function*(container: string) {
  const entries = (yield* inspect("container", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", container)).split("\n")
  return entries.map((entry) => entry.split("=")[0] ?? "").filter((variable) => NAME_OF_A_CREDENTIAL.test(variable))
})

const packageWithTheTestImage = Effect.fn("packageWithTheTestImage")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(root, "package")
  if (!(yield* fs.exists(join(REPOSITORY, "dist/worker.js")))) {
    return yield* Effect.die(new Error("dist/worker.js is missing. Run bun run build before the Docker integration test."))
  }
  yield* fs.makeDirectory(join(directory, "dist"), { recursive: true })
  yield* fs.copyFile(join(REPOSITORY, "tests/fixtures/docker/Dockerfile"), join(directory, "Dockerfile"))
  yield* fs.copyFile(join(REPOSITORY, "dist/worker.js"), join(directory, "dist/worker.js"))
  yield* fs.copy(join(REPOSITORY, "plugins"), join(directory, "plugins"))
  return directory
})

const pinnedTarget = Effect.fn("pinnedTarget")(function*(root: string) {
  const directory = join(root, "target")
  yield* git(root, ["clone", "--quiet", TARGET.url, directory])
  yield* git(directory, ["fetch", "--quiet", "origin", TARGET.revision])
  yield* git(directory, ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"])
  expect(yield* git(directory, ["rev-parse", "HEAD"])).toBe(TARGET.revision)
  return directory
})

const smallTarget = Effect.fn("smallTarget")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(root, "small")
  yield* fs.makeDirectory(directory)
  yield* fs.writeFileString(join(directory, "Counter.sol"), "contract Counter { uint256 public count; }\n")
  yield* git(directory, ["init", "-q"])
  yield* git(directory, ["add", "."])
  yield* git(directory, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"])
  return directory
})

const runsInRegistry = Effect.fn("runsInRegistry")(function*(home: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.exists(join(home, "runs"))) ? (yield* fs.readDirectory(join(home, "runs"))).filter((name) => isRunId(name)) : []
})

const tailOfFileIfPresent = Effect.fn("tailOfFileIfPresent")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.exists(path)) ? [`${path}:\n${(yield* fs.readFileString(path)).slice(-4000)}`] : []
})

const describeRunThatDidNotPass = Effect.fn("describeRunThatDidNotPass")(function*(home: string, id: string) {
  const name = `ultrafuzz-${id}`
  const state = yield* docker("container", "inspect", "--format", "{{.State.Status}} exit={{.State.ExitCode}} error={{.State.Error}}", name)
  const logs = yield* docker("logs", "--tail", "80", name)
  const local = [
    ...(yield* tailOfFileIfPresent(join(home, "runs", id, "run.json"))),
    ...(yield* tailOfFileIfPresent(join(home, "runs", id, "collected/raw/worker.log")))
  ]
  yield* Console.error(`--- ${name}: ${state.stdout.trim() || state.stderr.trim()}\n${logs.stdout}${logs.stderr}\n${local.join("\n")}`)
})

const removeRunFromDocker = Effect.fn("removeRunFromDocker")(function*(id: string) {
  const name = `ultrafuzz-${id}`
  const readers = (yield* docker("ps", "--all", "--quiet", "--filter", `label=ultrafuzz.reader=${id}`)).stdout.split(/\s+/).filter(Boolean)
  for (const container of [name, ...readers]) yield* docker("rm", "--force", container)
  yield* docker("volume", "rm", name)
})

const removeOwnRunsFromDocker = Effect.fn("removeOwnRunsFromDocker")(function*(home: string) {
  const own = [...launched, ...(yield* runsInRegistry(home))].filter((id) => !broughtByRecoverFromOtherWorkspaces.has(id))
  for (const id of new Set(own)) {
    if (progress.passed < TESTS_OF_THIS_FILE) yield* Effect.ignore(describeRunThatDidNotPass(home, id))
    yield* Effect.ignore(removeRunFromDocker(id))
  }
}, (removal) => Effect.ignore(removal))

const cliOfThisHost = Layer.provide(DockerCli.layer, Subprocess.layer)

const engineOnTheDockerOfThisHost = Layer.unwrap(Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-integration-" })
  const home = join(root, "home")
  yield* Effect.addFinalizer(() => Effect.provide(removeOwnRunsFromDocker(home), Layer.mergeAll(cliOfThisHost, BunFileSystem.layer)))
  const executor = yield* executorOver(cliOfThisHost, yield* packageWithTheTestImage(root))
  const pinned = yield* pinnedTarget(root)
  const small = yield* smallTarget(root)
  yield* (yield* workspaceAt(home)).init
  const loginFile = join(root, "made-up-codex-login.json")
  yield* fs.writeFileString(loginFile, CHATGPT_LOGIN, { mode: 0o600 })
  yield* fs.writeFileString(
    join(home, "ultrafuzz.toml"),
    [
      "[defaults]",
      'executor = "docker"',
      'harness = "opencode"',
      'model = "fake/fast"',
      'audit_profile = "v2/property-specification-collaborative"',
      "[docker]",
      "cpu = 1",
      "memory_mib = 1024",
      "timeout_seconds = 3600",
      "[openrouter]",
      'key_env = "ULTRAFUZZ_DOCKER_TEST_KEY"',
      "[openai]",
      'key_env = "ULTRAFUZZ_DOCKER_TEST_OPENAI_KEY"',
      `auth_file = ${JSON.stringify(loginFile)}`,
      "[anthropic]",
      'key_env = "ULTRAFUZZ_DOCKER_TEST_ANTHROPIC_KEY"',
      'token_env = "ULTRAFUZZ_DOCKER_TEST_CLAUDE_TOKEN"',
      "[repositories.target]",
      `url = ${JSON.stringify(pinned)}`,
      "[repositories.small]",
      `url = ${JSON.stringify(small)}`,
      ""
    ].join("\n")
  )
  const executors = Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed(executor) }))
  return Layer.merge(engineWith({ home, executors }), cliOfThisHost)
})).pipe(Layer.provide(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer)))

const shared = ManagedRuntime.make(engineOnTheDockerOfThisHost)

afterAll(() => shared.dispose(), 5 * MINUTE)

type Shared = Layer.Success<typeof engineOnTheDockerOfThisHost>

const onTheEngine = <A, E>(body: Effect.Effect<A, E, Shared>) => Effect.flatMap(shared.contextEffect, (context) => Effect.provide(body, context))

integration("a run on a real public target ends with a local report and no publication", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const home = yield* WorkspaceHome
    const run = yield* engine.launch({ repository: "target", label: "smoke" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    launched.push(run.id)
    const name = `ultrafuzz-${run.id}`
    expect(run.source.commit).toBe(TARGET.revision)
    expect(run).toMatchObject({ state: "running", executor: { name: "docker", container_name: name, volume_name: name }, publication: { state: "disabled" } })
    expect(run.executor.runtime_id).toMatch(/^[a-f0-9]{64}$/)

    expect(yield* inspect("container", "inspect", "--format", "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.Privileged}}", name)).toBe("1000000000 1073741824 false")
    expect(yield* inspect("container", "inspect", "--format", "{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}} {{end}}", name)).toBe(`volume:${name}:/run-data`)
    expect(yield* inspect("container", "inspect", "--format", '{{index .Config.Labels "ultrafuzz.run"}} {{index .Config.Labels "ultrafuzz.schema"}}', name)).toBe(`${run.id} ultrafuzz.run.v2`)
    expect(yield* inspect("volume", "inspect", "--format", '{{index .Labels "ultrafuzz.run"}}', name)).toBe(run.id)
    expect(yield* inspect("container", "inspect", "--format", "{{.Path}} {{json .Args}} {{json .Config.Labels}}", name)).not.toContain(KEY)
    expect(yield* credentialVariablesOf(name)).toEqual(["OPENROUTER_API_KEY"])
    expect(run.harness).toMatchObject({ name: "opencode", provider: "openrouter", auth: "api-key" })

    const done = yield* engine.wait(run.id)
    progress.first = done
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_dockertest", publication: { state: "disabled", pr_url: null } })
    expect(done.harness.version).toBe("0.0.0-test")
    expect(done.collection).toMatchObject({ state: "collected", path: join(home, "runs", run.id, "artifacts") })
    const report = yield* fs.readFileString(done.collection.report ?? "")
    expect(report).toContain("# Test report")
    expect(report).toContain("foundry.toml")
    expect(Number(/Solidity files: (\d+)/.exec(report)?.[1])).toBeGreaterThan(0)
    expect(done.omitted.map((item) => item.path)).toContain("raw/outside-link")
    const collected = yield* fs.readDirectory(join(home, "runs", run.id, "collected/raw"))
    expect(collected).not.toContain("outside-link")
    expect(collected).toContain("report.md")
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
    expect(yield* fs.readFileString(join(home, "runs", run.id, "collected/raw/sessions/ses_dockertest.json"))).toContain('"type":"step-finish"')
    expect(done.omitted.map((item) => item.path).filter((path) => path.startsWith("raw/sessions"))).toEqual([])
    expect(yield* filesThatHoldTheKey(join(home, "runs", run.id))).toEqual([])
    expect(yield* fs.readFileString(join(home, "runs", run.id, "collected", KEY_LEFT_BY_THE_HARNESS))).toBe("[REDACTED]\n")
    expect(done.error).toBeUndefined()
    expect(done.redactions).toBeGreaterThanOrEqual(1)
    expect(yield* inspect("container", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", name)).toBe("exited 0")
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", name)).toBe(name)
    const image = yield* inspect("container", "inspect", "--format", "{{.Image}}", name)
    const inTheStore = `/run-data/outputs/${KEY_LEFT_BY_THE_HARNESS}`
    const ownerAndMode = yield* inspect("run", "--rm", "--volumes-from", name, "--user", "0:0", "--entrypoint", "stat", image, "--format", "%u:%g %a %n", inTheStore)
    expect(ownerAndMode).toBe(`10001:10001 640 ${inTheStore}`)
    progress.passed++
  })), 20 * MINUTE)

integration("recover rebuilds a lost registry entry from the volume, also after the container was removed", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const home = yield* WorkspaceHome
    expect(progress.first).toBeDefined()
    const id = progress.first?.id ?? ""
    const name = `ultrafuzz-${id}`
    yield* fs.remove(join(home, "runs", id), { recursive: true })
    expect((yield* engine.list).map((run) => run.id)).not.toContain(id)
    const before = new Set(yield* runsInRegistry(home))
    const noteRunsOfOtherWorkspaces = Effect.map(Effect.orDie(runsInRegistry(home)), (now) => {
      for (const run of now) if (!before.has(run) && run !== id) broughtByRecoverFromOtherWorkspaces.add(run)
    })
    const recovered = (yield* Effect.ensuring(engine.recover(), noteRunsOfOtherWorkspaces)).runs.find((run) => run.id === id)
    expect(recovered).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "pending", path: null, report: null } })
    const collected = yield* engine.status(id)
    expect(collected.collection.state).toBe("collected")
    expect(yield* fs.readFileString(collected.collection.report ?? "")).toContain("# Test report")

    yield* inspect("rm", name)
    yield* fs.remove(join(home, "runs", id), { recursive: true })
    expect((yield* engine.recover({ id })).runs.map((run) => run.id)).toEqual([id])
    const again = yield* engine.collect({ id, downloadAgain: false })
    expect(again).toMatchObject({ state: "finished", status: "succeeded", collection: { state: "collected" } })
    expect(yield* fs.readFileString(again.collection.report ?? "")).toContain("foundry.toml")
    expect(again.omitted.map((item) => item.path)).toContain("raw/outside-link")
    expect(yield* inspect("ps", "--all", "--quiet", "--filter", `label=ultrafuzz.reader=${id}`)).toBe("")
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", name)).toBe(name)
    progress.passed++
  })), 10 * MINUTE)

const notesOfTheSlowHarnessAppear = Effect.fn("notesOfTheSlowHarnessAppear")(function*(container: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if ((yield* docker("exec", container, "test", "-f", "/run-data/outputs/raw/notes.md")).code === 0) return true
    yield* Effect.sleep("1 second")
  }
  return false
})

integration("a run that is cancelled in flight ends as cancelled without waiting for the forced kill and still collects its evidence", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const home = yield* WorkspaceHome
    const run = yield* engine.launch({ repository: "small", label: "cancel", model: "fake/slow" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    launched.push(run.id)
    const name = `ultrafuzz-${run.id}`
    expect(yield* notesOfTheSlowHarnessAppear(name)).toBe(true)
    expect((yield* engine.status(run.id)).state).toBe("running")

    const requested = yield* Clock.currentTimeMillis
    expect((yield* engine.cancel(run.id)).end).toBe("cancelled")
    const done = yield* engine.wait(run.id)
    expect((yield* Clock.currentTimeMillis) - requested).toBeLessThan(2 * MINUTE)
    expect(done).toMatchObject({ state: "finished", status: "failed", end: "cancelled", continuation: null, collection: { state: "collected", report: null } })
    expect(yield* fs.readFileString(join(home, "runs", run.id, "collected/raw/notes.md"))).toBe("started\n")
    expect(yield* fs.readFileString(join(home, "runs", run.id, "collected/raw/transcript.jsonl"))).toContain("ses_dockertest")
    expect(yield* filesThatHoldTheKey(join(home, "runs", run.id))).toEqual([])
    expect(yield* inspect("container", "inspect", "--format", "{{.State.Status}}", name)).toBe("exited")
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", name)).toBe(name)
    progress.cancelled = done
    progress.passed++
  })), 10 * MINUTE)

const recordUnderTheName = (run: RunRecord, id: string): RunRecord =>
  run.executor.name === "docker"
    ? { ...run, id, executor: { ...run.executor, container_name: `ultrafuzz-${id}`, volume_name: `ultrafuzz-${id}`, runtime_id: null } }
    : run

integration("the removal of a store deletes the container and the volume of the run that they belong to, and leaves alone a volume that has the name of a run and not its label", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const executor = yield* ExecutorRegistry.use((registry) => registry.get("docker"))
    expect(progress.cancelled).toBeDefined()
    const run = yield* (yield* Engine).status(progress.cancelled?.id ?? "")
    const name = `ultrafuzz-${run.id}`

    const strangerName = `ultrafuzz-${ID_OF_NO_RUN}`
    const stranger = recordUnderTheName(run, ID_OF_NO_RUN)
    launched.push(ID_OF_NO_RUN)
    yield* inspect("volume", "create", strangerName)
    const unlabelled = Option.getOrThrow(yield* executor.inspectStore(stranger))
    expect(unlabelled).toMatchObject({ kind: "docker-volume", name: strangerName })
    expect(yield* executor.removeStore({ record: stranger, expected: unlabelled })).toEqual([
      { kind: "docker-container", name: strangerName, id: null, outcome: "absent" },
      { kind: "docker-volume", name: strangerName, id: unlabelled.id, outcome: "retained", error: `Docker volume ${strangerName} does not carry the label of run ${ID_OF_NO_RUN}. It is left alone.` }
    ])
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", strangerName)).toBe(strangerName)

    const store = Option.getOrThrow(yield* executor.inspectStore(run))
    expect(store).toEqual({ kind: "docker-volume", name, id: `${name}@${store.createdAt}`, createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) })
    expect(yield* executor.removeStore({ record: run, expected: { ...store, id: `${name}@2000-01-01T00:00:00Z` } })).toEqual([
      { kind: "docker-container", name, id: run.executor.runtime_id, outcome: "deleted" },
      { kind: "docker-volume", name, id: `${name}@2000-01-01T00:00:00Z`, outcome: "retained", error: `Docker volume ${name} has the identity ${store.id}, not ${name}@2000-01-01T00:00:00Z. It is left alone.` }
    ])
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", name)).toBe(name)
    expect(yield* executor.removeStore({ record: run, expected: store })).toEqual([
      { kind: "docker-container", name, id: run.executor.runtime_id, outcome: "absent" },
      { kind: "docker-volume", name, id: store.id, outcome: "deleted" }
    ])
    expect((yield* docker("container", "inspect", name)).code).not.toBe(0)
    expect((yield* docker("volume", "inspect", name)).code).not.toBe(0)
    expect(yield* executor.inspectStore(run)).toEqual(Option.none())
    expect((yield* executor.removeStore({ record: run, expected: store })).map((resource) => resource.outcome)).toEqual(["absent", "absent"])
    expect(yield* fs.readFileString(join(yield* WorkspaceHome, "runs", run.id, "collected/raw/notes.md"))).toBe("started\n")
    progress.passed++
  })), 10 * MINUTE)

const A_PART_OF_A_DAY = 0.00001

integration("cleanup removes the container and the volume of a run that ended longer ago than the retention period, keeps the local report, and leaves alone a volume that has the name of a run and not its label", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const home = yield* WorkspaceHome
    const executor = yield* ExecutorRegistry.use((registry) => registry.get("docker"))
    const run = yield* engine.launch({ repository: "small", label: "cleanup" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    launched.push(run.id)
    const done = yield* engine.wait(run.id)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "collected" } })
    const name = `ultrafuzz-${run.id}`
    const report = yield* fs.readFileString(done.collection.report ?? "")
    expect(report).toContain("# Test report")
    const strangerName = `ultrafuzz-${ID_OF_NO_RUN}`
    launched.push(ID_OF_NO_RUN)
    yield* inspect("volume", "create", strangerName)

    const cleanupHome = join(home, "..", "cleanup-home")
    yield* (yield* workspaceAt(cleanupHome)).init
    yield* fs.writeFileString(join(cleanupHome, "ultrafuzz.toml"), `${yield* fs.readFileString(join(home, "ultrafuzz.toml"))}[retention]\ndays = ${A_PART_OF_A_DAY}\n`)
    const registry = yield* registryAt(cleanupHome)
    yield* registry.write(done)
    yield* registry.write(recordUnderTheName(done, ID_OF_NO_RUN))
    expect((yield* runsInRegistry(cleanupHome)).sort()).toEqual([ID_OF_NO_RUN, run.id])
    yield* Effect.sleep("2 seconds")
    const retention = yield* retentionAt({ home: cleanupHome, executors: Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed(executor) })) })

    const dry = yield* retention.cleanup({ dryRun: true })
    expect(dry.selected.map((selected) => [selected.id, selected.outcome, selected.store?.name])).toEqual([
      [ID_OF_NO_RUN, "would-delete", strangerName],
      [run.id, "would-delete", name]
    ])
    expect(yield* inspect("container", "inspect", "--format", "{{.State.Status}}", name)).toBe("exited")
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", name)).toBe(name)
    expect((yield* registry.read(run.id)).cleanup).toBeUndefined()

    const pass = yield* retention.cleanup({ dryRun: false })
    const volumeId = dry.selected[1]?.store?.id ?? ""
    expect(volumeId).toStartWith(`${name}@`)
    expect(pass.selected.map((selected) => [selected.id, selected.outcome, selected.error])).toEqual([
      [ID_OF_NO_RUN, "failed", `Docker volume ${strangerName} does not carry the label of run ${ID_OF_NO_RUN}. It is left alone.`],
      [run.id, "deleted", undefined]
    ])
    expect((yield* docker("container", "inspect", name)).code).not.toBe(0)
    expect((yield* docker("volume", "inspect", name)).code).not.toBe(0)
    expect(yield* inspect("volume", "inspect", "--format", "{{.Name}}", strangerName)).toBe(strangerName)
    const recorded = yield* registry.read(run.id)
    expect(recorded.cleanup).toEqual({
      state: "deleted",
      attempted_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      deleted_at: recorded.cleanup?.attempted_at ?? "",
      retention_days: A_PART_OF_A_DAY,
      resources: [
        { kind: "docker-container", name, id: done.executor.runtime_id, outcome: "deleted" },
        { kind: "docker-volume", name, id: volumeId, outcome: "deleted" }
      ]
    })
    const { cleanup: _cleanup, ...rest } = recorded
    expect(rest).toEqual(done)
    expect((yield* registry.read(ID_OF_NO_RUN)).cleanup).toMatchObject({ state: "failed", deleted_at: null })
    expect(yield* fs.readFileString(done.collection.report ?? "")).toBe(report)
    expect(yield* fs.exists(join(home, "runs", run.id, "artifacts/run.yml"))).toBe(true)

    const again = yield* retention.cleanup({ dryRun: false })
    expect(again.selected.map((selected) => [selected.id, selected.outcome])).toEqual([[ID_OF_NO_RUN, "failed"]])
    progress.passed++
  })), 20 * MINUTE)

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
  integration(`a ${route.harness} run with the auth mode ${route.auth} gets its credential as ${route.variable} and no other credential, and its record names the route${route.shown === "" ? ": the harness finds it as a login file and has no credential variable" : ""}`, () =>
    onTheEngine(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const engine = yield* Engine
      const home = yield* WorkspaceHome
      const launch = engine.launch({ repository: "small", label: `route-${route.harness}-${route.auth}`, harness: route.harness, auth: route.auth, model: "fake-fast", effort: "high" })
      const run = yield* Effect.provideService(launch, HostEnvironment, ENVIRONMENT)
      launched.push(run.id)
      const name = `ultrafuzz-${run.id}`
      expect(run.harness).toEqual({ name: route.harness, model: "fake-fast", effort: "high", provider: route.provider, auth: route.auth })
      expect(yield* credentialVariablesOf(name)).toEqual([route.variable])
      const shown = yield* inspect("container", "inspect", "--format", "{{.Path}} {{json .Args}} {{json .Config.Labels}}", name)
      expect(KEYS.filter((key) => shown.includes(key))).toEqual([])

      const done = yield* engine.wait(run.id)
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
      const report = yield* fs.readFileString(done.collection.report ?? "")
      expect(report).toContain(`Harness: ${route.harness}\n`)
      expect(report).toContain(`Credential variables: ${route.shown}\n`)
      expect(report).toContain(`Length of the key: ${route.key.length}\n`)
      for (const line of route.lines) expect(report).toContain(`${line}\n`)
      expect(yield* fs.readFileString(join(home, "runs", run.id, "artifacts/run.yml"))).toContain(`provider: ${route.provider}\n`)
      expect(yield* filesThatHoldTheKey(join(home, "runs", run.id))).toEqual([])
      expect(yield* inspect("container", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", name)).toBe("exited 0")
      progress.passed++
    })), 10 * MINUTE)
}

integration("root does not write an export through a link that the harness left: the export child runs as the harness user, and a planted sync is neither written nor run", () =>
  onTheEngine(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const home = yield* WorkspaceHome
    const run = yield* engine.launch({ repository: "small", label: "links", model: "fake/links" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    launched.push(run.id)
    const name = `ultrafuzz-${run.id}`
    const done = yield* engine.wait(run.id)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "collected" } })
    expect(done.omitted).toContainEqual({ path: "raw/agents", reason: "symbolic link excluded; the original stays in the Docker volume" })
    const collected = join(home, "runs", run.id, "collected/raw")
    expect(yield* fs.readFileString(join(collected, "worker.log"))).toContain("Refused to write through a link: /run-data/outputs/raw/agents")
    expect((yield* fs.readDirectory(collected)).filter((entry) => entry.startsWith("planted-sync-ran-as-"))).toEqual([])
    expect(yield* fs.readFileString(join(collected, "workspace/new.sol"))).toBe("changed\n")
    expect((yield* docker("cp", `${name}:/usr/local/bin/sync`, "-")).code).not.toBe(0)
    const image = yield* inspect("container", "inspect", "--format", "{{.Image}}", name)
    const owners = yield* inspect(
      "run", "--rm", "--volumes-from", name, "--user", "0:0", "--entrypoint", "stat", image, "--format", "%u %n",
      "/run-data/outputs/raw/workspace/new.sol", "/run-data/outputs/raw/sessions", "/run-data/outputs/usage.yml", "/run-data/outputs/run.yml", "/run-data/complete.json"
    )
    expect(owners.split("\n")).toEqual([
      "10001 /run-data/outputs/raw/workspace/new.sol",
      "10001 /run-data/outputs/raw/sessions",
      "10001 /run-data/outputs/usage.yml",
      "10001 /run-data/outputs/run.yml",
      "0 /run-data/complete.json"
    ])
    progress.passed++
  })), 10 * MINUTE)
