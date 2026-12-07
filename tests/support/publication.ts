import { Schema } from "effect"
import type { RunRecord } from "../../src/types"

const PropertiesThatThePublisherReads = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  source: Schema.Struct({ repository: Schema.String }),
  publication: Schema.Struct({ repository: Schema.NullOr(Schema.String), branch: Schema.String, path: Schema.String })
})

const hasThePropertiesThatThePublisherReads = Schema.is(PropertiesThatThePublisherReads)

export const isTrustedAsRecordToPublish = (stored: unknown): stored is RunRecord => hasThePropertiesThatThePublisherReads(stored)
