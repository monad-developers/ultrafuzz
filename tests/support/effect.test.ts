import { describe, expect, test } from "bun:test"
import { Console, Context, Effect, Layer, Schema } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import * as it from "./effect"
import { TestTime } from "./time"

const log: Array<string> = []

const systemMillis = (): number => Date.now()

class RunNotFound extends Schema.TaggedError<RunNotFound>()("RunNotFound", { id: Schema.String }) {
  override get message() {
    return `Run ${this.id} does not exist.`
  }
}

class Store extends Context.Service<Store, {
  read(id: string): Effect.Effect<string, RunNotFound>
}>()("ultrafuzz/tests/Store") {
  static readonly layer = Layer.effect(
    Store,
    Effect.gen(function*() {
      yield* Effect.acquireRelease(Effect.sync(() => log.push("store open")), () => Effect.sync(() => log.push("store closed")))
      return Store.of({ read: (id) => id === "r1" ? Effect.succeed("record r1") : Effect.fail(new RunNotFound({ id })) })
    })
  )
}

it.effect("it.effect runs a generator, has a Scope, and releases it when the test ends", () =>
  Effect.gen(function*() {
    yield* Effect.acquireRelease(Effect.sync(() => log.push("temp made")), () => Effect.sync(() => log.push("temp removed")))
    yield* Effect.addFinalizer(() => Effect.sync(() => log.push("second finalizer")))
    expect(log).toEqual(["temp made"])
  }))

test("the scope of the previous test is closed, finalizers in reverse order", () => {
  expect(log.splice(0)).toEqual(["temp made", "second finalizer", "temp removed"])
})

it.effect("it.effect has virtual time, through TestTime or through the TestClock accessors", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const started = systemMillis()
    const fiber = yield* Effect.sleep("1 hour").pipe(Effect.forkChild)
    yield* TestClock.adjust("30 minutes")
    yield* time.advance("30 minutes")
    expect(fiber.pollUnsafe()).toBeDefined()
    expect(systemMillis() - started).toBe(3_600_000)
  }))

it.live("it.live has the real clock", () =>
  Effect.gen(function*() {
    const started = performance.now()
    yield* Effect.sleep("20 millis")
    expect(performance.now() - started).toBeGreaterThanOrEqual(15)
  }))

describe("layer with the real clock", () => {
  const withStore = it.liveLayer(Store.layer)
  withStore("builds the layer for this test and keeps the real clock", () =>
    Effect.gen(function*() {
      const store = yield* Store
      const started = performance.now()
      yield* Effect.sleep("20 millis")
      expect(performance.now() - started).toBeGreaterThanOrEqual(15)
      expect(yield* store.read("r1")).toBe("record r1")
      expect(log.splice(0)).toEqual(["store open"])
    }))
  test("and closes it when the test ends", () => {
    expect(log.splice(0)).toEqual(["store closed"])
  })
})

describe("layer per test", () => {
  const withStore = it.layer(Store.layer)
  withStore("builds the layer for this test", () =>
    Effect.gen(function*() {
      const store = yield* Store
      expect(yield* store.read("r1")).toBe("record r1")
      expect(log).toEqual(["store open"])
    }))
  withStore("and builds it again for the next test, after closing the first", () =>
    Effect.gen(function*() {
      yield* Store
      expect(log.splice(0)).toEqual(["store open", "store closed", "store open"])
    }))
})

test("the layer of the last test is closed when that test ends", () => {
  expect(log.splice(0)).toEqual(["store closed"])
})

describe("layer of a test function and the body of its test", () => {
  const withStore = it.layer(Store.layer)
  withStore("a layer of the test function that the body builds again is the one service of the test and is not opened a second time", () =>
    Effect.gen(function*() {
      const ofTheTest = yield* Store
      const builtAgain = yield* Effect.provide(Store.use(Effect.succeed), Store.layer)
      expect(builtAgain).toBe(ofTheTest)
      expect(log.splice(0)).toEqual(["store open"])
    }))
  test("and it is closed once", () => {
    expect(log.splice(0)).toEqual(["store closed"])
  })
})

test("run() inside a plain test rejects with the typed failure itself", async () => {
  const read = Store.use((store) => store.read("r2")).pipe(Effect.provide(Store.layer))
  await expect(it.run(read)).rejects.toThrow("Run r2 does not exist.")
  await expect(it.run(read)).rejects.toBeInstanceOf(RunNotFound)
  await expect(it.run(read)).rejects.toMatchObject({ _tag: "RunNotFound", id: "r2" })
  log.splice(0)
})

test("run() rejects with the defect itself, and with every reason when there are two", async () => {
  await expect(it.run(Effect.die(new TypeError("a bug")))).rejects.toBeInstanceOf(TypeError)
  const both = Effect.fail(new RunNotFound({ id: "r3" })).pipe(Effect.ensuring(Effect.die(new Error("finalizer broke"))))
  const message = await it.run(both).then(() => "", (error: unknown) => String(error))
  expect(message).toContain("Run r3 does not exist.")
  expect(message).toContain("finalizer broke")
})

it.effect("the console of the test environment captures one entry per call and stream, in call order", () =>
  Effect.gen(function*() {
    yield* Console.error("Run r1: the status check failed.")
    yield* Console.log("r1  baseline  succeeded (completed)")
    yield* Console.log("Report: /home/runs/report.md")
    expect(yield* TestConsole.logLines).toEqual(["r1  baseline  succeeded (completed)", "Report: /home/runs/report.md"])
    expect(yield* it.printed).toEqual({
      out: "r1  baseline  succeeded (completed)\nReport: /home/runs/report.md\n",
      err: "Run r1: the status check failed.\n"
    })
  }))

it.effect("each test starts with an empty console", () =>
  Effect.gen(function*() {
    expect(yield* it.printed).toEqual({ out: "", err: "" })
  }))
