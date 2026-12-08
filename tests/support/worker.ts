import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DateTime, Duration, Effect, FileSystem, Layer, Result } from "effect"
import { c as createTar } from "tar"
import { prepareHarness as prepareHarnessInEffect, WorkerEnvironment } from "../../src/harnesses"
import { type AuthMode, type Route, routeOf } from "../../src/routes"
import type { Stop } from "../../src/runtime"
import { type Command, Subprocess } from "../../src/subprocess"
import type { Harness, RunRecord, WorkerJob } from "../../src/types"
import * as Worker from "../../src/worker"
import { neverStopped } from "./stop"

export const FIXTURE_KEY = "test-secret-never-publish"

const EXECUTABLES = { "claude-code": "claude", opencode: "opencode", codex: "codex" } as const satisfies Record<Harness, string>

const MODELS = { "claude-code": "claude-example", opencode: "openrouter/vendor/model", codex: "gpt-example" } as const satisfies Record<Harness, string>

export const routeFor = (harness: Harness, auth?: AuthMode): Route => Result.getOrThrow(routeOf({ harness, auth }))

export interface StagedRun {
  readonly root: string
  readonly job: WorkerJob
  readonly credentialVariable: string
  readonly raw: string
  readonly bin: string
  readonly syncCalls: string
}

interface StagingPlan {
  readonly harness?: Harness
  readonly auth?: AuthMode
  readonly afterVersion: (place: { readonly root: string; readonly raw: string }) => string
  readonly sources?: Readonly<Record<string, string>>
  readonly links?: Readonly<Record<string, string>>
}

const recordOf = (route: Route): RunRecord => ({
  schema: "ultrafuzz.run.v2",
  id: "20261103-120000-abcd1234",
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://example.com/source", commit: "abc" },
  profile: { name: "v2/test", sha256: "" },
  harness: { name: route.harness, model: MODELS[route.harness], provider: route.provider, auth: route.auth },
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

export const stagedJob = Effect.fn("stagedJob")(function*(harness: Harness = "opencode", auth?: AuthMode) {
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
    record: recordOf(routeFor(harness, auth))
  }
  for (const directory of [job.workspace, job.profile_dir, job.reference_dir, job.output_dir]) yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(job.prompt_path, "Inspect source and write a report.")
  yield* fs.writeFileString(join(job.profile_dir, "prompt.mdx"), "Inspect source.")
  return { root, job, raw: join(job.output_dir, "raw") }
})

const writeSources = (directory: string, { sources = {}, links = {} }: Pick<StagingPlan, "sources" | "links">): ReadonlyArray<string> => {
  const files = { "source.sol": "// source", ...sources }
  for (const name of [...Object.keys(files), ...Object.keys(links)]) mkdirSync(dirname(join(directory, name)), { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text)
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(directory, name))
  return [...new Set([...Object.keys(files), ...Object.keys(links)].map((name) => name.split("/")[0] ?? name))]
}

export const stagedRun = Effect.fn("stagedRun")(function*(plan: StagingPlan) {
  const harness = plan.harness ?? "opencode"
  const fs = yield* FileSystem.FileSystem
  const { root, job, raw } = yield* stagedJob(harness, plan.auth)
  const source = join(root, "source")
  const bin = join(root, "bin")
  const syncCalls = join(root, "sync-calls.txt")
  yield* fs.makeDirectory(source)
  yield* fs.makeDirectory(bin)
  const top = writeSources(source, plan)
  yield* Effect.promise(() => createTar({ gzip: true, cwd: source, file: join(root, "source.tar.gz") }, [...top]))
  const script = `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo '1.19.3'; exit 0; fi\n${plan.afterVersion({ root, raw })}\n`
  yield* fs.writeFileString(join(bin, EXECUTABLES[harness]), script)
  yield* fs.writeFileString(join(bin, "sync"), `#!/bin/sh\necho "$*" >> '${syncCalls}'\n`)
  for (const name of [EXECUTABLES[harness], "sync"]) chmodSync(join(bin, name), 0o755)
  yield* fs.writeFileString(join(root, "job.json"), JSON.stringify(job))
  const staged: StagedRun = { root, job, raw, bin, syncCalls, credentialVariable: routeFor(harness, plan.auth).variable }
  return staged
})

interface TestLimits {
  readonly grace?: number
  readonly sync?: number
  readonly exit?: (code: number) => void
  readonly breath?: number
  readonly heartbeat?: number
  readonly write?: number
}

const limitsOf = (limits: TestLimits): Layer.Layer<never> =>
  Layer.effect(
    Worker.WorkerLimits,
    Effect.map(Worker.WorkerLimits, (defaults) => ({
      stopGrace: limits.grace === undefined ? defaults.stopGrace : Duration.millis(limits.grace),
      syncTimeout: limits.sync === undefined ? defaults.syncTimeout : Duration.millis(limits.sync),
      exportYieldInterval: limits.breath === undefined ? defaults.exportYieldInterval : Duration.millis(limits.breath),
      heartbeatInterval: limits.heartbeat === undefined ? defaults.heartbeatInterval : Duration.millis(limits.heartbeat),
      exportWrite: limits.write === undefined ? defaults.exportWrite : Duration.millis(limits.write),
      exitAfterGrace: limits.exit ?? defaults.exitAfterGrace
    }))
  )

const SYNC_OF_THE_SYSTEM = "/usr/bin/sync"

interface Spawn {
  readonly command: Command
  readonly env: Readonly<Record<string, string | undefined>> | undefined
  readonly pid: number
}

type Spawned = (spawn: Spawn) => void

const subprocessOf = (bin: string, setting: Pick<WorkerSetting, "sync" | "spawned" | "startedAs">): Layer.Layer<Subprocess> =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      Subprocess,
      Effect.map(Subprocess, (real) =>
        Subprocess.of({
          ...real,
          spawn: (command, options) => {
            const [program, ...args] = command
            const routed: Command = setting.sync !== "of-the-system" && program === SYNC_OF_THE_SYSTEM ? [join(bin, "sync"), ...args] : command
            return Effect.tap(real.spawn(setting.startedAs?.(routed) ?? routed, options), (handle) => Effect.sync(() => setting.spawned?.({ command, env: options?.env, pid: handle.pid })))
          }
        }))
    ),
    Subprocess.layer
  ))

interface WorkerSetting {
  readonly credentials?: Readonly<Record<string, string>>
  readonly limits?: TestLimits
  readonly stop?: Layer.Layer<Stop>
  readonly files?: Layer.Layer<FileSystem.FileSystem>
  readonly sync?: "recorded-by-the-fixture" | "of-the-system"
  readonly spawned?: Spawned
  readonly startedAs?: (command: Command) => Command
}

type RunToWorkOn = Pick<StagedRun, "root" | "bin"> & Partial<Pick<StagedRun, "credentialVariable">>

export const workerOn = Effect.fn("workerOn")((staged: RunToWorkOn, setting: WorkerSetting = {}) =>
  Effect.provide(
    Worker.runWorker(staged.root),
    Layer.fresh(Layer.mergeAll(
      limitsOf(setting.limits ?? {}),
      Layer.succeed(WorkerEnvironment, {
        PATH: `${staged.bin}:/usr/bin:/bin`,
        ...(setting.credentials ?? { [staged.credentialVariable ?? routeFor("opencode").variable]: FIXTURE_KEY })
      }),
      setting.files ?? BunFileSystem.layer,
      subprocessOf(staged.bin, setting),
      setting.stop ?? neverStopped
    ))
  )
)

export const preparedHarness = Effect.fn("preparedHarness")((staged: { readonly root: string; readonly job: WorkerJob }, key: string) =>
  prepareHarnessInEffect({ root: staged.root, job: staged.job, route: routeFor(staged.job.record.harness.name, staged.job.record.harness.auth), credential: key })
)
