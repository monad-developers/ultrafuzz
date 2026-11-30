import { expect } from "bun:test"
import { Cause, Console, Effect, Exit, Logger } from "effect"
import { TestConsole } from "effect/testing"
import { ProcessConsole } from "../src/console"
import { processOutput } from "./support/capture"
import * as it from "./support/effect"

const report = Effect.gen(function*() {
  yield* Console.error("Run r1: the docker executor does not know this run.")
  yield* Console.log(JSON.stringify({ schema: "ultrafuzz.status.v2", id: "r1" }))
  yield* Console.log("Report: /home/runs/report.md")
})

it.live("the console of Bun does not write through process.stdout.write, so a test that swaps it sees nothing", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(Console.log(""))
    expect(seen.out).toBe("")
  }))

it.live("with ProcessConsole each call is one line through the write function of the process stream", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(report.pipe(Effect.provide(ProcessConsole)))
    expect(seen.out).toBe("{\"schema\":\"ultrafuzz.status.v2\",\"id\":\"r1\"}\nReport: /home/runs/report.md\n")
    expect(seen.err).toBe("Run r1: the docker executor does not know this run.\n")
  }))

it.live("info and debug go to stdout, warn goes to stderr", () =>
  Effect.gen(function*() {
    const levels = Effect.gen(function*() {
      yield* Console.info("info")
      yield* Console.debug("debug")
      yield* Console.warn("warn")
    })
    const seen = yield* processOutput(levels.pipe(Effect.provide(ProcessConsole)))
    expect(seen).toMatchObject({ out: "info\ndebug\n", err: "warn\n" })
  }))

it.live("a string is written as it is, and other values are shown after it, separated by spaces", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(Console.log("50% done %s %d %o", 7, { state: "running" }, ["a"]).pipe(Effect.provide(ProcessConsole)))
    expect(seen.out).toBe("50% done %s %d %o 7 {\n  state: \"running\",\n} [ \"a\" ]\n")
  }))

const unsupportedCalls = (console: Console.Console): Readonly<Record<string, () => void>> => ({
  assert: () => console.assert(false, "wrong"),
  clear: () => console.clear(),
  count: () => console.count("label"),
  countReset: () => console.countReset("label"),
  dir: () => console.dir({ state: "running" }),
  dirxml: () => console.dirxml({ state: "running" }),
  group: () => console.group("label"),
  groupCollapsed: () => console.groupCollapsed("label"),
  groupEnd: () => console.groupEnd(),
  table: () => console.table([{ state: "running" }]),
  time: () => console.time("label"),
  timeEnd: () => console.timeEnd("label"),
  timeLog: () => console.timeLog("label"),
  trace: () => console.trace("here")
})

it.live("every other Console method fails with its name instead of writing past the process streams", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(Effect.gen(function*() {
      const console = yield* Console.Console
      const calls = unsupportedCalls(console)
      for (const [method, call] of Object.entries(calls)) {
        expect(call).toThrow(`ProcessConsole does not support Console.${method}. Use Console.log or Console.error.`)
      }
      expect(Object.keys(console).sort()).toEqual(["debug", "error", "info", "log", "warn", ...Object.keys(calls)].sort())
      return yield* Effect.exit(Console.table([{ state: "running" }]))
    }).pipe(Effect.provide(ProcessConsole)))
    expect(Exit.isFailure(seen.value) && Cause.hasDies(seen.value.cause)).toBe(true)
    expect(seen).toMatchObject({ out: "", err: "" })
  }))

it.live("the write function is looked up at each call, so a swap after the layer was built is seen", () =>
  Effect.gen(function*() {
    const seen = yield* processOutput(Console.log("after the swap"))
    expect(seen.out).toBe("after the swap\n")
  }).pipe(Effect.provide(ProcessConsole)))

it.live("a TestConsole that is provided nearer to the effect wins, and the process streams get nothing", () =>
  Effect.gen(function*() {
    const inner = Effect.gen(function*() {
      yield* report
      return yield* it.printed
    }).pipe(Effect.provide(TestConsole.layer))
    const seen = yield* processOutput(Effect.provide(inner, ProcessConsole))
    expect(seen).toMatchObject({ out: "", err: "" })
    expect(seen.value.err).toBe("Run r1: the docker executor does not know this run.\n")
    expect(seen.value.out).toContain("Report: /home/runs/report.md\n")
  }))

it.live("with the logger on stderr a stray log line cannot reach stdout", () =>
  Effect.gen(function*() {
    const noisy = Effect.gen(function*() {
      yield* Effect.logInfo("diagnostic")
      yield* Console.log("{\"schema\":\"ultrafuzz.list.v2\"}")
    })
    const seen = yield* processOutput(noisy.pipe(Effect.provide(ProcessConsole), Effect.provideService(Logger.LogToStderr, true)))
    expect(seen.out).toBe("{\"schema\":\"ultrafuzz.list.v2\"}\n")
    expect(seen.err).toMatch(/^\[\d\d:\d\d:\d\d\.\d{3}\] INFO \(#\d+\): diagnostic\n$/)
  }))
