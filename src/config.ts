import { dirname, join, resolve } from "node:path"
import { absurd, Context, Effect, FileSystem, Layer, Option, Order, type PlatformError, Predicate, Result, Schema, SchemaGetter, SchemaIssue } from "effect"
import { parse } from "smol-toml"
import { byName, failInSystemWords, type FileSystemFailure, ifPresent, isMissing, OWNER_ONLY_DIRECTORY, OWNER_ONLY_FILE, textWithByteOrderMarkKept } from "./files"
import { WorkspaceHome } from "./home"
import { catalogOfWorkspace, isToolLitter } from "./profiles"
import { AUTH_MODES, type CredentialSource } from "./routes"
import { sentenceOf } from "./thrown"
import { ENVIRONMENT_VARIABLE_NAME, EXECUTORS, type ExecutorName, GITHUB_OWNER_AND_NAME, HARNESSES, SIMPLE_NAME, VERSION } from "./types"

class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", { message: Schema.String }) {}

export const BundledProfiles = Context.Reference<string>("ultrafuzz/BundledProfiles", {
  defaultValue: () => resolve(import.meta.dir, "../profiles")
})

const CONFIG_FILE = "ultrafuzz.toml"
const PERMISSION_BITS = 0o7777
const AUDIT_PROFILE_WHEN_OMITTED = "v2/pareto"
const RETENTION_DAYS_WHEN_OMITTED = 7

const template = `# Ultrafuzz ${VERSION} — global configuration
# Experimental release: live runs have completed only with OpenCode on Modal.
# Credentials remain in environment variables, never in this file.

[defaults]
executor = "docker" # "docker" or "modal". Pass --executor at launch to override it for one run.
# The harness selects the provider: "opencode" runs OpenRouter models, "codex" runs OpenAI models,
# "claude-code" runs Anthropic models.
harness = "opencode"
# The model ID in the form of the provider of the harness: vendor/model for OpenRouter,
# and the name that the OpenAI API or the Anthropic API gives the model. --model at launch overrides it.
model = ""
audit_profile = "v2/pareto" # The default profile. "ultrafuzz profiles" lists the others.
# effort = "high"
# auth = "api-key" # How the harness signs in to its provider. "api-key" is the default.
# "subscription" runs "claude-code" on a Claude subscription, with the token that token_env names,
# and "codex" on a ChatGPT subscription, with the login file that auth_file names.

# Runs on the local Docker Engine. No cloud account is needed.
[docker]
cpu = 8
memory_mib = 65536
timeout_seconds = 21600
# image = "ultrafuzz-worker:0.2.0"

# Used only when the executor is "modal". It needs Modal credentials.
# Modal bills cpu as physical cores. The sandbox shows that number of CPUs.
# cpu and memory_mib are both the reservation and the limit.
# A run on Modal gets 86100 seconds at most; a larger timeout_seconds is lowered to that.
[modal]
app = "ultrafuzz"
cpu = 8
memory_mib = 65536
timeout_seconds = 86100
# environment = "main"
# image = "your-registry/ultrafuzz:0.2.0"

# Each table names the environment variable that holds the API key of one provider.
# A launch reads only the variable of the provider of its harness, and only that key reaches the run.
# Ultrafuzz sets no spending limit: use a key that has a spending limit at the provider.

# Used by the harness "opencode".
[openrouter]
key_env = "OPENROUTER_API_KEY"

# Used by the harness "codex". auth_file names the login file of the Codex CLI on this machine,
# for runs with the auth mode "subscription". Ultrafuzz reads the file and never writes it.
[openai]
key_env = "OPENAI_API_KEY"
# auth_file = "~/.codex/auth.json"

# Used by the harness "claude-code". token_env names the variable that holds a token from "claude setup-token",
# for runs with the auth mode "subscription". Ultrafuzz does not renew the token.
[anthropic]
key_env = "ANTHROPIC_API_KEY"
# token_env = "CLAUDE_CODE_OAUTH_TOKEN"

# Add one entry per target. The report is always collected to this machine.
# [repositories.example]
# url = "https://github.com/your-org/your-project"
# scope = "contracts/"
# revision = "a commit, tag or branch" # Optional. The default branch is used without it.
# Optional: a private GitHub repository for runs launched with --publish.
# results_repository = "your-org/audit-results"

# The cleanup command removes the store of a run at the executor this many days after the run ended.
# The local report stays. Without this table the period is 7 days.
# [retention]
# days = 7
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

const withoutGitSuffix = (path: string): string => path.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "")

const withoutGitHubAddress = (repository: string): string => withoutGitSuffix(repository.replace(/^https:\/\/github\.com\//, ""))

const GITHUB_HOSTS: ReadonlySet<string> = new Set(["github.com", "www.github.com", "ssh.github.com"])
const PROTOCOLS_OF_GITHUB = ["https:", "http:", "ssh:"]
const SCP_ADDRESS = /^[^@/:]+@([^/:]+):(.+)$/

const ownerAndName = (path: string): string | undefined => {
  const name = withoutGitSuffix(path.toLowerCase())
  return GITHUB_OWNER_AND_NAME.test(name) ? name : undefined
}

const ownerAndNameOn = (host: string, path: string): string | undefined =>
  GITHUB_HOSTS.has(host.toLowerCase().replace(/\.$/, "")) ? ownerAndName(path.replace(/^\/+/, "")) : undefined

export const gitHubIdentity = (address: string): string | undefined => {
  const plain = ownerAndName(address)
  if (plain !== undefined) return plain
  const scp = SCP_ADDRESS.exec(address)
  if (scp !== null) return ownerAndNameOn(scp[1] ?? "", scp[2] ?? "")
  if (!URL.canParse(address)) return undefined
  const url = new URL(address)
  return PROTOCOLS_OF_GITHUB.includes(url.protocol) ? ownerAndNameOn(url.hostname, url.pathname) : undefined
}

const hasNoUserButGit = (url: URL): boolean => url.password === "" && (url.username === "" || url.username === "git")

export const withoutUserInformation = (address: string): string => {
  if (!URL.canParse(address)) return address.replace(/^(?!git@)[^/@]*@/, "")
  const url = new URL(address)
  return hasNoUserButGit(url) ? address : Object.assign(url, { username: "", password: "" }).href
}

const isGitHubOwnerAndName = (repository: string): boolean =>
  GITHUB_OWNER_AND_NAME.test(withoutGitHubAddress(repository))

const ResultsRepository = text()
  .check(Schema.makeFilter(isGitHubOwnerAndName, { message: must("a GitHub owner/name") }))
  .pipe(Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(withoutGitHubAddress), encode: SchemaGetter.passthrough() }))

const Repository = Schema.Struct({
  url: needed(text(), "a non-empty string"),
  results_repository: Schema.optionalKey(ResultsRepository),
  scope: Schema.optionalKey(text()),
  revision: Schema.optionalKey(text())
}).annotate(table)

const RepositoryAlias = Schema.String.check(Schema.isPattern(SIMPLE_NAME))

const variableName = text().check(Schema.isPattern(ENVIRONMENT_VARIABLE_NAME, { message: "must name an environment variable." }))

const keySource = Schema.optionalKey(Schema.Struct({ key_env: needed(variableName, "a non-empty string") }).annotate(table))

const namesAKeyOrAToken = Schema.makeFilter((source: { readonly key_env?: string; readonly token_env?: string }) =>
  source.key_env === undefined && source.token_env === undefined ? { path: ["key_env"], issue: must("a non-empty string") } : undefined
)

const keyOrTokenSource = Schema.optionalKey(
  Schema.Struct({ key_env: Schema.optionalKey(variableName), token_env: Schema.optionalKey(variableName) }).annotate(table).check(namesAKeyOrAToken)
)

const ABSOLUTE_OR_BELOW_HOME = /^(?:~\/|\/)[^/]/

const loginFilePath = text().check(Schema.isPattern(ABSOLUTE_OR_BELOW_HOME, { message: "must be an absolute path or a path that starts with ~/." }))

const namesAKeyOrALoginFile = Schema.makeFilter((source: { readonly key_env?: string; readonly auth_file?: string }) =>
  source.key_env === undefined && source.auth_file === undefined ? { path: ["key_env"], issue: must("a non-empty string") } : undefined
)

const keyOrLoginFileSource = Schema.optionalKey(
  Schema.Struct({ key_env: Schema.optionalKey(variableName), auth_file: Schema.optionalKey(loginFilePath) }).annotate(table).check(namesAKeyOrALoginFile)
)

const ConfigFile = Schema.Struct({
  defaults: needed(
    Schema.Struct({
      executor: Schema.optionalKey(oneOf(EXECUTORS)),
      harness: needed(oneOf(HARNESSES), `one of ${HARNESSES.join(", ")}`),
      model: needed(Schema.String.annotate({ message: must("a string") }), "a string"),
      effort: Schema.optionalKey(text()),
      audit_profile: text().pipe(Schema.withDecodingDefaultKey(Effect.succeed(AUDIT_PROFILE_WHEN_OMITTED))),
      auth: Schema.optionalKey(oneOf(AUTH_MODES))
    }).annotate(table),
    "a TOML table"
  ),
  docker: Schema.optionalKey(Schema.Struct(resources).annotate(table)),
  modal: Schema.optionalKey(
    Schema.Struct({ ...resources, app: needed(text(), "a non-empty string"), environment: Schema.optionalKey(text()) }).annotate(table)
  ),
  openrouter: keySource,
  openai: keyOrLoginFileSource,
  anthropic: keyOrTokenSource,
  repositories: Schema.Record(RepositoryAlias, Repository).annotate(table).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  retention: Schema.Struct({
    days: positive("a positive number").pipe(Schema.withDecodingDefaultKey(Effect.succeed(RETENTION_DAYS_WHEN_OMITTED)))
  }).annotate(table).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ days: RETENTION_DAYS_WHEN_OMITTED })))
}).annotate(table)

type ConfigFile = typeof ConfigFile.Type

export interface Config {
  readonly defaults: ConfigFile["defaults"] & { readonly executor: ExecutorName }
  readonly docker?: ConfigFile["docker"] | undefined
  readonly modal?: ConfigFile["modal"] | undefined
  readonly openrouter?: ConfigFile["openrouter"] | undefined
  readonly openai?: ConfigFile["openai"] | undefined
  readonly anthropic?: ConfigFile["anthropic"] | undefined
  readonly repositories: ConfigFile["repositories"]
  readonly retention: ConfigFile["retention"]
}

export const variableNamedBy = (config: Config, source: CredentialSource): string | undefined => {
  switch (source.key) {
    case "key_env":
      return config[source.table]?.key_env
    case "token_env":
      return config[source.table]?.token_env
    case "auth_file":
      return undefined
    default:
      return absurd(source)
  }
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

const sentenceOfFault = (fault: SchemaFault, all: ReadonlyArray<SchemaFault>): string => {
  if (fault.message !== UNEXPECTED_KEY) return `Config ${fault.path.join(".") || "root"} ${fault.message}`
  const parent = fault.path.slice(0, -1).join(".")
  if (parent === "repositories") return `Invalid repository alias: ${fault.path.at(-1)}`
  const unknown = all.filter((other) => other.message === UNEXPECTED_KEY && other.path.slice(0, -1).join(".") === parent).map((other) => other.path.at(-1))
  return `Unknown config ${parent || "root"} field: ${unknown.join(", ")}`
}

const SELECTED_EXECUTOR_TABLE = "table of the selected executor"

const RESULTS_NOT_AUDITED = "results repository that no table audits"

const CHECKED_BEFORE_REPOSITORIES = [
  "?",
  "defaults",
  "openrouter",
  "openai",
  "anthropic",
  "defaults.?",
  "openrouter.?",
  "openai.?",
  "anthropic.?",
  "defaults.harness",
  "defaults.auth",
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

const CHECKED_PER_REPOSITORY = [
  "repositories.?",
  "repositories.*",
  "repositories.*.?",
  "repositories.*.results_repository",
  "repositories.*.url",
  "repositories.*.scope",
  "repositories.*.revision",
  RESULTS_NOT_AUDITED
]

const CHECKED_AFTER_REPOSITORIES = ["openrouter.key_env", "openai.key_env", "anthropic.key_env", "anthropic.token_env", "openai.auth_file"]

const CHECKED_AFTER_PROFILE_CATALOG = ["defaults.model", "defaults.effort", "defaults.audit_profile", "modal.app", "modal.environment"]

const CHECKED_LAST = ["retention", "retention.?", "retention.days"]

const FROZEN_CHECK_ORDER = [
  CHECKED_BEFORE_REPOSITORIES,
  CHECKED_PER_REPOSITORY,
  CHECKED_AFTER_REPOSITORIES,
  CHECKED_AFTER_PROFILE_CATALOG,
  CHECKED_LAST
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
  const phase = FROZEN_CHECK_ORDER.findIndex((places) => places.includes(place))
  const places = FROZEN_CHECK_ORDER[phase]
  if (places === undefined) return [FROZEN_CHECK_ORDER.length, 0, 0, among.emitted]
  return [phase, places === CHECKED_PER_REPOSITORY ? among.repository : 0, places.indexOf(place), among.emitted]
}

const isCheckedAfterProfileCatalog = (fault: Fault): boolean => fault.checked[0] >= FROZEN_CHECK_ORDER.indexOf(CHECKED_AFTER_PROFILE_CATALOG)

const inCheckOrder = Order.mapInput(Order.Tuple([Order.Number, Order.Number, Order.Number, Order.Number]), (fault: Fault) => fault.checked)

const aliasesInFileOrder = (document: unknown): ReadonlyArray<string> =>
  Predicate.hasProperty(document, "repositories") && Predicate.isObject(document.repositories) ? Object.keys(document.repositories) : []

const faultsOfSchema = (issue: SchemaIssue.Issue, document: unknown): ReadonlyArray<Fault> => {
  const aliases = aliasesInFileOrder(document)
  const faults = flattened(issue).issues.map((fault) => ({ message: fault.message, path: (fault.path ?? []).map(String) }))
  return faults.map((fault, emitted) => ({
    checked: positionOf(placeOf(fault), { repository: aliases.indexOf(fault.path[1] ?? ""), emitted }),
    sentence: sentenceOfFault(fault, faults)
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

const tablesInFileOrder = (document: unknown): ReadonlyArray<readonly [alias: string, table: unknown]> =>
  Predicate.hasProperty(document, "repositories") && Predicate.isObject(document.repositories) ? Object.entries(document.repositories) : []

const textAt = (table: unknown, key: string): string | undefined => {
  const value = Predicate.hasProperty(table, key) ? table[key] : undefined
  return Predicate.isString(value) ? value : undefined
}

const faultsOfAuditedResults = (document: unknown): ReadonlyArray<Fault> => {
  const tables = tablesInFileOrder(document)
  return tables.flatMap(([alias, table], repository) => {
    const results = textAt(table, "results_repository")
    const identity = gitHubIdentity(results ?? "")
    if (results === undefined || identity === undefined) return []
    return tables
      .filter(([, audited]) => gitHubIdentity(textAt(audited, "url") ?? "") === identity)
      .slice(0, 1)
      .map(([audited, auditedTable]) => ({
        checked: positionOf(RESULTS_NOT_AUDITED, { repository, emitted: 0 }),
        sentence:
          `Config repositories.${alias}.results_repository is ${results}, the audited repository of repositories.${audited} (${withoutUserInformation(textAt(auditedTable, "url") ?? "")}). Set it to a private repository that no repository in ultrafuzz.toml audits.`
      }))
  })
}

const withoutInheritedKeys = <V>(entries: Readonly<Record<string, V>>): Readonly<Record<string, V>> => Object.assign(Object.create(null), entries)

const withSelectedExecutor = (file: ConfigFile): Config => ({
  ...file,
  defaults: { executor: selectedExecutor(file), ...file.defaults },
  repositories: withoutInheritedKeys(file.repositories)
})

const inWordsOfParser = (cause: unknown): ConfigError => new ConfigError({ message: sentenceOf(cause) })

const checkedBeforeProfileCatalog = Effect.fn("Workspace.checkedBeforeProfileCatalog")(function*(toml: string) {
  const document = yield* Effect.try({ try: (): unknown => parse(toml), catch: inWordsOfParser })
  const decoded = yield* Effect.result(decodeConfigFile(document))
  const faults = [
    ...(Result.isFailure(decoded) ? faultsOfSchema(decoded.failure.issue, document) : []),
    ...faultOfMissingSelectedTable(document),
    ...faultsOfAuditedResults(document)
  ]
  const first = faults.sort(inCheckOrder)[0]
  if (first === undefined && Result.isSuccess(decoded)) return Result.succeed(withSelectedExecutor(decoded.success))
  const refusal = new ConfigError({ message: first?.sentence ?? "Config is invalid." })
  if (first !== undefined && isCheckedAfterProfileCatalog(first)) return Result.fail(refusal)
  return yield* refusal
})

export class Workspace extends Context.Service<Workspace, {
  readonly init: Effect.Effect<void, ConfigError | FileSystemFailure>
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
          return yield* new ConfigError({
            message:
              `Cannot overwrite directory with non-directory: cp returned ENOTDIR (cannot overwrite directory ${placed.to} with non-directory ${placed.from}) ${placed.to}`
          })
        }
        if (entry.type === "File") yield* fs.copyFile(placed.from, placed.to)
        else if (entry.type === "SymbolicLink") yield* fs.symlink(resolve(dirname(placed.from), yield* fs.readLink(placed.from)), placed.to)
      })

      const installDirectory: (from: string, to: string) => Effect.Effect<void, PlatformError.PlatformError | ConfigError> = Effect.fn(
        "Workspace.installDirectory"
      )(function*(from: string, to: string) {
        const installed = yield* ifPresent(fs.lstat(to))
        if (Option.isSome(installed) && installed.value.type !== "Directory") {
          return yield* new ConfigError({
            message: `Cannot overwrite non-directory with directory: cp returned EISDIR (cannot overwrite non-directory ${to} with directory ${from}) ${to}`
          })
        }
        if (Option.isNone(installed)) yield* fs.makeDirectory(to, { recursive: true })
        for (const entry of [...(yield* fs.readDirectoryEntries(from))].sort(byName)) {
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
        const bytes = yield* Effect.catchIf(fs.readFile(path), isMissing, () =>
          Effect.fail(new ConfigError({ message: `No config at ${path}. Run ultrafuzz init first.` })))
        const outcomeOfLaterChecks = yield* checkedBeforeProfileCatalog(textWithByteOrderMarkKept(bytes))
        yield* requireCatalog
        return yield* Effect.fromResult(outcomeOfLaterChecks)
      }).pipe(failInSystemWords, Effect.withSpan("Workspace.loadConfig"))

      return Workspace.of({ init, loadConfig })
    })
  )
}
