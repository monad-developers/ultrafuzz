import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Effect, Layer, Predicate } from "effect"
import { applicationLayer } from "../../src/application"
import { ProcessConsole } from "../../src/console"
import { dockerExecutor } from "../../src/docker"
import { type DockerAnswer, DockerCli, DockerClientFailed, type DockerCommand, DockerCommandNotFound, type DockerStdout } from "../../src/docker-cli"
import { ExecutorRegistry, PackageRoot } from "../../src/executor"
import { OutputWrite, Subprocess } from "../../src/subprocess"
import type { ExecutorName } from "../../src/types"
import { promiseExecutor } from "./platform-fakes"

export interface DockerResult {
  code: number
  stdout: string
  stderr: string
  overflow?: boolean
}

export interface DockerOptions {
  env?: Record<string, string>
  input?: string
  output?: string
  limit?: number
  show?: boolean
  detached?: boolean
}

export type DockerRunner = (args: Array<string>, options?: DockerOptions) => Promise<DockerResult>

const stdoutAsBefore = (stdout: DockerStdout | undefined): DockerOptions => {
  if (stdout === undefined || stdout._tag === "KeptInMemory") return {}
  if (stdout._tag === "ShownOnStderr") return { show: true }
  return stdout._tag === "File" ? { output: stdout.file } : { output: stdout.file, limit: stdout.maxBytes }
}

const optionsAsBefore = (command: DockerCommand): DockerOptions | undefined => {
  const options: DockerOptions = {
    ...(command.clientEnvironment === undefined ? {} : { env: { ...command.clientEnvironment } }),
    ...(command.stdin === undefined || typeof command.stdin === "string" ? {} : { input: command.stdin.file }),
    ...stdoutAsBefore(command.stdout)
  }
  return Object.keys(options).length === 0 ? undefined : options
}

const answerOf = (result: DockerResult): DockerAnswer =>
  result.overflow ? { _tag: "OutputLimitReached", stderr: result.stderr } : { _tag: "Exited", code: result.code, stdout: result.stdout, stderr: result.stderr }

const failureOf = (thrown: unknown): DockerCommandNotFound | DockerClientFailed =>
  Predicate.hasProperty(thrown, "code") && thrown.code === "ENOENT"
    ? new DockerCommandNotFound()
    : new DockerClientFailed({ sentence: thrown instanceof Error ? thrown.message : String(thrown), cause: thrown })

export const cliOver = (runner: DockerRunner): Layer.Layer<DockerCli> =>
  Layer.succeed(
    DockerCli,
    DockerCli.of({
      run: (command) => Effect.map(Effect.tryPromise({ try: () => runner([...command.args], optionsAsBefore(command)), catch: failureOf }), answerOf),
      startAndLeaveRunning: (args) => Effect.asVoid(Effect.tryPromise({ try: () => runner([...args], { detached: true }), catch: failureOf }))
    })
  )

const cliOfThisHost = Layer.provide(DockerCli.layer, Subprocess.layer)

const stdoutOf = (options: DockerOptions): DockerStdout => {
  if (options.show) return { _tag: "ShownOnStderr" }
  if (options.output === undefined) return { _tag: "KeptInMemory" }
  return options.limit === undefined ? { _tag: "File", file: options.output } : { _tag: "BoundedFile", file: options.output, maxBytes: options.limit }
}

const resultAsBefore = (answer: DockerAnswer): DockerResult =>
  answer._tag === "Exited"
    ? { code: answer.code, stdout: answer.stdout, stderr: answer.stderr }
    : { code: 1, stdout: "", stderr: answer.stderr, overflow: true }

const STARTED_AND_LEFT_RUNNING: DockerResult = { code: 0, stdout: "", stderr: "" }

type WriteSome = (descriptor: number, bytes: Uint8Array) => number

export const runnerOfThisHost = (write?: WriteSome): DockerRunner => (args, options = {}) => {
  const [verb = "", ...rest] = args
  const asked = DockerCli.use((cli) =>
    options.detached
      ? Effect.as(cli.startAndLeaveRunning([verb, ...rest]), STARTED_AND_LEFT_RUNNING)
      : Effect.map(
        cli.run({
          args: [verb, ...rest],
          stdin: options.input === undefined ? undefined : { file: options.input },
          stdout: stdoutOf(options),
          clientEnvironment: options.env
        }),
        resultAsBefore
      )
  )
  const onThisHost = Effect.provide(asked, cliOfThisHost)
  return Effect.runPromise(write === undefined ? onThisHost : Effect.provideService(onThisHost, OutputWrite, write))
}

const onProcessStreams = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(Effect.provide(effect, ProcessConsole))

const executorWith = (cli: Layer.Layer<DockerCli>, root: string | undefined) => {
  const place = root === undefined ? Layer.empty : Layer.succeed(PackageRoot, root)
  const built = Effect.runSync(Effect.provide(dockerExecutor, Layer.mergeAll(cli, BunFileSystem.layer, place)))
  return promiseExecutor(built, onProcessStreams)
}

export const executorOver = (runner: DockerRunner, root?: string) => executorWith(cliOver(runner), root)

export const executorOfThisHost = (root?: string) => executorWith(cliOfThisHost, root)

export const executorOfTheApplication = async (name: ExecutorName) =>
  promiseExecutor(await Effect.runPromise(Effect.provide(ExecutorRegistry.use((registry) => registry.get(name)), applicationLayer)), onProcessStreams)
