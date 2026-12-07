import { expect } from "bun:test"
import { resolve } from "node:path"
import { Effect } from "effect"
import { launchInput } from "../src/commands/arguments"
import * as it from "./support/effect"

it.effect("an input that is written as name=path keeps the path as it was written, with its spaces, and makes it absolute", () =>
  Effect.gen(function*() {
    expect(yield* launchInput("reference=./some file.md")).toEqual({ name: "reference", path: resolve("./some file.md") })
  }))

it.effect("an input that is written as a JSON object keeps its repository and its revision", () =>
  Effect.gen(function*() {
    const written = '{"name":"upstream","repository":"https://github.com/example/project","revision":"release/v2"}'
    expect(yield* launchInput(written)).toEqual({ name: "upstream", repository: "https://github.com/example/project", revision: "release/v2" })
  }))

it.effect("an input object with a path and a repository, or with a name that leaves its directory, is refused", () =>
  Effect.gen(function*() {
    const both = yield* Effect.flip(launchInput({ name: "bad", path: "/tmp/a", repository: "repo" }))
    expect(both.message).toBe("Input bad needs exactly one of path or repository.")
    const escaping = yield* Effect.flip(launchInput({ name: "../escape", path: "/tmp/a" }))
    expect(escaping.message).toBe("Input name must be a simple name without slashes.")
  }))
