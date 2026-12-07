import { Database } from "bun:sqlite"
import { dirname, join, resolve } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { fileURLToPath, pathToFileURL } from "node:url"
import { absurd, Clock, Context, Effect, FileSystem, Option, Predicate, Result, Schema, Stream } from "effect"
import { parse as parseToml, stringify as stringifyToml } from "smol-toml"
import { LOGIN_FILE, LOGIN_FILE_LIMIT_BYTES, tokenValuesOf } from "./codex-login"
import type { ExportChildFailure, FileStep } from "./export-child"
import {
  BYTES_PER_MEBIBYTE,
  copyOneFileOrLink,
  directoryHeldOpen,
  failInSystemWords,
  FileSystemFailure,
  ifPresent,
  namedByItsPath,
  notRegularFile,
  OWNER_ONLY_FILE,
  readSmallRegularFile,
  TEMPORARY_FILE_REMOVAL_LIMIT,
  textWithByteOrderMarkKept
} from "./files"
import {
  type AccountedHarness,
  adapterOf,
  fieldOf,
  type HarnessAdapter,
  type JsonObject,
  jsonObjectOfLine,
  mergeConfig,
  withoutProviderPrefix,
  profileEnvironment,
  usageOfCodexResponses,
  usageOfOpenCodeSteps
} from "./harness-adapters"
import { redactText } from "./redaction"
import { type AuthMode, type Credential, isLoginFile, type Route } from "./routes"
import { type Command, type Ending, exitCode, type PipeError, Subprocess } from "./subprocess"
import { sentenceOf, Thrown } from "./thrown"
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
  readonly auth: AuthMode | undefined
  readonly key: string
}

class HarnessFailure extends Schema.TaggedError<HarnessFailure>()("HarnessFailure", { message: Schema.String }) {}

const carriesWhatWasThrown = (failure: unknown): failure is FileSystemFailure | Thrown => failure instanceof FileSystemFailure || failure instanceof Thrown

export const asThrownByTheSystem = (failure: unknown): unknown => carriesWhatWasThrown(failure) ? failure.cause : failure

export const pathExists = Effect.fn("Harnesses.pathExists")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* Effect.orElseSucceed(fs.exists(path), () => false)
})

export const HARNESS_UID = 10001

export const harnessUser = (uid = process.getuid?.()): { uid?: number; gid?: number } => uid === 0 ? { uid: HARNESS_UID, gid: HARNESS_UID } : {}

export const readTextKeepingBom = Effect.fn("Harnesses.readTextKeepingBom")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return textWithByteOrderMarkKept(yield* fs.readFile(path))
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
      else if (info.type === "File") yield* copyOneFileOrLink(from, to)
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
  const text = yield* readTextKeepingBom(path)
  const parsed = yield* Effect.try({
    try: (): unknown => path.endsWith(".toml") ? parseToml(text) : JSON.parse(text),
    catch: (cause) => new HarnessFailure({ message: sentenceOf(cause) })
  })
  if (!Predicate.isObject(parsed)) return yield* new HarnessFailure({ message: `Profile config must be an object: ${path}` })
  return parsed
}, failInSystemWords)

const TASK_GUARD_FILE = "ultrafuzz-task-guard.js"

const taskGuardSource = Effect.fn("Harnesses.taskGuardSource")(function*() {
  const besideThisModule = dirname(fileURLToPath(import.meta.url))
  const besideTheBundle = join(besideThisModule, "plugins", TASK_GUARD_FILE)
  const inTheRepository = resolve(besideThisModule, "../plugins", TASK_GUARD_FILE)
  const found = (yield* pathExists(besideTheBundle)) ? besideTheBundle : inTheRepository
  if (!(yield* pathExists(found))) return yield* new HarnessFailure({ message: "Bundled OpenCode task guard is missing" })
  return found
}, failInSystemWords)

const registerTaskGuard = Effect.fn("Harnesses.registerTaskGuard")(function*(
  guard: { readonly source: string; readonly nativeHome: string },
  config: JsonObject
) {
  const registered = join(guard.nativeHome, TASK_GUARD_FILE)
  yield* writePrivately(registered, yield* readTextKeepingBom(guard.source))
  const profilePlugins = config["plugin"]
  const withGuard: JsonObject = { ...config, plugin: [...(Array.isArray(profilePlugins) ? profilePlugins : []), pathToFileURL(registered).href] }
  return withGuard
})

const XDG_DIRECTORIES = { XDG_CONFIG_HOME: ".config", XDG_DATA_HOME: ".local/share", XDG_CACHE_HOME: ".cache", XDG_STATE_HOME: ".local/state" } as const

const PATH_WHEN_THE_WORKER_HAS_NONE = "/usr/local/bin:/usr/bin:/bin"

const FORGE_WITHOUT_DYNAMIC_TEST_LINKING = { FOUNDRY_DYNAMIC_TEST_LINKING: "false" } as const

const isolatedHarnessEnvironment = (isolation: { readonly home: string; readonly credential: Option.Option<Credential>; readonly path: string }): Record<string, string> => ({
  HOME: isolation.home,
  PATH: isolation.path,
  LANG: "C.UTF-8",
  TZ: "UTC",
  CI: "true",
  NO_COLOR: "1",
  ...FORGE_WITHOUT_DYNAMIC_TEST_LINKING,
  ...Option.match(isolation.credential, { onNone: () => ({}), onSome: ({ variable, value }) => ({ [variable]: value }) }),
  ...Object.fromEntries(Object.entries(XDG_DIRECTORIES).map(([variable, directory]) => [variable, join(isolation.home, directory)]))
})

const serialized = (config: JsonObject, format: HarnessAdapter["config"]["format"]): string =>
  format === "toml" ? stringifyToml(config) : `${JSON.stringify(config, null, 2)}\n`

const HOME_BELOW_ROOT = join("state", "home")

const LOGIN_DIRECTORY_BELOW_ROOT = join(HOME_BELOW_ROOT, adapterOf("codex").nativeHomeBelowHome)

export const LOGIN_FILE_BELOW_ROOT = join(LOGIN_DIRECTORY_BELOW_ROOT, LOGIN_FILE)

export const prepareHarness = Effect.fn("Harnesses.prepareHarness")(function*(setup: {
  readonly root: string
  readonly job: WorkerJob
  readonly route: Route
  readonly credential: string
}) {
  const fs = yield* FileSystem.FileSystem
  const { root, job, route } = setup
  const credential: Credential = { variable: route.variable, value: setup.credential }
  const placedAsLoginFile = isLoginFile(route)
  const adapter = adapterOf(job.record.harness.name)
  const home = join(root, HOME_BELOW_ROOT)
  const nativeHome = join(home, adapter.nativeHomeBelowHome)
  const raw = join(job.output_dir, "raw")
  for (const directory of [home, nativeHome, raw]) yield* fs.makeDirectory(directory, { recursive: true })
  const env = isolatedHarnessEnvironment({ home, credential: placedAsLoginFile ? Option.none() : Option.some(credential), path: (yield* WorkerEnvironment)["PATH"] ?? PATH_WHEN_THE_WORKER_HAS_NONE })
  for (const directory of Object.values(XDG_DIRECTORIES)) yield* fs.makeDirectory(join(home, directory), { recursive: true })
  yield* copyDirectory(join(job.profile_dir, "files", adapter.name), nativeHome)
  yield* copyDirectory(join(job.profile_dir, "skills"), join(nativeHome, "skills"))
  if (adapter.skillsAlsoBelowHome !== undefined) yield* copyDirectory(join(job.profile_dir, "skills"), join(home, adapter.skillsAlsoBelowHome, "skills"))
  const settings = { model: withoutProviderPrefix(job.record.harness.model), effort: job.record.harness.effort, auth: job.record.harness.auth }
  const fragment = yield* profileFragment(join(job.profile_dir, "config", adapter.config.fragment))
  const configPath = join(nativeHome, adapter.config.file)
  const places = { nativeHome, configPath, workspace: job.workspace, credentialVariable: credential.variable }
  const guardSource = adapter.taskGuard === "registered-in-config" ? Option.some(yield* taskGuardSource()) : Option.none()
  const merged = mergeConfig(adapter.baseConfig(settings, places), fragment)
  const config = Option.isSome(guardSource) ? yield* registerTaskGuard({ source: guardSource.value, nativeHome }, merged) : merged
  Object.assign(env, adapter.environment(settings, places))
  const environmentFragment = yield* profileFragment(join(job.profile_dir, "config", `${adapter.name}.env.json`))
  Object.assign(env, yield* Effect.fromResult(profileEnvironment(adapter.name, environmentFragment)))
  yield* writePrivately(configPath, serialized(config, adapter.config.format))
  const snapshot = join(raw, "profile")
  yield* copyDirectory(job.profile_dir, snapshot)
  yield* copyDirectory(nativeHome, join(snapshot, "installed", adapter.name))
  if (adapter.skillsAlsoBelowHome !== undefined) yield* copyDirectory(join(home, adapter.skillsAlsoBelowHome), join(snapshot, "installed", "user-agents"))
  if (placedAsLoginFile) yield* writePrivately(join(root, LOGIN_FILE_BELOW_ROOT), credential.value)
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
    auth: settings.auth,
    key: credential.value
  }
  return context
}, failInSystemWords)

type LoginTakenBack =
  | { readonly _tag: "Read"; readonly tokens: ReadonlyArray<string> }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Refused"; readonly reason: string }

export const takeBackLoginFile = Effect.fn("Harnesses.takeBackLoginFile")(function*(root: string) {
  const fs = yield* FileSystem.FileSystem
  const home = join(root, LOGIN_DIRECTORY_BELOW_ROOT)
  const directory = yield* ifPresent(fs.lstat(home))
  if (Option.isNone(directory)) return { _tag: "Absent" } satisfies LoginTakenBack
  if (directory.value.type !== "Directory") {
    return { _tag: "Refused", reason: "its directory was replaced by something that is not a directory, so nothing was read and nothing was removed" } satisfies LoginTakenBack
  }
  const path = join(root, LOGIN_FILE_BELOW_ROOT)
  const below = join(yield* directoryHeldOpen(home), LOGIN_FILE)
  const file = yield* readSmallRegularFile(below, LOGIN_FILE_LIMIT_BYTES)
  yield* Effect.mapError(failInSystemWords(fs.remove(below, { recursive: true, force: true })), namedByItsPath(path, below))
  switch (file._tag) {
    case "Read":
      return { _tag: "Read", tokens: tokenValuesOf(file.bytes.toString("utf8")) } satisfies LoginTakenBack
    case "Absent":
      return { _tag: "Absent" } satisfies LoginTakenBack
    case "Refused":
      return { _tag: "Refused", reason: `${file.reason.replaceAll(below, path)}, so it was removed without being read` } satisfies LoginTakenBack
    default:
      return absurd<LoginTakenBack>(file)
  }
}, Effect.scoped, failInSystemWords)

export const harnessCommand = (context: HarnessContext, sessionId?: string): Command => [
  context.executable,
  ...adapterOf(context.name).arguments({ model: context.model, effort: context.effort, auth: context.auth }, sessionId)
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

interface SessionExportRun {
  readonly context: HarnessContext
  readonly currentDeadline: Effect.Effect<number>
  readonly omit: (path: string, reason: string) => void
  readonly write: (steps: ReadonlyArray<FileStep>) => Effect.Effect<void, FileSystemFailure | ExportChildFailure>
}

const COPY_CHUNK_BYTES = 1024 * 1024
const SESSION_STORE_FILE_LIMIT_MIB = 1024
const SESSION_STORE_COPY_LIMIT_MS = 10_000

const notCopied = (reason: string): FileSystemFailure => new FileSystemFailure({ reason, cause: new Error(reason) })

const tooLargeToCopy = (path: string): FileSystemFailure => notCopied(`Refused to copy a file of the session database above ${SESSION_STORE_FILE_LIMIT_MIB} MiB: ${path}`)

const copiedFromRegularFile = Effect.fn("Harnesses.copiedFromRegularFile")(
  function*(file: { readonly from: string; readonly to: string }, until: number) {
    const fs = yield* FileSystem.FileSystem
    const { from, to } = file
    const limit = SESSION_STORE_FILE_LIMIT_MIB * BYTES_PER_MEBIBYTE
    const seen = yield* ifPresent(fs.lstat(from))
    if (Option.isNone(seen)) return false
    if (seen.value.type !== "File") return yield* notRegularFile(from)
    const source = yield* fs.open(from, { flag: "r+", noFollow: true })
    const opened = yield* source.stat
    if (opened.type !== "File") return yield* notRegularFile(from)
    if (Number(opened.size) > limit) return yield* tooLargeToCopy(from)
    const copy = yield* fs.open(to, { flag: "wx", mode: OWNER_ONLY_FILE })
    for (let copied = 0;;) {
      if ((yield* Clock.currentTimeMillis) >= until) {
        return yield* notCopied(`The copy of the session database did not end in ${SESSION_STORE_COPY_LIMIT_MS / 1000} seconds and was stopped: ${from}`)
      }
      const chunk = yield* source.readAlloc(COPY_CHUNK_BYTES)
      if (Option.isNone(chunk)) return true
      copied += chunk.value.length
      if (copied > limit) return yield* tooLargeToCopy(from)
      yield* copy.writeAll(chunk.value)
    }
  },
  Effect.scoped,
  failInSystemWords
)

const DATABASE_FILE = "opencode.db"
const FILES_THAT_HOLD_THE_SESSIONS = ["", "-journal", "-wal"]

const privateCopyOfSessionStore = Effect.fn("Harnesses.privateCopyOfSessionStore")(function*(databasePath: string, besideSnapshot: string) {
  const fs = yield* FileSystem.FileSystem
  const until = (yield* Clock.currentTimeMillis) + SESSION_STORE_COPY_LIMIT_MS
  const directory = yield* Effect.acquireRelease(
    failInSystemWords(fs.makeTempDirectory({ directory: besideSnapshot, prefix: "opencode-store-" })),
    (made) => fs.remove(made, { recursive: true, force: true }).pipe(Effect.timeoutOption(TEMPORARY_FILE_REMOVAL_LIMIT), Effect.ignore)
  )
  const copy = join(directory, DATABASE_FILE)
  for (const suffix of FILES_THAT_HOLD_THE_SESSIONS) {
    const copied = yield* copiedFromRegularFile({ from: `${databasePath}${suffix}`, to: `${copy}${suffix}` }, until)
    if (!copied && suffix === "") return Option.none<string>()
  }
  return Option.some(copy)
})

const readSessionStore = (copyPath: string, snapshotPath: string) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => new Database(copyPath), catch: (cause) => new Thrown({ cause }) }),
    (database) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const asked = <A>(question: () => A) => Effect.try({ try: question, catch: (cause) => new Thrown({ cause }) })
        yield* failInSystemWords(fs.writeFile(snapshotPath, yield* asked(() => database.serialize())))
        const sessions = yield* asked(() => database.query<unknown, []>("SELECT id FROM session").all())
        const parts = yield* asked(() =>
          database.query<unknown, []>("SELECT data FROM part").all().map((row): unknown => JSON.parse(String(fieldOf(row, "data"))))
        )
        return {
          ids: sessions.map((row) => String(fieldOf(row, "id"))),
          finishedSteps: parts.filter((part) => fieldOf(part, "type") === "step-finish")
        }
      }),
    (database) => Effect.sync(() => database.close())
  )

const sessionStoreOf = Effect.fn("Harnesses.sessionStoreOf")(function*(databasePath: string, storeOfWorker: string) {
  const copy = yield* privateCopyOfSessionStore(databasePath, storeOfWorker)
  if (Option.isNone(copy)) return Option.none()
  return Option.some(yield* readSessionStore(copy.value, join(storeOfWorker, "opencode.snapshot.sqlite")))
}, Effect.scoped)

const exportOpenCodeSessions = Effect.fn("Harnesses.exportOpenCodeSessions")(function*(run: SessionExportRun, destination: string) {
  const { context } = run
  const found = yield* sessionStoreOf(join(context.dataHome, "opencode", DATABASE_FILE), dirname(context.home))
  if (Option.isNone(found)) return Option.none<Usage>()
  const store = found.value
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
    if (output._tag === "Closed" && exitedWithZero(output)) {
      yield* run.write([{ _tag: "WriteText", path: join(destination, `${id}.json`), text: redactText(output.stdout, [context.key]).text, mode: OWNER_ONLY_FILE }])
    } else run.omit(exported, "Session export failed; native database retained in the run store")
  }
  return Option.some(usageOfOpenCodeSteps(store.finishedSteps, "OpenCode native completed step-finish.cost across all sessions; estimate, unfinished steps may be absent"))
})

const totalOfTheSession = (event: JsonObject): unknown => fieldOf(fieldOf(event["payload"], "info"), "total_token_usage")

const codexResponses = Effect.fn("Harnesses.codexResponses")(function*(directory: string) {
  const responses = new Map<unknown, JsonObject>()
  for (const path of yield* regularFilesBelow(directory)) {
    if (!path.endsWith(".jsonl")) continue
    const ofThisFile = { records: 0, lastTotal: Option.none<JsonObject>() }
    for (const [index, line] of (yield* readTextKeepingBom(path)).split("\n").entries()) {
      const event = Option.getOrUndefined(jsonObjectOfLine(line))
      if (event === undefined) continue
      const payload = event["payload"]
      const usage = fieldOf(payload, "usage")
      const total = totalOfTheSession(event)
      if (event["type"] === "token_usage_record" && Predicate.isObject(usage)) {
        responses.set(fieldOf(payload, "response_id") ?? `${path}:${index}`, usage)
        ofThisFile.records += 1
      } else if (Predicate.isObject(total)) ofThisFile.lastTotal = Option.some(total)
    }
    if (ofThisFile.records === 0 && Option.isSome(ofThisFile.lastTotal)) responses.set(`${path}:total`, ofThisFile.lastTotal.value)
  }
  return [...responses.values()]
})

const codexNativeUsage = Effect.fn("Harnesses.codexNativeUsage")(function*(directory: string, harness: AccountedHarness) {
  const responses = yield* codexResponses(directory)
  return responses.length === 0 ? Option.none<Usage>() : Option.some(usageOfCodexResponses(responses, harness))
})

export const exportSessions = Effect.fn("Harnesses.exportSessions")(function*(run: SessionExportRun) {
  const { context } = run
  const destination = join(context.raw, "sessions")
  const made: FileStep = { _tag: "MakeDirectory", path: destination }
  const plan = adapterOf(context.name).sessionExport
  switch (plan._tag) {
    case "CopiedFromNativeHome": {
      yield* run.write([made, { _tag: "CopyTree", from: join(context.nativeHome, plan.directory), to: destination }])
      const usage: Option.Option<Usage> = plan.usage === "from-codex-rollouts" ? yield* codexNativeUsage(destination, context) : Option.none()
      return usage
    }
    case "ExportedFromOpenCodeDatabase": {
      yield* run.write([made])
      const usage: Option.Option<Usage> = yield* exportOpenCodeSessions(run, destination)
      return usage
    }
    default:
      return absurd<Option.Option<Usage>>(plan)
  }
})
