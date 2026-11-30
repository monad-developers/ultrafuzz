import { afterEach, expect, setSystemTime, test } from "bun:test"
import { Context, DateTime, Effect, Layer, ManagedRuntime, Schedule, Schema, Semaphore } from "effect"
import { effectful, promised } from "./adapters"
import * as TestTime from "./time"

class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { message: Schema.String }) {}

class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { id: Schema.String }) {
  override get message() {
    return `Run ${this.id} does not exist.`
  }
}

class ExecutorError extends Schema.TaggedError<ExecutorError>()("ExecutorError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

class PublicationError extends Schema.TaggedError<PublicationError>()("PublicationError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

interface RunRecord {
  readonly id: string
  readonly label: string
  readonly state: "launching" | "running" | "finished"
  readonly created_at: string
  readonly collection: { readonly state: "pending" | "collected" } | { readonly state: "failed"; readonly error: string }
  readonly publication:
    | { readonly state: "disabled" | "pending" | "published" }
    | { readonly state: "failed"; readonly error: string }
}

class Executor extends Context.Service<Executor, {
  launch(record: RunRecord): Effect.Effect<string, ExecutorError>
  observe(record: RunRecord): Effect.Effect<{ readonly finished: boolean }, ExecutorError>
  download(record: RunRecord): Effect.Effect<void, ExecutorError>
}>()("ultrafuzz/tests/Executor") {}

class Publisher extends Context.Service<Publisher, {
  publish(record: RunRecord): Effect.Effect<{ readonly pr_url: string }, PublicationError>
}>()("ultrafuzz/tests/Publisher") {}

const settled = (record: RunRecord): boolean =>
  record.state === "finished" && record.collection.state === "collected" &&
  (record.publication.state === "disabled" || record.publication.state === "published")

interface LaunchInput {
  readonly repository: string
  readonly label: string
  readonly publish?: boolean
}

class Engine extends Context.Service<Engine, {
  readonly runs: Effect.Effect<number>
  readonly name: string
  launch(input: LaunchInput): Effect.Effect<RunRecord, UsageError | ExecutorError>
  status(id: string): Effect.Effect<RunRecord, RunNotFound | ExecutorError>
  wait(id: string): Effect.Effect<RunRecord, RunNotFound | ExecutorError>
}>()("ultrafuzz/tests/Engine") {
  static readonly layer = Layer.effect(
    Engine,
    Effect.gen(function*() {
      const executor = yield* Executor
      const publisher = yield* Publisher
      const lock = yield* Semaphore.make(1)
      const runs = new Map<string, RunRecord>()

      const launch = Effect.fn("Engine.launch")(function*(input: LaunchInput) {
        if (input.repository !== "example") return yield* new UsageError({ message: `Unknown repository ${input.repository}` })
        const created = DateTime.formatIso(yield* DateTime.now)
        const stamp = created.replace(/[-:]/g, "").replace("T", "-").slice(0, 15)
        const record: RunRecord = {
          id: `${stamp}-${String(runs.size + 1).padStart(8, "0")}`,
          label: input.label,
          state: "launching",
          created_at: created,
          collection: { state: "pending" },
          publication: { state: input.publish === true ? "pending" : "disabled" }
        }
        yield* executor.launch(record)
        const running: RunRecord = { ...record, state: "running" }
        runs.set(running.id, running)
        return running
      })

      const status = Effect.fn("Engine.status")(function*(id: string) {
        const stored = runs.get(id)
        if (stored === undefined) return yield* new RunNotFound({ id })
        const observed: RunRecord = stored.state === "running" && (yield* executor.observe(stored)).finished
          ? { ...stored, state: "finished" }
          : stored
        const collected: RunRecord = observed.state === "finished" && observed.collection.state !== "collected"
          ? {
            ...observed,
            collection: yield* executor.download(observed).pipe(
              Effect.match({
                onFailure: (error) => ({ state: "failed" as const, error: error.message }),
                onSuccess: () => ({ state: "collected" as const })
              })
            )
          }
          : observed
        const published: RunRecord =
          collected.collection.state === "collected" && (collected.publication.state === "pending" || collected.publication.state === "failed")
            ? {
              ...collected,
              publication: yield* publisher.publish(collected).pipe(
                Effect.match({
                  onFailure: (error) => ({ state: "failed" as const, error: error.message }),
                  onSuccess: () => ({ state: "published" as const })
                })
              )
            }
            : collected
        runs.set(id, published)
        return published
      }, lock.withPermits(1))

      const wait = Effect.fn("Engine.wait")(function*(id: string) {
        return yield* status(id).pipe(Effect.repeat({ until: settled, schedule: Schedule.spaced(60_000) }))
      })

      return Engine.of({ runs: Effect.sync(() => runs.size), name: "toy", launch, status, wait })
    })
  )
}

class Cloud {
  finished = new Set<string>()
  downloads = 0
  downloadFailure: string | undefined = undefined
  onLaunch: ((record: RunRecord) => Promise<void>) | undefined = undefined
  async launch(record: RunRecord): Promise<string> {
    await this.onLaunch?.(record)
    return `sb-${record.id}`
  }
  async observe(record: RunRecord): Promise<{ readonly finished: boolean }> {
    return { finished: this.finished.has(record.id) }
  }
  async download(_record: RunRecord): Promise<void> {
    this.downloads++
    if (this.downloadFailure !== undefined) throw new Error(this.downloadFailure)
  }
}

const runtimes: Array<{ readonly dispose: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()))
  setSystemTime()
})

const message = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

const fixture = async () => {
  const cloud = new Cloud()
  const publication = { attempts: 0, failure: "" }
  const fakes = Layer.mergeAll(
    Layer.succeed(Executor, effectful<Executor["Service"]>(cloud, (cause) => new ExecutorError({ message: message(cause), cause }))),
    Layer.succeed(Publisher, effectful<Publisher["Service"]>({
      publish: async (record) => {
        publication.attempts++
        if (publication.failure !== "") throw new Error(publication.failure)
        return { pr_url: `https://github.com/owner/private-results/pull/${record.id}` }
      }
    }, (cause) => new PublicationError({ message: message(cause), cause })))
  )
  const runtime = ManagedRuntime.make(Layer.mergeAll(Engine.layer.pipe(Layer.provide(fakes)), TestTime.layer))
  runtimes.push(runtime)
  const engine = promised(await runtime.runPromise(Effect.map(Engine, (service) => service)), runtime.runPromise)
  const time = await runtime.runPromise(Effect.map(TestTime.TestTime, (service) => service))
  return { cloud, engine, time, runtime, publication }
}

test("a Promise-style test drives an Effect service through promised, and async fakes through effectful", async () => {
  const { cloud, engine, publication } = await fixture()
  const run = await engine.launch({ repository: "example", label: "baseline", publish: true })
  expect(run.id).toMatch(/^\d{8}-\d{6}-\d{8}$/)
  expect((await engine.status(run.id)).state).toBe("running")
  cloud.finished.add(run.id)
  publication.failure = "Simulated publication failure"
  const failed = await engine.status(run.id)
  expect(failed.publication).toEqual({ state: "failed", error: "Simulated publication failure" })
  expect(failed.collection).toEqual({ state: "collected" })
  publication.failure = ""
  const records = await Promise.all([engine.status(run.id), engine.status(run.id)])
  expect(records.map((record) => record.publication)).toEqual([{ state: "published" }, { state: "published" }])
  expect(publication.attempts).toBe(2)
  expect(cloud.downloads).toBe(1)
})

test("promised turns an Effect member into a function that returns a Promise, and passes other members through", async () => {
  const { engine } = await fixture()
  expect(await engine.runs()).toBe(0)
  expect(engine.name).toBe("toy")
})

test("typed failures reject with the error itself, so the text and the class are those of the service", async () => {
  const { engine } = await fixture()
  await expect(engine.launch({ repository: "nowhere", label: "x" })).rejects.toThrow("Unknown repository nowhere")
  await expect(engine.status("20200101-000000-00000000")).rejects.toThrow("Run 20200101-000000-00000000 does not exist.")
  await expect(engine.wait("20200101-000000-00000000")).rejects.toBeInstanceOf(RunNotFound)
})

test("effectful reads the member of the fake at call time, and setSystemTime inside the fake moves the Clock", async () => {
  const { cloud, engine } = await fixture()
  setSystemTime(new Date("2026-11-03T12:00:00.000Z"))
  cloud.onLaunch = async (record) => {
    setSystemTime(new Date(Date.now() + 31 * 60_000))
    expect(record.state).toBe("launching")
  }
  const run = await engine.launch({ repository: "example", label: "late" })
  expect(run.created_at).toBe("2026-11-03T12:00:00.000Z")
  expect(new Date().toISOString()).toBe("2026-11-03T12:31:00.000Z")
  cloud.downloadFailure = "Store is gone"
  cloud.finished.add(run.id)
  expect((await engine.status(run.id)).collection).toEqual({ state: "failed", error: "Store is gone" })
})

test("effectful maps a thrown value, and a member that the fake does not have, to the failure of the service", async () => {
  const executor = effectful<Executor["Service"]>(
    { launch: async () => "sb-1", observe: async () => ({ finished: true }), download: async () => { throw "not an Error" } },
    (cause) => new ExecutorError({ message: message(cause), cause })
  )
  const record: RunRecord = { id: "r1", label: "x", state: "finished", created_at: "", collection: { state: "pending" }, publication: { state: "disabled" } }
  const failure = await Effect.runPromise(Effect.flip(executor.download(record)))
  expect(failure).toBeInstanceOf(ExecutorError)
  expect(failure.message).toBe("not an Error")
  const fake = { publish: async () => ({ pr_url: "" }) }
  const publisher = effectful<Publisher["Service"]>(fake, (cause) => new PublicationError({ message: message(cause), cause }))
  Reflect.deleteProperty(fake, "publish")
  expect((await Effect.runPromise(Effect.flip(publisher.publish(record)))).message).toBe("The fake has no method publish.")
})

test("a wait with a 60 second interval ends at once when the test paces the call that it started", async () => {
  const { cloud, engine, time, runtime } = await fixture()
  const run = await engine.launch({ repository: "example", label: "paced" })
  const started = performance.now()
  const polls = { count: 0 }
  const observe = cloud.observe.bind(cloud)
  cloud.observe = async (record) => {
    if (++polls.count === 3) cloud.finished.add(record.id)
    return observe(record)
  }
  const waiting = engine.wait(run.id)
  const record = await runtime.runPromise(time.pace(Effect.promise(() => waiting), 60_000))
  expect(record.collection.state).toBe("collected")
  expect(polls.count).toBe(3)
  expect(performance.now() - started).toBeLessThan(500)
})
