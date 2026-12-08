import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, type FileSystem, Layer } from "effect"
import { Workspace } from "../../src/config"
import { ProcessConsole } from "../../src/console"
import { Engine, FirstRetryDelayMs, WaitLimits, type WaitLimitValues, WatchLimits, type WatchLimitValues } from "../../src/engine"
import type { ExecutorRegistry } from "../../src/executor"
import { Git } from "../../src/git"
import { GitHubCli } from "../../src/github"
import { WorkspaceHome } from "../../src/home"
import { ProfileCatalog } from "../../src/profiles"
import { Publisher } from "../../src/publish"
import { RunReconciler } from "../../src/reconciler"
import { Retention } from "../../src/retention"
import { RunRegistry } from "../../src/store"
import { Subprocess } from "../../src/subprocess"

type Given<Limits> = { readonly [Name in keyof Limits]?: Limits[Name] | undefined }

export const withWaitLimits = <A, E, R>(waiting: Effect.Effect<A, E, R>, given: Given<WaitLimitValues>) =>
  Effect.flatMap(WaitLimits, (limits) =>
    Effect.provideService(waiting, WaitLimits, {
      pollIntervalMs: given.pollIntervalMs ?? limits.pollIntervalMs,
      failurePatienceMs: given.failurePatienceMs ?? limits.failurePatienceMs,
      busyLockPatienceMs: given.busyLockPatienceMs ?? limits.busyLockPatienceMs
    }))

export const withWatchLimits = <A, E, R>(watching: Effect.Effect<A, E, R>, given: Given<WatchLimitValues & { readonly firstRetryDelayMs: number }>) =>
  Effect.flatMap(Effect.all([WatchLimits, FirstRetryDelayMs], { concurrency: 1 }), ([limits, firstRetryDelayMs]) =>
    watching.pipe(
      Effect.provideService(WatchLimits, {
        statusFailurePatienceMs: given.statusFailurePatienceMs ?? limits.statusFailurePatienceMs,
        maxFailedAttemptsInARow: given.maxFailedAttemptsInARow ?? limits.maxFailedAttemptsInARow
      }),
      Effect.provideService(FirstRetryDelayMs, given.firstRetryDelayMs ?? firstRetryDelayMs)
    ))

export const gitOfThisMachine: Layer.Layer<Git> = Layer.provide(Git.layer, Subprocess.layer)

const hostTools = Layer.provideMerge(Layer.mergeAll(Git.layer, GitHubCli.layer), Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

const publisherOfThisMachine: Layer.Layer<Publisher> = Layer.provide(Publisher.layer, hostTools)

interface Platforms {
  readonly home: string
  readonly executors: Layer.Layer<ExecutorRegistry>
  readonly publisher?: Layer.Layer<Publisher> | undefined
}

export const engineWith = ({ home, executors, publisher }: Platforms) =>
  Layer.fresh(Layer.provideMerge(
    Layer.provideMerge(
      Engine.layerOverReconciler,
      Layer.provideMerge(
        Layer.merge(RunReconciler.layer, Retention.layer),
        Layer.mergeAll(RunRegistry.layer, Workspace.layer, ProfileCatalog.layer, executors, publisher ?? publisherOfThisMachine, gitOfThisMachine)
      )
    ),
    Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home), ProcessConsole)
  ))

interface Stores {
  readonly home: string
  readonly executors: Layer.Layer<ExecutorRegistry>
  readonly registry?: Layer.Layer<RunRegistry, never, FileSystem.FileSystem | WorkspaceHome> | undefined
}

export const retentionAt = ({ home, executors, registry }: Stores) =>
  Effect.provide(
    Effect.map(Retention, (retention) => retention),
    Layer.fresh(Layer.provide(
      Retention.layer,
      Layer.provideMerge(Layer.mergeAll(registry ?? RunRegistry.layer, Workspace.layer, executors), Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(home)))
    ))
  )
