import { dirname, join, resolve } from "node:path"
import { Context, Effect, FileSystem, Layer, Option, Order, type PlatformError, Predicate, Result, Schema, SchemaGetter, SchemaIssue } from "effect"
import { parse } from "smol-toml"
import { failInSystemWords, type FileSystemFailure, ifPresent, isMissing } from "./files"
import { WorkspaceHome } from "./home"
import { catalogOfWorkspace, isToolLitter } from "./profiles"
import { EXECUTORS, type ExecutorName, HARNESSES, VERSION } from "./types"

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", { message: Schema.String }) {}

export class ProfileInstallBlocked extends Schema.TaggedError<ProfileInstallBlocked>()("ProfileInstallBlocked", {
  bundled: Schema.String,
  installed: Schema.String,
  bundledIs: Schema.Literals(["directory", "no-directory"])
}) {
  override get message() {
    return this.bundledIs === "directory"
      ? `Cannot overwrite non-directory with directory: cp returned EISDIR (cannot overwrite non-directory ${this.installed} with directory ${this.bundled}) ${this.installed}`
      : `Cannot overwrite directory with non-directory: cp returned ENOTDIR (cannot overwrite directory ${this.installed} with non-directory ${this.bundled}) ${this.installed}`
  }
  get code() {
    return this.bundledIs === "directory" ? "ERR_FS_CP_DIR_TO_NON_DIR" : "ERR_FS_CP_NON_DIR_TO_DIR"
  }
}

export const BundledProfiles = Context.Reference<string>("ultrafuzz/BundledProfiles", {
  defaultValue: () => resolve(import.meta.dir, "../profiles")
})

const CONFIG_FILE = "ultrafuzz.toml"
const OWNER_ONLY_DIRECTORY = 0o700
const OWNER_ONLY_FILE = 0o600
const PERMISSION_BITS = 0o7777
const AUDIT_PROFILE_WHEN_OMITTED = "v2/pareto"

const template = `# Ultrafuzz ${VERSION} — global configuration
# Experimental release: live runs have completed only with OpenCode on Modal.
# Credentials remain in environment variables, never in this file.

[defaults]
executor = "docker" # "docker" or "modal". Pass --executor at launch to override it for one run.
harness = "opencode"
model = "" # Set an OpenRouter model ID, or pass --model at launch.
audit_profile = "v2/property-specification-collaborative"
# effort = "high"

# Runs on the local Docker Engine. No cloud account is needed.
[docker]
cpu = 4
memory_mib = 8192
timeout_seconds = 21600
# image = "ultrafuzz-worker:0.2.0"

# Used only when the executor is "modal". It needs Modal credentials.
# Modal bills cpu as physical cores. The sandbox shows that number of CPUs.
# cpu and memory_mib are both the reservation and the limit.
# A run on Modal gets 86100 seconds at most; a larger timeout_seconds is lowered to that.
[modal]
app = "ultrafuzz"
cpu = 4
memory_mib = 8192
timeout_seconds = 21600
# environment = "main"
# image = "your-registry/ultrafuzz:0.2.0"

[openrouter]
key_env = "OPENROUTER_API_KEY"

# Add one entry per target. The report is always collected to this machine.
# [repositories.example]
# url = "https://github.com/your-org/your-project"
# scope = "contracts/"
# revision = "a commit, tag or branch" # Optional. The default branch is used without it.
# Optional: a private GitHub repository for runs launched with --publish.
# results_repository = "your-org/audit-results"
`

const must = (phrase: string): string => `must be ${phrase}.`

const table = { message: must("a TOML table") }

const text = (phrase = "a non-empty string") =>
  Schema.String.annotate({ message: must(phrase) }).check(Schema.makeFilter((value: string) => value.trim() !== "", { message: must(phrase) }))

const positive = (phrase: "a positive integer" | "a positive number") =>
  Schema.Number.annotate({ message: must(phrase) }).check(
    Schema.makeFilter((value: number) => Number.isFinite(value) && value > 0 && (phrase === "a positive number" || Number.isInteger(value)), {
      message: must(phrase)
    })
  )

const needed = <S extends Schema.Top>(schema: S, phrase: string) => schema.annotateKey({ messageMissingKey: must(phrase) })

const oneOf = <const L extends ReadonlyArray<string>>(values: L) => Schema.Literals(values).annotate({ message: must(`one of ${values.join(", ")}`) })

const resources = {
  cpu: needed(positive("a positive number"), "a positive number"),
  memory_mib: needed(positive("a positive integer"), "a positive integer"),
  timeout_seconds: needed(
    positive("a positive integer").check(
      Schema.isBetween({ minimum: 3600, maximum: 86400 }, { message: "must be between 3600 and 86400, including continuation and export time." })
    ),
    "a positive integer"
  ),
  image: Schema.optionalKey(text())
}

const withoutGitHubAddress = (repository: string): string =>
  repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "")

const isGitHubOwnerAndName = (repository: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(withoutGitHubAddress(repository))

const ResultsRepository = text()
  .check(Schema.makeFilter(isGitHubOwnerAndName, { message: must("a GitHub owner/name") }))
  .pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(withoutGitHubAddress), encode: SchemaGetter.passthrough() }))

const Repository = Schema.Struct({
  url: needed(text(), "a non-empty string"),
  results_repository: Schema.optionalKey(ResultsRepository),
  scope: Schema.optionalKey(text()),
  revision: Schema.optionalKey(text())
}).annotate(table)

const RepositoryAlias = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/))

const ConfigFile = Schema.Struct({
  defaults: needed(
    Schema.Struct({
      executor: Schema.optionalKey(oneOf(EXECUTORS)),
      harness: needed(oneOf(HARNESSES), `one of ${HARNESSES.join(", ")}`),
      model: needed(Schema.String.annotate({ message: must("a string") }), "a string"),
      effort: Schema.optionalKey(text()),
      audit_profile: text().pipe(Schema.withDecodingDefaultKey(Effect.succeed(AUDIT_PROFILE_WHEN_OMITTED)))
    }).annotate(table),
    "a TOML table"
  ),
  docker: Schema.optionalKey(Schema.Struct(resources).annotate(table)),
  modal: Schema.optionalKey(
    Schema.Struct({ ...resources, app: needed(text(), "a non-empty string"), environment: Schema.optionalKey(text()) }).annotate(table)
  ),
  openrouter: needed(
    Schema.Struct({
      key_env: needed(
        text().check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "must name an environment variable." })),
        "a non-empty string"
      )
    }).annotate(table),
    "a TOML table"
  ),
  repositories: Schema.Record(RepositoryAlias, Repository).annotate(table).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})))
}).annotate(table)

type ConfigFile = typeof ConfigFile.Type

export interface Config {
  readonly defaults: ConfigFile["defaults"] & { readonly executor: ExecutorName }
  readonly docker?: ConfigFile["docker"] | undefined
  readonly modal?: ConfigFile["modal"] | undefined
  readonly openrouter: ConfigFile["openrouter"]
  readonly repositories: ConfigFile["repositories"]
}

const decodeConfigFile = Schema.decodeUnknownEffect(ConfigFile, { onExcessProperty: "error", errors: "all" })

const UNEXPECTED_KEY = "\u0000unexpected"

const flattened = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => issue._tag === "UnexpectedKey" ? UNEXPECTED_KEY : SchemaIssue.defaultLeafHook(issue)
})

interface SchemaFault {
  readonly path: ReadonlyArray<string>
  readonly message: string
}

const sentenceOf = (fault: SchemaFault, all: ReadonlyArray<SchemaFault>): string => {
  if (fault.message !== UNEXPECTED_KEY) return `Config ${fault.path.join(".") || "root"} ${fault.message}`
  const parent = fault.path.slice(0, -1).join(".")
  if (parent === "repositories") return `Invalid repository alias: ${fault.path.at(-1)}`
  const unknown = all.filter((other) => other.message === UNEXPECTED_KEY && other.path.slice(0, -1).join(".") === parent).map((other) => other.path.at(-1))
  return `Unknown config ${parent || "root"} field: ${unknown.join(", ")}`
}

const SELECTED_EXECUTOR_TABLE = "table of the selected executor"

const CHECKED_BEFORE_REPOSITORIES = [
  "?",
  "defaults",
  "openrouter",
  "defaults.?",
  "openrouter.?",
  "defaults.harness",
  "defaults.executor",
  "docker",
  "docker.?",
  "docker.timeout_seconds",
  "docker.cpu",
  "docker.memory_mib",
  "docker.image",
  "modal",
  "modal.?",
  "modal.timeout_seconds",
  "modal.cpu",
  "modal.memory_mib",
  "modal.image",
  SELECTED_EXECUTOR_TABLE,
  "repositories"
]

const CHECKED_FOR_EACH_REPOSITORY_IN_FILE_ORDER = [
  "repositories.?",
  "repositories.*",
  "repositories.*.?",
  "repositories.*.results_repository",
  "repositories.*.url",
  "repositories.*.scope",
  "repositories.*.revision"
]

const CHECKED_AFTER_REPOSITORIES = ["openrouter.key_env"]

const CHECKED_AFTER_PROFILE_CATALOG = ["defaults.model", "defaults.effort", "defaults.audit_profile", "modal.app", "modal.environment"]

const CHECK_ORDER_OF_RELEASE_0_2_0 = [
  CHECKED_BEFORE_REPOSITORIES,
  CHECKED_FOR_EACH_REPOSITORY_IN_FILE_ORDER,
  CHECKED_AFTER_REPOSITORIES,
  CHECKED_AFTER_PROFILE_CATALOG
]

type CheckPosition = readonly [phase: number, repository: number, step: number, emitted: number]

interface Fault {
  readonly checked: CheckPosition
  readonly sentence: string
}

const placeOf = (fault: SchemaFault): string =>
  fault.path
    .map((key, depth) =>
      fault.message === UNEXPECTED_KEY && depth === fault.path.length - 1 ? "?" : depth === 1 && fault.path[0] === "repositories" ? "*" : key
    )
    .join(".")

const positionOf = (place: string, among: { readonly repository: number; readonly emitted: number }): CheckPosition => {
  const phase = CHECK_ORDER_OF_RELEASE_0_2_0.findIndex((places) => places.includes(place))
  const places = CHECK_ORDER_OF_RELEASE_0_2_0[phase]
  if (places === undefined) return [CHECK_ORDER_OF_RELEASE_0_2_0.length, 0, 0, among.emitted]
  return [phase, places === CHECKED_FOR_EACH_REPOSITORY_IN_FILE_ORDER ? among.repository : 0, places.indexOf(place), among.emitted]
}

const isCheckedAfterProfileCatalog = (fault: Fault): boolean => fault.checked[0] >= CHECK_ORDER_OF_RELEASE_0_2_0.indexOf(CHECKED_AFTER_PROFILE_CATALOG)

const inCheckOrder = Order.mapInput(Order.Tuple([Order.Number, Order.Number, Order.Number, Order.Number]), (fault: Fault) => fault.checked)

const aliasesInFileOrder = (document: unknown): ReadonlyArray<string> =>
  Predicate.hasProperty(document, "repositories") && Predicate.isObject(document.repositories) ? Object.keys(document.repositories) : []

const faultsOfSchema = (issue: SchemaIssue.Issue, document: unknown): ReadonlyArray<Fault> => {
  const aliases = aliasesInFileOrder(document)
  const faults = flattened(issue).issues.map((fault) => ({ message: fault.message, path: (fault.path ?? []).map(String) }))
  return faults.map((fault, emitted) => ({
    checked: positionOf(placeOf(fault), { repository: aliases.indexOf(fault.path[1] ?? ""), emitted }),
    sentence: sentenceOf(fault, faults)
  }))
}

interface ExecutorTables {
  readonly defaults: { readonly executor?: ExecutorName }
  readonly docker?: unknown
  readonly modal?: unknown
}

const namesItsExecutorTables = Schema.is(
  Schema.Struct({
    defaults: Schema.Struct({ executor: Schema.optionalKey(Schema.Literals(EXECUTORS)) }),
    docker: Schema.optionalKey(Schema.Unknown),
    modal: Schema.optionalKey(Schema.Unknown)
  })
)

const defaultExecutor = (tables: { readonly docker?: unknown; readonly modal?: unknown }): ExecutorName =>
  tables.modal !== undefined && tables.docker === undefined ? "modal" : "docker"

const selectedExecutor = (tables: ExecutorTables): ExecutorName => tables.defaults.executor ?? defaultExecutor(tables)

const faultOfMissingSelectedTable = (document: unknown): ReadonlyArray<Fault> => {
  if (!namesItsExecutorTables(document)) return []
  const executor = selectedExecutor(document)
  if (document[executor] !== undefined) return []
  return [{
    checked: positionOf(SELECTED_EXECUTOR_TABLE, { repository: 0, emitted: 0 }),
    sentence: `Config has no [${executor}] table, but defaults.executor is "${executor}". Add a [${executor}] table, or set executor under [defaults] to a configured executor.`
  }]
}

const withoutInheritedKeys = <V>(entries: Readonly<Record<string, V>>): Readonly<Record<string, V>> => Object.assign(Object.create(null), entries)

const withSelectedExecutor = (file: ConfigFile): Config => ({
  ...file,
  defaults: { executor: selectedExecutor(file), ...file.defaults },
  repositories: withoutInheritedKeys(file.repositories)
})

const inWordsOfParser = (cause: unknown): ConfigError => new ConfigError({ message: cause instanceof Error ? cause.message : String(cause) })

const checkedBeforeProfileCatalog = Effect.fn("Workspace.checkedBeforeProfileCatalog")(function*(toml: string) {
  const document = yield* Effect.try({ try: (): unknown => parse(toml), catch: inWordsOfParser })
  const decoded = yield* Effect.result(decodeConfigFile(document))
  const faults = [...(Result.isFailure(decoded) ? faultsOfSchema(decoded.failure.issue, document) : []), ...faultOfMissingSelectedTable(document)]
  const first = faults.sort(inCheckOrder)[0]
  if (first === undefined && Result.isSuccess(decoded)) return Result.succeed(withSelectedExecutor(decoded.success))
  const refusal = new ConfigError({ message: first?.sentence ?? "Config is invalid." })
  if (first !== undefined && isCheckedAfterProfileCatalog(first)) return Result.fail(refusal)
  return yield* refusal
})

export class Workspace extends Context.Service<Workspace, {
  readonly init: Effect.Effect<void, ProfileInstallBlocked | FileSystemFailure>
  readonly loadConfig: Effect.Effect<Config, ConfigError | FileSystemFailure>
}>()("ultrafuzz/Workspace") {
  static readonly layer = Layer.effect(
    Workspace,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const home = yield* WorkspaceHome
      const bundled = yield* BundledProfiles
      const catalog = catalogOfWorkspace(home)

      const installUnlessPresent = Effect.fn("Workspace.installUnlessPresent")(function*(entry: FileSystem.DirectoryEntry, placed: { readonly from: string; readonly to: string }) {
        const installed = yield* ifPresent(fs.lstat(placed.to))
        if (Option.isSome(installed)) {
          if (installed.value.type !== "Directory") return
          return yield* new ProfileInstallBlocked({ bundled: placed.from, installed: placed.to, bundledIs: "no-directory" })
        }
        if (entry.type === "File") yield* fs.copyFile(placed.from, placed.to)
        else if (entry.type === "SymbolicLink") yield* fs.symlink(resolve(dirname(placed.from), yield* fs.readLink(placed.from)), placed.to)
      })

      const installDirectory: (from: string, to: string) => Effect.Effect<void, PlatformError.PlatformError | ProfileInstallBlocked> = Effect.fn(
        "Workspace.installDirectory"
      )(function*(from: string, to: string) {
        const installed = yield* ifPresent(fs.lstat(to))
        if (Option.isSome(installed) && installed.value.type !== "Directory") {
          return yield* new ProfileInstallBlocked({ bundled: from, installed: to, bundledIs: "directory" })
        }
        if (Option.isNone(installed)) yield* fs.makeDirectory(to, { recursive: true })
        for (const entry of yield* fs.readDirectoryEntries(from)) {
          if (isToolLitter(entry.name)) continue
          const placed = { from: join(from, entry.name), to: join(to, entry.name) }
          if (entry.type === "Directory") yield* installDirectory(placed.from, placed.to)
          else yield* installUnlessPresent(entry, placed)
        }
        if (Option.isNone(installed)) yield* fs.chmod(to, (yield* fs.stat(from)).mode & PERMISSION_BITS)
      })

      const installMissingBundledProfiles = installDirectory(bundled, catalog)

      const writeConfigTemplateUnlessPresent = Effect.catchIf(
        fs.writeFileString(join(home, CONFIG_FILE), template, { flag: "wx", mode: OWNER_ONLY_FILE }),
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void
      )

      const init = Effect.gen(function*() {
        yield* fs.makeDirectory(home, { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        yield* fs.makeDirectory(join(home, "runs"), { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        yield* fs.makeDirectory(catalog, { recursive: true, mode: OWNER_ONLY_DIRECTORY })
        yield* installMissingBundledProfiles
        yield* writeConfigTemplateUnlessPresent
      }).pipe(failInSystemWords, Effect.withSpan("Workspace.init"))

      const requireCatalog = Effect.gen(function*() {
        const info = yield* ifPresent(fs.lstat(catalog))
        if (Option.isNone(info)) {
          return yield* new ConfigError({ message: `No profile catalog at ${catalog}. Run ultrafuzz init to install bundled profiles.` })
        }
        if (info.value.type !== "Directory") return yield* new ConfigError({ message: `Profile catalog is not a directory: ${catalog}` })
      })

      const loadConfig = Effect.gen(function*() {
        const path = join(home, CONFIG_FILE)
        const toml = yield* Effect.catchIf(fs.readFileString(path), isMissing, () =>
          Effect.fail(new ConfigError({ message: `No config at ${path}. Run ultrafuzz init first.` })))
        const outcomeOfLaterChecks = yield* checkedBeforeProfileCatalog(toml)
        yield* requireCatalog
        return yield* Effect.fromResult(outcomeOfLaterChecks)
      }).pipe(failInSystemWords, Effect.withSpan("Workspace.loadConfig"))

      return Workspace.of({ init, loadConfig })
    })
  )
}
