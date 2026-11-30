import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Logger, ManagedRuntime, Result, Schema, type Scope } from "effect"
import { prepareArtifacts } from "./artifacts"
import { type Config, Workspace } from "./config"
import { ProcessConsole } from "./console"
import { Engine, SourceStaging, SourceStagingFailed } from "./engine"
import {
  type Executor as EffectExecutor,
  ExecutorFailure,
  ExecutorRegistry,
  jobWithDeadlineFromNow,
  LaunchNotStarted,
  LaunchUnconfirmed,
  type Observation as ObservationCase,
  StagedJobInvalid,
  stageRuntime as stageRuntimeInEffect,
  StoredRecordNotJson,
  storedRunRecord,
  UnknownExecutor
} from "./executor"
import { FileSystemFailure } from "./files"
import { WorkspaceHome } from "./home"
import { LockFailed } from "./lock"
import { type Profile, ProfileCatalog, type PromptContext } from "./profiles"
import { publishRun, ResultsMerged as ResultsMergedOfPublish } from "./publish"
import { OutputPackage, PackagingFailed, PublicationFailed, Publisher as PublisherService, ResultsMerged } from "./reconciler"
import { prepareDependency, prepareSource, stageInputs } from "./source"
import { InvalidRunId, isRunId, RunBusy, RunNotFound, RunRegistry, type SynchronousRecordUpdate } from "./store"
import type { ExecutorName, Harness, RunRecord, WorkerJob } from "./types"

export class LegacyFailure extends Schema.TaggedError<LegacyFailure>()("LegacyFailure", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export const fromPromise = Effect.fn("Legacy.fromPromise")(<A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new LegacyFailure({ cause }) })
)

const processOutput = Layer.mergeAll(ProcessConsole, Layer.succeed(Logger.LogToStderr, true))

export const toPromise = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, processOutput))

const withCode = (message: string, code: string): Error => Object.assign(new Error(message), { code })

const asBefore = (failure: unknown): unknown => {
  if (failure instanceof LegacyFailure || failure instanceof ExecutorFailure || failure instanceof LaunchUnconfirmed) return failure.cause
  if (failure instanceof PackagingFailed || failure instanceof SourceStagingFailed || failure instanceof PublicationFailed) return failure.cause
  if (failure instanceof StagedJobInvalid && failure.cause instanceof Error) return failure.cause
  if (failure instanceof RunNotFound) return withCode(failure.message, "ENOENT")
  if (failure instanceof RunBusy) return withCode(failure.message, "ELOCKED")
  if (failure instanceof FileSystemFailure || failure instanceof LockFailed) {
    if (failure.cause instanceof Error) return failure.cause
    return failure.code === undefined ? new Error(failure.message) : withCode(failure.message, failure.code)
  }
  return failure
}

const rejectAsBefore = <A>(promise: Promise<A>): Promise<A> =>
  promise.catch((failure: unknown) => {
    throw asBefore(failure)
  })

const workspace = (home: string) => Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home))

const inRegistry = <A, E>(home: string, use: (registry: RunRegistry["Service"]) => Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(Effect.scoped(RunRegistry.use(use)), Layer.provide(RunRegistry.layer, workspace(home)))))

const inWorkspace = <A, E>(home: string, use: (workspace: Workspace["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(Workspace.use(use), Layer.provide(Workspace.layer, workspace(home)))))

const inCatalog = <A, E>(home: string, use: (catalog: ProfileCatalog["Service"]) => Effect.Effect<A, E>): Promise<A> =>
  rejectAsBefore(toPromise(Effect.provide(ProfileCatalog.use(use), Layer.provide(ProfileCatalog.layer, workspace(home)))))

export function validateRunId(id: string): void {
  if (!isRunId(id)) throw new InvalidRunId({ id })
}

export const readRun = (home: string, id: string): Promise<RunRecord> => inRegistry(home, (registry) => registry.read(id))

export const listRuns = (home: string): Promise<Array<RunRecord>> => inRegistry(home, (registry) => registry.list)

export const writeRun = (home: string, record: RunRecord): Promise<void> => inRegistry(home, (registry) => registry.write(record))

export const updateRun = (home: string, id: string, update: SynchronousRecordUpdate): Promise<RunRecord> =>
  inRegistry(home, (registry) => registry.update(id, update))

export const withRunOperation = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  inRegistry(home, (registry) => Effect.andThen(registry.operation(id), fromPromise(operation)))

export const withRunOperationOnNewRun = <T>(home: string, id: string, operation: () => Promise<T>): Promise<T> =>
  inRegistry(home, (registry) => Effect.andThen(registry.operationOnNewRun(id), fromPromise(operation)))

export const listProfiles = (home: string): Promise<Array<Profile>> => inCatalog(home, (catalog) => catalog.list)

export const loadProfile = (home: string, name: string, harness?: Harness): Promise<Profile> => inCatalog(home, (catalog) => catalog.load(name, harness))

export const stageProfile = (home: string, profile: Profile, destination: string): Promise<string> =>
  inCatalog(home, (catalog) => catalog.stage(profile, destination))

export const renderPrompt = (home: string, profile: Profile, context: PromptContext): Promise<string> =>
  inCatalog(home, (catalog) => catalog.renderPrompt(profile, context))

export const initWorkspace = (home: string): Promise<void> => inWorkspace(home, (workspace) => workspace.init)

export const loadConfig = (home: string): Promise<Config> => inWorkspace(home, (workspace) => workspace.loadConfig)

export interface Observation {
  code: number | null | undefined
  runtime_id?: string | undefined
  complete: RunRecord | null
}

export interface Executor {
  prepare?(record: RunRecord): Promise<void>
  launch(record: RunRecord, staging: string, key: string): Promise<string>
  observe(record: RunRecord): Promise<Observation>
  download(record: RunRecord, destination: string): Promise<RunRecord["omitted"]>
  cancel(record: RunRecord): Promise<boolean>
  recover(config: Config, id?: string): Promise<Array<RunRecord>>
}

export type ExecutorSource = (name: ExecutorName) => Promise<Executor>

export async function loadExecutor(name: ExecutorName): Promise<Executor> {
  if (name === "docker") return new (await import("./docker")).DockerExecutor()
  if (name === "modal") return new (await import("./modal")).ModalExecutor()
  throw new UnknownExecutor({ name: String(name) })
}

const caseOf = (seen: Observation): ObservationCase => {
  if (seen.complete) return { _tag: "Completed", record: seen.complete, runtimeId: seen.runtime_id }
  if (seen.code === null) return { _tag: "Alive", runtimeId: seen.runtime_id }
  if (seen.code === undefined) return { _tag: "Unknown" }
  return { _tag: "Exited", code: seen.code, runtimeId: seen.runtime_id }
}

const asked = <A>(call: () => Promise<A>): Effect.Effect<A, ExecutorFailure> =>
  Effect.tryPromise({ try: call, catch: (cause) => new ExecutorFailure({ cause }) })

export const effectExecutor = (executor: Executor): EffectExecutor => ({
  prepare: (record) => asked(async () => executor.prepare?.(record)),
  launch: ({ record, stagingDirectory, apiKey }) =>
    Effect.tryPromise({
      try: () => executor.launch(record, stagingDirectory, apiKey),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    }),
  observe: (record) => Effect.map(asked(() => executor.observe(record)), caseOf),
  downloadOutputs: ({ record, destination }) => asked(() => executor.download(record, destination)),
  cancel: (record) => Effect.map(asked(() => executor.cancel(record)), (known) => known === false ? "runtime-unknown" : "stop-requested"),
  recoverRecords: ({ config, id }) => asked(() => executor.recover(config, id))
})

export const executorRegistryOf = (source: ExecutorSource = loadExecutor): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(
      Effect.tryPromise({
        try: () => source(name),
        catch: (cause) => cause instanceof UnknownExecutor ? cause : new ExecutorFailure({ cause })
      }),
      effectExecutor
    )
  )

const answerOf = (seen: ObservationCase): Observation => {
  switch (seen._tag) {
    case "Completed":
      return { code: null, runtime_id: seen.runtimeId, complete: seen.record }
    case "Alive":
      return { code: null, runtime_id: seen.runtimeId, complete: null }
    case "Exited":
      return { code: seen.code, runtime_id: seen.runtimeId, complete: null }
    case "Unknown":
      return { code: undefined, complete: null }
  }
}

export const promiseExecutor = (executor: EffectExecutor): Executor => ({
  prepare: (record) => rejectAsBefore(toPromise(executor.prepare(record))),
  launch: (record, staging, key) => rejectAsBefore(toPromise(executor.launch({ record, stagingDirectory: staging, apiKey: key }))),
  observe: (record) => rejectAsBefore(toPromise(Effect.map(executor.observe(record), answerOf))),
  download: (record, destination) => rejectAsBefore(toPromise(executor.downloadOutputs({ record, destination }))),
  cancel: (record) => rejectAsBefore(toPromise(Effect.map(executor.cancel(record), (answer) => answer === "stop-requested"))),
  recover: (config, id) => rejectAsBefore(toPromise(executor.recoverRecords({ config, id })))
})

export const promiseExecutorOf = (name: ExecutorName) =>
  Effect.map(Effect.flatMap(ExecutorRegistry, (registry) => registry.get(name)), promiseExecutor)

export const stageRuntime = (staging: string, root: string): Promise<void> =>
  rejectAsBefore(toPromise(Effect.provide(stageRuntimeInEffect({ stagingDirectory: staging, packageRoot: root }), BunFileSystem.layer)))

export const startingJob = (staging: string, timeout_seconds: number): Promise<WorkerJob> =>
  rejectAsBefore(
    toPromise(Effect.provide(jobWithDeadlineFromNow({ stagingDirectory: staging, timeoutSeconds: timeout_seconds }), BunFileSystem.layer))
  )

export function storedRecord(text: string): RunRecord {
  const parsed = storedRunRecord(text)
  if (Result.isSuccess(parsed)) return parsed.success
  throw parsed.failure instanceof StoredRecordNotJson ? parsed.failure.cause : parsed.failure
}

export const outputPackageOfPromiseCode: Layer.Layer<OutputPackage> = Layer.succeed(
  OutputPackage,
  OutputPackage.of({
    prepare: (request) =>
      Effect.tryPromise({
        try: () => prepareArtifacts(request.collected, request.artifacts, request.record, [...request.secrets]),
        catch: (cause) => new PackagingFailed({ cause })
      })
  })
)

const staged = <A>(call: () => Promise<A>): Effect.Effect<A, SourceStagingFailed> =>
  Effect.tryPromise({ try: call, catch: (cause) => new SourceStagingFailed({ cause }) })

export const sourceStagingOfPromiseCode: Layer.Layer<SourceStaging> = Layer.succeed(
  SourceStaging,
  SourceStaging.of({
    snapshot: (request) => staged(() => prepareSource(request.repository, request.scope, request.destination, request.revision)),
    dependency: (request) => staged(() => prepareDependency(request.repository, request.revision, request.destination)),
    stageInputs: (inputs, destination) => staged(() => stageInputs(inputs.map((input) => ({ ...input })), destination))
  })
)

export type Publisher = typeof publishRun

export const publisherOf = (publish: Publisher = publishRun): Layer.Layer<PublisherService> =>
  Layer.succeed(
    PublisherService,
    PublisherService.of({
      publish: ({ record, packageDirectory }) =>
        Effect.tryPromise({
          try: () => publish(record, packageDirectory),
          catch: (cause) =>
            cause instanceof ResultsMergedOfPublish
              ? new ResultsMerged({ message: cause.message, pr_url: cause.pr_url })
              : new PublicationFailed({ cause })
        })
    })
  )

type EngineServices = Engine | ExecutorRegistry

export const engineRuntime = (home: string, executors: ExecutorSource = loadExecutor, publisher: Publisher = publishRun) => {
  const collaborators = Layer.mergeAll(
    RunRegistry.layer,
    Workspace.layer,
    ProfileCatalog.layer,
    executorRegistryOf(executors),
    publisherOf(publisher),
    outputPackageOfPromiseCode,
    sourceStagingOfPromiseCode
  )
  const services = Layer.provideMerge(Engine.layer, collaborators)
  const runtime = ManagedRuntime.make(Layer.provideMerge(services, Layer.mergeAll(workspace(home), processOutput)))
  return <A, E>(effect: Effect.Effect<A, E, EngineServices>): Promise<A> => rejectAsBefore(runtime.runPromise(effect))
}
