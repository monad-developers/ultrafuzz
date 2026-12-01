import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Predicate } from "effect"
import { Git } from "../../../src/git"
import { GitHubCli } from "../../../src/github"
import { publisherLayer } from "../../../src/publish"
import { type PublicationFailed, Publisher, type ResultsMerged } from "../../../src/reconciler"
import { Subprocess } from "../../../src/subprocess"
import type { RunRecord } from "../../../src/types"

const [recordFile = "", packageDirectory = ""] = process.argv.slice(2)

const isTrustedAsRunRecord = (stored: unknown): stored is RunRecord => Predicate.isObject(stored)

const stored: unknown = await Bun.file(recordFile).json()
if (!isTrustedAsRunRecord(stored)) throw new TypeError(`${recordFile} does not hold a record.`)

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
  Layer.provide(publisherLayer, hostTools)
))
