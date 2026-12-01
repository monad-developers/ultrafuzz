import { Schema, type Types } from "effect"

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
  Schema.Struct({ ...ExecutorHandles, name: Schema.Literal("modal"), app: Schema.String, environment: Schema.optional(Schema.String) }),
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

export const Usage = Schema.Struct({
  input_tokens: Schema.NullOr(Schema.Finite),
  output_tokens: Schema.NullOr(Schema.Finite),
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

export const Publication = Schema.Struct({
  state: Schema.Literals(["disabled", "pending", "published", "failed"]),
  repository: Schema.NullOr(Schema.String),
  branch: Schema.String,
  path: Schema.String,
  pr_url: Schema.NullOr(Schema.String),
  error: Schema.optional(Schema.String)
})
export type Publication = Types.DeepMutable<typeof Publication.Type>

export const HostOwnedRunFields = Schema.Struct({
  unknown_since: Schema.optional(Schema.NullOr(Schema.String)),
  unrecorded: Schema.optional(Schema.Boolean)
})
export type HostOwnedRunFields = Types.DeepMutable<typeof HostOwnedRunFields.Type>

export const RunRecord = Schema.Struct({
  schema: Schema.Literal("ultrafuzz.run.v2"),
  id: RunId,
  label: Schema.String,
  ultrafuzz_version: Schema.String,
  source: Schema.Struct({ repository: Schema.String, commit: Schema.String, scope: Schema.optional(Schema.String) }),
  profile: Schema.Struct({ name: Schema.String, sha256: Schema.String }),
  harness: Schema.Struct({ name: Harness, version: Schema.optional(Schema.String), model: Schema.String, effort: Schema.optional(Schema.String) }),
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
  inputs: Schema.Array(InputRecord),
  omitted: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  redactions: Schema.optional(Schema.Finite),
  usage: Usage,
  executor: ExecutorRecord,
  collection: Collection,
  publication: Publication,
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

export const LaunchInput = Schema.Struct({
  name: Schema.String,
  path: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
  revision: Schema.optional(Schema.String)
})
export type LaunchInput = Types.DeepMutable<typeof LaunchInput.Type>

export const LaunchOptions = Schema.Struct({
  repository: Schema.String,
  label: Schema.String,
  audit_profile: Schema.optional(Schema.String),
  executor: Schema.optional(ExecutorName),
  revision: Schema.optional(Schema.String),
  publish: Schema.optional(Schema.Boolean),
  harness: Schema.optional(Harness),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  properties: Schema.optional(Schema.String),
  key_env: Schema.optional(Schema.String),
  inputs: Schema.optional(Schema.Array(LaunchInput)),
  timeout_seconds: Schema.optional(Schema.Finite)
})
export type LaunchOptions = Types.DeepMutable<typeof LaunchOptions.Type>

const absentOrNullOr = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema))

const checkedByTheLaunch = Schema.optional(Schema.Unknown)

export const LaunchRequest = Schema.Struct({
  repository: absentOrNullOr(Schema.String),
  label: absentOrNullOr(Schema.String),
  audit_profile: absentOrNullOr(Schema.String),
  executor: checkedByTheLaunch,
  revision: absentOrNullOr(Schema.String),
  publish: checkedByTheLaunch,
  harness: checkedByTheLaunch,
  model: absentOrNullOr(Schema.String),
  effort: absentOrNullOr(Schema.String),
  properties: absentOrNullOr(Schema.String),
  key_env: absentOrNullOr(Schema.String),
  inputs: absentOrNullOr(Schema.Array(Schema.Struct({
    name: Schema.String,
    path: absentOrNullOr(Schema.String),
    repository: absentOrNullOr(Schema.String),
    revision: absentOrNullOr(Schema.String)
  }))),
  timeout_seconds: checkedByTheLaunch
})
export type LaunchRequest = typeof LaunchRequest.Type
