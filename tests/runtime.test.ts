import { expect } from "bun:test"
import { resolve } from "node:path"
import { Effect, Option, Stream } from "effect"
import { type Handle, KillGrace, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Subprocess.layer)

const ENTRY = resolve(import.meta.dir, "fixtures/runtime/entry.ts")
const MEGABYTE = 1024 * 1024
const SLOW = 30_000

const entry = (program: string, repeatedSignal = "ends-the-process-after-two-seconds") =>
  Subprocess.use((subprocess) => subprocess.run([process.execPath, ENTRY, program, repeatedSignal]))

const started = Effect.fn("started")(function*(program: string, repeatedSignal = "ends-the-process-after-two-seconds") {
  const subprocess = yield* Subprocess
  const handle = yield* subprocess.spawn([process.execPath, ENTRY, program, repeatedSignal])
  yield* handle.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runDrain)
  return handle
})

const rest = (handle: Handle) =>
  Effect.all({
    stdout: Stream.mkString(Stream.decodeText(handle.stdout)),
    stderr: Stream.mkString(Stream.decodeText(handle.stderr)),
    ending: handle.closed
  }, { concurrency: "unbounded" })

const throughSlowReader = (program: string) =>
  Subprocess.use((subprocess) =>
    subprocess.run(["sh", "-c", "{ \"$0\" \"$1\" \"$2\"; echo \"code=$?\" >&2; } | { sleep 0.3; wc -c; }", process.execPath, ENTRY, program])
  ).pipe(Effect.map((result) => ({ bytes: Number(result.stdout.trim()), code: result.stderr.trim() })))

live("a megabyte that the program wrote to a pipe arrives whole when the exit code is 0 and when it is 1", () =>
  Effect.gen(function*() {
    const succeeded = yield* entry("megabyte-then-succeed")
    expect([succeeded.stdout.length, succeeded.ending]).toEqual([MEGABYTE, { _tag: "Exited", code: 0 }])
    const failed = yield* entry("megabyte-then-fail")
    expect([failed.stdout.length, failed.ending, failed.stderr]).toEqual([MEGABYTE, { _tag: "Exited", code: 1 }, ""])
    const onStderr = yield* entry("megabyte-on-stderr-then-fail")
    expect([onStderr.stderr.length, onStderr.ending, onStderr.stdout]).toEqual([MEGABYTE, { _tag: "Exited", code: 1 }, ""])
  }), SLOW)

live("the megabyte also arrives whole at a reader that starts late", () =>
  Effect.gen(function*() {
    const [succeeded, failed] = yield* Effect.all([throughSlowReader("megabyte-then-succeed"), throughSlowReader("megabyte-then-fail")], { concurrency: 2 })
    expect(succeeded).toEqual({ bytes: MEGABYTE, code: "code=0" })
    expect(failed).toEqual({ bytes: MEGABYTE, code: "code=1" })
  }), SLOW)

live("a line that the program prints through Console comes after the megabyte that it wrote to the process stream before", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const lateReader = "\"$0\" \"$1\" \"$2\" | { sleep 0.3; tail -c 20; }"
    const result = yield* subprocess.run(["sh", "-c", lateReader, process.execPath, ENTRY, "megabyte-then-console-line"])
    expect(result.stdout).toBe("yyyyy\nthe last line\n")
  }), SLOW)

const COMMAND_LINE = resolve(import.meta.dir, "../src/cli.ts")

const codeOf = (script: string, ...command: ReadonlyArray<string>) =>
  Subprocess.use((subprocess) => subprocess.run(["sh", "-c", script, process.execPath, ...command])).pipe(
    Effect.map((result) => [result.stderr.trim(), result.ending])
  )

const intoAFullDevice = "\"$0\" \"$@\" > /dev/full 2>/dev/null; echo \"code=$?\" >&2"
const intoAPipeWhoseReaderIsGone = "{ sleep 0.3; \"$0\" \"$@\" 2>/dev/null; echo \"code=$?\" >&2; } | true"

const onLinux = process.platform === "linux" ? live : live.skip

onLinux("a program that succeeded gives exit code 1 when standard output could not be written, and another exit code stays", () =>
  Effect.gen(function*() {
    expect(yield* codeOf(intoAFullDevice, ENTRY, "succeed")).toEqual(["code=1", { _tag: "Exited", code: 0 }])
    expect(yield* codeOf(intoAFullDevice, ENTRY, "megabyte-then-succeed")).toEqual(["code=1", { _tag: "Exited", code: 0 }])
    expect(yield* codeOf(intoAFullDevice, ENTRY, "exit-4")).toEqual(["code=4", { _tag: "Exited", code: 0 }])
    expect(yield* codeOf(intoAFullDevice, COMMAND_LINE, "--version")).toEqual(["code=1", { _tag: "Exited", code: 0 }])
  }), SLOW)

live("a program that succeeded gives exit code 1 when the reader of standard output is gone, and 0 when standard output is closed", () =>
  Effect.gen(function*() {
    expect(yield* codeOf(intoAPipeWhoseReaderIsGone, ENTRY, "succeed")).toEqual(["code=1", { _tag: "Exited", code: 0 }])
    expect(yield* codeOf(intoAPipeWhoseReaderIsGone, ENTRY, "megabyte-then-succeed")).toEqual(["code=1", { _tag: "Exited", code: 0 }])
    expect(yield* codeOf("\"$0\" \"$@\" >&-; echo \"code=$?\" >&2", ENTRY, "succeed")).toEqual(["code=0", { _tag: "Exited", code: 0 }])
  }), SLOW)

live("a failure and a defect give exit code 1 and the runner prints nothing by itself", () =>
  Effect.gen(function*() {
    expect(yield* entry("fail")).toEqual({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 1 }, cutoff: "none" })
    expect(yield* entry("defect")).toEqual({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 1 }, cutoff: "none" })
  }), SLOW)

live("a program sets the exit code as a number, and success is 0", () =>
  Effect.gen(function*() {
    expect(yield* entry("succeed")).toEqual({ stdout: "fine\n", stderr: "", ending: { _tag: "Exited", code: 0 }, cutoff: "none" })
    expect(yield* entry("exit-4")).toEqual({ stdout: "printed before the exit\n", stderr: "", ending: { _tag: "Exited", code: 4 }, cutoff: "none" })
  }), SLOW)

live("the process ends after the program although a timer is still alive", () =>
  Effect.gen(function*() {
    const result = yield* entry("held").pipe(Effect.timeoutOption("10 seconds"))
    expect(Option.getOrUndefined(result)).toEqual({ stdout: "held but ends\n", stderr: "", ending: { _tag: "Exited", code: 0 }, cutoff: "none" })
  }), SLOW)

live("a log line of Effect goes to stderr, so it cannot corrupt the output on stdout", () =>
  Effect.gen(function*() {
    const result = yield* entry("log")
    expect(result.stdout).toBe("{\"schema\":\"ultrafuzz.list.v2\"}\n")
    expect(result.stderr).toMatch(/^\[\d\d:\d\d:\d\d\.\d{3}\] INFO \(#\d+\): a stray log line\n$/)
  }), SLOW)

live("SIGINT interrupts the program, runs its finalizers and gives exit code 130", () =>
  Effect.gen(function*() {
    const handle = yield* started("sleep")
    yield* handle.signal("SIGINT")
    expect(yield* rest(handle)).toEqual({ stdout: "", stderr: "finalizer ran\n", ending: { _tag: "Exited", code: 130 } })
  }), SLOW)

live("SIGTERM interrupts the program, runs its finalizers and gives exit code 143", () =>
  Effect.gen(function*() {
    const handle = yield* started("sleep")
    yield* handle.signal("SIGTERM")
    expect(yield* rest(handle)).toEqual({ stdout: "", stderr: "finalizer ran\n", ending: { _tag: "Exited", code: 143 } })
  }), SLOW)

live("a program that claimed the stop request gets the signal as a value and finishes its work", () =>
  Effect.gen(function*() {
    const interrupted = yield* started("stoppable")
    yield* interrupted.signal("SIGINT")
    expect(yield* rest(interrupted)).toEqual({ stdout: "finished the work after SIGINT\n", stderr: "", ending: { _tag: "Exited", code: 130 } })
    const terminated = yield* started("stoppable")
    yield* terminated.signal("SIGTERM")
    yield* terminated.signal("SIGTERM")
    expect(yield* rest(terminated)).toEqual({ stdout: "finished the work after SIGTERM\n", stderr: "", ending: { _tag: "Exited", code: 143 } })
  }), SLOW)

const repeated = Effect.fn("repeated")(function*(repeatedSignal: string) {
  const handle = yield* started("stuck", repeatedSignal)
  yield* handle.signal("SIGTERM")
  yield* handle.signal("SIGINT")
  const early = yield* handle.exited.pipe(Effect.timeoutOption("2200 millis"))
  yield* handle.signal("SIGINT")
  const late = yield* handle.exited.pipe(Effect.timeoutOption("1 second"))
  return { early: Option.getOrUndefined(early), late: Option.getOrUndefined(late) }
})

live("while a finalizer hangs, a repeated signal is ignored for two seconds and then ends the process with its code", () =>
  Effect.gen(function*() {
    expect(yield* repeated("ends-the-process-after-two-seconds")).toEqual({ early: undefined, late: { _tag: "Exited", code: 130 } })
  }), SLOW)

live("an entry that ignores repeated signals keeps running whenever they come", () =>
  Effect.gen(function*() {
    expect(yield* Effect.scoped(repeated("is-ignored"))).toEqual({ early: undefined, late: undefined })
  }).pipe(Effect.provideService(KillGrace, "100 millis")), SLOW)
