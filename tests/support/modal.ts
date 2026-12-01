import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { onTestFinished } from "bun:test"
import { Effect, FileSystem, Layer, ManagedRuntime, Predicate, Result } from "effect"
import type { ModalClient } from "modal"
import type { Config } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import { type Executor, type Observation, PackageRoot } from "../../src/executor"
import { contextFreeDockerInstructions, makeModalExecutor, ModalFailure, ModalSdk, ModalSettings } from "../../src/modal"
import { sentenceOf } from "../../src/thrown"
import type { RunRecord } from "../../src/types"
import { asThrownBeforeTheContract } from "./platform-fakes"

export const filesWhoseRemovalNeverEnds = (path: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fs): FileSystem.FileSystem => ({
      ...fs,
      remove: (removed, options) => removed === path ? Effect.never : fs.remove(removed, options)
    }))
  ).pipe(Layer.provide(BunFileSystem.layer))

export const dockerInstructions = (text: string) => Result.getOrThrow(contextFreeDockerInstructions(text))

type SdkErrorClasses = ModalSdk["Service"]["errors"]

export interface ObservationAsBefore {
  code: number | null | undefined
  runtime_id: string | undefined
  complete: RunRecord | null
}

export interface ModalExecutorAsBefore {
  contract(): Promise<Executor>
  prepare(record: RunRecord): Promise<void>
  launch(record: RunRecord, staging: string, key: string): Promise<string>
  observe(record: RunRecord): Promise<ObservationAsBefore>
  download(record: RunRecord, destination: string): Promise<RunRecord["omitted"]>
  cancel(record: RunRecord): Promise<boolean>
  recover(settings: Config, id?: string): Promise<Array<RunRecord>>
}

export interface ModalWorld {
  readonly connect: () => ModalClient
  readonly packageRoot: string
  readonly files?: Layer.Layer<FileSystem.FileSystem> | undefined
  readonly settings?: Partial<ModalSettings> | undefined
  readonly lives?: "until-the-test-ends" | "until-the-process-ends" | undefined
}

const answerAsBefore = (seen: Observation): ObservationAsBefore => {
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

const SDK_FAILURE_TAGS: ReadonlyArray<unknown> = ["ModalObjectNotFound", "UntranslatedGrpcFailure", "SandboxFileNotFound", "SandboxFileTooLarge", "ModalRequestFailed"]

const asThrownBySdk = (failure: unknown): unknown => {
  const own = asThrownBeforeTheContract(failure)
  return Predicate.hasProperty(own, "_tag") && SDK_FAILURE_TAGS.includes(own._tag) && Predicate.hasProperty(own, "cause") ? own.cause : own
}

export const modalExecutorOfTests = (errors: SdkErrorClasses) => (world: ModalWorld): ModalExecutorAsBefore => {
  const sdk = Layer.succeed(
    ModalSdk,
    ModalSdk.of({ client: Effect.try({ try: world.connect, catch: (cause) => new ModalFailure({ message: sentenceOf(cause) }) }), errors })
  )
  const runtime = ManagedRuntime.make(Layer.mergeAll(world.files ?? BunFileSystem.layer, ProcessConsole, sdk, Layer.succeed(PackageRoot, world.packageRoot)))
  if (world.lives !== "until-the-process-ends") onTestFinished(() => runtime.dispose())

  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
    runtime.runPromise(effect).catch((failure: unknown) => {
      throw asThrownBySdk(failure)
    })

  const making = Effect.flatMap(ModalSettings, (production) =>
    Effect.provideService(makeModalExecutor, ModalSettings, { ...production, ...world.settings }))

  const once: { executor?: Promise<Executor> } = {}
  const executor = (): Promise<Executor> =>
    once.executor ??= runtime.runPromise(making).catch((failure: unknown) => {
      throw asThrownBySdk(failure)
    })

  return {
    contract: executor,
    prepare: async (record) => run((await executor()).prepare(record)),
    launch: async (record, staging, key) => run((await executor()).launch({ record, stagingDirectory: staging, apiKey: key })),
    observe: async (record) => run(Effect.map((await executor()).observe(record), answerAsBefore)),
    download: async (record, destination) => run((await executor()).downloadOutputs({ record, destination })),
    cancel: async (record) => run(Effect.map((await executor()).cancel(record), (answer) => answer === "stop-requested")),
    recover: async (settings, id) => run((await executor()).recoverRecords({ config: settings, id }))
  }
}
