import { type ChildProcess, spawn as spawnChild, type StdioOptions } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import type { Readable } from "node:stream"
import { Cause, Context, Deferred, type Duration, Effect, Layer, Option, Predicate, Queue, Schema, type Scope, Stream } from "effect"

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

export class RedirectError extends Schema.TaggedError<RedirectError>()("RedirectError", {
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

export type SubprocessError = SpawnError | RedirectError | PipeError

export type Ending =
  | { readonly _tag: "Exited"; readonly code: number }
  | { readonly _tag: "Signaled"; readonly signal: NodeJS.Signals }

export type RunEnding = Ending | { readonly _tag: "TimedOut" }

export const exitCode = (ending: RunEnding): number | null => ending._tag === "Exited" ? ending.code : null

export interface SpawnOptions {
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly uid?: number | undefined
  readonly gid?: number | undefined
  readonly input?: string | { readonly file: string } | undefined
  readonly output?: "pipe" | "parent-stderr" | { readonly file: string } | undefined
  readonly group?: "own" | "inherited" | undefined
}

export interface RunOptions extends SpawnOptions {
  readonly timeout?: Duration.Input | undefined
  readonly tail?: { readonly stdout: number; readonly stderr: number } | undefined
}

export interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly ending: RunEnding
}

export interface Handle {
  readonly pid: number
  readonly stdout: Stream.Stream<Uint8Array, PipeError>
  readonly stderr: Stream.Stream<Uint8Array, PipeError>
  readonly exited: Effect.Effect<Ending>
  readonly closed: Effect.Effect<Ending>
  readonly signal: (signal: NodeJS.Signals) => Effect.Effect<void>
}

export const KillGrace = Context.Reference<Duration.Input>("ultrafuzz/Subprocess/KillGrace", {
  defaultValue: () => "5 seconds"
})

const PARENT_STDERR = 2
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

const systemText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

const systemCode = (cause: unknown): string | undefined =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) ? cause.code : undefined

const spawnError = (command: Command, cause: unknown) =>
  new SpawnError({ program: command[0], reason: systemText(cause), code: systemCode(cause), cause })

const redirectError = (file: string, cause: unknown) =>
  new RedirectError({ file, reason: systemText(cause), code: systemCode(cause), cause })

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

const collect = (pipe: { readonly readable: Readable | null; readonly chunks: Chunks; readonly program: string }): Stream.Stream<Uint8Array, PipeError> => {
  const { readable, chunks, program } = pipe
  if (readable === null) {
    Queue.endUnsafe(chunks)
    return Stream.empty
  }
  readable.on("data", (chunk: Uint8Array) => {
    Queue.offerUnsafe(chunks, chunk)
    if (Queue.sizeUnsafe(chunks) >= PAUSE_ABOVE_CHUNKS) readable.pause()
  })
  readable.once("end", () => {
    Queue.endUnsafe(chunks)
  })
  readable.once("error", (cause) => {
    Queue.failCauseUnsafe(chunks, Cause.fail(new PipeError({ program, reason: systemText(cause), cause })))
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
    const { input, output = "pipe" } = options
    const stdin = input === undefined ? "ignore" : typeof input === "string" ? "pipe" : open(input.file, "r")
    if (stdin instanceof RedirectError) return stdin
    const stdout = output === "pipe" ? "pipe" : output === "parent-stderr" ? PARENT_STDERR : open(output.file, "w")
    if (stdout instanceof RedirectError) return stdout
    const stderr = output === "parent-stderr" ? PARENT_STDERR : "pipe"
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
    const stdout = collect({ readable: child.stdout, chunks: pipes.stdout, program: command[0] })
    const stderr = collect({ readable: child.stderr, chunks: pipes.stderr, program: command[0] })
    child.on("error", (cause) => resume(Effect.fail(spawnError(command, cause))))
    child.once("exit", (code, signal) => {
      Deferred.doneUnsafe(exited, ending(code, signal))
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
    signal: (signal) => Effect.sync(() => signalProcess(running, signal))
  }
  return handle
})

const run = Effect.fn("Subprocess.run")(function*(command: Command, options: RunOptions = {}) {
  const running = yield* attached(command, options)
  const expired = yield* Deferred.make<void>()
  if (options.timeout !== undefined) {
    yield* Effect.sleep(options.timeout).pipe(
      Effect.andThen(Effect.sync(() => {
        if (Deferred.isDoneUnsafe(running.closed)) return
        Deferred.doneUnsafe(expired, Effect.void)
        signalProcess(running, "SIGKILL")
      })),
      Effect.forkScoped
    )
  }
  const [stdout, stderr, ended] = yield* Effect.all(
    [text(running.stdout, options.tail?.stdout), text(running.stderr, options.tail?.stderr), Deferred.await(running.closed)],
    { concurrency: "unbounded" }
  )
  const result: RunResult = { stdout, stderr, ending: (yield* Deferred.isDone(expired)) ? { _tag: "TimedOut" } : ended }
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
