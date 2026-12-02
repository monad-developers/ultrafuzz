import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, FileSystem, Layer } from "effect"
import { runMain } from "../../../src/runtime"
import { Subprocess } from "../../../src/subprocess"
import { workerEntry } from "../../../src/worker"

const argumentAfter = (flag: string): string => process.argv[process.argv.indexOf(flag) + 1] ?? ""

const looked = argumentAfter("--looked-at")
const regular = argumentAfter("--seen-as")

const OnePathLooksRegular = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (files) => ({ ...files, lstat: (path: string) => files.lstat(path === looked ? regular : path) }))
)

const platform = Layer.mergeAll(Layer.provide(OnePathLooksRegular, BunFileSystem.layer), Subprocess.layer)

runMain(Effect.provide(workerEntry, platform), { repeatedSignal: "is-ignored" })
