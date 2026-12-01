#!/usr/bin/env bun
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer } from "effect"
import { commandLine } from "./command-line"
import { collaboratorsOfPromiseCode, executorRegistryOf, publisherOf } from "./legacy"
import { runMain } from "./runtime"

const platformOfThisMachine = Layer.mergeAll(BunFileSystem.layer, executorRegistryOf(), publisherOf(), collaboratorsOfPromiseCode)

runMain(Effect.provide(commandLine(process.argv.slice(2)), platformOfThisMachine), { repeatedSignal: "ends-the-process-after-two-seconds" })
