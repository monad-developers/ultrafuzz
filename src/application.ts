import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer } from "effect"
import { OutputPackage } from "./artifacts"
import { DockerCli } from "./docker-cli"
import { ExecutorFailure, ExecutorRegistry } from "./executor"
import { Git } from "./git"
import { GitHubCli } from "./github"
import { Publisher } from "./publish"
import { SourceStaging } from "./source"
import { Subprocess } from "./subprocess"
import type { ExecutorName } from "./types"

const loadedAtFirstUse = <Module>(load: () => Promise<Module>): Effect.Effect<Module, ExecutorFailure> =>
  Effect.tryPromise({ try: load, catch: (cause) => new ExecutorFailure({ cause }) })

const dockerExecutorOfThisMachine = Effect.flatMap(loadedAtFirstUse(() => import("./docker")), (docker) => docker.dockerExecutor)

const modalExecutorOfThisMachine = Effect.flatMap(loadedAtFirstUse(() => import("./modal")), (modal) =>
  Effect.mapError(
    Effect.provide(modal.makeModalExecutor, modal.ModalSdk.layer),
    (failure) => failure instanceof ExecutorFailure ? failure : new ExecutorFailure({ cause: failure.cause })
  ))

const executorOfThisMachine = {
  docker: dockerExecutorOfThisMachine,
  modal: modalExecutorOfThisMachine
} satisfies Record<ExecutorName, unknown>

const executorsOfThisMachine = ExecutorRegistry.loadedOnceBy((name) => executorOfThisMachine[name])

const hostTools = Layer.provideMerge(Layer.mergeAll(DockerCli.layer, Git.layer, GitHubCli.layer), Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

export const applicationLayer = Layer.provideMerge(
  Layer.mergeAll(executorsOfThisMachine, Publisher.layer, SourceStaging.layer, OutputPackage.layer),
  hostTools
)
