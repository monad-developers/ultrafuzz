import { absurd, Context, Effect, Layer, Schema } from "effect"
import { exitCode, type RunOutput, Subprocess, type SubprocessError } from "./subprocess"

export type DockerArguments = readonly [verb: string, ...rest: ReadonlyArray<string>]

export type DockerStdout =
  | { readonly _tag: "KeptInMemory" }
  | { readonly _tag: "ShownOnStderr" }
  | { readonly _tag: "File"; readonly file: string }
  | { readonly _tag: "BoundedFile"; readonly file: string; readonly maxBytes: number }

export interface DockerCommand {
  readonly args: DockerArguments
  readonly stdin?: string | { readonly file: string } | undefined
  readonly stdout?: DockerStdout | undefined
  readonly clientEnvironment?: Readonly<Record<string, string>> | undefined
}

export type DockerAnswer =
  | { readonly _tag: "Exited"; readonly code: number; readonly stdout: string; readonly stderr: string }
  | { readonly _tag: "OutputLimitReached"; readonly stderr: string }

export class DockerCommandNotFound extends Schema.TaggedError<DockerCommandNotFound>()("DockerCommandNotFound", {}) {
  override get message() {
    return "The docker command was not found. Install Docker Engine and make sure docker is on PATH, or use another executor (--executor modal)."
  }
}

export class DockerClientFailed extends Schema.TaggedError<DockerClientFailed>()("DockerClientFailed", {
  sentence: Schema.String,
  cause: Schema.Defect()
}) {
  override get message() {
    return this.sentence
  }
}

export type DockerCliFailure = DockerCommandNotFound | DockerClientFailed

const DOCKER = "docker"
const STDOUT_CHARACTERS_KEPT = 4 * 1024 * 1024
const STDERR_CHARACTERS_KEPT = 64 * 1024
const EXIT_CODE_OF_A_CLIENT_THAT_A_SIGNAL_ENDED = 1
const KEPT_IN_MEMORY: DockerStdout = { _tag: "KeptInMemory" }

const environmentOfThisProcessWith = (extra: DockerCommand["clientEnvironment"]): Readonly<Record<string, string | undefined>> => ({
  ...process.env,
  ...extra
})

const outputOf = (stdout: DockerStdout): RunOutput => {
  switch (stdout._tag) {
    case "KeptInMemory":
      return { _tag: "Captured", stdoutTail: STDOUT_CHARACTERS_KEPT, stderrTail: STDERR_CHARACTERS_KEPT }
    case "ShownOnStderr":
      return { _tag: "ParentStderr" }
    case "File":
      return { _tag: "File", file: stdout.file, stderrTail: STDERR_CHARACTERS_KEPT }
    case "BoundedFile":
      return { _tag: "BoundedFile", file: stdout.file, limit: stdout.maxBytes, stderrTail: STDERR_CHARACTERS_KEPT }
    default:
      return absurd(stdout)
  }
}

const inWordsOfTheClient = (failure: SubprocessError): DockerCliFailure => {
  switch (failure._tag) {
    case "SpawnError":
      return failure.code === "ENOENT" ? new DockerCommandNotFound() : new DockerClientFailed({ sentence: failure.reason, cause: failure })
    case "RedirectError":
      return new DockerClientFailed({ sentence: failure.reason, cause: failure })
    case "WriteError":
    case "PipeError":
      return new DockerClientFailed({ sentence: failure.message, cause: failure })
    default:
      return absurd(failure)
  }
}

export class DockerCli extends Context.Service<DockerCli, {
  readonly run: (command: DockerCommand) => Effect.Effect<DockerAnswer, DockerCliFailure>
  readonly startAndLeaveRunning: (args: DockerArguments) => Effect.Effect<void, DockerCliFailure>
}>()("ultrafuzz/DockerCli") {
  static readonly layer = Layer.effect(
    DockerCli,
    Effect.gen(function*() {
      const subprocess = yield* Subprocess

      const run = Effect.fn("DockerCli.run")(function*(command: DockerCommand) {
        const result = yield* subprocess.run([DOCKER, ...command.args], {
          env: environmentOfThisProcessWith(command.clientEnvironment),
          input: command.stdin,
          output: outputOf(command.stdout ?? KEPT_IN_MEMORY),
          group: "inherited"
        })
        const answer: DockerAnswer = result.cutoff === "output-limit-reached"
          ? { _tag: "OutputLimitReached", stderr: result.stderr }
          : {
            _tag: "Exited",
            code: exitCode(result.ending) ?? EXIT_CODE_OF_A_CLIENT_THAT_A_SIGNAL_ENDED,
            stdout: result.stdout,
            stderr: result.stderr
          }
        return answer
      }, Effect.mapError(inWordsOfTheClient))

      const startAndLeaveRunning = Effect.fn("DockerCli.startAndLeaveRunning")(function*(args: DockerArguments) {
        yield* subprocess.detached([DOCKER, ...args], { env: environmentOfThisProcessWith(undefined) })
      }, Effect.mapError(inWordsOfTheClient))

      return DockerCli.of({ run, startAndLeaveRunning })
    })
  )
}
