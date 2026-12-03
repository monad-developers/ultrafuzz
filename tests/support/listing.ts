import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, FileSystem, Layer } from "effect"

const lastFirst = (a: string, b: string): number => a < b ? 1 : a > b ? -1 : 0

export const listedLastNameFirst: Layer.Layer<FileSystem.FileSystem> = Layer.provide(
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (files) => ({
      ...files,
      readDirectory: (path: string, options?: Parameters<FileSystem.FileSystem["readDirectory"]>[1]) =>
        Effect.map(files.readDirectory(path, options), (names) => [...names].sort(lastFirst)),
      readDirectoryEntries: (path: string) => Effect.map(files.readDirectoryEntries(path), (entries) => [...entries].sort((a, b) => lastFirst(a.name, b.name)))
    }))
  ),
  BunFileSystem.layer
)
