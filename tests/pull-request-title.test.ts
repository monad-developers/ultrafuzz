import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { parse } from "yaml"
import { environmentOfThisProcessWith, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const WORKFLOW = resolve(import.meta.dir, "../.github/workflows/pull-request.yml")

const Workflow = Schema.Struct({
  on: Schema.Struct({ pull_request: Schema.Struct({ types: Schema.Array(Schema.String) }) }),
  permissions: Schema.Struct({}),
  jobs: Schema.Struct({
    title: Schema.Struct({
      steps: Schema.Tuple([Schema.Struct({ env: Schema.Struct({ TITLE: Schema.String }), run: Schema.String })])
    })
  })
})

const Keys = Schema.Record(Schema.String, Schema.Unknown)

const KeysOfTheTitleJob = Schema.Struct({ jobs: Schema.Struct({ title: Keys }) })

const KeysOfItsStep = Schema.Struct({ steps: Schema.Tuple([Keys]) })

const parsedWorkflow = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const parsed: unknown = parse(yield* fs.readFileString(WORKFLOW))
  return parsed
})

const workflow = Effect.flatMap(parsedWorkflow, Schema.decodeUnknownEffect(Workflow))

const checked = Effect.fn("checked")(function*(title: string) {
  const [step] = (yield* workflow).jobs.title.steps
  const result = yield* (yield* Subprocess).run(["bash", "-e", "-c", step.run], { env: environmentOfThisProcessWith({ TITLE: title }) })
  return { ending: result.ending, said: result.stdout }
})

const PASSED = { ending: { _tag: "Exited", code: 0 }, said: "" } as const

const refused = (title: string) => ({
  ending: { _tag: "Exited", code: 1 } as const,
  said: [
    `This title is not a conventional-commit title: ${title}`,
    "Write it as type(scope)!: subject, with one space after the colon. The scope and the \"!\" are optional.",
    "The types are: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test.",
    ""
  ].join("\n")
})

live("the title check of a pull request accepts a type, an optional scope, an optional mark of a breaking change, a colon and a subject", () =>
  Effect.gen(function*() {
    const titles = [
      "feat: name the repository in the text line of list",
      "fix(engine): keep the record of a launch that was interrupted",
      "refactor!: move the source to Effect",
      "build(ci/lint)!: refuse a comment in every text file",
      "docs: a subject with a colon: and more",
      ...["build", "chore", "ci", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"].map((type) => `${type}: subject`)
    ]
    for (const title of titles) expect(yield* checked(title)).toEqual(PASSED)
  }))

live("the title check of a pull request refuses a title without a known type, without the colon and one space, or without a subject", () =>
  Effect.gen(function*() {
    const titles = [
      "Name the repository in the text line of list",
      "feat name the repository",
      "feat:name the repository",
      "feat:  two spaces",
      "feat: ",
      "feat:",
      "Feat: a type in capitals",
      "feature: a type that is not on the list",
      "feat(): an empty scope",
      "feat(CLI): a scope in capitals",
      "feat (cli): a space before the scope",
      "feat!(cli): the mark before the scope",
      " feat: a space before the type",
      "wip feat: words before the type",
      ""
    ]
    for (const title of titles) expect(yield* checked(title)).toEqual(refused(title))
  }))

live("the title reaches the script as a value of the environment, so its text is never run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const marker = join(yield* fs.makeTempDirectoryScoped(), "ran")
    const [step] = (yield* workflow).jobs.title.steps
    expect(step.env.TITLE).toBe("${{ github.event.pull_request.title }}")
    expect(step.run).not.toContain("${{")
    for (const text of [`$(touch ${marker})`, `\`touch ${marker}\``, `"; touch ${marker}; "`, `'; touch ${marker}; '`]) {
      expect(yield* checked(`feat: ${text}`)).toEqual(PASSED)
      expect(yield* checked(text)).toEqual(refused(text))
    }
    expect(yield* fs.exists(marker)).toBe(false)
  }))

live("the title check runs when a pull request is opened and when its title is edited, with no permission and no action of another party", () =>
  Effect.gen(function*() {
    const parsed = yield* workflow
    expect(parsed.on.pull_request.types).toEqual(["opened", "edited", "reopened", "synchronize"])
    expect(parsed.permissions).toEqual({})
    const job = (yield* Schema.decodeUnknownEffect(KeysOfTheTitleJob)(yield* parsedWorkflow)).jobs.title
    const { steps: [step] } = yield* Schema.decodeUnknownEffect(KeysOfItsStep)(job)
    expect([Object.keys(job), Object.keys(step)]).toEqual([["runs-on", "steps"], ["name", "env", "run"]])
  }))
