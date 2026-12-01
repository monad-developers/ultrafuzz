import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, FileSystem } from "effect"
import * as it from "./support/effect"
import { preparedHarness, stagedJob } from "./support/worker"

const live = it.liveLayer(BunFileSystem.layer)

const namesBelow: (directory: string) => Effect.Effect<Array<string>, never, FileSystem.FileSystem> = Effect.fn("namesBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* Effect.orDie(fs.readDirectory(directory, { recursive: true }))).sort()
})

live("the task guard is registered once, outside the plugins directory that OpenCode scans", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("opencode")
    const context = yield* preparedHarness(staged, "secret")
    const registered = join(context.nativeHome, "ultrafuzz-task-guard.js")
    const config = JSON.parse(yield* fs.readFileString(context.configPath))
    expect(config.plugin).toEqual([pathToFileURL(registered).href])
    expect(yield* fs.readFileString(registered)).toBe(yield* fs.readFileString(resolve(import.meta.dir, "../plugins/ultrafuzz-task-guard.js")))
    expect((yield* fs.stat(registered)).mode & 0o777).toBe(0o600)
    expect(yield* namesBelow(context.nativeHome)).toEqual(["opencode.json", "ultrafuzz-task-guard.js"])
    expect(context.configPath).toBe(join(context.nativeHome, "opencode.json"))
  }))

live("a profile adds its plugins before the task guard, and its lists replace the generated ones", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("opencode")
    yield* fs.makeDirectory(join(staged.job.profile_dir, "config"))
    yield* fs.writeFileString(
      join(staged.job.profile_dir, "config/opencode.json"),
      '{"plugin":["file:///profile/plugin.js"],"provider":{"openrouter":{"options":{"headers":["a","b"]}}},"instructions":["one"]}'
    )
    const context = yield* preparedHarness(staged, "secret")
    const config = JSON.parse(yield* fs.readFileString(context.configPath))
    expect(config.plugin).toEqual(["file:///profile/plugin.js", pathToFileURL(join(context.nativeHome, "ultrafuzz-task-guard.js")).href])
    expect(config.provider).toEqual({ openrouter: { options: { apiKey: "{env:OPENROUTER_API_KEY}", headers: ["a", "b"] } } })
    expect(Object.keys(config)).toEqual(["model", "permission", "provider", "plugin", "instructions"])
  }))

live("a profile fragment cannot set a key of the object prototype at any depth that the generated configuration has", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedJob("claude-code")
    yield* fs.makeDirectory(join(staged.job.profile_dir, "config"))
    yield* fs.writeFileString(
      join(staged.job.profile_dir, "config/claude-code.json"),
      '{"__proto__":{"polluted":true},"constructor":{"name":"x"},"prototype":{"y":2},"permissions":{"__proto__":{"deep":true},"constructor":1,"allow":["Bash"]},"env":{"A":"1"}}'
    )
    const context = yield* preparedHarness(staged, "secret")
    const written = yield* fs.readFileString(context.configPath)
    expect(written).toBe(`${JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allow: ["Bash"] }, env: { A: "1" } }, null, 2)}\n`)
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false)
    expect((yield* fs.stat(context.configPath)).mode & 0o777).toBe(0o600)
  }))
