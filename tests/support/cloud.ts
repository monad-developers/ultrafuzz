import { setSystemTime } from "bun:test"
import { join } from "node:path"
import { Context, Effect, type Fiber, FileSystem, Layer, Result } from "effect"
import { TestConsole } from "effect/testing"
import { Engine, HostEnvironment } from "../../src/engine"
import {
  type Executor,
  ExecutorFailure,
  ExecutorRegistry,
  type LaunchNotStarted,
  type LaunchUnconfirmed,
  type Observation,
  type OmittedOutput,
  storedRunRecord,
  type StoreFailure,
  type Submission
} from "../../src/executor"
import { PublicationFailed, Publisher, type ResultsMerged } from "../../src/publish"
import { RunReconciler } from "../../src/reconciler"
import { RunRegistry } from "../../src/store"
import type { ExecutorName, LaunchOptions, RunRecord } from "../../src/types"
import { engineWith } from "./engine"
import { temporaryDirectory, workspaceAt } from "./workspace"

export const KEY_VARIABLE = "ULTRAFUZZ_TEST_MODEL_KEY"

export const API_KEY = "test-key-must-never-be-persisted"

export const MINUTE = 60_000

export const OPENAI_VARIABLE = "ULTRAFUZZ_TEST_OPENAI_KEY"

export const OPENAI_KEY = "test-openai-key-must-never-be-persisted"

export const ANTHROPIC_VARIABLE = "ULTRAFUZZ_TEST_ANTHROPIC_KEY"

export const ANTHROPIC_KEY = "test-anthropic-key-must-never-be-persisted"

export const hostEnvironment = { [KEY_VARIABLE]: API_KEY, [OPENAI_VARIABLE]: OPENAI_KEY, [ANTHROPIC_VARIABLE]: ANTHROPIC_KEY }

const systemMillis = (): number => Date.now()

const systemIso = (): string => new Date().toISOString()

const setSystemTimeTo = (ms: number): void => {
  setSystemTime(new Date(ms))
}

const resetSystemTime = (): void => {
  setSystemTime()
}

export const timePasses = (ms: number) => Effect.sync(() => setSystemTimeTo(systemMillis() + ms))

export const timeIs = (iso: string, plusMs = 0) => Effect.sync(() => setSystemTimeTo(Date.parse(iso) + plusMs))

export const systemTimeFrom = (iso: string) => Effect.acquireRelease(timeIs(iso), () => Effect.sync(resetSystemTime))

const errorLines = Effect.map(TestConsole.errorLines, (lines) => lines.map(String))

export const printedBy = Effect.fn("printedBy")(function*<A, E, R>(work: Effect.Effect<A, E, R>) {
  const before = (yield* errorLines).length
  const value = yield* work
  return { value, lines: (yield* errorLines).slice(before) }
})

const neverAsked = (operation: string) => () => Effect.die(new Error(`The test did not expect ${operation}.`))

export const executorThatIsNeverAsked: Executor = {
  prepare: neverAsked("prepare"),
  launch: neverAsked("launch"),
  observe: neverAsked("observe"),
  downloadOutputs: neverAsked("downloadOutputs"),
  cancel: neverAsked("cancel"),
  recoverRecords: neverAsked("recoverRecords"),
  inspectStore: neverAsked("inspectStore"),
  removeStore: neverAsked("removeStore")
}

export const executorWith = (answers: Partial<Executor>): Executor => ({ ...executorThatIsNeverAsked, prepare: () => Effect.void, ...answers })

const only = (executor: Executor): Layer.Layer<ExecutorRegistry> => ExecutorRegistry.loadedOnceBy(() => Effect.succeed(executor))

interface OneExecutor {
  readonly home: string
  readonly executor: Executor
  readonly publisher?: Layer.Layer<Publisher>
  readonly environment?: Readonly<Record<string, string>>
}

export const onExecutor = ({ home, executor, publisher, environment }: OneExecutor) => <A, E, R>(work: Effect.Effect<A, E, R>) =>
  work.pipe(
    Effect.provide(engineWith({ home, executors: only(executor), publisher })),
    Effect.provideService(HostEnvironment, environment ?? hostEnvironment)
  )

export const unanswered = (cause: string): ExecutorFailure => new ExecutorFailure({ cause: new Error(cause) })

type Outputs = Readonly<Record<string, string | Uint8Array>>

const USUAL_OUTPUTS: Outputs = {
  "prompt.txt": "Audit this source.",
  "raw/transcript.jsonl": '{"text":"work"}\n',
  "raw/profile/prompt.mdx": "Audit."
}

interface Ending {
  readonly report?: string
  readonly end?: RunRecord["end"]
  readonly code?: number
}

export interface Cloud {
  readonly executor: Executor
  readonly records: Map<string, RunRecord>
  readonly reports: Map<string, string>
  readonly outputs: Map<string, Outputs>
  readonly cancelled: Array<string>
  readonly submissions: Array<Submission>
  launches: number
  downloads: number
  observations: number
  known: boolean
  observation: Observation | undefined
  downloadFailure: string | undefined
  listingFailure: string | undefined
  storeFailures: ReadonlyArray<StoreFailure>
  omitted: ReadonlyArray<OmittedOutput>
  observe: Executor["observe"]
  inspectStore: Executor["inspectStore"]
  removeStore: Executor["removeStore"]
  onPrepare: (record: RunRecord) => Effect.Effect<void, ExecutorFailure>
  onLaunch: (record: RunRecord) => Effect.Effect<void, LaunchNotStarted | LaunchUnconfirmed>
  onDownload: (record: RunRecord) => Effect.Effect<void, ExecutorFailure>
  readonly finish: (id: string, ending?: Ending) => void
}

const writerOf = (fs: FileSystem.FileSystem) =>
  Effect.fn("writerOf")(function*(destination: string, files: Outputs) {
    for (const [path, content] of Object.entries(files)) {
      yield* fs.makeDirectory(join(destination, path, ".."), { recursive: true })
      yield* typeof content === "string" ? fs.writeFileString(join(destination, path), content) : fs.writeFile(join(destination, path), content)
    }
    const omitted: Array<OmittedOutput> = []
    return omitted
  }, Effect.mapError((cause) => new ExecutorFailure({ cause })))

export const outputsOfAWorker = Effect.map(FileSystem.FileSystem, (fs) => (destination: string) =>
  writerOf(fs)(destination, { "prompt.txt": "Audit this source.", "raw/transcript.jsonl": '{"text":"work"}\n', "raw/report.md": "# Report\n" }))

export const END_OF_A_WORKER = { state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: "2026-11-03T13:00:00.000Z" } as const

export const acceptedByAnAdapter = (stored: unknown): RunRecord => Result.getOrThrow(storedRunRecord(JSON.stringify(stored)))

export const completionRecordOf = (launched: RunRecord): RunRecord => acceptedByAnAdapter({ ...launched, ...END_OF_A_WORKER })

export const stillRunningAfterAMoment = Effect.fn("stillRunningAfterAMoment")(function*<A, E>(fiber: Fiber.Fiber<A, E>) {
  yield* Effect.sleep(50)
  return fiber.pollUnsafe() === undefined
})

const makeCloud = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const records = new Map<string, RunRecord>()
  const reports = new Map<string, string>()
  const outputs = new Map<string, Outputs>()
  const written = writerOf(fs)

  const outputsOf = (id: string): Outputs => {
    const report = reports.get(id)
    return { ...USUAL_OUTPUTS, ...(report === undefined ? {} : { "raw/report.md": report }), ...outputs.get(id) }
  }

  const answerOfThePlatform = (record: RunRecord): Observation => {
    const runtimeId = `sb-${record.id}`
    const remote = records.get(record.id)
    return remote?.state === "finished" ? { _tag: "Completed", record: remote, runtimeId } : { _tag: "Alive", runtimeId }
  }

  const cloud: Cloud = {
    executor: {
      prepare: (record) => Effect.suspend(() => cloud.onPrepare(record)),
      launch: (submission) =>
        Effect.suspend(() => {
          cloud.submissions.push(submission)
          records.set(submission.record.id, structuredClone(submission.record))
          cloud.launches++
          return Effect.as(cloud.onLaunch(submission.record), { runtimeId: `sb-${submission.record.id}` })
        }),
      observe: (record) => Effect.suspend(() => cloud.observe(record)),
      downloadOutputs: ({ record, destination }) =>
        Effect.gen(function*() {
          cloud.downloads++
          yield* cloud.onDownload(record)
          if (cloud.downloadFailure !== undefined) return yield* unanswered(cloud.downloadFailure)
          yield* written(destination, outputsOf(record.id))
          return [...cloud.omitted]
        }),
      cancel: (record) =>
        Effect.sync(() => {
          cloud.cancelled.push(record.id)
          return cloud.known ? "stop-requested" : "runtime-unknown"
        }),
      recoverRecords: ({ id }) =>
        Effect.suspend(() =>
          cloud.listingFailure !== undefined ? Effect.fail(unanswered(cloud.listingFailure)) : Effect.succeed({
            records: [...records.values()].filter((record) => !id || record.id === id).map((record) => structuredClone(record)),
            failures: [...cloud.storeFailures]
          })
        ),
      inspectStore: (record) => Effect.suspend(() => cloud.inspectStore(record)),
      removeStore: (removal) => Effect.suspend(() => cloud.removeStore(removal))
    },
    records,
    reports,
    outputs,
    cancelled: [],
    submissions: [],
    launches: 0,
    downloads: 0,
    observations: 0,
    known: true,
    observation: undefined,
    downloadFailure: undefined,
    listingFailure: undefined,
    storeFailures: [],
    omitted: [],
    observe: (record) =>
      Effect.sync(() => {
        cloud.observations++
        return cloud.observation ?? answerOfThePlatform(record)
      }),
    inspectStore: neverAsked("inspectStore"),
    removeStore: neverAsked("removeStore"),
    onPrepare: () => Effect.void,
    onLaunch: () => Effect.void,
    onDownload: () => Effect.void,
    finish: (id, ending = {}) => {
      const record = records.get(id)
      if (record === undefined) throw new Error(`The cloud has no run ${id}.`)
      record.state = "finished"
      record.status = ending.report?.trim() ? "succeeded" : "failed"
      record.end = ending.end ?? "completed"
      record.exit_code = ending.code ?? 0
      record.finished_at = systemIso()
      if (ending.report !== undefined) reports.set(id, ending.report)
    }
  }
  return cloud
})

const git = Effect.fn("git")(function*(cwd: string, args: ReadonlyArray<string>) {
  const code = yield* Effect.promise(() => Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" }).exited)
  if (code !== 0) return yield* Effect.die(new Error(`git ${args.join(" ")} ended with code ${code}.`))
})

export const committed = Effect.fn("committed")(function*(source: string, message: string) {
  yield* git(source, ["add", "-A", "-f", "."])
  yield* git(source, ["-c", "commit.gpgsign=false", "commit", "-qm", message])
})

export const DOCKER_TABLE = "[docker]\ncpu=1\nmemory_mib=1024\ntimeout_seconds=3600\n"

export const MODAL_TABLE = "[modal]\napp=\"ultrafuzz-test\"\ncpu=2\nmemory_mib=2048\ntimeout_seconds=7200\n"

interface WorkspaceOptions {
  readonly home?: string
  readonly defaults?: string
  readonly tables?: string
  readonly results?: "configured" | "none"
  readonly keyVariable?: string
  readonly sources?: string
  readonly config?: "of-the-test" | "of-init"
}

export const configOf = (source: string, options: WorkspaceOptions = {}): string =>
  [
    `[defaults]\n${options.defaults ?? ""}harness="opencode"\nmodel="provider/example"\naudit_profile="v2/pareto"\n`,
    options.sources ??
      `[openrouter]\nkey_env="${options.keyVariable ?? KEY_VARIABLE}"\n[openai]\nkey_env="${OPENAI_VARIABLE}"\n[anthropic]\nkey_env="${ANTHROPIC_VARIABLE}"\n`,
    options.tables ?? DOCKER_TABLE + MODAL_TABLE,
    `[repositories.example]\nurl=${JSON.stringify(source)}\n`,
    options.results === "none" ? "" : 'results_repository="owner/private-results"\n'
  ].join("")

const templateWith = (template: string, source: string): string =>
  `${template.replace('model = ""', 'model = "provider/example"')}\n[repositories.example]\nurl = ${JSON.stringify(source)}\n`

export const workspaceWithSource = Effect.fn("workspaceWithSource")(function*(options: WorkspaceOptions = {}) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* temporaryDirectory
  const home = join(root, options.home ?? "home")
  const source = join(root, "source")
  yield* fs.makeDirectory(source)
  yield* git(source, ["init", "-q"])
  yield* git(source, ["config", "user.name", "Test"])
  yield* git(source, ["config", "user.email", "test@example.invalid"])
  yield* fs.writeFileString(join(source, "contract.sol"), "contract Example {}\n")
  yield* committed(source, "fixture")
  yield* (yield* workspaceAt(home)).init
  const file = join(home, "ultrafuzz.toml")
  yield* fs.writeFileString(file, options.config === "of-init" ? templateWith(yield* fs.readFileString(file), source) : configOf(source, options))
  return { root, home, source }
})

export const pullRequestOf = (id: string): string => `https://github.com/owner/private-results/pull/${id}`

export const unpublished = new PublicationFailed({ message: "Simulated publication failure" })

interface Publications {
  attempts: number
  failure: PublicationFailed | ResultsMerged | undefined
}

export const engineOnCloud = Effect.fn("engineOnCloud")(function*(options: WorkspaceOptions & { readonly publisher?: Layer.Layer<Publisher> } = {}) {
  const { root, home, source } = yield* workspaceWithSource(options)
  const docker = yield* makeCloud
  const modal = yield* makeCloud
  const requested: Array<ExecutorName> = []
  const publications: Publications = { attempts: 0, failure: undefined }
  const executors = ExecutorRegistry.loadedOnceBy((name) =>
    Effect.sync(() => {
      requested.push(name)
      return name === "docker" ? docker.executor : modal.executor
    })
  )
  const publisher = options.publisher ?? Layer.succeed(
    Publisher,
    Publisher.of({
      publish: ({ record }) =>
        Effect.suspend(() => {
          publications.attempts++
          return publications.failure === undefined ? Effect.succeed({ pr_url: pullRequestOf(record.id) }) : Effect.fail(publications.failure)
        })
    })
  )
  const engines = engineWith({ home, executors, publisher })
  const built = yield* Layer.build(engines)
  const reconciler = Context.get(built, RunReconciler)
  const statusCalls = { answer: reconciler.status }
  const answering = RunReconciler.of({ collect: reconciler.collect, publish: reconciler.publish, status: (id) => Effect.suspend(() => statusCalls.answer(id)) })
  const overAnswers = yield* Layer.build(Layer.provide(Engine.layerOverReconciler, Layer.succeedContext(Context.add(built, RunReconciler, answering))))
  const engine = Context.get(overAnswers, Engine)
  const launch = (request: LaunchOptions) =>
    engine.launch(request).pipe(Effect.provideService(HostEnvironment, hostEnvironment), Effect.ensuring(timePasses(1000)))
  const secondEngine = Effect.map(Layer.build(Layer.fresh(engines)), (context) => Context.get(context, Engine))
  return { root, home, source, cloud: docker, modal, requested, publications, engine, launch, reconciler, statusCalls, registry: Context.get(built, RunRegistry), secondEngine }
})

export const idOf = (failure: { readonly message: string }): string => /Run (\S+):/.exec(failure.message)?.[1] ?? ""
