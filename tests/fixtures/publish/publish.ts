import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer } from "effect"
import { Git } from "../../../src/git"
import { GitHubCli } from "../../../src/github"
import { type PublicationFailed, Publisher, type ResultsMerged } from "../../../src/publish"
import { Subprocess } from "../../../src/subprocess"
import { isTrustedAsRecordToPublish } from "../../support/publication"

const [recordFile = "", packageDirectory = ""] = process.argv.slice(2)

const stored: unknown = await Bun.file(recordFile).json()
if (!isTrustedAsRecordToPublish(stored)) throw new TypeError(`${recordFile} does not hold what the publisher reads of a record.`)

const hostTools = Layer.mergeAll(Layer.provide(Git.layer, Subprocess.layer), Layer.provide(GitHubCli.layer, Subprocess.layer), BunFileSystem.layer)

const told = (failure: ResultsMerged | PublicationFailed): string =>
  `${failure.name}: ${failure.message}${failure._tag === "ResultsMerged" && failure.pr_url ? `\npr_url: ${failure.pr_url}` : ""}\n`

const published = Effect.flatMap(Publisher, (publisher) => publisher.publish({ record: stored, packageDirectory }))

await Effect.runPromise(Effect.provide(
  Effect.match(published, {
    onSuccess: (pullRequest) => {
      process.stdout.write(`${JSON.stringify(pullRequest)}\n`)
    },
    onFailure: (failure) => {
      process.stderr.write(told(failure))
      process.exitCode = 1
    }
  }),
  Layer.provide(Publisher.layer, hostTools)
))
