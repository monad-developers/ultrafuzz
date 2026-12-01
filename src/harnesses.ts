import { Database } from "bun:sqlite"
import { dirname, join, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath, pathToFileURL } from "node:url"
import { absurd, Clock, Context, DateTime, Effect, FileSystem, Option, Predicate, Result, Schema, Stream } from "effect"
import { parse as parseToml, stringify as stringifyToml } from "smol-toml"
import { failInSystemWords, FileSystemFailure, textWithByteOrderMarkKept } from "./files"
import {
  adapterOf,
  codexPricingModelMatches,
  type HarnessAdapter,
  type JsonObject,
  mergeConfig,
  modelWithoutProviderPrefix,
  priceOrNull,
  profileEnvironment,
  usageOfCodexResponses,
  usageOfOpenCodeSteps
} from "./harness-adapters"
import { redactText } from "./redaction"
import { type Command, type Ending, exitCode, type PipeError, Subprocess } from "./subprocess"
import type { Harness, Usage, WorkerJob } from "./types"

export const WorkerEnvironment = Context.Reference<Readonly<Record<string, string | undefined>>>("ultrafuzz/WorkerEnvironment", {
  defaultValue: () => process.env
})

export interface HarnessContext {
  readonly name: Harness
  readonly executable: string
  readonly env: Record<string, string>
  readonly home: string
  readonly nativeHome: string
  readonly dataHome: string
  readonly configPath: string
  readonly workspace: string
  readonly raw: string
  readonly model: string
  readonly effort: string | undefined
  readonly key: string
}

const sentenceOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

export class ProfileConfigUnreadable extends Schema.TaggedError<ProfileConfigUnreadable>()("ProfileConfigUnreadable", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class ProfileConfigNotAnObject extends Schema.TaggedError<ProfileConfigNotAnObject>()("ProfileConfigNotAnObject", { path: Schema.String }) {
  override get message() {
    return `Profile config must be an object: ${this.path}`
  }
}

export class TaskGuardMissing extends Schema.TaggedError<TaskGuardMissing>()("TaskGuardMissing", {}) {
  override get message() {
    return "Bundled OpenCode task guard is missing"
  }
}

export class SessionStoreUnreadable extends Schema.TaggedError<SessionStoreUnreadable>()("SessionStoreUnreadable", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export class Unforeseen extends Schema.TaggedError<Unforeseen>()("Unforeseen", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

export const defectAsFailure = Effect.fn("Harnesses.defectAsFailure")(<A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(self, (cause) => Effect.fail(new Unforeseen({ cause })))
)

const carriesWhatWasThrown = (failure: unknown): failure is FileSystemFailure | SessionStoreUnreadable | ProfileConfigUnreadable | Unforeseen =>
  failure instanceof FileSystemFailure || failure instanceof SessionStoreUnreadable || failure instanceof ProfileConfigUnreadable || failure instanceof Unforeseen

export const asThrownByTheSystem = (failure: unknown): unknown => carriesWhatWasThrown(failure) ? failure.cause : failure

export const pathExists = Effect.fn("Harnesses.pathExists")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.orElseSucceed(fs.exists(path), () => false)
})

export const HARNESS_UID = 10001

export const harnessUser = (uid = process.getuid?.()): { uid?: number; gid?: number } => uid === 0 ? { uid: HARNESS_UID, gid: HARNESS_UID } : {}

export const readTextAsNodeDoes = Effect.fn("Harnesses.readTextAsNodeDoes")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return textWithByteOrderMarkKept(yield* fs.readFile(path))
}, failInSystemWords)

export const copyReplacingWhatIsThere = Effect.fn("Harnesses.copyReplacingWhatIsThere")(function*(from: string, to: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.copy(from, to, { overwrite: true })
}, failInSystemWords)

export const copyDirectory: (source: string, destination: string) => Effect.Effect<void, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Harnesses.copyDirectory")(
  function*(source: string, destination: string) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* pathExists(source))) return
    yield* fs.makeDirectory(destination, { recursive: true })
    for (const name of yield* fs.readDirectory(source)) {
      const from = join(source, name)
      const to = join(destination, name)
      const info = yield* fs.lstat(from)
      if (info.type === "Directory") yield* copyDirectory(from, to)
      else if (info.type === "File") yield* copyReplacingWhatIsThere(from, to)
    }
  },
  failInSystemWords
)

export const regularFilesBelow: (directory: string) => Effect.Effect<Array<string>, FileSystemFailure, FileSystem.FileSystem> = Effect.fn("Harnesses.regularFilesBelow")(
  function*(directory: string) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* pathExists(directory))) return []
    const found: Array<string> = []
    for (const name of [...(yield* fs.readDirectory(directory))].sort()) {
      const path = join(directory, name)
      const info = yield* fs.lstat(path)
      if (info.type === "Directory") found.push(...(yield* regularFilesBelow(path)))
      else if (info.type === "File") found.push(path)
    }
    return found
  },
  failInSystemWords
)

const writePrivately = Effect.fn("Harnesses.writePrivately")(function*(path: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dirname(path), { recursive: true })
  yield* fs.writeFileString(path, text, { mode: 0o600 })
}, failInSystemWords)

const profileFragment = Effect.fn("Harnesses.profileFragment")(function*(path: string) {
  if (!(yield* pathExists(path))) return {}
  const text = yield* readTextAsNodeDoes(path)
  const parsed = yield* Effect.try({
    try: (): unknown => path.endsWith(".toml") ? parseToml(text) : JSON.parse(text),
    catch: (cause) => new ProfileConfigUnreadable({ cause })
  })
  if (!Predicate.isObject(parsed)) return yield* new ProfileConfigNotAnObject({ path })
  return parsed
}, failInSystemWords)

const TASK_GUARD_FILE = "ultrafuzz-task-guard.js"

const taskGuardSource = Effect.fn("Harnesses.taskGuardSource")(function*() {
  const besideThisModule = dirname(fileURLToPath(import.meta.url))
  const besideTheBundle = join(besideThisModule, "plugins", TASK_GUARD_FILE)
  const inTheRepository = resolve(besideThisModule, "../plugins", TASK_GUARD_FILE)
  const found = (yield* pathExists(besideTheBundle)) ? besideTheBundle : inTheRepository
  if (!(yield* pathExists(found))) return yield* new TaskGuardMissing()
  return found
}, failInSystemWords)

const withTaskGuardOutsidePluginAutoDiscovery = Effect.fn("Harnesses.withTaskGuardOutsidePluginAutoDiscovery")(function*(
  guard: { readonly source: string; readonly nativeHome: string },
  config: JsonObject
) {
  const registered = join(guard.nativeHome, TASK_GUARD_FILE)
  yield* writePrivately(registered, yield* readTextAsNodeDoes(guard.source))
  const profilePlugins = config["plugin"]
  const withGuard: JsonObject = { ...config, plugin: [...(Array.isArray(profilePlugins) ? profilePlugins : []), pathToFileURL(registered).href] }
  return withGuard
})

const XDG_DIRECTORIES = { XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" } as const

const PATH_WHEN_THE_WORKER_HAS_NONE = "/usr/local/bin:/usr/bin:/bin"

const isolatedHarnessEnvironment = (isolation: { readonly home: string; readonly key: string; readonly path: string }): Record<string, string> => ({
  HOME: isolation.home,
  PATH: isolation.path,
  LANG: "C.UTF-8",
  TZ: "UTC",
  CI: "true",
  NO_COLOR: "1",
  OPENROUTER_API_KEY: isolation.key,
  ...Object.fromEntries(Object.entries(XDG_DIRECTORIES).map(([variable, directory]) => [variable, join(isolation.home, directory)]))
})

const serialized = (config: JsonObject, format: HarnessAdapter["config"]["format"]): string =>
  format === "toml" ? stringifyToml(config) : `${JSON.stringify(config, null, 2)}\n`

export const prepareHarness = Effect.fn("Harnesses.prepareHarness")(function*(setup: {
  readonly root: string
  readonly job: WorkerJob
  readonly key: string
}) {
  const fs = yield* FileSystem.FileSystem
  const { root, job, key } = setup
  const adapter = adapterOf(job.record.harness.name)
  const home = join(root, "state", "home")
  const nativeHome = join(home, adapter.nativeHomeBelowHome)
  const raw = join(job.output_dir, "raw")
  for (const directory of [home, nativeHome, raw]) yield* fs.makeDirectory(directory, { recursive: true })
  const env = isolatedHarnessEnvironment({ home, key, path: (yield* WorkerEnvironment)["PATH"] ?? PATH_WHEN_THE_WORKER_HAS_NONE })
  for (const directory of Object.values(XDG_DIRECTORIES)) yield* fs.makeDirectory(join(home, directory), { recursive: true })
  yield* copyDirectory(join(job.profile_dir, "files", adapter.name), nativeHome)
  yield* copyDirectory(join(job.profile_dir, "skills"), join(nativeHome, "skills"))
  if (adapter.skillsAlsoBelowHome !== undefined) yield* copyDirectory(join(job.profile_dir, "skills"), join(home, adapter.skillsAlsoBelowHome, "skills"))
  const settings = { model: modelWithoutProviderPrefix(job.record.harness.model), effort: job.record.harness.effort }
  const fragment = yield* profileFragment(join(job.profile_dir, "config", adapter.config.fragment))
  const configPath = join(nativeHome, adapter.config.file)
  const places = { nativeHome, configPath, workspace: job.workspace }
  const guardSource = adapter.taskGuard === "registered-in-config" ? Option.some(yield* taskGuardSource()) : Option.none()
  const merged = mergeConfig(adapter.baseConfig(settings, places), fragment)
  const config = Option.isSome(guardSource) ? yield* withTaskGuardOutsidePluginAutoDiscovery({ source: guardSource.value, nativeHome }, merged) : merged
  Object.assign(env, adapter.environment({ ...settings, key }, places))
  const environmentFragment = yield* profileFragment(join(job.profile_dir, "config", `${adapter.name}.env.json`))
  Object.assign(env, yield* Effect.fromResult(profileEnvironment(adapter.name, environmentFragment)))
  yield* writePrivately(configPath, serialized(config, adapter.config.format))
  const snapshot = join(raw, "profile")
  yield* copyDirectory(job.profile_dir, snapshot)
  yield* copyDirectory(nativeHome, join(snapshot, "installed", adapter.name))
  if (adapter.skillsAlsoBelowHome !== undefined) yield* copyDirectory(join(home, adapter.skillsAlsoBelowHome), join(snapshot, "installed", "user-agents"))
  const context: HarnessContext = {
    name: adapter.name,
    executable: adapter.executable,
    env,
    home,
    nativeHome,
    dataHome: join(home, XDG_DIRECTORIES.XDG_DATA_HOME),
    configPath,
    workspace: job.workspace,
    raw,
    model: settings.model,
    effort: settings.effort,
    key
  }
  return context
}, failInSystemWords)

export const harnessCommand = (context: HarnessContext, sessionId?: string): Command => [
  context.executable,
  ...adapterOf(context.name).arguments({ model: context.model, effort: context.effort }, sessionId)
]

export type Captured =
  | { readonly _tag: "Closed"; readonly ending: Ending; readonly stdout: string; readonly stderr: string }
  | { readonly _tag: "NotRun"; readonly reason: string }

export const exitedWithZero = (captured: Captured): boolean => captured._tag === "Closed" && exitCode(captured.ending) === 0

const decodedAsOneStream = (stream: Stream.Stream<Uint8Array, PipeError>) =>
  Effect.suspend(() => {
    const decoder = new StringDecoder("utf8")
    return Effect.map(Stream.runFold(stream, () => "", (text, chunk) => text + decoder.write(chunk)), (text) => text + decoder.end())
  })

const SHORTEST_COMMAND_LIMIT_MS = 1

export const capture = Effect.fn("Harnesses.capture")(function*(call: {
  readonly command: Command
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly limitMs: number
  readonly runAs: "harness" | "worker"
}) {
  const subprocess = yield* Subprocess
  const notRun = (reason: string): Captured => ({ _tag: "NotRun", reason })
  const started = yield* Effect.result(subprocess.spawn(call.command, { cwd: call.cwd, env: call.env, ...(call.runAs === "harness" ? harnessUser() : {}) }))
  if (Result.isFailure(started)) return notRun(started.failure.reason)
  const handle = started.success
  yield* Effect.forkScoped(Effect.andThen(Effect.sleep(Math.max(SHORTEST_COMMAND_LIMIT_MS, call.limitMs)), handle.signal("SIGKILL")))
  const output = yield* Effect.result(Effect.all([decodedAsOneStream(handle.stdout), decodedAsOneStream(handle.stderr)], { concurrency: "unbounded" }))
  if (Result.isFailure(output)) return notRun(output.failure.reason)
  const [stdout, stderr] = output.success
  const captured: Captured = { _tag: "Closed", ending: yield* handle.closed, stdout, stderr }
  return captured
}, Effect.scoped)

const SESSION_ID_SAFE_AS_A_FILE_NAME = /^[a-zA-Z0-9_-]+$/
const SESSION_EXPORT_LIMIT_MS = 30_000

export interface SessionExportRun {
  readonly context: HarnessContext
  readonly currentDeadline: Effect.Effect<number>
  readonly omit: (path: string, reason: string) => void
}

const columnOf = (row: unknown, column: string): unknown => Predicate.isObject(row) ? row[column] : undefined

const readSessionStore = (databasePath: string, snapshotPath: string) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(databasePath, { readonly: true }), catch: (cause) => new SessionStoreUnreadable({ cause }) }),
    (database) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const asked = <A>(question: () => A) => Effect.try({ try: question, catch: (cause) => new SessionStoreUnreadable({ cause }) })
        yield* asked(() => database.exec("PRAGMA busy_timeout = 3000"))
        yield* failInSystemWords(fs.writeFile(snapshotPath, yield* asked(() => database.serialize())))
        const sessions = yield* asked(() => database.query<unknown, []>("SELECT id FROM session").all())
        const parts = yield* asked(() =>
          database.query<unknown, []>("SELECT data FROM part").all().map((row): unknown => JSON.parse(String(columnOf(row, "data"))))
        )
        return {
          ids: sessions.map((row) => String(columnOf(row, "id"))),
          finishedSteps: parts.filter((part) => columnOf(part, "type") === "step-finish")
        }
      }),
    (database) => Effect.sync(() => database.close())
  )

const exportEverySessionOfPrivateHome = Effect.fn("Harnesses.exportEverySessionOfPrivateHome")(function*(run: SessionExportRun, destination: string) {
  const { context } = run
  const databasePath = join(context.dataHome, "opencode", "opencode.db")
  if (!(yield* pathExists(databasePath))) return Option.none<Usage>()
  const store = yield* readSessionStore(databasePath, join(dirname(context.home), "opencode.snapshot.sqlite"))
  for (const id of store.ids) {
    const exported = `raw/sessions/${id}.json`
    const limit = yield* run.currentDeadline
    const now = yield* Clock.currentTimeMillis
    if (now >= limit || !SESSION_ID_SAFE_AS_A_FILE_NAME.test(id)) {
      run.omit(exported, "Session export unavailable; native database retained in the run store")
      continue
    }
    const output = yield* capture({
      command: [context.executable, "export", id],
      cwd: context.workspace,
      env: context.env,
      limitMs: Math.min(SESSION_EXPORT_LIMIT_MS, limit - now),
      runAs: "harness"
    })
    if (output._tag === "Closed" && exitedWithZero(output)) yield* writePrivately(join(destination, `${id}.json`), redactText(output.stdout, [context.key]).text)
    else run.omit(exported, "Session export failed; native database retained in the run store")
  }
  return Option.some(usageOfOpenCodeSteps(store.finishedSteps, "OpenCode native completed step-finish.cost across all sessions; estimate, unfinished steps may be absent"))
})

const OPENROUTER_CATALOG = "https://openrouter.ai/api/v1/models"
const CATALOG_LIMIT_MS = 3_000
const CATALOG_NEEDS_MS = 3_000

const requestCatalog = (signal: AbortSignal): Promise<unknown> =>
  fetch(OPENROUTER_CATALOG, { signal }).then((response): Promise<unknown> | undefined => response.ok ? response.json() : undefined)

const catalogPricesOf = Effect.fn("Harnesses.catalogPricesOf")(function*(model: string) {
  const answered = yield* Effect.option(Effect.tryPromise(requestCatalog)).pipe(Effect.timeoutOption(CATALOG_LIMIT_MS))
  const catalog = Option.getOrUndefined(Option.flatten(answered))
  const listed: ReadonlyArray<unknown> = Predicate.hasProperty(catalog, "data") && Array.isArray(catalog.data) ? catalog.data : []
  return columnOf(listed.find((candidate) => columnOf(candidate, "id") === model), "pricing")
})

const rolloutEvent = (line: string): Option.Option<JsonObject> => {
  try {
    const parsed: unknown = JSON.parse(line)
    return Predicate.isObject(parsed) ? Option.some(parsed) : Option.none()
  } catch {
    return Option.none()
  }
}

const codexRollouts = Effect.fn("Harnesses.codexRollouts")(function*(directory: string) {
  const responses = new Map<unknown, JsonObject>()
  const observedModels: Array<string> = []
  for (const path of yield* regularFilesBelow(directory)) {
    if (!path.endsWith(".jsonl")) continue
    for (const [index, line] of (yield* readTextAsNodeDoes(path)).split("\n").entries()) {
      const event = Option.getOrUndefined(rolloutEvent(line))
      if (event === undefined) continue
      const payload = event["payload"]
      const model = columnOf(payload, "model")
      const usage = columnOf(payload, "usage")
      const usageModel = columnOf(usage, "model")
      if (typeof model === "string") observedModels.push(model)
      if (typeof usageModel === "string") observedModels.push(usageModel)
      if (event["type"] === "token_usage_record" && Predicate.isObject(usage)) responses.set(columnOf(payload, "response_id") ?? `${path}:${index}`, usage)
    }
  }
  return { responses: [...responses.values()], observedModels }
})

const codexNativeUsage = Effect.fn("Harnesses.codexNativeUsage")(function*(run: SessionExportRun, directory: string) {
  const { context } = run
  const { responses, observedModels } = yield* codexRollouts(directory)
  if (responses.length === 0) return Option.none<Usage>()
  const { tokens, cachedInputTokens } = usageOfCodexResponses(responses)
  const input = tokens.input_tokens
  const output = tokens.output_tokens
  if (input === null || output === null || (yield* run.currentDeadline) - (yield* Clock.currentTimeMillis) < CATALOG_NEEDS_MS) return Option.some(tokens)
  const priced = Effect.gen(function*() {
    const configs: Array<unknown> = []
    for (const path of yield* regularFilesBelow(context.nativeHome)) {
      if (!path.endsWith(".toml")) continue
      const text = yield* readTextAsNodeDoes(path)
      configs.push(yield* Effect.try({ try: (): unknown => parseToml(text), catch: (cause) => new ProfileConfigUnreadable({ cause }) }))
    }
    if (!codexPricingModelMatches({ selected: context.model, configs, observed: observedModels })) {
      return { ...tokens, cost_provenance: "Codex native response usage; cost unavailable because multiple models were configured or observed" }
    }
    const prices = yield* catalogPricesOf(context.model)
    const incoming = priceOrNull(prices, "prompt")
    const outgoing = priceOrNull(prices, "completion")
    if (incoming === null || outgoing === null) return tokens
    const cacheRead = priceOrNull(prices, "input_cache_read") ?? incoming
    const kept = JSON.stringify({ model: context.model, observed_at: DateTime.formatIso(yield* DateTime.now), source: OPENROUTER_CATALOG, pricing: prices }, null, 2)
    yield* Effect.ignore(writePrivately(join(context.raw, "pricing.json"), kept))
    return {
      ...tokens,
      cost_usd: Math.max(0, input - cachedInputTokens) * incoming + cachedInputTokens * cacheRead + output * outgoing,
      cost_provenance: "Codex native response tokens × captured OpenRouter catalog prices; estimate"
    }
  })
  const usage: Usage = yield* Effect.catch(priced, () => Effect.succeed(tokens))
  return Option.some(usage)
})

export const exportSessions = Effect.fn("Harnesses.exportSessions")(function*(run: SessionExportRun) {
  const fs = yield* FileSystem.FileSystem
  const { context } = run
  const destination = join(context.raw, "sessions")
  yield* failInSystemWords(fs.makeDirectory(destination, { recursive: true }))
  const plan = adapterOf(context.name).sessionExport
  switch (plan._tag) {
    case "CopiedFromNativeHome": {
      yield* copyDirectory(join(context.nativeHome, plan.directory), destination)
      const usage: Option.Option<Usage> = plan.usage === "from-codex-rollouts" ? yield* codexNativeUsage(run, destination) : Option.none()
      return usage
    }
    case "ExportedFromOpenCodeDatabase": {
      const usage: Option.Option<Usage> = yield* exportEverySessionOfPrivateHome(run, destination)
      return usage
    }
    default:
      return absurd<Option.Option<Usage>>(plan)
  }
})
