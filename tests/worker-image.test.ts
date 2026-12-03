import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { TestConsole } from "effect/testing"
import { parse } from "yaml"
import { environmentOfThisProcessWith, exitCode, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { modalWorld, record } from "./support/fake-modal"
import { fakeTool } from "./support/host-tools"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const ROOT = resolve(import.meta.dir, "..")

const DEBIAN: Readonly<Record<string, { readonly release: number; readonly glibcMinor: number }>> = {
  bookworm: { release: 12, glibcMinor: 36 },
  trixie: { release: 13, glibcMinor: 41 }
}

const GLIBC_MINOR_THAT_RECON_NEEDS = 39

const UNPRIVILEGED = "10001:10001"

const FULL_COMMIT = "0123456789abcdef0123456789abcdef01234567"

const Workflow = Schema.Struct({
  jobs: Schema.Struct({
    image: Schema.Struct({
      steps: Schema.Array(Schema.Struct({
        name: Schema.optional(Schema.String),
        run: Schema.optional(Schema.String),
        env: Schema.optional(Schema.Record(Schema.String, Schema.String))
      }))
    })
  })
})

const textOf = Effect.fn("textOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(join(ROOT, path))
})

const dockerfile = Effect.gen(function*() {
  const { executor, modal, packageRoot } = yield* modalWorld
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(join(packageRoot, "Dockerfile"), yield* textOf("Dockerfile"))
  yield* executor.prepare(record())
  const [build] = modal.builds
  return { base: build?.base ?? "", commands: build?.commands ?? [] }
}).pipe(Effect.provide(TestConsole.layer))

const debianOfTheImage = Effect.map(dockerfile, ({ base }) => DEBIAN[/-([a-z]+)-slim$/.exec(base)?.[1] ?? ""])

const scriptsOfTheWorkflow = Effect.gen(function*() {
  const workflow = yield* Schema.decodeUnknownEffect(Workflow)(parse(yield* textOf(".github/workflows/image.yml")))
  return workflow.jobs.image.steps.flatMap((step) => step.run === undefined ? [] : [{ lines: step.run.split("\n").map((line) => line.trim()), run: step.run, env: step.env ?? {} }])
})

const fuzzingStep = Effect.gen(function*() {
  const [step] = (yield* scriptsOfTheWorkflow).filter((script) => script.lines.some((line) => /(^|\s)recon\s/.test(line) && !line.includes("--help")))
  return step ?? { lines: [], run: "exit 1", env: {} }
})

const pinsOf = (env: Readonly<Record<string, string>>) => Object.keys(env).filter((name) => name.endsWith("_COMMIT"))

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
    const scripts = yield* scriptsOfTheWorkflow
    const lines = scripts.flatMap((script) => script.lines)
    const toolStep = scripts.find((script) => script.lines.some((line) => line.startsWith("covg-eval --help")))
    const started = (toolStep?.lines ?? []).filter((line) => /^recon(-generate)? --help(\s|$)/.test(line)).map((line) => line.split(" ")[0])
    expect([...new Set(started)].sort()).toEqual(["recon", "recon-generate"])
    expect(lines.filter((line) => /command -v|test -x/.test(line) && /\brecon/.test(line))).toEqual([])
  }))

live("the image workflow fuzzes a generated Chimera harness with recon as the unprivileged user, on dependencies that are pinned by commit", () =>
  Effect.gen(function*() {
    const step = yield* fuzzingStep
    expect(step.run).toContain(`--user ${UNPRIVILEGED}`)
    expect(step.lines.some((line) => line.startsWith("forge init "))).toBe(true)
    expect(step.lines).toContain("recon-generate")
    expect(step.lines.some((line) => line.includes("Recon-Fuzz/chimera"))).toBe(true)
    expect(step.lines.filter((line) => line.includes("forge install"))).toEqual([])
    expect(step.lines.filter((line) => line.includes("submodule"))).toEqual([])
    expect(step.lines).toContain('printf "\\n@chimera/=lib/chimera/src/\\n" >> remappings.txt')
    expect(step.run).toContain("--env FOUNDRY_DYNAMIC_TEST_LINKING=false ")
    expect(pinsOf(step.env).length).toBeGreaterThan(0)
    for (const name of pinsOf(step.env)) expect(step.run).toContain(`--env ${name} `)
  }))

live("the fuzzing step starts no container unless each dependency is pinned to a full commit", () =>
  Effect.gen(function*() {
    const docker = yield* fakeTool({ name: "docker" })
    const subprocess = yield* Subprocess
    const step = yield* fuzzingStep
    const pinned = Object.fromEntries(pinsOf(step.env).map((name) => [name, FULL_COMMIT]))
    const ends = (env: Readonly<Record<string, string>>) =>
      Effect.map(subprocess.run(["bash", "-e", "-c", step.run], { env: environmentOfThisProcessWith(env) }), (done) => exitCode(done.ending))
    for (const name of pinsOf(step.env)) {
      for (const loose of ["", "main", "v1.0.0", FULL_COMMIT.slice(0, 7), FULL_COMMIT.toUpperCase(), `${FULL_COMMIT}0`]) {
        expect(yield* ends({ ...pinned, [name]: loose })).toBe(1)
      }
    }
    expect(yield* docker.calls).toEqual([])
    expect(yield* ends(pinned)).toBe(0)
    const calls = yield* docker.calls
    expect(calls.length).toBe(1)
    expect(calls[0]?.args.join(" ")).toContain(`run --rm --user ${UNPRIVILEGED} `)
  }))

live("the docs name the Debian release of the worker image, and no page says that Recon does not start", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const pages = (yield* fs.readDirectory(join(ROOT, "docs"))).filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)
    const texts = yield* Effect.forEach(pages, textOf, { concurrency: 1 })
    expect(pages.filter((_, index) => /recon[^.\n]*does not start/i.test(texts[index] ?? ""))).toEqual([])
    expect(yield* textOf("docs/worker-image.md")).toContain(`Debian ${(yield* debianOfTheImage)?.release ?? 0}`)
  }))
