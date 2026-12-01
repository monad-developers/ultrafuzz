import { createReadStream } from "node:fs"
import { Effect, Schema } from "effect"
import { x as extractTar } from "tar"

export class SourceArchiveNotExtracted extends Schema.TaggedError<SourceArchiveNotExtracted>()("SourceArchiveNotExtracted", { cause: Schema.Defect() }) {
  override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

export interface Extraction {
  readonly archive: string
  readonly into: string
  readonly cutoffEpochMs: number
  readonly stopRequested: () => boolean
}

type Outcome = { readonly _tag: "Extracted" } | { readonly _tag: "Failed"; readonly cause: unknown }

const LOOK_AT_STOP_AND_CLOCK_EVERY_MS = 100

const startExtraction = (extraction: Extraction, settle: (outcome: Outcome) => void): () => void => {
  const unpack = extractTar({ cwd: extraction.into, preservePaths: false })
  const source = createReadStream(extraction.archive)
  const watch = setInterval(() => {
    const stopped = extraction.stopRequested()
    if (!stopped && Date.now() < extraction.cutoffEpochMs) return
    source.destroy()
    unpack.abort(new Error(stopped ? "Cancelled during source preparation" : "Timed out preparing source"))
  }, LOOK_AT_STOP_AND_CLOCK_EVERY_MS)
  unpack.once("close", () => {
    clearInterval(watch)
    settle({ _tag: "Extracted" })
  })
  unpack.once("error", (cause) => {
    clearInterval(watch)
    source.destroy()
    settle({ _tag: "Failed", cause })
  })
  source.once("error", (cause) => {
    clearInterval(watch)
    unpack.abort(cause)
    settle({ _tag: "Failed", cause })
  })
  source.pipe(unpack)
  return () => {
    clearInterval(watch)
    source.destroy()
  }
}

export const extractSourceArchive = Effect.fn("SourceArchive.extract")((extraction: Extraction) =>
  Effect.callback<void, SourceArchiveNotExtracted>((resume) => {
    const abandon = startExtraction(extraction, (outcome) => {
      resume(outcome._tag === "Extracted" ? Effect.void : Effect.fail(new SourceArchiveNotExtracted({ cause: outcome.cause })))
    })
    return Effect.sync(abandon)
  })
)
