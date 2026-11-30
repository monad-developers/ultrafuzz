import { randomBytes } from "node:crypto"
import { readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Console, Context, DateTime, Effect, FileSystem, Layer, Option, Result, Schema } from "effect"
import { environmentSecrets as knownSecrets, redactText } from "./artifacts"
import { Workspace } from "./config"
import {
  configuredExecutor,
  type ExecutorFailure,
  executorRecord,
  ExecutorRegistry,
  LaunchNotStarted,
  RUN_STORE_MOUNT,
  type UnknownExecutor
} from "./executor"
import { failInSystemWords, isNonemptyFile } from "./files"
import { WorkspaceHome } from "./home"
import type { ExecutorSource, Publisher } from "./legacy"
import { ProfileCatalog, type ProfileError } from "./profiles"
import {
  type CollectFailure,
  endedWithNothingOnExecutor,
  LOST_AFTER_UNKNOWN_MS,
  redactedSentence,
  type RegistryFailure,
  RunReconciler,
  settled,
  type StatusFailure
} from "./reconciler"
import { isRunId, RunRegistry } from "./store"
import { EXECUTORS, type ExecutorName, HARNESSES, type InputRecord, type LaunchOptions, type RunRecord, VERSION, type WorkerJob } from "./types"

const LISTED_EXCLUDED_PATHS = 50
const NAMED_EXCLUDED_PATHS = 5
const SECONDS_KEPT_FOR_CONTINUATION_AND_EXPORT = 1800

const idPattern = /^\d{8}-\d{6}-[a-f0-9]{8}$/;
const message = (error: unknown) => redactText(error instanceof Error ? error.message : String(error), knownSecrets()).text;
export { settled };
export type { Publisher };
const absent = (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; };
/** Why a status call for a run failed. A busy operation lock is normal during a long collection. */
export const failure = (id: string, error: unknown) => `Run ${id}: ${(error as NodeJS.ErrnoException).code === "ELOCKED" ? "another command is working on this run" : `the status check failed (${message(error)})`}.`;
/** A pause that an abort ends early. A timer cannot be longer than 2^31 - 1 ms: a larger value would end at once. */
const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const end = () => { clearTimeout(timer); signal?.removeEventListener("abort", end); resolve(); };
  const timer = setTimeout(end, Math.min(ms, 2 ** 31 - 1));
  signal?.addEventListener("abort", end);
});

export const LOST_AFTER = LOST_AFTER_UNKNOWN_MS;
export const WATCH_ATTEMPTS = 5;
export interface WatchEvent {
  type: "started" | "ended" | "collected" | "collection_failed" | "published" | "publication_failed" | "gave_up";
  run: RunRecord;
  /** On the failure events: the failed attempts in a row for this step of the run, and the limit. */
  attempt?: number;
  attempts?: number;
  /** On `gave_up` after status calls that failed for too long: the last failure. */
  error?: string;
}
/** `run` is null for an ID without a usable record: the registry does not have it, or its record is damaged. */
export interface WatchRow { id: string; run: RunRecord | null; gave_up: boolean }
export interface WatchOptions {
  /** Watch these runs only. Without IDs: the runs of `label`, or every run that is not settled. */
  ids?: string[];
  label?: string | undefined;
  /** The pause between cycles, in milliseconds. */
  interval?: number;
  once?: boolean;
  attempts?: number;
  /** The pause before the second attempt of a failed collection or publication, in milliseconds. Each later pause is twice as long. */
  retry?: number | undefined;
  /** A run is given up when every status call for it failed for this long, in milliseconds. */
  patience?: number;
  /** An abort ends the watch after the run that is being refreshed. */
  signal?: AbortSignal;
  on?: (event: WatchEvent) => void;
  sleep?: typeof pause;
}

export const HostEnvironment = Context.Reference<Readonly<Record<string, string | undefined>>>("ultrafuzz/HostEnvironment", {
  defaultValue: () => process.env
})

export class SourceStagingFailed extends Schema.TaggedError<SourceStagingFailed>()("SourceStagingFailed", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export interface InputToStage {
  readonly name: string
  readonly path: string
  readonly source_run?: string
}

export class SourceStaging extends Context.Service<SourceStaging, {
  readonly snapshot: (request: {
    readonly repository: string
    readonly scope: string | undefined
    readonly destination: string
    readonly revision: string | undefined
  }) => Effect.Effect<{ readonly archive: string; readonly commit: string; readonly excluded: ReadonlyArray<string> }, SourceStagingFailed>
  readonly dependency: (request: {
    readonly repository: string
    readonly revision: string | undefined
    readonly destination: string
  }) => Effect.Effect<{ readonly checkout: string }, SourceStagingFailed>
  readonly stageInputs: (inputs: ReadonlyArray<InputToStage>, destination: string) => Effect.Effect<Array<InputRecord>, SourceStagingFailed>
}>()("ultrafuzz/SourceStaging") {}

export class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", { message: Schema.String }) {}

export class LaunchStepFailed extends Schema.TaggedError<LaunchStepFailed>()("LaunchStepFailed", { message: Schema.String }) {}

export class LaunchFailed extends Schema.TaggedError<LaunchFailed>()("LaunchFailed", {
  id: Schema.String,
  detail: Schema.String,
  platformMayHaveAcceptedRun: Schema.Boolean
}) {
  override get message() {
    return `Run ${this.id}: ${this.detail}${this.platformMayHaveAcceptedRun ? " Use status to reconcile a possibly accepted launch." : ""}`
  }
}

export class CancelFoundNoRuntime extends Schema.TaggedError<CancelFoundNoRuntime>()("CancelFoundNoRuntime", {
  id: Schema.String,
  executor: Schema.String
}) {
  override get message() {
    return `Run ${this.id}: the ${this.executor} executor does not know this run, so nothing was stopped. Check the credentials and the environment of this command.`
  }
}

export class RunIdRefused extends Schema.TaggedError<RunIdRefused>()("RunIdRefused", {}) {
  override get message() {
    return "Invalid run id"
  }
}

export class RecoveryRefused extends Schema.TaggedError<RecoveryRefused>()("RecoveryRefused", { message: Schema.String }) {}

const isLabel = (label: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(label ?? "") && label !== "." && label !== ".."

const namesAnEnvironmentVariable = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)

const runIdAt = (now: DateTime.Utc, random: Uint8Array): string => {
  const stamp = DateTime.formatIso(now).replace(/[-:]/g, "")
  return `${stamp.slice(0, 8)}-${stamp.slice(9, 15)}-${Buffer.from(random).toString("hex")}`
}

const excludedSourcePathEntries = (excluded: ReadonlyArray<string>): RunRecord["omitted"] => {
  const reason = "tracked path left out of the source snapshot: it has the name of a credential store or a cache"
  const listed = excluded.slice(0, LISTED_EXCLUDED_PATHS).map((path) => ({ path: `source/${path}`, reason }))
  const rest = excluded.length - LISTED_EXCLUDED_PATHS
  if (rest <= 0) return listed
  const restReason = rest === 1
    ? "1 more tracked path was left out of the source snapshot and is not listed"
    : `${rest} more tracked paths were left out of the source snapshot and are not listed`
  return [...listed, { path: "source", reason: restReason }]
}

const excludedSourcePathsLine = (id: string, excluded: ReadonlyArray<string>): string =>
  `Run ${id}: the source snapshot leaves out ${excluded.length} tracked ${excluded.length === 1 ? "path" : "paths"} with the name of a credential store or a cache (${excluded.slice(0, NAMED_EXCLUDED_PATHS).join(", ")}${excluded.length > NAMED_EXCLUDED_PATHS ? ", ..." : ""}). The run record lists them in omitted.`

type ListFailure = Extract<RegistryFailure, { readonly _tag: "RunRecordDamaged" | "RunRegistryDamaged" | "FileSystemFailure" }>

export type LaunchFailure = LaunchRefused | LaunchFailed | ProfileError | RegistryFailure

export type CancelFailure = RegistryFailure | ExecutorFailure | UnknownExecutor | CancelFoundNoRuntime

export type RecoverFailure = RunIdRefused | RecoveryRefused | RegistryFailure | ExecutorFailure | UnknownExecutor

export class Engine extends Context.Service<Engine, {
  readonly list: Effect.Effect<Array<RunRecord>, ListFailure>
  readonly status: (id: string) => Effect.Effect<RunRecord, StatusFailure>
  readonly collect: (request: { readonly id: string; readonly downloadAgain: boolean }) => Effect.Effect<RunRecord, CollectFailure>
  readonly cancel: (id: string) => Effect.Effect<RunRecord, CancelFailure>
  readonly recover: (request?: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined }) => Effect.Effect<Array<RunRecord>, RecoverFailure>
  readonly launch: (options: LaunchOptions) => Effect.Effect<RunRecord, LaunchFailure>
}>()("ultrafuzz/Engine") {
  static readonly layerOverReconciler = Layer.effect(
    Engine,
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const absoluteHome = yield* WorkspaceHome
      const config = yield* (yield* Workspace).loadConfig
      const registry = yield* RunRegistry
      const catalog = yield* ProfileCatalog
      const executors = yield* ExecutorRegistry
      const reconciler = yield* RunReconciler
      const sources = yield* SourceStaging
      const runsDirectory = join(absoluteHome, "runs")
      const files = Effect.provideService(FileSystem.FileSystem, fs)

      const nowIso = Effect.map(DateTime.now, DateTime.formatIso)

      const usableExecutor = (name: ExecutorName) => {
        if (!EXECUTORS.includes(name)) return Result.fail(`--executor must be one of ${EXECUTORS.join(", ")}.`)
        const configured = configuredExecutor(config, name)
        return configured ? Result.succeed(configured) : Result.fail(`Executor ${name} is not configured. Add a [${name}] table to ultrafuzz.toml.`)
      }

      const cancel = Effect.fn("Engine.cancel")(function*(id: string) {
        const record = yield* registry.read(id)
        if (record.state === "finished") return record
        const executor = yield* executors.get(record.executor.name)
        const answer = yield* executor.cancel(record)
        if (answer === "runtime-unknown" && record.state === "running") return yield* new CancelFoundNoRuntime({ id, executor: record.executor.name })
        return yield* registry.update(id, (current) => current.state === "finished" ? current : { ...current, end: "cancelled" })
      })

      const keepLocalRecordOrWrite = Effect.fn("Engine.keepLocalRecordOrWrite")(function*(recovered: RunRecord) {
        yield* registry.operationOnNewRun(recovered.id)
        const existing = yield* Effect.catchTag(Effect.asSome(registry.read(recovered.id)), "RunNotFound", () => Effect.succeedNone)
        if (Option.isSome(existing)) return existing.value
        yield* registry.write(recovered)
        return recovered
      }, Effect.scoped)

      const recover = Effect.fn("Engine.recover")(function*(request: { readonly id?: string | undefined; readonly executor?: ExecutorName | undefined } = {}) {
        if (request.id && !isRunId(request.id)) return yield* new RunIdRefused()
        const usable = usableExecutor(request.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* new RecoveryRefused({ message: usable.failure })
        const executor = yield* executors.get(usable.success.name)
        const found = yield* executor.recoverRecords({ config, id: request.id })
        return yield* Effect.forEach(
          found,
          (record) => keepLocalRecordOrWrite({ ...record, collection: { state: "pending", path: null, report: null } }),
          { concurrency: 1 }
        )
      })

      const recordExcludedSourcePaths = Effect.fn("Engine.recordExcludedSourcePaths")(function*(draft: RunRecord, excluded: ReadonlyArray<string>) {
        if (excluded.length === 0) return
        draft.omitted.push(...excludedSourcePathEntries(excluded))
        yield* Console.error(excludedSourcePathsLine(draft.id, excluded))
      })

      const reportOfPropertiesRun = Effect.fn("Engine.reportOfPropertiesRun")(function*(id: string) {
        const previous = yield* reconciler.status(id)
        if (previous.state !== "finished") return yield* new LaunchStepFailed({ message: "Properties run is still active" })
        const report = previous.collection.report
        if (!report || !(yield* files(isNonemptyFile(report)))) {
          return yield* new LaunchStepFailed({ message: "Properties run has no collected report.md; collect it first." })
        }
        return { name: "properties", path: report, source_run: previous.id }
      })

      const inputsToStage = Effect.fn("Engine.inputsToStage")(function*(options: LaunchOptions, runDirectory: string) {
        const inputs: Array<InputToStage> = []
        if (options.properties) {
          inputs.push(isRunId(options.properties) ? yield* reportOfPropertiesRun(options.properties) : { name: "properties", path: resolve(options.properties) })
        }
        for (const input of options.inputs ?? []) {
          if (!!input.path === !!input.repository) return yield* new LaunchStepFailed({ message: `Input ${input.name} needs exactly one path or repository` })
          if (input.path) inputs.push({ name: input.name, path: resolve(input.path) })
          else if (input.repository) {
            const dependency = yield* sources.dependency({
              repository: input.repository,
              revision: input.revision,
              destination: join(runDirectory, `dependency-${inputs.length}`)
            })
            inputs.push({ name: input.name, path: dependency.checkout })
          }
        }
        const properties = inputs.find((input) => input.name === "properties")
        if (properties && ((yield* fs.stat(properties.path)).type !== "File" || !(yield* fs.readFileString(properties.path)).trim())) {
          return yield* new LaunchStepFailed({ message: "Properties must be a nonempty report file." })
        }
        return inputs
      })

      const launch = Effect.fn("Engine.launch")(function*(options: LaunchOptions) {
        const refused = (message: string) => new LaunchRefused({ message })
        const repository = config.repositories[options.repository]
        if (!repository) return yield* refused(`Unknown repository ${options.repository}; add it to ultrafuzz.toml.`)
        if (!isLabel(options.label)) return yield* refused("--label is required; use letters, digits, dots, underscores or hyphens.")
        const harness = options.harness ?? config.defaults.harness
        if (!HARNESSES.includes(harness)) return yield* refused("Unsupported harness")
        const profile = yield* catalog.load(options.audit_profile ?? config.defaults.audit_profile, harness)
        if (profile.requires_properties && !options.properties && !options.inputs?.some((input) => input.name === "properties")) {
          return yield* refused(`${profile.name} requires --properties <file | run-id>.`)
        }
        const usable = usableExecutor(options.executor ?? config.defaults.executor)
        if (Result.isFailure(usable)) return yield* refused(usable.failure)
        const executor = usable.success
        if (options.publish !== undefined && typeof options.publish !== "boolean") return yield* refused("publish must be true or false.")
        if (options.publish && !repository.results_repository) {
          return yield* refused(
            `--publish needs a results repository. Set results_repository under [repositories.${options.repository}] in ultrafuzz.toml, or launch without --publish to keep the report on this machine.`
          )
        }
        const requestedTimeoutSeconds = options.timeout_seconds ?? executor.settings.timeout_seconds
        if (!Number.isInteger(requestedTimeoutSeconds) || requestedTimeoutSeconds < 3600 || requestedTimeoutSeconds > 24 * 3600) {
          return yield* refused("Timeout must be between 3600 and 86400 seconds, including continuation and export time.")
        }
        const keyName = options.key_env ?? config.openrouter.key_env
        if (!namesAnEnvironmentVariable(keyName)) return yield* refused("Invalid key environment variable name")
        const apiKey = (yield* HostEnvironment)[keyName]
        if (!apiKey) return yield* refused(`Set ${keyName} to an OpenRouter API key.`)
        const model = options.model ?? config.defaults.model
        if (!model.trim()) return yield* refused("A model is required")

        const createdAt = yield* DateTime.now
        const id = runIdAt(createdAt, randomBytes(4))
        const draft: RunRecord = {
          schema: "ultrafuzz.run.v2",
          id,
          label: options.label,
          ultrafuzz_version: VERSION,
          source: { repository: repository.url, commit: "", scope: repository.scope },
          profile: { name: profile.name, sha256: "" },
          harness: { name: harness, model, effort: options.effort ?? config.defaults.effort },
          state: "prepared",
          status: "pending",
          end: null,
          exit_code: null,
          created_at: DateTime.formatIso(createdAt),
          started_at: null,
          finished_at: null,
          last_observed_at: null,
          session_id: null,
          continuation: null,
          inputs: [],
          omitted: [],
          usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
          executor: executorRecord({ executor, id, requestedTimeoutSeconds }),
          collection: { state: "pending", path: null, report: null },
          publication: {
            state: options.publish ? "pending" : "disabled",
            repository: repository.results_repository ?? null,
            branch: `ultrafuzz/${id}`,
            path: `attempts/${options.label}/runs/${id}`,
            pr_url: null
          }
        }
        yield* registry.write(draft)
        const grantedTimeoutSeconds = draft.executor.timeout_seconds
        const runDirectory = join(runsDirectory, id)
        const stagingDirectory = join(runDirectory, "staging")
        const handOver = { reachedExecutor: false }

        const stageAndSubmit = Effect.gen(function*() {
          yield* fs.makeDirectory(stagingDirectory, { recursive: true })
          const platform = yield* executors.get(executor.name)
          yield* platform.prepare(draft)
          const source = yield* sources.snapshot({
            repository: repository.url,
            scope: repository.scope,
            destination: join(runDirectory, "source"),
            revision: options.revision ?? repository.revision
          })
          draft.source.commit = source.commit
          yield* recordExcludedSourcePaths(draft, source.excluded)
          yield* fs.copyFile(source.archive, join(stagingDirectory, "source.tar.gz"))
          draft.profile.sha256 = yield* catalog.stage(profile, join(stagingDirectory, "profile"))
          draft.inputs = yield* sources.stageInputs(yield* inputsToStage(options, runDirectory), join(stagingDirectory, "reference"))
          const job: WorkerJob = {
            record: draft,
            deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: grantedTimeoutSeconds })),
            workspace: `${RUN_STORE_MOUNT}/workspace`,
            output_dir: `${RUN_STORE_MOUNT}/outputs`,
            profile_dir: `${RUN_STORE_MOUNT}/profile`,
            reference_dir: `${RUN_STORE_MOUNT}/reference`,
            prompt_path: `${RUN_STORE_MOUNT}/prompt.txt`
          }
          const prompt = yield* catalog.renderPrompt(profile, {
            repository: repository.url,
            commit: source.commit,
            scope: repository.scope,
            workspace: job.workspace,
            output_dir: `${job.output_dir}/raw`,
            reference_dir: job.reference_dir,
            skill_dir: `${job.profile_dir}/skills`,
            timeout_seconds: grantedTimeoutSeconds - SECONDS_KEPT_FOR_CONTINUATION_AND_EXPORT,
            inputs: draft.inputs
          })
          yield* fs.writeFileString(join(stagingDirectory, "prompt.txt"), prompt)
          yield* fs.writeFileString(join(stagingDirectory, "job.json"), JSON.stringify(job))
          const handedOverAt = yield* nowIso
          const launching = yield* registry.update(id, (current) =>
            current.end === "cancelled"
              ? endedWithNothingOnExecutor(draft, { end: "cancelled", at: handedOverAt })
              : { ...draft, state: "launching", started_at: handedOverAt })
          if (launching.state === "finished") return launching
          handOver.reachedExecutor = true
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function*() {
              const runtimeId = yield* restore(platform.launch({ record: launching, stagingDirectory, apiKey }))
              const acceptedAt = yield* nowIso
              const running = yield* registry.update(id, ({ error: _lost, unrecorded: _unrecorded, unknown_since: _unknown, ...current }) => ({
                ...current,
                state: "running",
                status: "pending",
                end: current.end === "cancelled" ? "cancelled" : null,
                exit_code: null,
                started_at: acceptedAt,
                finished_at: null,
                collection: { state: "pending", path: null, report: null },
                executor: { ...current.executor, runtime_id: runtimeId }
              }))
              if (running.end === "cancelled") yield* platform.cancel(running)
              return running
            })
          )
        }).pipe(failInSystemWords)

        const recordFailedLaunch = Effect.fn("Engine.recordFailedLaunch")(function*(failure: unknown) {
          const detail = redactText(redactedSentence(failure), [apiKey]).text
          const platformMayHaveAcceptedRun = handOver.reachedExecutor && !(failure instanceof LaunchNotStarted)
          const at = yield* nowIso
          yield* registry.update(id, (current) => ({
            ...(platformMayHaveAcceptedRun ? current : endedWithNothingOnExecutor(current, { end: current.end === "cancelled" ? "cancelled" : "error", at })),
            error: detail
          }))
          return yield* new LaunchFailed({ id, detail, platformMayHaveAcceptedRun })
        })

        return yield* stageAndSubmit.pipe(Effect.catch(recordFailedLaunch), Effect.catchDefect(recordFailedLaunch))
      })

      return Engine.of({ list: registry.list, status: reconciler.status, collect: reconciler.collect, cancel, recover, launch })
    })
  )

  static readonly layer = Layer.provide(Engine.layerOverReconciler, RunReconciler.layer)
}

export async function createEngine(home: string, executors?: ExecutorSource, publisher?: Publisher) {
  home = resolve(home); // Recorded package and report paths are absolute.
  const { engineRuntime, readRun } = await import("./legacy");
  const inRuntime = engineRuntime(home, executors, publisher);
  const service = await inRuntime(Effect.map(Engine, loaded => loaded));
  const directory = (id: string) => {
    if (!idPattern.test(id)) throw new Error("Invalid run id");
    return join(home, "runs", id);
  };
  const engine = {
    list: () => inRuntime(service.list),
    status: (id: string) => inRuntime(service.status(id)),
    collect: (id: string, force = false) => inRuntime(service.collect({ id, downloadAgain: force })),
    /**
     * Poll until the run ended and was collected. One failed poll does not end a wait of many hours: the network can
     * fail for a short time, and another command can hold the run's operation lock. `interval`, `patience` and `busy`
     * are milliseconds. The wait gives up when every poll failed for `patience`. A busy lock shows that a live command
     * works on the run, and a long collection holds it for longer than `patience`. So polls that find the lock busy
     * do not count toward `patience`: the wait gives up only when every poll failed for `busy`.
     */
    async wait(id: string, { interval = 5000, patience = 10 * 60_000, busy = 2 * 3_600_000 } = {}): Promise<RunRecord> {
      await readRun(home, id); // An unknown run fails at once.
      // The first poll of the current row of failed polls, and of the current row of polls that failed for another reason than the lock.
      let failingSince: number | null = null, brokenSince: number | null = null, brokenLine = false, busyLineAt = 0;
      const minutes = (ms: number) => Math.round(ms / 60_000);
      for (;;) {
        try {
          const record = await engine.status(id);
          if (record.state === "finished") return record;
          failingSince = brokenSince = null; brokenLine = false; busyLineAt = 0;
        } catch (error) {
          const time = Date.now(), locked = (error as NodeJS.ErrnoException).code === "ELOCKED";
          failingSince ??= time;
          brokenSince = locked ? null : brokenSince ?? time;
          // A busy poll ends a row of other failures: the next such failure starts a new row with a new count, and gets a new line.
          if (locked) brokenLine = false;
          // The last line names the run and the cause.
          if (time - failingSince >= busy || (brokenSince !== null && time - brokenSince >= patience)) throw new Error(failure(id, error));
          if (locked && time - busyLineAt >= 10 * 60_000) {
            // One line for the first busy poll, and one more each ten minutes while the lock stays busy.
            busyLineAt = time;
            process.stderr.write(`${failure(id, error)} Still waiting; this command tries again for up to ${minutes(busy)} minutes.\n`);
          } else if (!locked && !brokenLine) {
            // One line for a row of failures, not one for each poll.
            brokenLine = true;
            process.stderr.write(`${failure(id, error)} Still waiting; this command tries again for up to ${minutes(patience)} minutes.\n`);
          }
        }
        await Bun.sleep(interval);
      }
    },
    /**
     * Collect many runs as they end. Each cycle calls `status` for every watched run that is not settled, one after
     * the other. A watch only observes, collects and publishes: it never launches, cancels or deletes. A status call
     * that fails is tried again at the next cycle, until every call failed for `patience`. A collection or publication
     * that fails `attempts` times in a row is left alone; the pause before each new attempt is twice the one before.
     * The watch ends when no watched run is left to refresh. Without IDs, each cycle also picks up the runs that were
     * launched since the last one.
     */
    async watch({ ids = [], label, interval = 60_000, once = false, attempts = WATCH_ATTEMPTS, retry = 2 * 60_000, patience = 2 * 3_600_000, signal, on = () => {}, sleep = pause }: WatchOptions = {}): Promise<WatchRow[]> {
      type Row = WatchRow & { started: boolean; failures: number; retryAt: number; failingSince: number | null };
      const rows = new Map<string, Row>(), damaged = new Set<string>();
      const add = (id: string, run: RunRecord | null, started: boolean) => { if (!rows.has(id)) rows.set(id, { id, run, gave_up: false, started, failures: 0, retryAt: 0, failingSince: null }); };
      const open = (row: WatchRow) => !!row.run && !row.gave_up && !settled(row.run);
      /**
       * The local record of a run, or null when it is absent or damaged. No retry repairs a damaged record, so it is
       * reported once. An absent record is reported with `absentText`, if given. Other read errors are thrown.
       */
      const local = async (id: string, absentText?: string): Promise<RunRecord | null> => {
        try { return await readRun(home, id); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code && code !== "ENOENT") throw error;
          const text = code ? absentText : damaged.has(id) ? undefined : `the record cannot be read (${message(error)}). The watch does not work on this run`;
          if (text) process.stderr.write(`Run ${id}: ${text}.\n`);
          if (!code) damaged.add(id);
          return null;
        }
      };
      /**
       * Read the record of a row again. A record that is gone or damaged ends the work on the row: `status` cannot
       * repair it. Another command can also change a run that the watch
       * holds as done: a slow launch revives a run that a poll ended as lost, and `collect` completes a run that the
       * watch gave up. A read error is left to the status call, which reports it.
       */
      const sync = async (row: Row) => {
        if (!row.run) return;
        const run = await local(row.id, "the record was removed. The watch stops work on this run").catch(() => row.run);
        if (!run || (settled(run) ? row.gave_up : settled(row.run))) Object.assign(row, { run, gave_up: false, failures: 0, retryAt: 0 });
      };
      for (const id of ids) {
        directory(id); // An invalid ID is an error of the caller, not a run to report.
        const run = await local(id, "this workspace has no such run");
        add(id, run, run?.state === "running");
      }
      let first = true, unlisted = false, progressAt = 0;
      for (;;) {
        if (!ids.length) {
          try {
            // Each record is read on its own: one damaged record must not hide the other runs.
            const runs: RunRecord[] = [];
            for (const name of await readdir(join(home, "runs")).catch(absent) ?? []) {
              const run = idPattern.test(name) ? await local(name) : null;
              if (run && (label === undefined ? !settled(run) : run.label === label)) runs.push(run);
            }
            // Oldest first. A run that was already running at the start gets no "started" event.
            for (const run of runs.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))) add(run.id, run, first && run.state === "running");
            unlisted = false;
          } catch (error) {
            if (first) throw error;
            if (!unlisted) process.stderr.write(`The run list could not be read (${message(error)}). The watch continues with the runs that it has.\n`);
            unlisted = true;
          }
        }
        first = false;
        for (const row of rows.values()) {
          if (signal?.aborted) break;
          await sync(row);
          if (!open(row) || Date.now() < row.retryAt) continue;
          const before = row.run!, since = Date.now();
          // A watch that waits in one long call is not silent.
          const slow = setInterval(() => process.stderr.write(`Run ${row.id}: the status call has taken ${Math.round((Date.now() - since) / 60_000)} minutes.\n`), 10 * 60_000);
          let run: RunRecord;
          try { run = row.run = await engine.status(row.id); }
          catch (error) {
            // One line for a row of failures, not one for each cycle.
            if (row.failingSince === null) {
              row.failingSince = Date.now();
              process.stderr.write(`${failure(row.id, error)} The watch tries again at each cycle.\n`);
            } else if (Date.now() - row.failingSince >= patience) { row.gave_up = true; on({ type: "gave_up", run: before, error: message(error) }); }
            continue;
          } finally { clearInterval(slow); }
          row.failingSince = null;
          const ended = run.state === "finished", fresh = ended && before.state !== "finished", collected = ended && run.collection.state === "collected";
          if (run.state === "running" && !row.started) { row.started = true; on({ type: "started", run }); }
          if (fresh) on({ type: "ended", run });
          // The publication is a new step with its own attempts.
          if (collected && (fresh || before.collection.state !== "collected")) { row.failures = 0; on({ type: "collected", run }); }
          if (collected && run.publication.state === "published" && before.publication.state !== "published") on({ type: "published", run });
          if (!ended || settled(run)) { row.failures = 0; continue; }
          // The run ended and something is left: `status` tried the collection or the publication, and it failed.
          // The attempts move apart, so a short outage of the executor does not use all of them.
          row.retryAt = Date.now() + retry * 2 ** row.failures++;
          on({ type: collected ? "publication_failed" : "collection_failed", run, attempt: row.failures, attempts });
          if (row.failures >= attempts) { row.gave_up = true; on({ type: "gave_up", run, attempt: row.failures, attempts }); }
        }
        // The end of the watch and its result use the registry as it is now.
        for (const row of rows.values()) await sync(row);
        const left = [...rows.values()].filter(open);
        if (once || signal?.aborted || !left.length) break;
        if (Date.now() - progressAt >= 10 * 60_000) {
          progressAt = Date.now();
          const failing = left.filter(row => row.failingSince !== null).length;
          process.stderr.write(`Runs watched: ${rows.size}. Not settled: ${left.length}.${failing ? ` Failing status checks: ${failing}.` : ""} A cycle starts every ${Math.round(interval / 1000)} seconds.\n`);
        }
        await sleep(interval, signal);
      }
      return [...rows.values()].map(({ id, run, gave_up }) => ({ id, run, gave_up }));
    },
    cancel: (id: string) => inRuntime(service.cancel(id)),
    recover: (id?: string, name?: ExecutorName) => inRuntime(service.recover({ id, executor: name })),
    launch: (options: LaunchOptions) => inRuntime(service.launch(options)),
  };
  return engine;
}
