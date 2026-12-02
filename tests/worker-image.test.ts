import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Result, Schema } from "effect"
import { parse } from "yaml"
import { contextFreeDockerInstructions } from "../src/modal"
import * as it from "./support/effect"

const live = it.liveLayer(BunFileSystem.layer)

const ROOT = resolve(import.meta.dir, "..")

const DEBIAN: Readonly<Record<string, { readonly release: number; readonly glibcMinor: number }>> = {
  bookworm: { release: 12, glibcMinor: 36 },
  trixie: { release: 13, glibcMinor: 41 }
}

const GLIBC_MINOR_THAT_RECON_NEEDS = 39

const Workflow = Schema.Struct({
  jobs: Schema.Struct({
    image: Schema.Struct({
      steps: Schema.Array(Schema.Struct({
        name: Schema.optional(Schema.String),
        run: Schema.optional(Schema.String)
      }))
    })
  })
})

const textOf = Effect.fn("textOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(ROOT, path))
})

const dockerfile = Effect.map(textOf("Dockerfile"), (text) => Result.getOrThrow(contextFreeDockerInstructions(text)))

const debianOfTheImage = Effect.map(dockerfile, ({ base }) => DEBIAN[/-([a-z]+)-slim$/.exec(base)?.[1] ?? ""])

const scriptsOfTheWorkflow = Effect.gen(function*() {
  const workflow = yield* Schema.decodeUnknownEffect(Workflow)(parse(yield* textOf(".github/workflows/image.yml")))
  return workflow.jobs.image.steps.flatMap((step) => step.run === undefined ? [] : [{ lines: step.run.split("\n").map((line) => line.trim()) }])
})

live("the base of the worker image is a Debian release whose C library is new enough for the Recon binary", () =>
  Effect.gen(function*() {
    expect((yield* debianOfTheImage)?.glibcMinor ?? 0).toBeGreaterThanOrEqual(GLIBC_MINOR_THAT_RECON_NEEDS)
  }))

live("the build of the worker image starts recon and recon-generate, so an image in which one of them cannot start is not built", () =>
  Effect.gen(function*() {
    const install = (yield* dockerfile).commands.find((command) => command.includes("recon-fuzzer/releases")) ?? ""
    expect(install).toMatch(/^RUN /)
    expect(install).toMatch(/&&\s+recon --help(\s|$)/)
    expect(install).toMatch(/&&\s+recon-generate --help(\s|$)/)
  }))

live("the image workflow starts recon and recon-generate, and does not only look for their files", () =>
  Effect.gen(function*() {
    const lines = (yield* scriptsOfTheWorkflow).flatMap((script) => script.lines)
    const started = lines.filter((line) => /^recon(-generate)? --help(\s|$)/.test(line)).map((line) => line.split(" ")[0])
    expect([...new Set(started)].sort()).toEqual(["recon", "recon-generate"])
    expect(lines.filter((line) => /command -v|test -x/.test(line) && /\brecon/.test(line))).toEqual([])
  }))

live("the docs name the Debian release of the worker image, and no page says that Recon does not start", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const pages = (yield* fs.readDirectory(join(ROOT, "docs"))).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)
    const texts = yield* Effect.forEach(pages, textOf, { concurrency: 1 })
    expect(pages.filter((_, index) => /recon[^.\n]*does not start/i.test(texts[index] ?? ""))).toEqual([])
    expect(yield* textOf("docs/worker-image.md")).toContain(`Debian ${(yield* debianOfTheImage)?.release ?? 0}`)
  }))
