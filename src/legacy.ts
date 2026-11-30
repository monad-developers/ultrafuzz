import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Logger, Schema, type Scope } from "effect"
import { type Config, ProfileInstallBlocked, Workspace } from "./config"
import { ProcessConsole } from "./console"
import { FileSystemFailure } from "./files"
import { WorkspaceHome } from "./home"
import { LockFailed } from "./lock"
import { type Profile, ProfileCatalog, type PromptContext } from "./profiles"
import { InvalidRunId, isRunId, RunBusy, RunNotFound, RunRegistry, type SynchronousRecordUpdate } from "./store"
import type { Harness, RunRecord } from "./types"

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
  if (failure instanceof LegacyFailure) return failure.cause
  if (failure instanceof RunNotFound) return withCode(failure.message, "ENOENT")
  if (failure instanceof RunBusy) return withCode(failure.message, "ELOCKED")
  if (failure instanceof ProfileInstallBlocked) return withCode(failure.message, failure.code)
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
