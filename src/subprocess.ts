import { type ChildProcess, spawn as spawnChild, type StdioOptions } from "node:child_process"
import { closeSync, openSync, writeSync } from "node:fs"
import type { Readable } from "node:stream"
import { absurd, Cause, Context, Deferred, type Duration, Effect, Layer, Option, Queue, Schema, type Scope, Stream } from "effect"
import { sentenceOf, systemCode } from "./thrown"

export type Command = readonly [program: string, ...args: ReadonlyArray<string>]

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  program: Schema.String,
  reason: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return `Could not run ${this.program}: ${this.reason}`
  }
}

class RedirectError extends Schema.TaggedError<RedirectError>()("RedirectError", {
  file: Schema.String,
  reason: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.Defect()
}) {
  override get message() {
    return `Could not open ${this.file}: ${this.reason}`
  }
}

export class PipeError extends Schema.TaggedError<PipeError>()("PipeError", {
  program: Schema.String,
  reason: Schema.String,
  cause: Schema.Defect()
}) {
  override get message() {
    return `Could not read the output of ${this.program}: ${this.reason}`
  }
}

class WriteError extends Schema.TaggedError<WriteError>()("WriteError", {
  file: Schema.String,
  reason: Schema.String,
  cause: Schema.Defect()
}) {
  override get message() {
    return `Could not write the output of the command to ${this.file}: ${this.reason}`
  }
}

export type SubprocessError = SpawnError | RedirectError | PipeError | WriteError

export type Ending =
  | { readonly _tag: "Exited"; readonly code: number }
  | { readonly _tag: "Signaled"; readonly signal: NodeJS.Signals }

type Cutoff = "none" | "timed-out" | "output-limit-reached"

export const environmentOfThisProcessWith = (added: Readonly<Record<string, string>> | undefined): Record<string, string | undefined> => ({
  ...process.env,
  ...added
})

export const exitCode = (ending: Ending): number | null => ending._tag === "Exited" ? ending.code : null

type SpawnOutput =
  | { readonly _tag: "Piped" }
  | { readonly _tag: "ParentStderr" }
  | { readonly _tag: "File"; readonly file: string }

export type RunOutput =
  | { readonly _tag: "Captured"; readonly stdoutTail?: number | undefined; readonly stderrTail?: number | undefined }
  | { readonly _tag: "ParentStderr" }
  | { readonly _tag: "File"; readonly file: string; readonly stderrTail?: number | undefined }
  | { readonly _tag: "BoundedFile"; readonly file: string; readonly limit: number; readonly stderrTail?: number | undefined }

interface ProcessOptions {
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly uid?: number | undefined
  readonly gid?: number | undefined
  readonly input?: string | { readonly file: string } | undefined
  readonly group?: "own" | "inherited" | undefined
}

interface SpawnOptions extends ProcessOptions {
  readonly output?: SpawnOutput | undefined
}

export interface RunOptions extends ProcessOptions {
  readonly output?: RunOutput | undefined
  readonly timeout?: Duration.Input | undefined
}

interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly ending: Ending
  readonly cutoff: Cutoff
}

export interface Handle {
  readonly pid: number
  readonly stdout: Stream.Stream<Uint8Array, PipeError>
  readonly stderr: Stream.Stream<Uint8Array, PipeError>
  readonly exited: Effect.Effect<Ending>
  readonly closed: Effect.Effect<Ending>
  readonly signal: (signal: NodeJS.Signals) => Effect.Effect<void>
  readonly leaveOutput: Effect.Effect<void>
}

export const KillGrace = Context.Reference<Duration.Input>("ultrafuzz/Subprocess/KillGrace", {
  defaultValue: () => "5 seconds"
})

export const OutputWrite = Context.Reference<(descriptor: number, bytes: Uint8Array) => number>("ultrafuzz/Subprocess/OutputWrite", {
  defaultValue: () => writeSync
})

const PARENT_STDERR = 2
const PIPED: SpawnOutput = { _tag: "Piped" }
const CAPTURED: RunOutput = { _tag: "Captured" }
const PAUSE_ABOVE_CHUNKS = 64
const RESUME_BELOW_CHUNKS = 16

type Chunks = Queue.Queue<Uint8Array, PipeError | Cause.Done>

interface Running {
  readonly child: ChildProcess
  readonly pid: number
  readonly ownGroup: boolean
  readonly stdout: Stream.Stream<Uint8Array, PipeError>
  readonly stderr: Stream.Stream<Uint8Array, PipeError>
  readonly exited: Deferred.Deferred<Ending>
  readonly closed: Deferred.Deferred<Ending>
}

const spawnError = (command: Command, cause: unknown) =>
  new SpawnError({ program: command[0], reason: sentenceOf(cause), code: systemCode(cause), cause })

const redirectError = (file: string, cause: unknown) =>
  new RedirectError({ file, reason: sentenceOf(cause), code: systemCode(cause), cause })

const ending = (code: number | null, signal: NodeJS.Signals | null | undefined): Effect.Effect<Ending> => {
  if (code !== null) return Effect.succeed({ _tag: "Exited", code })
  if (signal !== null && signal !== undefined) return Effect.succeed({ _tag: "Signaled", signal })
  return Effect.die(new Error("A child process ended without an exit code and without a signal."))
}

const signalProcess = (running: Pick<Running, "child" | "pid" | "ownGroup">, signal: NodeJS.Signals): void => {
  try {
    if (running.ownGroup) process.kill(-running.pid, signal)
    else running.child.kill(signal)
  } catch {
    return
  }
}

interface Pipe {
  readonly readable: Readable | null
  readonly chunks: Chunks
  readonly program: string
  readonly leadRuns: () => boolean
}

const collect = ({ readable, chunks, program, leadRuns }: Pipe): Stream.Stream<Uint8Array, PipeError> => {
  if (readable === null) {
    Queue.endUnsafe(chunks)
    return Stream.empty
  }
  readable.on("data", (chunk: Uint8Array) => {
    Queue.offerUnsafe(chunks, chunk)
    if (leadRuns() && Queue.sizeUnsafe(chunks) >= PAUSE_ABOVE_CHUNKS) readable.pause()
  })
  readable.once("end", () => {
    Queue.endUnsafe(chunks)
  })
  readable.once("error", (cause) => {
    Queue.failCauseUnsafe(chunks, Cause.fail(new PipeError({ program, reason: sentenceOf(cause), cause })))
  })
  return Stream.fromQueue(chunks).pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        if (readable.isPaused() && Queue.sizeUnsafe(chunks) < RESUME_BELOW_CHUNKS) readable.resume()
      })
    )
  )
}

interface Start {
  readonly command: Command
  readonly options: SpawnOptions
  readonly group: "own" | "inherited"
  readonly stdio: StdioOptions
}

const start = ({ command, options, group, stdio }: Start): ChildProcess | SpawnError => {
  try {
    return spawnChild(command[0], command.slice(1), {
      cwd: options.cwd,
      env: options.env,
      detached: group === "own",
      stdio,
      ...(options.uid === undefined ? {} : { uid: options.uid }),
      ...(options.gid === undefined ? {} : { gid: options.gid })
    })
  } catch (cause) {
    return spawnError(command, cause)
  }
}

const startAttached = (command: Command, options: SpawnOptions): ChildProcess | SpawnError | RedirectError => {
  const descriptors: Array<number> = []
  const open = (file: string, flags: "r" | "w"): number | RedirectError => {
    try {
      const descriptor = openSync(file, flags, 0o600)
      descriptors.push(descriptor)
      return descriptor
    } catch (cause) {
      return redirectError(file, cause)
    }
  }
  try {
    const { input, output = PIPED } = options
    const stdin = input === undefined ? "ignore" : typeof input === "string" ? "pipe" : open(input.file, "r")
    if (stdin instanceof RedirectError) return stdin
    const stdout = output._tag === "Piped" ? "pipe" : output._tag === "ParentStderr" ? PARENT_STDERR : open(output.file, "w")
    if (stdout instanceof RedirectError) return stdout
    const stderr = output._tag === "ParentStderr" ? PARENT_STDERR : "pipe"
    return start({ command, options, group: options.group ?? "own", stdio: [stdin, stdout, stderr] })
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor)
  }
}

const feed = (child: ChildProcess, input: SpawnOptions["input"]): void => {
  if (typeof input !== "string" || child.stdin === null) return
  child.stdin.on("error", () => {})
  child.stdin.end(input)
}

interface Attachment {
  readonly command: Command
  readonly options: SpawnOptions
  readonly pipes: { readonly stdout: Chunks; readonly stderr: Chunks }
}

const started = ({ command, options, pipes }: Attachment) =>
  Effect.callback<Running, SpawnError | RedirectError>((resume) => {
    const child = startAttached(command, options)
    if (child instanceof SpawnError || child instanceof RedirectError) {
      resume(Effect.fail(child))
      return
    }
    const exited = Deferred.makeUnsafe<Ending>()
    const closed = Deferred.makeUnsafe<Ending>()
    const leadRuns = (): boolean => !Deferred.isDoneUnsafe(exited)
    const stdout = collect({ readable: child.stdout, chunks: pipes.stdout, program: command[0], leadRuns })
    const stderr = collect({ readable: child.stderr, chunks: pipes.stderr, program: command[0], leadRuns })
    child.on("error", (cause) => resume(Effect.fail(spawnError(command, cause))))
    child.once("exit", (code, signal) => {
      Deferred.doneUnsafe(exited, ending(code, signal))
      child.stdout?.resume()
      child.stderr?.resume()
    })
    child.once("close", (code, signal) => {
      Queue.endUnsafe(pipes.stdout)
      Queue.endUnsafe(pipes.stderr)
      Deferred.doneUnsafe(closed, ending(code, signal))
    })
    child.once("spawn", () => {
      const pid = child.pid
      if (pid === undefined) {
        resume(Effect.fail(spawnError(command, new Error("The process has no ID."))))
        return
      }
      resume(Effect.succeed({ child, pid, ownGroup: options.group !== "inherited", stdout, stderr, exited, closed }))
    })
    feed(child, options.input)
  })

const discardOutput = (child: ChildProcess): void => {
  for (const pipe of [child.stdout, child.stderr]) pipe?.removeAllListeners("data").resume()
}

const abandonPipes = (child: ChildProcess): void => {
  child.stdout?.destroy()
  child.stderr?.destroy()
}

const stopped = Effect.fn("Subprocess.stopped")(function*(running: Running) {
  if (Deferred.isDoneUnsafe(running.closed)) return
  if (!running.ownGroup && Deferred.isDoneUnsafe(running.exited)) {
    abandonPipes(running.child)
    return
  }
  const grace = yield* KillGrace
  discardOutput(running.child)
  signalProcess(running, "SIGTERM")
  const ended = yield* Deferred.await(running.closed).pipe(Effect.timeoutOption(grace))
  if (Option.isSome(ended)) return
  signalProcess(running, "SIGKILL")
  const killed = yield* Deferred.await(running.closed).pipe(Effect.timeoutOption(grace))
  if (Option.isNone(killed)) abandonPipes(running.child)
})

const attached = Effect.fn("Subprocess.attached")(function*(command: Command, options: SpawnOptions) {
  const pipes = {
    stdout: yield* Queue.unbounded<Uint8Array, PipeError | Cause.Done>(),
    stderr: yield* Queue.unbounded<Uint8Array, PipeError | Cause.Done>()
  }
  return yield* Effect.acquireRelease(started({ command, options, pipes }), stopped)
})

const lastCharacters = (text: string, limit: number | undefined): string =>
  limit === undefined || text.length <= limit ? text : limit <= 0 ? "" : text.slice(-limit)

const text = (stream: Stream.Stream<Uint8Array, PipeError>, limit: number | undefined) =>
  stream.pipe(Stream.decodeText(), Stream.runFold(() => "", (kept, chunk) => lastCharacters(kept + chunk, limit)))

const spawn = Effect.fn("Subprocess.spawn")(function*(command: Command, options: SpawnOptions = {}) {
  const running = yield* attached(command, options)
  const handle: Handle = {
    pid: running.pid,
    stdout: running.stdout,
    stderr: running.stderr,
    exited: Deferred.await(running.exited),
    closed: Deferred.await(running.closed),
    signal: (signal) => Effect.sync(() => signalProcess(running, signal)),
    leaveOutput: Effect.sync(() => abandonPipes(running.child))
  }
  return handle
})

const childOutput = (output: RunOutput): SpawnOutput => {
  switch (output._tag) {
    case "Captured":
    case "BoundedFile":
      return PIPED
    case "ParentStderr":
      return output
    case "File":
      return { _tag: "File", file: output.file }
    default:
      return absurd(output)
  }
}

const stdoutTail = (output: RunOutput): number | undefined => output._tag === "Captured" ? output.stdoutTail : undefined

const stderrTail = (output: RunOutput): number | undefined => output._tag === "ParentStderr" ? undefined : output.stderrTail

const opened = (file: string) =>
  Effect.acquireRelease(
    Effect.try({ try: () => openSync(file, "w", 0o600), catch: (cause) => redirectError(file, cause) }),
    (descriptor) => Effect.sync(() => closeSync(descriptor))
  )

type Filling =
  | { readonly _tag: "Writing"; readonly written: number }
  | { readonly _tag: "Full" }
  | { readonly _tag: "Unwritten"; readonly error: WriteError }

const FULL: Filling = { _tag: "Full" }

const unwritten = (error: WriteError): Filling => ({ _tag: "Unwritten", error })

type CutoffReason = Exclude<Cutoff, "none">

interface Cuttable {
  readonly running: Running
  readonly cutoff: Deferred.Deferred<CutoffReason>
}

interface Fill extends Cuttable {
  readonly file: string
  readonly limit: number
  readonly descriptor: number
}

const killUnlessClosed = (running: Running): void => {
  if (!Deferred.isDoneUnsafe(running.closed)) signalProcess(running, "SIGKILL")
}

const cutOff = ({ running, cutoff }: Cuttable, reason: CutoffReason): void => {
  Deferred.doneUnsafe(cutoff, Effect.succeed(reason))
  killUnlessClosed(running)
}

const fill = Effect.fn("Subprocess.fill")(function*({ running, cutoff, file, limit, descriptor }: Fill) {
  const write = yield* OutputWrite
  const writeWhole = (chunk: Uint8Array): void => {
    for (let rest = chunk; rest.length > 0;) rest = rest.subarray(write(descriptor, rest))
  }
  const filled = yield* Stream.runFoldEffect(running.stdout, (): Filling => ({ _tag: "Writing", written: 0 }), (filling, chunk) => {
    if (filling._tag !== "Writing") return Effect.succeed(filling)
    const written = filling.written + chunk.length
    if (written > limit) {
      return Effect.sync(() => {
        cutOff({ running, cutoff }, "output-limit-reached")
        return FULL
      })
    }
    return Effect.try({
      try: (): Filling => {
        writeWhole(chunk)
        return { _tag: "Writing", written }
      },
      catch: (cause) => new WriteError({ file, reason: sentenceOf(cause), cause })
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          killUnlessClosed(running)
          return unwritten(error)
        })
      )
    )
  })
  if (filled._tag === "Unwritten") return yield* filled.error
  return ""
})

const run = Effect.fn("Subprocess.run")(function*(command: Command, options: RunOptions = {}) {
  const output = options.output ?? CAPTURED
  const sink = output._tag === "BoundedFile" ? { file: output.file, limit: output.limit, descriptor: yield* opened(output.file) } : undefined
  const running = yield* attached(command, { ...options, output: childOutput(output) })
  const cutoff = yield* Deferred.make<CutoffReason>()
  if (options.timeout !== undefined) {
    yield* Effect.sleep(options.timeout).pipe(
      Effect.andThen(Effect.sync(() => {
        if (!Deferred.isDoneUnsafe(running.closed)) cutOff({ running, cutoff }, "timed-out")
      })),
      Effect.forkScoped
    )
  }
  const kept = sink === undefined ? text(running.stdout, stdoutTail(output)) : fill({ ...sink, running, cutoff })
  const [stdout, stderr, ended] = yield* Effect.all(
    [kept, text(running.stderr, stderrTail(output)), Deferred.await(running.closed)],
    { concurrency: "unbounded" }
  )
  const result: RunResult = { stdout, stderr, ending: ended, cutoff: (yield* Deferred.isDone(cutoff)) ? yield* Deferred.await(cutoff) : "none" }
  return result
}, Effect.scoped)

const detached = Effect.fn("Subprocess.detached")((command: Command, options: Pick<SpawnOptions, "cwd" | "env"> = {}) =>
  Effect.callback<number, SpawnError>((resume) => {
    const child = start({ command, options, group: "own", stdio: "ignore" })
    if (child instanceof SpawnError) {
      resume(Effect.fail(child))
      return
    }
    child.on("error", (cause) => resume(Effect.fail(spawnError(command, cause))))
    child.once("spawn", () => {
      child.unref()
      const pid = child.pid
      resume(pid === undefined ? Effect.fail(spawnError(command, new Error("The process has no ID."))) : Effect.succeed(pid))
    })
  })
)

export class Subprocess extends Context.Service<Subprocess, {
  run(command: Command, options?: RunOptions): Effect.Effect<RunResult, SubprocessError>
  spawn(command: Command, options?: SpawnOptions): Effect.Effect<Handle, SpawnError | RedirectError, Scope.Scope>
  detached(command: Command, options?: Pick<SpawnOptions, "cwd" | "env">): Effect.Effect<number, SpawnError>
}>()("ultrafuzz/Subprocess") {
  static readonly layer = Layer.succeed(Subprocess, Subprocess.of({ run, spawn, detached }))
}
