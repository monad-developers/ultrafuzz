import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { parse } from "yaml"
import { environmentOfThisProcessWith, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const WORKFLOW = resolve(import.meta.dir, "../.github/workflows/pull-request.yml")

const SEARCH_PATH_OF_THIS_PROCESS = process.env["PATH"] ?? ""

const Job = Schema.Struct({
  "continue-on-error": Schema.Boolean,
  permissions: Schema.Record(Schema.String, Schema.String),
  steps: Schema.Tuple([
    Schema.Struct({ uses: Schema.String, with: Schema.Struct({ "fetch-depth": Schema.Number }) }),
    Schema.Struct({ uses: Schema.String }),
    Schema.Struct({ run: Schema.String }),
    Schema.Struct({ env: Schema.Record(Schema.String, Schema.String), run: Schema.String })
  ])
})

const Workflow = Schema.Struct({
  on: Schema.Record(Schema.String, Schema.Unknown),
  permissions: Schema.Record(Schema.String, Schema.String),
  jobs: Schema.Struct({ "new-tests": Job })
})

const jobOfTheWorkflow = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const workflow = yield* Schema.decodeUnknownEffect(Workflow)(parse(yield* fs.readFileString(WORKFLOW)))
  return { workflow, job: workflow.jobs["new-tests"] }
})

live("the job of the pull request workflow may fail without failing the workflow, runs for a pull request only and may only read the repository", () =>
  Effect.gen(function*() {
    const { workflow, job } = yield* jobOfTheWorkflow
    expect(job["continue-on-error"]).toBe(true)
    expect(Object.keys(workflow.on)).toEqual(["pull_request"])
    expect(workflow.permissions).toEqual({})
    expect(job.permissions).toEqual({ contents: "read" })
  }))

live("the job gives the check the first parent of the merge commit as the base and the text of the pull request as a value of the environment", () =>
  Effect.gen(function*() {
    const { job } = yield* jobOfTheWorkflow
    const [checkout, , , step] = job.steps
    expect(checkout.with["fetch-depth"]).toBe(2)
    expect(step.env).toEqual({ PULL_REQUEST_TEXT: "${{ github.event.pull_request.body }}" })
    expect(step.run).toContain("bun scripts/new-tests-on-base.ts HEAD^1 ")
    expect(step.run).not.toContain("${{")
  }))

live("the step of the job prints the report, puts it into the summary of the job as plain text, and ends with the code of the check", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const subprocess = yield* Subprocess
    const [, , , step] = (yield* jobOfTheWorkflow).job.steps
    const directory = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(join(directory, "bun"), "#!/bin/sh\nprintf 'asked: %s\\n' \"$*\"\nprintf 'a line on the error output\\n' >&2\nexit \"$CODE_OF_THE_FAKE\"\n")
    yield* fs.chmod(join(directory, "bun"), 0o755)
    for (const code of [0, 1, 2]) {
      const summary = join(directory, `summary-${code}`)
      const result = yield* subprocess.run(["bash", "-e", "-c", step.run], {
        cwd: directory,
        env: environmentOfThisProcessWith({
          PATH: `${directory}:${SEARCH_PATH_OF_THIS_PROCESS}`,
          RUNNER_TEMP: directory,
          GITHUB_STEP_SUMMARY: summary,
          CODE_OF_THE_FAKE: String(code)
        })
      })
      expect({ ending: result.ending, out: result.stdout, err: result.stderr }).toEqual({
        ending: { _tag: "Exited", code },
        out: "asked: scripts/new-tests-on-base.ts HEAD^1\n",
        err: "a line on the error output\n"
      })
      expect(yield* fs.readFileString(summary)).toBe("~~~~text\nasked: scripts/new-tests-on-base.ts HEAD^1\n~~~~\n")
    }
  }))
