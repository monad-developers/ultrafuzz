import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Logger, Predicate } from "effect"
import { OutputPackage } from "../../src/artifacts"
import type { Config } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import { type Executor as ExecutorContract, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, LaunchUnconfirmed, type Observation as ObservationCase } from "../../src/executor"
import { Git } from "../../src/git"
import { GitHubCli } from "../../src/github"
import { PublicationFailed, Publisher as PublisherService, ResultsMerged } from "../../src/publish"
import { SourceStaging } from "../../src/source"
import { Subprocess } from "../../src/subprocess"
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

export const contractOf = (executor: Executor): ExecutorContract => ({
  prepare: (record) => asked(async () => executor.prepare?.(record)),
  launch: ({ record, stagingDirectory, apiKey }) =>
    Effect.interruptible(Effect.tryPromise({
      try: () => executor.launch(record, stagingDirectory, apiKey),
      catch: (cause) => cause instanceof LaunchNotStarted ? cause : new LaunchUnconfirmed({ cause })
    })),
  observe: (record) => Effect.map(asked(() => executor.observe(record)), caseOf),
  downloadOutputs: ({ record, destination }) => asked(() => executor.download(record, destination)),
  cancel: (record) => Effect.map(asked(() => executor.cancel(record)), (known) => known ? "stop-requested" : "runtime-unknown"),
  recoverRecords: ({ config, id }) => asked(() => executor.recover(config, id))
})

export const registryOf = (source: ExecutorSource): Layer.Layer<ExecutorRegistry> =>
  ExecutorRegistry.loadedOnceBy((name) =>
    Effect.map(Effect.tryPromise({ try: () => source(name), catch: (cause) => new ExecutorFailure({ cause }) }), contractOf)
  )

const observationAsBefore = (seen: ObservationCase): Observation => {
  switch (seen._tag) {
    case "Completed":
      return { code: undefined, runtime_id: seen.runtimeId, complete: seen.record }
    case "Alive":
      return { code: null, runtime_id: seen.runtimeId, complete: null }
    case "Exited":
      return { code: seen.code, runtime_id: seen.runtimeId, complete: null }
    case "Unknown":
      return { code: undefined, runtime_id: undefined, complete: null }
    default:
      return seen satisfies never
  }
}

export const asThrownBeforeTheContract = (failure: unknown): unknown =>
  failure instanceof ExecutorFailure || failure instanceof LaunchUnconfirmed ? failure.cause : failure

export const promiseExecutor = (executor: ExecutorContract, runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>): Required<Executor> => {
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
    runPromise(effect).catch((failure: unknown) => {
      throw asThrownBeforeTheContract(failure)
    })
  return {
    prepare: (record) => run(executor.prepare(record)),
    launch: (record, staging, key) => run(executor.launch({ record, stagingDirectory: staging, apiKey: key })),
    observe: (record) => run(Effect.map(executor.observe(record), observationAsBefore)),
    download: (record, destination) => run(executor.downloadOutputs({ record, destination })),
    cancel: (record) => run(Effect.map(executor.cancel(record), (answer) => answer === "stop-requested")),
    recover: (config, id) => run(executor.recoverRecords({ config, id }))
  }
}

const hostTools = Layer.provideMerge(Layer.mergeAll(Git.layer, GitHubCli.layer), Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

export const publisherOfThisMachine: Layer.Layer<PublisherService> = Layer.provide(PublisherService.layer, hostTools)

export const sourceStagingAndOutputPackageOfThisMachine: Layer.Layer<SourceStaging | OutputPackage> = Layer.provide(
  Layer.mergeAll(SourceStaging.layer, OutputPackage.layer),
  hostTools
)

export const publisherOf = (publish: Publisher | undefined): Layer.Layer<PublisherService> =>
  publish === undefined ? publisherOfThisMachine : Layer.succeed(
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
    sourceStagingAndOutputPackageOfThisMachine,
    ProcessConsole,
    Layer.succeed(Logger.LogToStderr, true)
  )
