import { Cause, Deferred, Effect, Exit, Fiber, Layer, Result } from "effect"
import { CliOutput, Command, type HelpDoc } from "effect/cli"
import { commandLine, commandTree, parserServices } from "../../src/command-line"
import { launchInput } from "../../src/commands/arguments"
import { OutputFormatInUse } from "../../src/output"
import { FirstRetryDelayMs } from "../../src/retry"
import { ProcessExit, Stop, type StopSignal } from "../../src/runtime"
import { type LaunchInput, VERSION } from "../../src/types"
import { type ExecutorSource, platformOf, type Publisher } from "./platform-fakes"
import * as TestTime from "./time"

export interface Timing {
  readonly retry?: number
  readonly sleep?: (ms: number) => Promise<void> | void
}

export interface CommandLineFakes {
  readonly executors: ExecutorSource
  readonly publisher?: Publisher | undefined
  readonly timing?: Timing | undefined
}

export interface Outcome {
  out: string
  err: string
  code: number
}

const SIGNALS: ReadonlyArray<StopSignal> = ["SIGINT", "SIGTERM"]
const DEFAULT_INTERVAL_MS = 60_000

const intervalOf = (args: ReadonlyArray<string>): number => {
  const given = args[args.indexOf("--interval") + 1]
  return args.includes("--interval") && given !== undefined ? Number(given) * 1000 : DEFAULT_INTERVAL_MS
}

const servesUntilASignal = (out: string): boolean => out.startsWith("Dashboard: ") || out.includes("\"schema\":\"ultrafuzz.viewer.v2\"")

const stopRequests = () => {
  const claimed: { request: Deferred.Deferred<StopSignal> | undefined } = { request: undefined }
  const claim = Effect.acquireRelease(
    Effect.sync(() => {
      const request = Deferred.makeUnsafe<StopSignal>()
      claimed.request = request
      return request
    }),
    () =>
      Effect.sync(() => {
        claimed.request = undefined
      })
  )
  return {
    layer: Layer.succeed(Stop, Stop.of({ claim })),
    deliver: (signal: StopSignal): boolean => claimed.request !== undefined && Deferred.doneUnsafe(claimed.request, Effect.succeed(signal))
  }
}

const withPausesOfTheTest = <A, E, R>(program: Effect.Effect<A, E, R>, pauses: { readonly every: number; readonly sleep: Timing["sleep"] }) => {
  const { every, sleep } = pauses
  if (sleep === undefined) return program
  return Effect.provide(
    Effect.gen(function*() {
      const time = yield* TestTime.TestTime
      return yield* time.intercept(program, { every, between: (_cycle, ms) => Effect.promise(async () => sleep(ms)) })
    }),
    TestTime.layer
  )
}

const exitCodeOf = (exit: Exit.Exit<void, unknown>): number => {
  if (Exit.isSuccess(exit)) return 0
  const failure = Cause.squash(exit.cause)
  if (failure instanceof ProcessExit) return failure.code
  throw failure
}

const captureOfProcessStreams = (onStandardOutput: (out: string) => void) => {
  const original = { stdout: process.stdout.write, stderr: process.stderr.write }
  const captured = { out: "", err: "" }
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    captured.out += chunk.toString()
    onStandardOutput(captured.out)
    return true
  }
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    captured.err += chunk.toString()
    return true
  }
  return {
    captured,
    restore: (): void => {
      process.stdout.write = original.stdout
      process.stderr.write = original.stderr
    }
  }
}

export const commandLineOutcome = async (args: ReadonlyArray<string>, fakes: CommandLineFakes): Promise<Outcome> => {
  const stop = stopRequests()
  const serving = Promise.withResolvers<"serving">()
  const streams = captureOfProcessStreams((out) => {
    if (servesUntilASignal(out)) serving.resolve("serving")
  })
  const retry = fakes.timing?.retry
  const services = Layer.mergeAll(platformOf(fakes), stop.layer, retry === undefined ? Layer.empty : Layer.succeed(FirstRetryDelayMs, retry))
  const fiber = Effect.runFork(withPausesOfTheTest(Effect.provide(commandLine(args), services), { every: intervalOf(args), sleep: fakes.timing?.sleep }))
  const signalled: { first: boolean } = { first: false }
  const listeners = SIGNALS.map((signal) => ({
    signal,
    receive: (): void => {
      if (signalled.first) return
      signalled.first = true
      if (!stop.deliver(signal)) fiber.interruptUnsafe()
    }
  }))
  for (const { receive, signal } of listeners) process.on(signal, receive)
  const ended = Effect.runPromise(Fiber.await(fiber)).finally(() => {
    for (const { receive, signal } of listeners) process.off(signal, receive)
  })
  try {
    const first = await Promise.race([ended, serving.promise])
    return { out: streams.captured.out, err: streams.captured.err, code: first === "serving" ? 0 : exitCodeOf(first) }
  } finally {
    streams.restore()
  }
}

export const parseInput = (value: unknown): LaunchInput => {
  const decoded = Effect.runSync(Effect.result(launchInput(value)))
  if (Result.isFailure(decoded)) throw decoded.failure
  return decoded.success
}

const neverLoaded: ExecutorSource = () => Promise.reject(new Error("The help of a command loads no executor."))

const helpDocOf = async (path: ReadonlyArray<string>): Promise<HelpDoc.HelpDoc> => {
  const shown: Array<HelpDoc.HelpDoc> = []
  const recorder = CliOutput.layerPresenter({
    present: (event) =>
      Effect.sync(() => {
        if (event._tag === "Help") shown.push(event.helpDoc)
      })
  })
  const services = Layer.mergeAll(platformOf({ executors: neverLoaded }), stopRequests().layer, recorder, parserServices, OutputFormatInUse.guessedFromRawArguments([]))
  await Effect.runPromise(Effect.provide(Command.runWith(commandTree, { version: VERSION })([...path, "--help"]), services))
  const [doc] = shown
  if (doc === undefined) throw new Error(`The command tree showed no help for ${path.join(" ")}.`)
  return doc
}

export interface DocumentedFlag {
  readonly name: string
  readonly takesValue: boolean
}

const documented = (flags: ReadonlyArray<HelpDoc.FlagDoc>): Array<DocumentedFlag> =>
  flags.map((flag) => ({ name: `--${flag.name}`, takesValue: flag.type !== "[=boolean]" }))

export const commandsOfTheTree = (): Array<string> => commandTree.subcommands.flatMap((group) => group.commands.map((command) => command.name))

export const flagsOfCommand = async (command: string): Promise<Array<DocumentedFlag>> => documented((await helpDocOf([command])).flags)

export const globalFlagsOfTheTree = async (): Promise<Array<DocumentedFlag>> => documented((await helpDocOf([])).globalFlags ?? [])
