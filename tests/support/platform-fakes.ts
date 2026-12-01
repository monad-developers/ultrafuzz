import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Logger, Predicate } from "effect"
import type { Config } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import { type Executor as ExecutorContract, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, LaunchUnconfirmed, type Observation as ObservationCase } from "../../src/executor"
import { collaboratorsOfPromiseCode, publisherOf as publisherOfThisMachine } from "../../src/legacy"
import { PublicationFailed, Publisher as PublisherService, ResultsMerged } from "../../src/reconciler"
import type { ExecutorName, RunRecord } from "../../src/types"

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

export type Publisher = (record: RunRecord, packageDirectory: string) => Promise<{ pr_url: string }>

const caseOf = (seen: Observation): ObservationCase => {
  if (seen.complete) return { _tag: "Completed", record: seen.complete, runtimeId: seen.runtime_id }
  if (seen.code === null) return { _tag: "Alive", runtimeId: seen.runtime_id }
  if (seen.code === undefined) return { _tag: "Unknown" }
  return { _tag: "Exited", code: seen.code, runtimeId: seen.runtime_id }
}

const asked = <A>(call: () => Promise<A>): Effect.Effect<A, ExecutorFailure> =>
  Effect.tryPromise({ try: call, catch: (cause) => new ExecutorFailure({ cause }) })

const contractOf = (executor: Executor): ExecutorContract => ({
  prepare: (record) => asked(async () => executor.prepare?.(record)),
  launch: ({ record, stagingDirectory, apiKey }) =>
    Effect.tryPromise({
      try: () => executor.launch(record, stagingDirectory, apiKey),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    }),
  observe: (record) => Effect.map(asked(() => executor.observe(record)), caseOf),
  downloadOutputs: ({ record, destination }) => asked(() => executor.download(record, destination)),
  cancel: (record) => Effect.map(asked(() => executor.cancel(record)), (known) => known ? "stop-requested" : "runtime-unknown"),
  recoverRecords: ({ config, id }) => asked(() => executor.recover(config, id))
})

export const registryOf = (source: ExecutorSource): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(Effect.tryPromise({ try: () => source(name), catch: (cause) => new ExecutorFailure({ cause }) }), contractOf)
  )

export const publisherOf = (publish: Publisher | undefined): Layer.Layer<PublisherService> =>
  publish === undefined ? publisherOfThisMachine() : Layer.succeed(
    PublisherService,
    PublisherService.of({
      publish: ({ record, packageDirectory }) =>
        Effect.tryPromise({
          try: () => publish(record, packageDirectory),
          catch: (cause) => cause instanceof ResultsMerged ? cause : new PublicationFailed({ cause })
        })
    })
  )

export const hasSystemCode = (thrown: unknown, code: string): boolean => Predicate.hasProperty(thrown, "code") && thrown.code === code

export const platformOf = (fakes: { readonly executors: ExecutorSource; readonly publisher?: Publisher | undefined }) =>
  Layer.mergeAll(
    BunFileSystem.layer,
    registryOf(fakes.executors),
    publisherOf(fakes.publisher),
    collaboratorsOfPromiseCode,
    ProcessConsole,
    Layer.succeed(Logger.LogToStderr, true)
  )
