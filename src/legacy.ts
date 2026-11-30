import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Logger, Schema, type Scope } from "effect"
import { ProcessConsole } from "./console"
import { FileSystemFailure } from "./files"
import { WorkspaceHome } from "./home"
import { LockFailed } from "./lock"
import { InvalidRunId, isRunId, RunBusy, RunNotFound, RunRegistry, type SynchronousRecordUpdate } from "./store"
import type { RunRecord } from "./types"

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

const inRegistry = <A, E>(home: string, use: (registry: RunRegistry["Service"]) => Effect.Effect<A, E, Scope.Scope>): Promise<A> => {
  const registry = Layer.provide(RunRegistry.layer, Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home)))
  return rejectAsBefore(toPromise(Effect.provide(Effect.scoped(RunRegistry.use(use)), registry)))
}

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
