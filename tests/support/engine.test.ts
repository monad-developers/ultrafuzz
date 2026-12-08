import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, FileSystem, Layer, ManagedRuntime } from "effect"
import { Workspace } from "../../src/config"
import { Engine } from "../../src/engine"
import { ExecutorRegistry } from "../../src/executor"
import { WorkspaceHome } from "../../src/home"
import { RunRegistry } from "../../src/store"
import { executorThatIsNeverAsked } from "./cloud"
import { workspace, writeRecord } from "./commands"
import { dockerRun, RUN } from "./docker"
import * as it from "./effect"
import { engineWith, retentionAt } from "./engine"

const live = it.liveLayer(BunFileSystem.layer)

const executors = Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed(executorThatIsNeverAsked) }))

live("the engine and the retention of a second workspace read that workspace inside the runtime of a first workspace", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const first = yield* workspace
    const second = yield* workspace
    const config = join(second, "ultrafuzz.toml")
    yield* fs.writeFileString(config, `${yield* fs.readFileString(config)}[retention]\ndays = 3\n`)
    yield* writeRecord(second, dockerRun())
    const runtimeOfTheFirst = ManagedRuntime.make(
      Layer.provide(Layer.mergeAll(RunRegistry.layer, Workspace.layer), Layer.mergeAll(BunFileSystem.layer, WorkspaceHome.at(first)))
    )
    yield* Effect.addFinalizer(() => runtimeOfTheFirst.disposeEffect)
    const inTheSecond = Effect.gen(function*() {
      const listed = yield* Effect.provide(Engine.use((engine) => engine.list), engineWith({ home: second, executors }))
      const cleanup = yield* (yield* retentionAt({ home: second, executors })).cleanup({ dryRun: true })
      return { listed: listed.map((run) => run.id), retentionDays: cleanup.retention_days }
    })
    const seen = yield* Effect.flatMap(runtimeOfTheFirst.contextEffect, (context) => Effect.provide(inTheSecond, context))
    expect(seen).toEqual({ listed: [RUN], retentionDays: 3 })
  }))
