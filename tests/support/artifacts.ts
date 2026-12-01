import { Effect, FileSystem, Schema } from "effect"
import { join } from "node:path"
import { prepareArtifacts, redactDirectory } from "../../src/artifacts"
import type { RunRecord } from "../../src/types"

export class PackageRefused extends Schema.TaggedError<PackageRefused>()("PackageRefused", { message: Schema.String, cause: Schema.Defect() }) {}

const refused = (cause: unknown) => new PackageRefused({ message: cause instanceof Error ? cause.message : String(cause), cause })

export const finishedRecord = (): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id: "20261103-120000-aabbccdd",
  label: "baseline",
  ultrafuzz_version: "0.2.0",
  source: { repository: "example/source", commit: "a".repeat(40) },
  profile: { name: "v2/audit", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "provider/model" },
  state: "finished",
  status: "succeeded",
  end: "completed",
  exit_code: 0,
  created_at: "2026-11-03T12:00:00Z",
  started_at: "2026-11-03T12:00:01Z",
  finished_at: "2026-11-03T12:10:00Z",
  last_observed_at: null,
  session_id: "session-1",
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: 10, output_tokens: 20, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "modal", app: "ultrafuzz", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, runtime_id: "sb-1", volume_name: "volume-1" },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "pending", repository: "example/results", branch: "ultrafuzz/20261103-120000-aabbccdd", path: "attempts/baseline/runs/20261103-120000-aabbccdd", pr_url: null }
})

export const collectedOutputs = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-artifacts-test-" })
  const source = join(root, "source")
  yield* fs.makeDirectory(join(source, "raw"), { recursive: true })
  yield* fs.writeFileString(join(source, "raw/report.md"), "# Report\nNo findings.\n")
  yield* fs.writeFileString(join(source, "raw/transcript.jsonl"), '{"message":"completed"}\n')
  yield* fs.writeFileString(join(source, "prompt.txt"), "Review the supplied source.\n")
  return { root, source, destination: join(root, "destination") }
})

export const packaged = Effect.fn("packaged")((request: {
  readonly source: string
  readonly destination: string
  readonly record?: RunRecord
  readonly secrets?: ReadonlyArray<string>
}) =>
  Effect.tryPromise({
    try: () => prepareArtifacts(request.source, request.destination, request.record ?? finishedRecord(), [...(request.secrets ?? [])]),
    catch: refused
  })
)

export const redactedInPlace = Effect.fn("redactedInPlace")((root: string, secrets: ReadonlyArray<string>) =>
  Effect.tryPromise({ try: () => redactDirectory(root, [...secrets]), catch: refused })
)
