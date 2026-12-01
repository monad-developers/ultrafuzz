import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { dirname, join } from "node:path"
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, PlatformError, Sink } from "effect"
import { TestConsole } from "effect/testing"
import { create as createArchive, Header } from "tar"
import { CleanupTimeLimit, dockerExecutor } from "../src/docker"
import { unpackDockerCopy } from "../src/docker-archive"
import { type DockerAnswer, DockerCli, DockerClientFailed, type DockerCliFailure, type DockerCommand, DockerCommandNotFound } from "../src/docker-cli"
import { ExecutorFailure, LaunchNotStarted, LaunchUnconfirmed, PackageRoot } from "../src/executor"
import type { RunRecord, WorkerJob } from "../src/types"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, TestConsole.layer))

const ID = "20261103-120000-aabbccdd"
const NAME = `ultrafuzz-${ID}`
const CONTAINER_ID = `${"c0ffee".repeat(10)}abcd`
const KEY = "test-key"

const launching: RunRecord = {
  schema: "ultrafuzz.run.v2",
  id: ID,
  label: "test",
  ultrafuzz_version: "0.2.0",
  source: { repository: "https://github.com/example/source", commit: "a".repeat(40) },
  profile: { name: "v2/pareto", sha256: "b".repeat(64) },
  harness: { name: "opencode", model: "example/model" },
  state: "launching",
  status: "pending",
  end: null,
  exit_code: null,
  created_at: "2026-11-03T12:00:00Z",
  started_at: null,
  finished_at: null,
  last_observed_at: null,
  session_id: null,
  continuation: null,
  inputs: [],
  omitted: [],
  usage: { input_tokens: null, output_tokens: null, cost_usd: null, cost_provenance: "unknown" },
  executor: { name: "docker", cpu: 2, memory_mib: 4096, timeout_seconds: 3600, image: "example/worker:1", container_name: NAME, volume_name: NAME, runtime_id: null },
  collection: { state: "pending", path: null, report: null },
  publication: { state: "disabled", repository: null, branch: `ultrafuzz/${ID}`, path: `attempts/test/runs/${ID}`, pr_url: null }
}

const finished: RunRecord = { ...launching, state: "finished", status: "succeeded", end: "completed", exit_code: 0 }

const exited = (answer: Partial<{ code: number; stdout: string; stderr: string }> = {}): DockerAnswer => ({
  _tag: "Exited",
  code: 0,
  stdout: "",
  stderr: "",
  ...answer
})

const verbOf = (args: ReadonlyArray<string>): string => {
  const [first = "", second = ""] = args
  return ["container", "volume", "image"].includes(first) ? `${first} ${second}` : first
}

type Answer = Effect.Effect<DockerAnswer, DockerCliFailure>

type Answers = Partial<Record<string, (command: DockerCommand) => Answer>>

const healthyDocker: Answers = {
  "info": () => Effect.succeed(exited({ stdout: "8 16777216000 linux\n" })),
  "image inspect": () => Effect.succeed(exited({ stdout: "sha256:1\n" })),
  "create": () => Effect.succeed(exited({ stdout: `${CONTAINER_ID}\n` })),
  "container inspect": () => Effect.succeed(exited({ stdout: `${CONTAINER_ID} created 0 ${ID}\n` })),
  "volume inspect": () => Effect.succeed(exited({ stdout: `${ID}\n` }))
}

const dockerThatAnswers = (answers: Answers) => {
  const verbs: Array<string> = []
  const commands: Array<DockerCommand> = []
  const layer = Layer.succeed(
    DockerCli,
    DockerCli.of({
      run: (command) =>
        Effect.suspend(() => {
          const verb = verbOf(command.args)
          verbs.push(verb)
          commands.push(command)
          return (answers[verb] ?? healthyDocker[verb] ?? (() => Effect.succeed(exited())))(command)
        }),
      startAndLeaveRunning: (args) =>
        Effect.sync(() => {
          verbs.push(verbOf(args))
        })
    })
  )
  return { verbs, commands, layer }
}

const packageRoot = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-executor-test-" })
  yield* fs.writeFileString(join(root, "Dockerfile"), "FROM scratch\n")
  yield* fs.makeDirectory(join(root, "dist"))
  yield* fs.writeFileString(join(root, "dist/worker.js"), "worker\n")
  yield* fs.makeDirectory(join(root, "plugins"))
  yield* fs.writeFileString(join(root, "plugins/guard.js"), "plugin\n")
  return root
})

const stagedRun = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const directory = join(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-executor-test-" }), "staging")
  const job: WorkerJob = {
    record: launching,
    deadline_at: "2000-01-01T00:00:00.000Z",
    workspace: "/run-data/workspace",
    output_dir: "/run-data/outputs",
    profile_dir: "/run-data/profile",
    reference_dir: "/run-data/reference",
    prompt_path: "/run-data/prompt.txt"
  }
  yield* fs.makeDirectory(directory)
  yield* fs.writeFileString(join(directory, "prompt.txt"), "Audit the source.")
  yield* fs.writeFileString(join(directory, "job.json"), JSON.stringify(job))
  return directory
})

const executorOn = Effect.fn("executorOn")(function*(docker: { readonly layer: Layer.Layer<DockerCli> }) {
  const root = yield* packageRoot
  return yield* Effect.provide(dockerExecutor, Layer.mergeAll(docker.layer, Layer.succeed(PackageRoot, root)))
})

const launchOn = Effect.fn("launchOn")(function*(docker: { readonly layer: Layer.Layer<DockerCli> }) {
  const executor = yield* executorOn(docker)
  return yield* executor.launch({ record: launching, stagingDirectory: yield* stagedRun, apiKey: KEY })
})

const archiveWithFile = (name: string, text: string): Uint8Array => {
  const body = Buffer.from(text)
  const block = Buffer.alloc(512)
  new Header({ path: name, mode: 0o600, uid: 10001, gid: 10001, mtime: new Date(0), type: "File", size: body.length }).encode(block, 0)
  return Buffer.concat([block, body, Buffer.alloc((512 - body.length % 512) % 512), Buffer.alloc(1024)])
}

const fileOf = (command: DockerCommand): string =>
  command.stdout !== undefined && (command.stdout._tag === "File" || command.stdout._tag === "BoundedFile") ? command.stdout.file : ""

const copiesFromStore = (bytes: Uint8Array) => (command: DockerCommand): Answer =>
  Effect.as(Effect.orDie(Effect.provide(FileSystem.FileSystem.use((fs) => fs.writeFile(fileOf(command), bytes)), BunFileSystem.layer)), exited())

const latch = Effect.gen(function*() {
  const reached = yield* Deferred.make<DockerCommand>()
  const opened = yield* Deferred.make<void>()
  const holds = (answer: DockerAnswer) => (command: DockerCommand): Answer =>
    Effect.as(Effect.andThen(Deferred.succeed(reached, command), Deferred.await(opened)), answer)
  return { reached: Deferred.await(reached), open: Deferred.succeed(opened, undefined), holds }
})

const interruptedWhile = Effect.fn("interruptedWhile")(function*<A, E, R>(work: Effect.Effect<A, E, R>, held: { readonly reached: Effect.Effect<DockerCommand>; readonly open: Effect.Effect<boolean> }) {
  const fiber = yield* Effect.forkChild(work)
  const command = yield* held.reached
  const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber))
  yield* Effect.sleep("50 millis")
  const stillWorks = fiber.pollUnsafe() === undefined
  yield* held.open
  yield* Fiber.join(interruption)
  return { command, stillWorks, exit: yield* Fiber.await(fiber) }
})

live("an interruption while the store is filled does not cut the launch: the container is started, and nothing is removed", () =>
  Effect.gen(function*() {
    const upload = yield* latch
    const docker = dockerThatAnswers({ cp: upload.holds(exited()) })
    const interrupted = yield* interruptedWhile(launchOn(docker), upload)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs).toEqual(["info", "image inspect", "volume create", "create", "cp", "cp", "start"])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("an interruption in the call that creates the container does not cut it either", () =>
  Effect.gen(function*() {
    const creation = yield* latch
    const docker = dockerThatAnswers({ create: creation.holds(exited({ stdout: `${CONTAINER_ID}\n` })) })
    const interrupted = yield* interruptedWhile(launchOn(docker), creation)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs.slice(-4)).toEqual(["create", "cp", "cp", "start"])
  }))

live("an interruption before the container is created ends the launch at once, and what exists is left for a later status", () =>
  Effect.gen(function*() {
    const volume = yield* latch
    const docker = dockerThatAnswers({ "volume create": volume.holds(exited()) })
    const fiber = yield* Effect.forkChild(launchOn(docker))
    yield* volume.reached
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs).toEqual(["info", "image inspect", "volume create"])
  }))

live("a caller that allows no interruption, as the engine, gets the container ID of a launch that was asked to stop while the store was filled", () =>
  Effect.gen(function*() {
    const upload = yield* latch
    const docker = dockerThatAnswers({ cp: upload.holds(exited()) })
    const handedBack: Array<string> = []
    const launchThenRecord = Effect.uninterruptible(Effect.tap(launchOn(docker), (runtimeId) => Effect.sync(() => handedBack.push(runtimeId))))
    const interrupted = yield* interruptedWhile(launchThenRecord, upload)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs.slice(-4)).toEqual(["create", "cp", "cp", "start"])
    expect(handedBack).toEqual([CONTAINER_ID])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("an interruption before the container is created ends the launch at once also for a caller that allows no interruption", () =>
  Effect.gen(function*() {
    const volume = yield* latch
    const docker = dockerThatAnswers({ "volume create": volume.holds(exited()) })
    const handedBack: Array<string> = []
    const launchThenRecord = Effect.uninterruptible(Effect.tap(launchOn(docker), (runtimeId) => Effect.sync(() => handedBack.push(runtimeId))))
    const fiber = yield* Effect.forkChild(launchThenRecord)
    yield* volume.reached
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs).toEqual(["info", "image inspect", "volume create"])
    expect(handedBack).toEqual([])
  }))

live("a launch that fails after a request to interrupt is still settled: the container that never started and its volume are removed", () =>
  Effect.gen(function*() {
    const upload = yield* latch
    const docker = dockerThatAnswers({
      cp: upload.holds(exited()),
      start: () => Effect.succeed(exited({ code: 125, stderr: "Error response from daemon: failed to create task" }))
    })
    yield* interruptedWhile(launchOn(docker), upload)
    expect(docker.verbs.slice(-4)).toEqual(["start", "container inspect", "rm", "volume rm"])
  }))

live("a volume that docker refused to create is still settled after a request to interrupt: docker is asked for the container, and the volume is removed", () =>
  Effect.gen(function*() {
    const inspection = yield* latch
    const docker = dockerThatAnswers({
      "volume create": () => Effect.succeed(exited({ code: 1, stderr: "Error response from daemon: no space left on device" })),
      "container inspect": inspection.holds(exited({ code: 1, stderr: "Error: No such object: x" }))
    })
    const interrupted = yield* interruptedWhile(launchOn(docker), inspection)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs).toEqual(["info", "image inspect", "volume create", "container inspect", "volume rm"])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("when Docker cannot be asked what a failed launch left, the launch error is kept and the launch is unconfirmed", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({
      "start": () => Effect.succeed(exited({ code: 125, stderr: "Error response from daemon: failed to create task" })),
      "container inspect": () => Effect.fail(new DockerCommandNotFound())
    })
    const failure = yield* Effect.flip(launchOn(docker))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("docker start failed (exit 125): Error response from daemon: failed to create task")
    expect(docker.verbs.at(-1)).toBe("container inspect")
  }))

live("a failure before anything is created is LaunchNotStarted, and a record of another executor or with unusable names is not", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({ info: () => Effect.succeed(exited({ code: 1, stderr: "permission problem of another kind" })) })
    const executor = yield* executorOn(docker)
    const stagingDirectory = yield* stagedRun
    const early = yield* Effect.flip(executor.launch({ record: launching, stagingDirectory, apiKey: KEY }))
    expect(early).toBeInstanceOf(LaunchNotStarted)
    expect(early.message).toBe("docker info failed (exit 1): permission problem of another kind")
    const unusable: ReadonlyArray<readonly [RunRecord, string]> = [
      [{ ...launching, id: "../escape" }, "Run ../escape has invalid Docker resource names."],
      [{ ...launching, executor: { ...launching.executor, name: "docker", container_name: "-rm" } }, `Run ${ID} has invalid Docker resource names.`],
      [{ ...launching, executor: { name: "modal", app: "a", cpu: 1, memory_mib: 1, timeout_seconds: 1, volume_name: ID, runtime_id: null } }, `Run ${ID} belongs to the modal executor, not Docker.`]
    ]
    for (const [record, sentence] of unusable) {
      const refused = yield* Effect.flip(executor.launch({ record, stagingDirectory, apiKey: KEY }))
      expect(refused).toBeInstanceOf(LaunchUnconfirmed)
      expect(refused.message).toBe(sentence)
    }
    expect(docker.verbs).toEqual(["info"])
  }))

live("when the private directory of a launch cannot be made, the launch is unconfirmed although nothing was created", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const docker = dockerThatAnswers({})
    const root = yield* packageRoot
    const noSpace = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "makeTempDirectory",
      description: "no space",
      cause: Object.assign(new Error("ENOSPC: no space left on device, mkdtemp"), { code: "ENOSPC" })
    })
    const fullTemporaryDirectory = Layer.succeed(FileSystem.FileSystem, { ...fs, makeTempDirectory: () => Effect.fail(noSpace) })
    const executor = yield* Effect.provide(dockerExecutor, Layer.mergeAll(docker.layer, Layer.succeed(PackageRoot, root), fullTemporaryDirectory))
    const failure = yield* Effect.flip(executor.launch({ record: launching, stagingDirectory: yield* stagedRun, apiKey: KEY }))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("ENOSPC: no space left on device, mkdtemp")
    expect(docker.verbs).toEqual(["info", "image inspect"])
  }))

live("launch returns the name of the container when docker create printed no container ID", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({ create: () => Effect.succeed(exited({ stdout: "WARNING: no swap limit support\n" })) })
    expect(yield* launchOn(docker)).toBe(NAME)
    const withId = dockerThatAnswers({ create: () => Effect.succeed(exited({ stdout: `WARNING: no swap limit support\n${CONTAINER_ID}\n` })) })
    expect(yield* launchOn(withId)).toBe(CONTAINER_ID)
  }))

live("the key travels in the environment of the one client that creates the container", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({})
    yield* launchOn(docker)
    expect(docker.commands.filter((command) => command.clientEnvironment !== undefined).map((command) => [command.args[0], command.clientEnvironment])).toEqual([
      ["create", { OPENROUTER_API_KEY: KEY }]
    ])
  }))

live("a directory at the place of the archive of the staging tree is still there after the launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const docker = dockerThatAnswers({})
    const executor = yield* executorOn(docker)
    const stagingDirectory = yield* stagedRun
    const kept = join(`${stagingDirectory}.tar`, "keep.txt")
    yield* fs.makeDirectory(dirname(kept))
    yield* fs.writeFileString(kept, "not ours")
    const failure = yield* Effect.flip(executor.launch({ record: launching, stagingDirectory, apiKey: KEY }))
    expect(failure).toBeInstanceOf(LaunchNotStarted)
    expect(docker.verbs).toEqual(["info", "image inspect", "volume create", "create", "container inspect", "rm", "volume rm"])
    expect(yield* fs.readFileString(kept)).toBe("not ours")
  }))

live("a directory at the place of the archive of the outputs is still there after the download", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const destination = join(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-executor-test-" }), "collected/outputs")
    const kept = join(`${destination}.tar`, "keep.txt")
    yield* fs.makeDirectory(dirname(kept), { recursive: true })
    yield* fs.writeFileString(kept, "not ours")
    const docker = dockerThatAnswers({})
    const failure = yield* Effect.flip((yield* executorOn(docker)).downloadOutputs({ record: finished, destination }))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(docker.verbs).toEqual(["container inspect", "cp"])
    expect(yield* fs.readFileString(kept)).toBe("not ours")
  }))

const withoutContainer: Answers = { "container inspect": () => Effect.succeed(exited({ code: 1, stderr: `Error response from daemon: No such container: ${NAME}` })) }

live("the reader container is removed after a read that failed, and a removal that fails does not replace the result", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({
      ...withoutContainer,
      cp: () => Effect.succeed(exited({ code: 1, stderr: "Error response from daemon: driver failed" })),
      rm: () => Effect.fail(new DockerClientFailed({ sentence: "the client broke", cause: "test" }))
    })
    const executor = yield* executorOn(docker)
    const failure = yield* Effect.flip(executor.observe(launching))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(failure.message).toBe("docker cp failed (exit 1): Error response from daemon: driver failed")
    expect(docker.verbs).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    const absent = dockerThatAnswers({
      ...withoutContainer,
      cp: () => Effect.succeed(exited({ code: 1, stderr: "lstat /var/lib/docker/volumes/x/_data/complete.json: no such file or directory" })),
      rm: () => Effect.succeed(exited({ code: 1, stderr: "removal refused" }))
    })
    expect(yield* (yield* executorOn(absent)).observe(launching)).toEqual({ _tag: "Unknown" })
  }))

live("a removal of the reader container that never ends is given up after the time limit of a cleanup", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({
      ...withoutContainer,
      cp: copiesFromStore(archiveWithFile("complete.json", JSON.stringify(finished))),
      rm: () => Effect.never
    })
    const executor = yield* executorOn(docker)
    const started = performance.now()
    const seen = yield* executor.observe(launching).pipe(Effect.provideService(CleanupTimeLimit, "100 millis"))
    expect(seen).toEqual({ _tag: "Completed", record: finished, runtimeId: undefined })
    expect(performance.now() - started).toBeGreaterThanOrEqual(95)
    expect(performance.now() - started).toBeLessThan(3000)
  }))

live("an interruption of a read removes the reader container and the private directory of the read", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const read = yield* latch
    const docker = dockerThatAnswers({ ...withoutContainer, cp: read.holds(exited()) })
    const executor = yield* executorOn(docker)
    const fiber = yield* Effect.forkChild(executor.observe(launching))
    const scratch = dirname(fileOf(yield* read.reached))
    expect([scratch.includes("ultrafuzz-record-"), yield* fs.exists(scratch)]).toEqual([true, true])
    yield* Fiber.interrupt(fiber)
    expect(docker.verbs).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    expect(docker.commands.at(-1)?.args.slice(0, 2)).toEqual(["rm", "--force"])
    expect(yield* fs.exists(scratch)).toBe(false)
  }))

live("an interruption while the reader container is created ends the read at once and removes a reader that the daemon may have", () =>
  Effect.gen(function*() {
    const creation = yield* latch
    const docker = dockerThatAnswers({ ...withoutContainer, create: creation.holds(exited()) })
    const executor = yield* executorOn(docker)
    const fiber = yield* Effect.forkChild(executor.observe(launching))
    const reader = (yield* creation.reached).args[2]
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs).toEqual(["container inspect", "volume inspect", "image inspect", "create", "rm"])
    expect(docker.commands.at(-1)?.args).toEqual(["rm", "--force", String(reader)])
  }))

live("a reader container that docker did not create is not removed", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({ ...withoutContainer, create: () => Effect.succeed(exited({ code: 125, stderr: "Error response from daemon: no such image" })) })
    const failure = yield* Effect.flip((yield* executorOn(docker)).observe(launching))
    expect(failure.message).toBe("docker create failed (exit 125): Error response from daemon: no such image")
    expect(docker.verbs).toEqual(["container inspect", "volume inspect", "image inspect", "create"])
  }))

live("an archive of a completion record that the tar library refuses fails the status check at each read", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({
      "container inspect": () => Effect.succeed(exited({ stdout: `${CONTAINER_ID} exited 0 ${ID}\n` })),
      "cp": copiesFromStore(Buffer.from("this is not a tar archive".repeat(100)))
    })
    const executor = yield* executorOn(docker)
    for (const _ of [1, 2]) expect(yield* Effect.flip(executor.observe(launching))).toBeInstanceOf(ExecutorFailure)
    expect(yield* TestConsole.errorLines).toEqual([])
  }))

live("a completion record behind a byte order mark is not JSON: the run ends as a run without one, with one line on stderr unless the run has ended", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({
      "container inspect": () => Effect.succeed(exited({ stdout: `${CONTAINER_ID} exited 3 ${ID}\n` })),
      "cp": copiesFromStore(archiveWithFile("complete.json", `\uFEFF${JSON.stringify(finished)}`))
    })
    const executor = yield* executorOn(docker)
    expect(yield* executor.observe(launching)).toEqual({ _tag: "Exited", code: 3, runtimeId: CONTAINER_ID })
    expect(yield* executor.observe({ ...launching, state: "finished" })).toEqual({ _tag: "Exited", code: 3, runtimeId: CONTAINER_ID })
    const lines = yield* TestConsole.errorLines
    expect(lines).toHaveLength(1)
    expect(String(lines[0])).toStartWith(`The completion record of run ${ID} cannot be used (`)
    expect(String(lines[0])).toEndWith("). The run is handled as a run without one.")
  }))

live("what docker says about a container decides what the run is: no object, never started, alive, ended", () =>
  Effect.gen(function*() {
    const inspection = { answer: exited() }
    const docker = dockerThatAnswers({
      "container inspect": () => Effect.succeed(inspection.answer),
      "volume inspect": () => Effect.succeed(exited({ code: 1, stderr: "Error response from daemon: get x: no such volume" })),
      "cp": () => Effect.succeed(exited({ code: 1, stderr: "Error: No such container:path: x" }))
    })
    const executor = yield* executorOn(docker)
    const seen = Effect.fn("seen")(function*(answer: DockerAnswer) {
      inspection.answer = answer
      return yield* executor.observe(launching)
    })
    expect(yield* seen(exited({ code: 1, stderr: "Error: No such object: x" }))).toEqual({ _tag: "Unknown" })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} created 0 ${ID}\n` }))).toEqual({ _tag: "Unknown" })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} restarting 0 ${ID}\n` }))).toEqual({ _tag: "Alive", runtimeId: CONTAINER_ID })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} removing 9 ${ID}\n` }))).toEqual({ _tag: "Exited", code: 9, runtimeId: CONTAINER_ID })
    const unexpected = yield* Effect.flip(seen(exited({ stdout: `${CONTAINER_ID} exited\n` })))
    expect(unexpected.message).toBe(`docker container inspect returned an unexpected answer for ${NAME}.`)
  }))

live("an answer of docker info without an operating system is refused in the words that name it undefined", () =>
  Effect.gen(function*() {
    const docker = dockerThatAnswers({ info: () => Effect.succeed(exited({ stdout: "8 16777216000\n" })) })
    const failure = yield* Effect.flip((yield* executorOn(docker)).prepare(launching))
    expect(failure.message).toBe("This Docker Engine runs undefined containers. Ultrafuzz needs Linux containers.")
  }))

live("a failed command, pull or build carries the exit code of its client as exitCode, and none has the property code that callers read for a system code", () =>
  Effect.gen(function*() {
    const absent = () => Effect.succeed(exited({ code: 1, stderr: "Error response from daemon: No such image" }))
    const refused = (code: number) => () => Effect.succeed(exited({ code, stderr: "Error response from daemon: refused" }))
    const builtFromTheDockerfile: RunRecord = {
      ...launching,
      executor: { name: "docker", cpu: 2, memory_mib: 4096, timeout_seconds: 3600, container_name: NAME, volume_name: NAME, runtime_id: null }
    }
    const failures = [
      yield* Effect.flip((yield* executorOn(dockerThatAnswers({ info: refused(125) }))).prepare(launching)),
      yield* Effect.flip((yield* executorOn(dockerThatAnswers({ "image inspect": absent, "pull": refused(7) }))).prepare(launching)),
      yield* Effect.flip((yield* executorOn(dockerThatAnswers({ "image inspect": absent, "build": refused(9) }))).prepare(builtFromTheDockerfile))
    ]
    expect(failures.map((failure) => failure.cause)).toMatchObject([
      { _tag: "DockerCommandFailed", exitCode: 125 },
      { _tag: "ImagePullFailed", exitCode: 7 },
      { _tag: "ImageBuildFailed", exitCode: 9 }
    ])
    for (const failure of failures) expect(failure.cause).not.toHaveProperty("code")
    expect(failures.map((failure) => failure.message)).toEqual([
      "docker info failed (exit 125): Error response from daemon: refused",
      "docker pull example/worker:1 failed (exit 7). Check image under [docker] in ultrafuzz.toml. The output of docker is above.",
      "docker build failed (exit 9). The output of docker is above."
    ])
  }))

live("recover reads the stores in the order of the listing, skips lines that are not a volume and a run, and uses the image of the configuration", () =>
  Effect.gen(function*() {
    const other = "20261103-130000-11223344"
    const docker = dockerThatAnswers({
      "volume ls": () => Effect.succeed(exited({ stdout: `ultrafuzz-${other} ${other}\n\n--rm ${ID}\nunlabelled\n${NAME} ${ID}\n${NAME} not-a-run\n` })),
      "cp": (command) =>
        command.args[1]?.includes(`-${ID}-`) ? copiesFromStore(archiveWithFile("complete.json", JSON.stringify(finished)))(command) : Effect.succeed(exited({ code: 1, stderr: "Could not find the file" }))
    })
    const executor = yield* executorOn(docker)
    const config = {
      defaults: { executor: "docker", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
      docker: { cpu: 2, memory_mib: 4096, timeout_seconds: 3600, image: "configured/image:2" },
      openrouter: { key_env: "EXAMPLE_KEY" },
      repositories: {}
    } as const
    expect(yield* executor.recoverRecords({ config })).toEqual([finished])
    const readers = docker.commands.filter((command) => command.args[0] === "create")
    expect(readers.map((command) => command.args.at(-1))).toEqual(["configured/image:2", "configured/image:2"])
    expect(readers.map((command) => command.args[command.args.indexOf("--mount") + 1])).toEqual([
      `type=volume,source=ultrafuzz-${other},target=/run-data,readonly`,
      `type=volume,source=${NAME},target=/run-data,readonly`
    ])
  }))

live("a second name of a hard-linked file whose copy ends with a defect is left out, as a copy that fails: the other outputs are unpacked", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-executor-test-" })
    yield* fs.makeDirectory(join(home, "outputs/raw"), { recursive: true })
    yield* fs.writeFileString(join(home, "outputs/raw/a-first-name.md"), "# Report\n")
    yield* fs.link(join(home, "outputs/raw/a-first-name.md"), join(home, "outputs/raw/b-second-name.md"))
    yield* fs.link(join(home, "outputs/raw/a-first-name.md"), join(home, "outputs/raw/c-third-name.md"))
    const archive = join(home, "outputs.tar")
    yield* Effect.promise(() => createArchive({ cwd: home, file: archive }, ["outputs"]))
    const destination = join(home, "collected")
    const copyThatEndsWithADefect = join(destination, "raw/b-second-name.md")
    const files: FileSystem.FileSystem = {
      ...fs,
      sink: (path, options) =>
        path === copyThatEndsWithADefect
          ? Sink.unwrap(Effect.as(Effect.addFinalizer(() => Effect.die(new Error("EIO: i/o error, close"))), fs.sink(path, options)))
          : fs.sink(path, options)
    }
    const omitted = yield* Effect.provideService(unpackDockerCopy({ archive, destination, copied: { _tag: "Directory", name: "outputs" } }), FileSystem.FileSystem, files)
    expect(omitted).toEqual([{ path: "raw/b-second-name.md", reason: "hard link excluded; the original stays in the Docker volume" }])
    expect(yield* fs.readFileString(join(destination, "raw/a-first-name.md"))).toBe("# Report\n")
    expect(yield* fs.readFileString(join(destination, "raw/c-third-name.md"))).toBe("# Report\n")
  }))
