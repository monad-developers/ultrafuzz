import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { chmodSync, lstatSync, mkdirSync, readFileSync, type Stats, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { ByteSize, DateTime, Deferred, Duration, Effect, FileSystem, Layer, Option, PlatformError, Result } from "effect"
import { c as createTar } from "tar"
import * as HarnessAdapters from "../../src/harness-adapters"
import { prepareHarness as prepareHarnessInEffect, WorkerEnvironment } from "../../src/harnesses"
import { Stop, type StopSignal } from "../../src/runtime"
import { Subprocess } from "../../src/subprocess"
import type { Harness, RunRecord, WorkerJob } from "../../src/types"
import * as Worker from "../../src/worker"

export const FIXTURE_KEY = "test-secret-never-publish"

const EXECUTABLES = { "claude-code": "claude", opencode: "opencode", codex: "codex" } as const satisfies Record<Harness, string>

export interface StagedRun {
  readonly root: string
  readonly job: WorkerJob
  readonly raw: string
  readonly bin: string
  readonly syncCalls: string
}

export interface StagingPlan {
  readonly harness?: Harness
  readonly afterVersion: (place: { readonly root: string; readonly raw: string }) => string
  readonly sources?: Readonly<Record<string, string>>
}

const recordOf = (harness: Harness): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id: "20261103-120000-abcd1234",
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://example.com/source", commit: "abc" },
  profile: { name: "v2/test", sha256: "" },
  harness: { name: harness, model: "openrouter/vendor/model" },
  state: "prepared",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00.000Z",
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unavailable" },
  executor: { name: "docker", cpu: 1, memory_mib: 1024, timeout_seconds: 3600, container_name: "ultrafuzz-test", volume_name: "ultrafuzz-test", runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: "ultrafuzz/test", path: "attempts/test/runs/test", pr_url: null }
})

export const stagedJob = Effect.fn("stagedJob")(function*(harness: Harness = "opencode") {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-worker-test-" })
  yield* fs.chmod(root, 0o755)
  const job: WorkerJob = {
    deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
    workspace: join(root, "workspace"),
    output_dir: join(root, "outputs"),
    profile_dir: join(root, "profile"),
    reference_dir: join(root, "reference"),
    prompt_path: join(root, "prompt.txt"),
    record: recordOf(harness)
  }
  for (const directory of [job.workspace, job.profile_dir, job.reference_dir, job.output_dir]) yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(job.prompt_path, "Inspect source and write a report.")
  yield* fs.writeFileString(join(job.profile_dir, "prompt.mdx"), "Inspect source.")
  return { root, job, raw: join(job.output_dir, "raw") }
})

const writeSources = (directory: string, sources: Readonly<Record<string, string>>): ReadonlyArray<string> => {
  for (const [name, text] of Object.entries(sources)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), text)
  }
  return [...new Set(Object.keys(sources).map((name) => name.split("/")[0] ?? name))]
}

export const stagedRun = Effect.fn("stagedRun")(function*(plan: StagingPlan) {
  const harness = plan.harness ?? "opencode"
  const fs = yield* FileSystem.FileSystem
  const { root, job, raw } = yield* stagedJob(harness)
  const source = join(root, "source")
  const bin = join(root, "bin")
  const syncCalls = join(root, "sync-calls.txt")
  yield* fs.makeDirectory(source)
  yield* fs.makeDirectory(bin)
  const top = writeSources(source, { "source.sol": "// source", ...plan.sources })
  yield* Effect.promise(() => createTar({ gzip: true, cwd: source, file: join(root, "source.tar.gz") }, [...top]))
  const script = `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo '1.19.3'; exit 0; fi\n${plan.afterVersion({ root, raw })}\n`
  yield* fs.writeFileString(join(bin, EXECUTABLES[harness]), script)
  yield* fs.writeFileString(join(bin, "sync"), `#!/bin/sh\necho "$*" >> '${syncCalls}'\n`)
  for (const name of [EXECUTABLES[harness], "sync"]) chmodSync(join(bin, name), 0o755)
  yield* fs.writeFileString(join(root, "job.json"), JSON.stringify(job))
  const staged: StagedRun = { root, job, raw, bin, syncCalls }
  return staged
})

export interface TestLimits {
  readonly grace?: number
  readonly sync?: number
  readonly exit?: (code: number) => void
  readonly breath?: number
  readonly heartbeat?: number
}

const limitsOf = (limits: TestLimits): Layer.Layer<never> =>
  Layer.effect(
    Worker.WorkerLimits,
    Effect.map(Worker.WorkerLimits, (defaults) => ({
      stopGrace: limits.grace === undefined ? defaults.stopGrace : Duration.millis(limits.grace),
      syncTimeout: limits.sync === undefined ? defaults.syncTimeout : Duration.millis(limits.sync),
      exportYieldInterval: limits.breath === undefined ? defaults.exportYieldInterval : Duration.millis(limits.breath),
      heartbeatInterval: limits.heartbeat === undefined ? defaults.heartbeatInterval : Duration.millis(limits.heartbeat),
      exitAfterGrace: limits.exit ?? defaults.exitAfterGrace
    }))
  )

const listenForStopSignals = Effect.acquireRelease(
  Effect.sync(() => {
    const received = Deferred.makeUnsafe<StopSignal>()
    const deliver = (signal: StopSignal) => (): void => {
      Deferred.doneUnsafe(received, Effect.succeed(signal))
    }
    const listeners = { SIGTERM: deliver("SIGTERM"), SIGINT: deliver("SIGINT") }
    process.on("SIGTERM", listeners.SIGTERM)
    process.on("SIGINT", listeners.SIGINT)
    return { received, listeners }
  }),
  ({ listeners }) =>
    Effect.sync(() => {
      process.off("SIGTERM", listeners.SIGTERM)
      process.off("SIGINT", listeners.SIGINT)
    })
)

export const StopSignalsOfThisProcess = Layer.succeed(Stop, Stop.of({ claim: Effect.map(listenForStopSignals, ({ received }) => received) }))

const platform = Layer.mergeAll(BunFileSystem.layer, Subprocess.layer, StopSignalsOfThisProcess)

export interface WorkerSetting {
  readonly limits?: TestLimits
  readonly stop?: Layer.Layer<Stop>
  readonly files?: Layer.Layer<FileSystem.FileSystem>
}

export const workerOn = Effect.fn("workerOn")((staged: Pick<StagedRun, "root" | "bin">, setting: WorkerSetting = {}) =>
  Effect.provide(
    Worker.runWorker(staged.root),
    Layer.mergeAll(
      limitsOf(setting.limits ?? {}),
      Layer.succeed(WorkerEnvironment, { PATH: `${staged.bin}:/usr/bin:/bin`, OPENROUTER_API_KEY: FIXTURE_KEY }),
      setting.files ?? BunFileSystem.layer,
      Subprocess.layer,
      setting.stop ?? StopSignalsOfThisProcess
    )
  )
)

export const preparedHarness = Effect.fn("preparedHarness")((staged: { readonly root: string; readonly job: WorkerJob }, key: string) =>
  prepareHarnessInEffect({ root: staged.root, job: staged.job, key })
)

export const runWorker = (root: string, limits: TestLimits = {}): Promise<RunRecord> =>
  Effect.runPromise(Effect.provide(Worker.runWorker(root), Layer.mergeAll(limitsOf(limits), platform)))

const onDisk = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>): Promise<A> => Effect.runPromise(Effect.provide(effect, BunFileSystem.layer))

export const prepareHarness = (root: string, job: WorkerJob, key: string) => onDisk(prepareHarnessInEffect({ root, job, key }))

export const removeProjectCustomizations = (root: string): Promise<void> => onDisk(Worker.removeHarnessAutoDiscoveryInputs(root))

const typeOf = (stat: Stats): FileSystem.File.Type => stat.isFile() ? "File" : stat.isDirectory() ? "Directory" : stat.isSymbolicLink() ? "SymbolicLink" : "Unknown"

const infoOf = (stat: Stats): FileSystem.File.Info => ({
  type: typeOf(stat),
  mtime: Option.some(stat.mtime),
  atime: Option.some(stat.atime),
  birthtime: Option.some(stat.birthtime),
  dev: BigInt(stat.dev),
  ino: Option.some(BigInt(stat.ino)),
  mode: stat.mode,
  nlink: Option.some(BigInt(stat.nlink)),
  uid: Option.some(stat.uid),
  gid: Option.some(stat.gid),
  rdev: Option.some(BigInt(stat.rdev)),
  size: ByteSize.bytes(stat.size),
  blksize: Option.some(ByteSize.bytes(stat.blksize)),
  blocks: Option.some(BigInt(stat.blocks))
})

const refusedBySystem = (method: string) => (cause: unknown): PlatformError.PlatformError =>
  PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method, cause })

const FilesReadWithoutWaiting = FileSystem.layerNoop({
  lstat: (path) => Effect.try({ try: () => infoOf(lstatSync(path)), catch: refusedBySystem("lstat") }),
  readFileString: (path) => Effect.try({ try: () => readFileSync(path, "utf8"), catch: refusedBySystem("readFileString") })
})

export const nonemptyReport = (path: string): boolean => Effect.runSync(Effect.provide(Worker.nonemptyReport(path), FilesReadWithoutWaiting))

export const deadlines = (start: number, end: number, configuredDuration = end - start): Worker.Deadlines =>
  Result.getOrThrow(Worker.deadlines({ start, end, configuredDuration }))

export const profileEnvironment = (name: Harness, fragment: HarnessAdapters.JsonObject): Record<string, string> =>
  Result.getOrThrow(HarnessAdapters.profileEnvironment(name, fragment))

export const codexPricingModelMatches = (selected: string, configs: ReadonlyArray<unknown>, observed: ReadonlyArray<string>): boolean =>
  HarnessAdapters.codexPricingModelMatches({ selected, configs, observed })
