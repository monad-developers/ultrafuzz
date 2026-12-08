import { createReadStream } from "node:fs"
import { Effect, Schema } from "effect"
import { extract as extractTar } from "tar"
import { sentenceOf } from "./thrown"

class SourceArchiveNotExtracted extends Schema.TaggedError<SourceArchiveNotExtracted>()("SourceArchiveNotExtracted", { cause: Schema.Defect() }) {
  override get message() {
    return sentenceOf(this.cause)
  }
}

interface Extraction {
  readonly archive: string
  readonly into: string
  readonly cutoffEpochMs: number
  readonly stopRequested: () => boolean
}

type Outcome = { readonly _tag: "Extracted" } | { readonly _tag: "Failed"; readonly cause: unknown }

const LOOK_AT_STOP_AND_CLOCK_EVERY_MS = 100

const startExtraction = (extraction: Extraction, settle: (outcome: Outcome) => void): () => void => {
  const source = createReadStream(extraction.archive)
  const halt = new AbortController()
  const startNoEntryAfterTheHalt = () => halt.signal.throwIfAborted()
  const stopWith = (cause: unknown) => {
    clearInterval(watch)
    halt.abort(cause)
    source.destroy()
  }
  const watch = setInterval(() => {
    const stopped = extraction.stopRequested()
    if (!stopped && Date.now() < extraction.cutoffEpochMs) return
    const cause = new Error(stopped ? "Cancelled during source preparation" : "Timed out preparing source")
    stopWith(cause)
    settle({ _tag: "Failed", cause })
  }, LOOK_AT_STOP_AND_CLOCK_EVERY_MS)
  extractTar({ input: source, cwd: extraction.into, preservePaths: false, onEntry: startNoEntryAfterTheHalt }).then(
    () => {
      clearInterval(watch)
      settle({ _tag: "Extracted" })
    },
    (cause: unknown) => {
      stopWith(cause)
      settle({ _tag: "Failed", cause })
    }
  )
  return () => stopWith(undefined)
}

export const extractSourceArchive = Effect.fn("SourceArchive.extract")((extraction: Extraction) =>
  Effect.callback<void, SourceArchiveNotExtracted>((resume) => {
    const abandon = startExtraction(extraction, (outcome) => {
      resume(outcome._tag === "Extracted" ? Effect.void : Effect.fail(new SourceArchiveNotExtracted({ cause: outcome.cause })))
    })
    return Effect.sync(abandon)
  })
)
