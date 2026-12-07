import { Schema, type Types } from "effect"
import { ProgramBuild } from "./build"
import { AUTH_MODES, type AuthMode, PROVIDERS } from "./routes"

export const VERSION = "0.2.0-experimental"

export const HARNESSES = ["claude-code", "opencode", "codex"] as const
export const Harness = Schema.Literals(HARNESSES)
export type Harness = typeof Harness.Type

export const EXECUTORS = ["docker", "modal"] as const
export const ExecutorName = Schema.Literals(EXECUTORS)
export type ExecutorName = typeof ExecutorName.Type

export const RunId = Schema.String.check(Schema.isPattern(/^\d{8}-\d{6}-[a-f0-9]{8}$/))
export type RunId = typeof RunId.Type
export const isRunId = Schema.is(RunId)

export const SIMPLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const GITHUB_OWNER_AND_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

type Untransformed<S extends Schema.Constraint> = [S["Type"]] extends [S["Encoded"]] ? ([S["Encoded"]] extends [S["Type"]] ? S : never) : never

export const checked = <S extends Schema.Constraint>(schema: Untransformed<S>) => {
  const conforms = Schema.is(schema)
  return (stored: unknown): stored is Types.DeepMutable<S["Type"]> => conforms(stored)
}

export const ExecutorResources = Schema.Struct({
  cpu: Schema.Finite,
  memory_mib: Schema.Finite,
  timeout_seconds: Schema.Finite,
  image: Schema.optional(Schema.String)
})
export type ExecutorResources = typeof ExecutorResources.Type

const ExecutorHandles = {
  ...ExecutorResources.fields,
  volume_name: Schema.String,
  runtime_id: Schema.NullOr(Schema.String)
}

export const ExecutorRecord = Schema.Union([
  Schema.Struct({
    ...ExecutorHandles,
    name: Schema.Literal("modal"),
    app: Schema.String,
    environment: Schema.optional(Schema.String),
    volume_id: Schema.optional(Schema.String)
  }),
  Schema.Struct({ ...ExecutorHandles, name: Schema.Literal("docker"), container_name: Schema.String })
])
export type ExecutorRecord = Types.DeepMutable<typeof ExecutorRecord.Type>

export const InputRecord = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  sha256: Schema.String,
  source_run: Schema.optional(Schema.String)
})
export type InputRecord = Types.DeepMutable<typeof InputRecord.Type>

const CountOrUnknown = Schema.NullOr(Schema.Finite)

export const Usage = Schema.Struct({
  input_tokens: CountOrUnknown,
  uncached_input_tokens: Schema.optional(CountOrUnknown),
  cached_input_tokens: Schema.optional(CountOrUnknown),
  cache_write_input_tokens: Schema.optional(CountOrUnknown),
  output_tokens: CountOrUnknown,
  reasoning_output_tokens: Schema.optional(CountOrUnknown),
  cost_usd: Schema.NullOr(Schema.Finite),
  cost_provenance: Schema.String
})
export type Usage = Types.DeepMutable<typeof Usage.Type>

const HarnessEnd = Schema.Literals(["completed", "error", "timeout"])
export type HarnessEnd = typeof HarnessEnd.Type

export const Continuation = Schema.Struct({
  trigger: Schema.Literal("missing-report"),
  sent_at: Schema.String,
  minutes_left: Schema.Finite,
  exit_code: Schema.NullOr(Schema.Finite),
  report_after: Schema.Boolean,
  initial_end: Schema.optional(HarnessEnd),
  initial_exit_code: Schema.optional(Schema.NullOr(Schema.Finite))
})
export type Continuation = Types.DeepMutable<typeof Continuation.Type>

export const Collection = Schema.Struct({
  state: Schema.Literals(["pending", "collected", "failed"]),
  path: Schema.NullOr(Schema.String),
  report: Schema.NullOr(Schema.String),
  error: Schema.optional(Schema.String)
})
export type Collection = Types.DeepMutable<typeof Collection.Type>

const Publication = Schema.Struct({
  state: Schema.Literals(["disabled", "pending", "published", "failed"]),
  repository: Schema.NullOr(Schema.String),
  branch: Schema.String,
  path: Schema.String,
  pr_url: Schema.NullOr(Schema.String),
  error: Schema.optional(Schema.String)
})

const CleanedResource = Schema.Struct({
  kind: Schema.Literals(["modal-volume", "docker-volume", "docker-container"]),
  name: Schema.String,
  id: Schema.NullOr(Schema.String),
  outcome: Schema.Literals(["deleted", "absent", "retained"]),
  error: Schema.optional(Schema.String)
})

const Cleanup = Schema.Struct({
  state: Schema.Literals(["deleted", "failed"]),
  attempted_at: Schema.String,
  deleted_at: Schema.NullOr(Schema.String),
  retention_days: Schema.Finite,
  resources: Schema.Array(CleanedResource),
  error: Schema.optional(Schema.String)
})

const HostOwnedRunFields = Schema.Struct({
  unknown_since: Schema.optional(Schema.NullOr(Schema.String)),
  unrecorded: Schema.optional(Schema.Boolean),
  cleanup: Schema.optional(Cleanup)
})

export const RunBuild = Schema.Struct({
  command_line: ProgramBuild,
  worker_sha256: Schema.String,
  worker: Schema.optional(ProgramBuild)
})
export type RunBuild = Types.DeepMutable<typeof RunBuild.Type>
export const isRunBuild = checked(RunBuild)

export const RunRecord = Schema.Struct({
  schema: Schema.Literal("ultrafuzz.run.v2"),
  id: RunId,
  label: Schema.String,
  ultrafuzz_version: Schema.String,
  source: Schema.Struct({ repository: Schema.String, commit: Schema.String, scope: Schema.optional(Schema.String) }),
  profile: Schema.Struct({ name: Schema.String, sha256: Schema.String }),
  harness: Schema.Struct({
    name: Harness,
    version: Schema.optional(Schema.String),
    model: Schema.String,
    effort: Schema.optional(Schema.String),
    provider: Schema.optional(Schema.Literals(PROVIDERS)),
    auth: Schema.optional(Schema.Literals(AUTH_MODES))
  }),
  state: Schema.Literals(["prepared", "launching", "running", "finished"]),
  status: Schema.Literals(["pending", "succeeded", "failed"]),
  end: Schema.NullOr(Schema.Literals([...HarnessEnd.literals, "cancelled", "lost"])),
  exit_code: Schema.NullOr(Schema.Finite),
  created_at: Schema.String,
  started_at: Schema.NullOr(Schema.String),
  finished_at: Schema.NullOr(Schema.String),
  last_observed_at: Schema.NullOr(Schema.String),
  ...HostOwnedRunFields.fields,
  session_id: Schema.NullOr(Schema.String),
  continuation: Schema.NullOr(Continuation),
  continuation_skipped: Schema.optional(Schema.Literals(["no-session", "cancelled", "insufficient-time"])),
  inputs: Schema.Array(InputRecord),
  omitted: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  redactions: Schema.optional(Schema.Finite),
  prompt_redactions: Schema.optional(Schema.Finite),
  usage: Usage,
  executor: ExecutorRecord,
  collection: Collection,
  publication: Publication,
  ultrafuzz_build: Schema.optional(RunBuild),
  error: Schema.optional(Schema.String)
})
export type RunRecord = Types.DeepMutable<typeof RunRecord.Type>

export const WorkerJob = Schema.Struct({
  record: RunRecord,
  deadline_at: Schema.String,
  workspace: Schema.String,
  output_dir: Schema.String,
  profile_dir: Schema.String,
  reference_dir: Schema.String,
  prompt_path: Schema.String
})
export type WorkerJob = Types.DeepMutable<typeof WorkerJob.Type>

export interface LaunchInput {
  readonly name: string
  readonly path?: string | undefined
  readonly repository?: string | undefined
  readonly revision?: string | undefined
}

export interface LaunchOptions {
  readonly repository: string
  readonly label: string
  readonly audit_profile?: string | undefined
  readonly executor?: ExecutorName | undefined
  readonly revision?: string | undefined
  readonly publish?: boolean | undefined
  readonly harness?: Harness | undefined
  readonly auth?: AuthMode | undefined
  readonly model?: string | undefined
  readonly effort?: string | undefined
  readonly properties?: string | undefined
  readonly key_env?: string | undefined
  readonly inputs?: ReadonlyArray<LaunchInput> | undefined
  readonly timeout_seconds?: number | undefined
}
