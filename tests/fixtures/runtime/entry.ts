import { Console, Deferred, Effect, Schema } from "effect"
import { ProcessExit, runMain, signalExitCode, Stop } from "../../../src/runtime"

class Refused extends Schema.TaggedError<Refused>()("Refused", { message: Schema.String }) {}

const megabyte = "y".repeat(1024 * 1024)

const write = (stream: "stdout" | "stderr", text: string) =>
  Effect.sync(() => {
    process[stream].write(text)
  })

const ready = write("stderr", "ready\n")

const startTimer = (): void => {
  setInterval(() => {}, 1000)
}

const holdTheEventLoop = Effect.sync(startTimer)

const sleeping = Effect.gen(function*() {
  yield* ready
  yield* Effect.sleep("30 seconds")
}).pipe(Effect.ensuring(write("stderr", "finalizer ran\n")))

const stuck = Effect.gen(function*() {
  yield* ready
  yield* Effect.sleep("30 seconds")
}).pipe(Effect.ensuring(Effect.sleep("30 seconds")))

const stoppable = Effect.gen(function*() {
  const stop = yield* (yield* Stop).claim
  yield* ready
  const signal = yield* Deferred.await(stop)
  yield* Effect.sleep("100 millis")
  yield* Console.log(`finished the work after ${signal}`)
  return yield* new ProcessExit({ code: signalExitCode(signal) })
}).pipe(Effect.scoped)

const programs: Readonly<Record<string, Effect.Effect<unknown, Refused | ProcessExit, Stop>>> = {
  "succeed": Console.log("fine"),
  "megabyte-then-succeed": write("stdout", megabyte),
  "megabyte-then-fail": Effect.andThen(write("stdout", megabyte), Effect.fail(new Refused({ message: "refused after the output" }))),
  "megabyte-then-console-line": Effect.andThen(write("stdout", `${megabyte}\n`), Console.log("the last line")),
  "megabyte-on-stderr-then-fail": Effect.andThen(write("stderr", megabyte), Effect.fail(new Refused({ message: "refused after the output" }))),
  "fail": Effect.fail(new Refused({ message: "this sentence must not be printed" })),
  "defect": Effect.die(new TypeError("this defect must not be printed")),
  "exit-4": Effect.andThen(Console.log("printed before the exit"), Effect.fail(new ProcessExit({ code: 4 }))),
  "log": Effect.andThen(Effect.logInfo("a stray log line"), Console.log("{\"schema\":\"ultrafuzz.list.v2\"}")),
  "held": Effect.andThen(holdTheEventLoop, Console.log("held but ends")),
  "sleep": sleeping,
  "stuck": stuck,
  "stoppable": stoppable
}

const [name = "succeed", repeatedSignal = "ends-the-process-after-two-seconds"] = process.argv.slice(2)

runMain(programs[name] ?? Effect.fail(new Refused({ message: `no program ${name}` })), {
  repeatedSignal: repeatedSignal === "is-ignored" ? "is-ignored" : "ends-the-process-after-two-seconds"
})
