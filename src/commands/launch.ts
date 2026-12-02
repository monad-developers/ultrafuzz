import { Effect, type FileSystem, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { offeredOnce } from "../automatic-cleanup"
import { Engine } from "../engine"
import type { WorkspaceHome } from "../home"
import type { HostTimer } from "../host-timer"
import { emit, type OutputFormatInUse } from "../output"
import { AUTH_MODES } from "../routes"
import { EXECUTORS, HARNESSES, type LaunchOptions } from "../types"
import { ArgumentRefused, authMode, executorName, harnessName, launchInput, launchInputsOfFile, positiveInteger } from "./arguments"
import { summaryLine } from "./render"
import { engineOfCommand, switchFlag, textFlag } from "./shared"

interface LaunchArguments {
  readonly alias: Option.Option<string>
  readonly repository: Option.Option<string>
  readonly label: Option.Option<string>
  readonly profile: Option.Option<string>
  readonly executor: Option.Option<string>
  readonly revision: Option.Option<string>
  readonly publish: boolean
  readonly harness: Option.Option<string>
  readonly auth: Option.Option<string>
  readonly model: Option.Option<string>
  readonly effort: Option.Option<string>
  readonly properties: Option.Option<string>
  readonly keyEnv: Option.Option<string>
  readonly timeout: Option.Option<string>
  readonly input: ReadonlyArray<string>
  readonly inputs: Option.Option<string>
}

const refused = (message: string) => new ArgumentRefused({ message })

const namedInputs = Effect.fn("Commands.launch.namedInputs")(function*(given: LaunchArguments) {
  const inputs = yield* Effect.forEach(given.input, launchInput, { concurrency: 1 })
  const file = Option.getOrUndefined(given.inputs)
  if (file) inputs.push(...(yield* launchInputsOfFile(file)))
  if (new Set(inputs.map((input) => input.name)).size !== inputs.length) return yield* refused("Input names must be unique.")
  if (Option.getOrUndefined(given.properties) && inputs.some((input) => input.name === "properties")) {
    return yield* refused("Supply properties using either --properties or a named input, not both.")
  }
  return inputs
})

const launchRun = Effect.fn("Commands.launch")(function*(given: LaunchArguments) {
  const engine = yield* Engine
  const alias = Option.getOrUndefined(given.alias)
  const named = Option.getOrUndefined(given.repository)
  if (alias && named && alias !== named) return yield* refused("Specify the repository once.")
  const repository = named || alias
  const label = Option.getOrUndefined(given.label)
  if (!repository || !label?.trim()) return yield* refused("launch requires a repository alias and --label.")
  const harness = yield* harnessName(given.harness)
  const inputs = yield* namedInputs(given)
  const revision = Option.getOrUndefined(given.revision)
  const options: LaunchOptions = {
    repository,
    label,
    executor: yield* executorName(given.executor),
    ...(revision ? { revision } : {}),
    ...(given.publish ? { publish: true } : {}),
    audit_profile: Option.getOrUndefined(given.profile),
    harness,
    auth: yield* authMode(given.auth),
    model: Option.getOrUndefined(given.model),
    effort: Option.getOrUndefined(given.effort),
    properties: Option.getOrUndefined(given.properties),
    key_env: Option.getOrUndefined(given.keyEnv),
    timeout_seconds: Option.getOrUndefined(yield* positiveInteger("--timeout", given.timeout)),
    ...(inputs.length > 0 ? { inputs } : {})
  }
  const askedFrom = yield* Effect.context<HostTimer | FileSystem.FileSystem | WorkspaceHome | OutputFormatInUse>()
  const run = yield* engine.launch(options, Effect.provideContext(offeredOnce, askedFrom))
  yield* emit({
    command: "launch",
    fields: {
      id: run.id,
      state: run.state,
      status: run.status,
      executor: run.executor.name,
      publication: run.publication.state,
      pr_url: run.publication.pr_url
    },
    text: summaryLine(run)
  })
})

export const launch = Command.make(
  "launch",
  {
    alias: Argument.String("repository-alias").pipe(
      Argument.withDescription("The alias of a repository in the configuration. --repository is an alternative."),
      Argument.optional
    ),
    repository: textFlag({ name: "repository", value: "alias", description: "Alternative to the positional alias." }),
    label: textFlag({
      name: "label",
      value: "name",
      description: "Required. Groups repeated configurations. Letters, digits, dots, underscores and hyphens."
    }),
    profile: textFlag({
      name: "profile",
      value: "name",
      description: "Profile name, such as v2/property-specification-collaborative. The default is audit_profile in the configuration, or v2/pareto without it."
    }),
    executor: textFlag({ name: "executor", value: "name", description: `One of ${EXECUTORS.join(", ")}. The default is executor in the configuration.` }),
    revision: textFlag({
      name: "revision",
      value: "ref",
      description: "Commit, tag or branch to audit. The default is revision of the repository in the configuration, or the default branch."
    }),
    publish: switchFlag("publish", "Also open a pull request in the results repository."),
    harness: textFlag({ name: "harness", value: "name", description: `One of ${HARNESSES.join(", ")}. The default is harness in the configuration.` }),
    auth: textFlag({ name: "auth", value: "mode", description: `One of ${AUTH_MODES.join(", ")}. The default is auth in the configuration, or api-key without it.` }),
    model: textFlag({
      name: "model",
      value: "id",
      description: "Model ID in the form of the provider of the harness: vendor/model for OpenRouter. The default is model in the configuration."
    }),
    effort: textFlag({ name: "effort", value: "value", description: "Reasoning effort of the harness." }),
    properties: textFlag({ name: "properties", value: "file|run-id", description: "A property-specification report, as a file or as a collected run." }),
    keyEnv: textFlag({ name: "key-env", value: "name", description: "Environment variable that holds the key for this run." }),
    timeout: textFlag({ name: "timeout", value: "seconds", description: "Timeout for this run, from 3600 to 86400. A run on Modal gets 86100 at most." }),
    input: Flag.String("input").pipe(
      Flag.withMetavar("<name=path|JSON>"),
      Flag.withDescription(
        "A named file, directory or repository input. Repeatable. A repository input is a JSON object: {\"name\":\"reference\",\"repository\":\"https://github.com/org/repo\",\"revision\":\"main\"}"
      ),
      Flag.atLeast(0)
    ),
    inputs: textFlag({ name: "inputs", value: "file.json", description: "A JSON file with an array of input records." })
  },
  launchRun
).pipe(
  Command.withShortDescription("Start a detached run. --label is required."),
  Command.withDescription("Start a detached run of one repository. --label is required. The run continues when this command has ended."),
  Command.provide(engineOfCommand)
)
