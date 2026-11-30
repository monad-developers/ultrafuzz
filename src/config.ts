import { dirname, join, resolve } from "node:path"
import { Context, Effect, FileSystem, Layer, Option, type PlatformError, Schema, SchemaGetter, SchemaIssue } from "effect"
import { parse } from "smol-toml"
import { failInSystemWords, type FileSystemFailure, ifPresent, isMissing } from "./files"
import { WorkspaceHome } from "./home"
import { catalogOfWorkspace, isToolLitter } from "./profiles"
import { EXECUTORS, type ExecutorName, HARNESSES, VERSION } from "./types"

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", { message: Schema.String }) {}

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

const ResultsRepository = text().pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/, { message: must("a GitHub owner/name") })),
    { decode: SchemaGetter.transform(withoutGitHubAddress), encode: SchemaGetter.passthrough() }
  )
)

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

const sentenceOfFirstFault = (issue: SchemaIssue.Issue): string => {
  const faults = flattened(issue).issues.map((fault) => ({ message: fault.message, path: (fault.path ?? []).map(String) }))
  const first = faults[0]
  if (first === undefined) return "Config is invalid."
  if (first.message !== UNEXPECTED_KEY) return `Config ${first.path.join(".") || "root"} ${first.message}`
  const parent = first.path.slice(0, -1).join(".")
  if (parent === "repositories") return `Invalid repository alias: ${first.path.at(-1)}`
  const unknown = faults.filter((fault) => fault.message === UNEXPECTED_KEY && fault.path.slice(0, -1).join(".") === parent).map((fault) => fault.path.at(-1))
  return `Unknown config ${parent || "root"} field: ${unknown.join(", ")}`
}

const defaultExecutor = (tables: { readonly docker?: unknown; readonly modal?: unknown }): ExecutorName =>
  tables.modal !== undefined && tables.docker === undefined ? "modal" : "docker"

const withoutInheritedKeys = <V>(entries: Readonly<Record<string, V>>): Readonly<Record<string, V>> => Object.assign(Object.create(null), entries)

const withSelectedExecutor = (file: ConfigFile): Effect.Effect<Config, ConfigError> => {
  const executor = file.defaults.executor ?? defaultExecutor(file)
  if (file[executor] === undefined) {
    return Effect.fail(
      new ConfigError({
        message: `Config has no [${executor}] table, but defaults.executor is "${executor}". Add a [${executor}] table, or set executor under [defaults] to a configured executor.`
      })
    )
  }
  return Effect.succeed({ ...file, defaults: { executor, ...file.defaults }, repositories: withoutInheritedKeys(file.repositories) })
}

const inWordsOfParser = (cause: unknown): ConfigError => new ConfigError({ message: cause instanceof Error ? cause.message : String(cause) })

const configOf = Effect.fn("Workspace.configOf")(function*(toml: string) {
  const document = yield* Effect.try({ try: (): unknown => parse(toml), catch: inWordsOfParser })
  const file = yield* Effect.catchTag(decodeConfigFile(document), "SchemaError", (error) =>
    Effect.fail(new ConfigError({ message: sentenceOfFirstFault(error.issue) })))
  return yield* withSelectedExecutor(file)
})

export class Workspace extends Context.Service<Workspace, {
  readonly init: Effect.Effect<void, FileSystemFailure>
  readonly loadConfig: Effect.Effect<Config, ConfigError | FileSystemFailure>
}>()("ultrafuzz/Workspace") {
  static readonly layer = Layer.effect(
    Workspace,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const home = yield* WorkspaceHome
      const bundled = yield* BundledProfiles
      const catalog = catalogOfWorkspace(home)

      const installMissing: (from: string, to: string) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fn("Workspace.installMissing")(
        function*(from: string, to: string) {
          for (const entry of yield* fs.readDirectoryEntries(from)) {
            if (isToolLitter(entry.name)) continue
            const source = join(from, entry.name)
            const target = join(to, entry.name)
            const present = yield* fs.exists(target)
            if (entry.type === "Directory") {
              if (!present) yield* fs.makeDirectory(target, { recursive: true })
              yield* installMissing(source, target)
              if (!present) yield* fs.chmod(target, (yield* fs.stat(source)).mode & PERMISSION_BITS)
            } else if (present) {
              continue
            } else if (entry.type === "File") {
              yield* fs.copyFile(source, target)
            } else if (entry.type === "SymbolicLink") {
              yield* fs.symlink(resolve(dirname(source), yield* fs.readLink(source)), target)
            }
          }
        }
      )

      const installMissingBundledProfiles = installMissing(bundled, catalog)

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
        const config = yield* configOf(toml)
        yield* requireCatalog
        return config
      }).pipe(failInSystemWords, Effect.withSpan("Workspace.loadConfig"))

      return Workspace.of({ init, loadConfig })
    })
  )
}
