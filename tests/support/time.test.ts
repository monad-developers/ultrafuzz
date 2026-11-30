import { afterEach, expect, setSystemTime, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Clock, DateTime, Effect, Fiber, Layer, ManagedRuntime, Schedule } from "effect"
import { TestClock } from "effect/testing"
import * as it from "./effect"
import * as TestTime from "./time"

const START = "2026-11-03T12:00:00.000Z"

afterEach(() => {
  setSystemTime()
})

const temporaryFile = Effect.acquireRelease(
  Effect.promise(async () => {
    const directory = await mkdtemp(join(tmpdir(), "ultrafuzz-time-"))
    await writeFile(join(directory, "state"), "running\n")
    return join(directory, "state")
  }),
  (path) => Effect.promise(() => rm(join(path, ".."), { recursive: true, force: true }))
)

const slowLine = Effect.fn("slowLine")(function*(lines: Array<string>) {
  const since = yield* Clock.currentTimeMillis
  return yield* Effect.gen(function*() {
    yield* Effect.sleep("10 minutes")
    lines.push(`slow after ${((yield* Clock.currentTimeMillis) - since) / 60_000} minutes`)
  }).pipe(Effect.forever, Effect.forkChild)
})

const systemIso = (): string => new Date().toISOString()

const jumpTo = (iso: string): void => {
  setSystemTime(new Date(iso))
}

const jumpBy = (ms: number): void => {
  setSystemTime(new Date(Date.now() + ms))
}

interface Watched {
  readonly path: string
  readonly interval: number
  readonly lines: Array<string>
}

const watch = Effect.fn("watch")(function*({ path, interval, lines }: Watched) {
  const stamps: Array<string> = []
  while (true) {
    const slow = yield* slowLine(lines)
    const state = yield* Effect.promise(() => readFile(path, "utf8"))
    yield* Effect.promise(() => Bun.sleep(3))
    yield* Fiber.interrupt(slow)
    stamps.push(`${DateTime.formatIso(yield* DateTime.now)} ${systemIso()} ${state.trim()}`)
    if (state.trim() === "finished" || stamps.length === 3) return stamps
    yield* Effect.sleep(interval)
  }
})

it.effect("pace ends three 60 second pauses around real file reads at once, and Date equals the Clock", () =>
  Effect.gen(function*() {
    jumpTo(START)
    const time = yield* TestTime.TestTime
    const path = yield* temporaryFile
    const lines: Array<string> = []
    const started = performance.now()
    const stamps = yield* time.pace(watch({ path, interval: 60_000, lines }), 60_000)
    expect(stamps).toEqual([
      "2026-11-03T12:00:00.000Z 2026-11-03T12:00:00.000Z running",
      "2026-11-03T12:01:00.000Z 2026-11-03T12:01:00.000Z running",
      "2026-11-03T12:02:00.000Z 2026-11-03T12:02:00.000Z running"
    ])
    expect(lines).toEqual([])
    expect(performance.now() - started).toBeLessThan(500)
  }))

it.effect("pace drives Schedule.spaced and Effect.repeat the same way", () =>
  Effect.gen(function*() {
    jumpTo(START)
    const time = yield* TestTime.TestTime
    const stamps: Array<string> = []
    const poll = Effect.gen(function*() {
      yield* Effect.promise(() => Bun.sleep(2))
      stamps.push(DateTime.formatIso(yield* DateTime.now))
      return stamps.length
    })
    const polls = yield* time.pace(poll.pipe(Effect.repeat({ until: (count) => count === 3, schedule: Schedule.spaced(60_000) })), 60_000)
    expect(polls).toBe(3)
    expect(stamps).toEqual(["2026-11-03T12:00:00.000Z", "2026-11-03T12:01:00.000Z", "2026-11-03T12:02:00.000Z"])
  }))

it.effect("intercept gives the pause no length, and setSystemTime in the hook is what moves the clock", () =>
  Effect.gen(function*() {
    jumpTo(START)
    const time = yield* TestTime.TestTime
    const path = yield* temporaryFile
    const pauses: Array<number> = []
    const stamps = yield* time.intercept(watch({ path, interval: 60_000, lines: [] }), {
      every: 60_000,
      between: (cycle, ms) =>
        Effect.promise(async () => {
          pauses.push(ms)
          if (cycle === 1) jumpBy(3 * 3_600_000)
          if (cycle === 2) await writeFile(path, "finished\n")
        })
    })
    expect(pauses.splice(0)).toEqual(Array(2).fill(60_000))
    expect(stamps.map((stamp) => stamp.slice(11, 16) + stamp.slice(49))).toEqual(["12:00 running", "15:00 running", "15:00 finished"])
  }))

it.effect("intercept and pace count each pause once, also when nothing between two pauses waits for the event loop", () =>
  Effect.gen(function*() {
    const time = yield* TestTime.TestTime
    const naps = Effect.sleep(250).pipe(Effect.repeat({ times: 119 }))
    const cycles: Array<number> = []
    yield* time.intercept(naps, { every: 250, between: (cycle) => Effect.sync(() => cycles.push(cycle)) })
    expect(cycles).toEqual(Array.from({ length: 120 }, (_, index) => index + 1))
    const started = yield* Clock.currentTimeMillis
    yield* time.pace(naps, 250)
    expect((yield* Clock.currentTimeMillis) - started).toBe(30_000)
  }))

it.effect("setSystemTime jumps the Clock without firing timers, and advance fires them in order", () =>
  Effect.gen(function*() {
    jumpTo(START)
    const time = yield* TestTime.TestTime
    const lines: Array<string> = []
    const slow = yield* slowLine(lines)
    yield* Effect.promise(() => Bun.sleep(3))
    jumpBy(31 * 60_000)
    expect(DateTime.formatIso(yield* DateTime.now)).toBe("2026-11-03T12:31:00.000Z")
    expect(yield* Clock.currentTimeMillis).toBe(Date.parse("2026-11-03T12:31:00.000Z"))
    yield* Effect.promise(() => Bun.sleep(3))
    expect(lines).toEqual([])
    yield* time.advance("20 minutes")
    expect(lines).toEqual(["slow after 41 minutes", "slow after 51 minutes"])
    expect(systemIso()).toBe("2026-11-03T12:51:00.000Z")
    yield* Fiber.interrupt(slow)
  }))

it.effect("Effect.timeout around a paced loop ends it on virtual time", () =>
  Effect.gen(function*() {
    jumpTo(START)
    const time = yield* TestTime.TestTime
    const path = yield* temporaryFile
    const forever = watch({ path, interval: 60_000, lines: [] }).pipe(Effect.forever, Effect.timeout("5 minutes"), Effect.flip)
    const error = yield* time.pace(forever, 60_000)
    expect(error._tag).toBe("TimeoutError")
    expect(DateTime.formatIso(yield* DateTime.now)).toBe("2026-11-03T12:05:00.000Z")
  }))

test("after a TestTime test the system time of bun is real again", () => {
  expect(Math.abs(Date.now() - performance.timeOrigin - performance.now())).toBeLessThan(5_000)
})

test("Promise style: one runtime per fixture, and the test paces a call that it started", async () => {
  jumpTo(START)
  const runtime = ManagedRuntime.make(TestTime.layer)
  const directory = await mkdtemp(join(tmpdir(), "ultrafuzz-time-"))
  const path = join(directory, "state")
  await writeFile(path, "running\n")
  const time = await runtime.runPromise(Effect.map(TestTime.TestTime, (service) => service))
  const pending = runtime.runPromise(watch({ path, interval: 60_000, lines: [] }))
  const stamps = await runtime.runPromise(time.pace(Effect.promise(() => pending), 60_000))
  expect(stamps.map((stamp) => stamp.slice(0, 24))).toEqual(["2026-11-03T12:00:00.000Z", "2026-11-03T12:01:00.000Z", "2026-11-03T12:02:00.000Z"])
  await runtime.dispose()
  await rm(directory, { recursive: true, force: true })
})

const THREE_POLLS = "done polls=00:00,01:00,02:00"

interface Poll {
  readonly read: () => Promise<unknown>
  readonly stamps: Array<string>
}

const pollFile = Effect.fn("pollFile")(function*({ read, stamps }: Poll) {
  while (true) {
    yield* Effect.promise(read)
    stamps.push(DateTime.formatIso(yield* DateTime.now).slice(14, 19))
    if (stamps.length >= 3) return stamps
    yield* Effect.sleep(60_000)
  }
})

const outcomes = Effect.fn("outcomes")(function*(once: (path: string) => Effect.Effect<string>, runs: number) {
  const path = yield* temporaryFile
  return yield* Effect.forEach(Array.from({ length: runs }), () => once(path), { concurrency: 1 })
})

const withPlainTestClock = Effect.fn("withPlainTestClock")(function*(path: string) {
  const clockMoved = Promise.withResolvers<void>()
  const stamps: Array<string> = []
  const readAfterTheClockMoved = (): Promise<unknown> => clockMoved.promise.then(() => readFile(path, "utf8"))
  const fiber = yield* pollFile({ read: readAfterTheClockMoved, stamps }).pipe(Effect.forkChild)
  yield* TestClock.adjust("2 minutes")
  clockMoved.resolve()
  yield* TestClock.withLive(Effect.sleep("1 millis").pipe(Effect.repeat({ until: () => stamps.length > 0 })))
  yield* TestClock.withLive(Effect.sleep("30 millis"))
  const state = fiber.pollUnsafe() === undefined ? "pending" : "done"
  yield* Fiber.interrupt(fiber)
  return `${state} polls=${stamps.join(",")}`
}, Effect.provide(Layer.fresh(TestClock.layer())))

const withTestTime = Effect.fn("withTestTime")(function*(path: string) {
  jumpTo("1970-01-01T00:00:00.000Z")
  const time = yield* TestTime.TestTime
  const stamps = yield* time.pace(pollFile({ read: () => readFile(path, "utf8"), stamps: [] }), 60_000)
  return `done polls=${stamps.join(",")}`
}, Effect.provide(Layer.fresh(TestTime.layer)))

it.live("plain TestClock does not wait for a file read: when the read ends after adjust, the pause that follows never ends, so fork, adjust and join do not give three polls", () =>
  Effect.gen(function*() {
    const seen = yield* outcomes(withPlainTestClock, 5)
    expect(seen).toEqual(Array.from({ length: 5 }, () => "pending polls=02:00"))
  }))

it.live("TestTime.pace gives three polls at the right minutes in every one of 200 runs of the same program", () =>
  Effect.gen(function*() {
    const seen = yield* outcomes(withTestTime, 200)
    expect(seen.filter((outcome) => outcome !== THREE_POLLS)).toEqual([])
  }))

test("no file outside tests/support/time.ts and its test provides the plain TestClock layer", async () => {
  const root = resolve(import.meta.dir, "../..")
  const plain = ["TestClock", "layer("].join(".")
  const users: Array<string> = []
  for (const directory of ["src", "tests", "scripts"]) {
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: join(root, directory) })) {
      if ((await readFile(join(root, directory, file), "utf8")).includes(plain)) users.push(join(directory, file))
    }
  }
  expect(users.sort()).toEqual(["tests/support/time.test.ts", "tests/support/time.ts"])
})
