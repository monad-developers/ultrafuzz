import { Schema } from "effect"
import { ResultsMerged } from "../../src/publish"
import type { RunRecord } from "../../src/types"

const PropertiesThatThePublisherReads = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  source: Schema.Struct({ repository: Schema.String }),
  publication: Schema.Struct({ repository: Schema.NullOr(Schema.String), branch: Schema.String, path: Schema.String })
})

const hasThePropertiesThatThePublisherReads = Schema.is(PropertiesThatThePublisherReads)

export const isTrustedAsRecordToPublish = (stored: unknown): stored is RunRecord => hasThePropertiesThatThePublisherReads(stored)

export const mergedResultsDiffer = (run: { readonly id: string; readonly pr_url?: string }): ResultsMerged =>
  new ResultsMerged({
    message: `Results for ${run.id} were already merged; these artifacts differ. Preserve the merged result and publish a new run.`,
    ...(run.pr_url === undefined ? {} : { pr_url: run.pr_url })
  })
