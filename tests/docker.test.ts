import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { Clock, Context, DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, PlatformError } from "effect"
import { TestConsole } from "effect/testing"
import { applicationLayer } from "../src/application"
import type { Config } from "../src/config"
import { CleanupTimeLimit } from "../src/docker"
import { type DockerAnswer, DockerCli, DockerCliFailure, type DockerCommand } from "../src/docker-cli"
import { Engine, HostEnvironment } from "../src/engine"
import { type Executor, ExecutorFailure, ExecutorRegistry, LaunchNotStarted, LaunchUnconfirmed, type RunResource, type StoreIdentity, WORKER_COMMAND } from "../src/executor"
import { settled } from "../src/reconciler"
import { RunRegistry } from "../src/store"
import { Subprocess } from "../src/subprocess"
import { HARNESSES, type RunRecord } from "../src/types"
import {
  CONTAINER_ID,
  CREDENTIAL,
  dockerHost,
  dockerRun,
  type DockerCall,
  executorOver,
  exited,
  exits,
  fileOfStdin,
  fileOfStdout,
  KEY,
  listing,
  NAME,
  OTHER_RUN,
  packageRoot,
  RUN,
  type Script,
  stagedRun,
  tarEntry,
  tarOf,
  tarWithFile,
  textOfRegularFiles,
  VOLUME_CREATED_AT,
  withoutImage,
  withResources
} from "./support/docker"
import { workspaceWithSource } from "./support/cloud"
import { chatGptLogin, LOGIN_TOKENS } from "./support/codex-login"
import * as it from "./support/effect"
import { engineWith } from "./support/engine"
import { withEnvironment } from "./support/host-tools"
import { routeFor } from "./support/worker"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer, TestConsole.layer))

const OTHER_NAME = `ultrafuzz-${OTHER_RUN}`
const COMPLETION_RECORD = `${NAME}:/run-data/complete.json`
const NO_DOCKER_COMMAND = "The docker command was not found. Install Docker Engine and make sure docker is on PATH, or use another executor (--executor modal)."
const NEVER_STARTS = exits({ code: 125, stderr: "Error response from daemon: failed to create task" })
const MEBIBYTE = 1024 * 1024

const finished = dockerRun({ state: "finished", status: "succeeded", end: "completed", exit_code: 0 })

const config: Config = {
  defaults: { executor: "docker", harness: "opencode", model: "example/model", audit_profile: "v2/pareto" },
  docker: { cpu: 2, memory_mib: 4096, timeout_seconds: 3600, image: "example/worker:1" },
  openrouter: { key_env: "EXAMPLE_KEY" },
  repositories: {},
  retention: { days: 7 }
}

const launchOf = Effect.fn("launchOf")(function*(executor: Executor, record: RunRecord) {
  return (yield* executor.launch({ record, stagingDirectory: yield* stagedRun(record), credential: CREDENTIAL })).runtimeId
})

const argsOf = (calls: ReadonlyArray<DockerCall>): ReadonlyArray<ReadonlyArray<string>> => calls.map((call) => call.args)

const errorLinesOf = Effect.fn("errorLinesOf")(function*<A, E, R>(action: Effect.Effect<A, E, R>) {
  const before = (yield* TestConsole.errorLines).length
  const result = yield* action
  return { result, lines: (yield* TestConsole.errorLines).slice(before).map(String) }
})

const statOf = Effect.fn("statOf")(function*(path: string) {
  const info = yield* (yield* FileSystem.FileSystem).lstat(path)
  return { type: info.type, mode: info.mode & 0o7777, links: Option.getOrUndefined(info.nlink), inode: Option.getOrUndefined(info.ino), size: Number(info.size) }
})

live("a launch makes a labelled volume and a container that mounts only it, gives the key to the client that creates the container and to no other, and starts it", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    expect(yield* launchOf(executor, dockerRun())).toBe(CONTAINER_ID)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create", "create", "cp", "cp", "start"])
    expect(argsOf(docker.find("volume create"))).toEqual([["volume", "create", "--label", `ultrafuzz.run=${RUN}`, "--label", "ultrafuzz.schema=ultrafuzz.run.v2", NAME]])
    expect(docker.calls.filter((call) => call.clientEnvironment !== undefined)).toEqual([{
      args: [
        "create",
        "--name",
        NAME,
        "--label",
        `ultrafuzz.run=${RUN}`,
        "--label",
        "ultrafuzz.schema=ultrafuzz.run.v2",
        "--mount",
        `type=volume,source=${NAME},target=/run-data`,
        "--cpus",
        "2",
        "--memory",
        "4096m",
        "--env",
        "OPENROUTER_API_KEY",
        "--user",
        "0:0",
        "--workdir",
        "/run-data",
        "--init",
        "--stop-timeout",
        "300",
        "--entrypoint",
        "timeout",
        "example/worker:1",
        "-s",
        "TERM",
        "-k",
        "300",
        "3720",
        ...WORKER_COMMAND
      ],
      clientEnvironment: { OPENROUTER_API_KEY: KEY }
    }])
    expect(argsOf(docker.find("start"))).toEqual([["start", NAME]])
    expect(docker.containers.get(NAME)?.status).toBe("running")
  }))

live("a launch on Docker answers with the container ID alone, and the record in the store gets no Volume ID: Docker gives a volume no ID", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    expect(yield* executor.launch({ record: run, stagingDirectory: yield* stagedRun(run), credential: CREDENTIAL })).toEqual({ runtimeId: CONTAINER_ID })
    expect(docker.uploads.at(-1)?.run?.executor).toEqual(run.executor)
  }))

live("a launch uploads the staged inputs and then the job with a new deadline, as archives owned by root, and leaves no archive on the host", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const stagingDirectory = yield* stagedRun(run)
    const before = yield* Clock.currentTimeMillis
    yield* executor.launch({ record: run, stagingDirectory, credential: CREDENTIAL })
    const [inputs, start] = docker.uploads
    const [, copyOfStart] = docker.find("cp")
    const startArchive = fileOfStdin(copyOfStart)
    expect(docker.find("cp")).toEqual([
      { args: ["cp", "-", `${NAME}:/run-data`], stdin: { file: `${stagingDirectory}.tar` } },
      { args: ["cp", "-", `${NAME}:/run-data`], stdin: { file: startArchive } }
    ])
    expect(dirname(dirname(startArchive))).toBe(tmpdir())
    expect(basename(dirname(startArchive))).toMatch(/^ultrafuzz-start-.{6}$/)
    expect([yield* fs.exists(`${stagingDirectory}.tar`), yield* fs.exists(startArchive), yield* fs.exists(dirname(startArchive))]).toEqual([false, false, false])
    expect(docker.uploads.map((upload) => upload.owners)).toEqual([["0:0"], ["0:0"]])
    expect(inputs?.files).toEqual([
      "job.json",
      "profile/",
      "profile/skills/",
      "profile/skills/SKILL.md",
      "prompt.txt",
      "reference/",
      "reference/notes/",
      "reference/notes/a.md",
      "reference/notes/link.md",
      "runtime/",
      "runtime/plugins/",
      "runtime/plugins/guard.js",
      "runtime/worker.js",
      "source.tar.gz"
    ])
    expect(start?.files).toEqual(["job.json", "run.json"])
    expect(Date.parse(start?.job?.deadline_at ?? "")).toBeGreaterThanOrEqual(before + 3600_000)
    expect(start?.job?.record.state).toBe("launching")
    expect(start?.run).toEqual(start?.job?.record)
    expect((yield* statOf(join(stagingDirectory, "profile/skills/SKILL.md"))).mode).toBe(0o644)
  }))

live("the job and the record that a launch puts into the store have the SHA-256 of the worker bundle that it uploaded, in the build that the launch wrote, and a record without that build gets none", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ ultrafuzz_build: { command_line: { kind: "source" }, worker_sha256: "" } })
    const stagingDirectory = yield* stagedRun(run)
    yield* executor.launch({ record: run, stagingDirectory, credential: CREDENTIAL })
    const uploaded = createHash("sha256").update(yield* fs.readFile(join(stagingDirectory, "runtime/worker.js"))).digest("hex")
    expect(uploaded).toBe(createHash("sha256").update("worker bundle\n").digest("hex"))
    const start = docker.uploads.at(-1)
    expect(start?.run?.ultrafuzz_build).toEqual({ command_line: { kind: "source" }, worker_sha256: uploaded })
    expect(start?.job?.record.ultrafuzz_build).toEqual(start?.run?.ultrafuzz_build)
    expect(Object.keys(start?.run ?? {}).at(-1)).toBe("ultrafuzz_build")
    const other = yield* dockerHost()
    yield* launchOf(other.executor, dockerRun())
    expect(Object.keys(other.docker.uploads.at(-1)?.run ?? {})).not.toContain("ultrafuzz_build")
  }))

live("a launch gives the container no privilege, no Docker socket and no host directory", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    yield* launchOf(executor, dockerRun())
    for (const { args } of docker.calls) {
      const line = args.join(" ")
      for (const word of ["--privileged", "docker.sock", "--cap-add", "--pid", "--network", "type=bind"]) expect(line).not.toContain(word)
      for (const flag of ["-v", "--volume", "--rm"]) expect(args).not.toContain(flag)
    }
    expect(docker.find("create")[0]?.args.filter((arg) => arg === "--mount")).toHaveLength(1)
  }))

live("the key is in no argument, no label and no uploaded file of a launch, a status check and a cancel", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    yield* launchOf(executor, run)
    yield* executor.observe(run)
    yield* executor.cancel(run)
    const everyArgument = JSON.stringify(argsOf(docker.calls))
    expect(everyArgument).not.toContain(KEY)
    expect(everyArgument).not.toContain("OPENROUTER_API_KEY=")
    for (const upload of docker.uploads) expect(upload.text).not.toContain(KEY)
    expect(docker.uploads.map((upload) => upload.text).join("")).toContain("Audit the source.")
  }))

for (const harness of HARNESSES) {
  live(`the create line of a ${harness} run names the one variable of its route, and the value is in the environment of the client and in no argument`, () =>
    Effect.gen(function*() {
      const { docker, executor } = yield* dockerHost()
      const run = dockerRun()
      const { variable } = routeFor(harness)
      yield* executor.launch({ record: run, stagingDirectory: yield* stagedRun(run), credential: { variable, value: KEY } })
      const passedByName = docker.find("create").flatMap((call) => call.args.flatMap((argument, index) => argument === "--env" ? [call.args[index + 1]] : []))
      expect(passedByName).toEqual([variable])
      expect(docker.calls.flatMap((call) => call.clientEnvironment === undefined ? [] : [call.clientEnvironment])).toEqual([{ [variable]: KEY }])
      expect(JSON.stringify(argsOf(docker.calls))).not.toContain(KEY)
    }))
}

live("the create line of a Claude Code run on a subscription names CLAUDE_CODE_OAUTH_TOKEN and no variable of an API key, and the token is in the environment of the client and in no argument", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const { variable } = routeFor("claude-code", "subscription")
    yield* executor.launch({ record: run, stagingDirectory: yield* stagedRun(run), credential: { variable, value: KEY } })
    const passedByName = docker.find("create").flatMap((call) => call.args.flatMap((argument, index) => argument === "--env" ? [call.args[index + 1]] : []))
    expect(passedByName).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"])
    expect(docker.calls.flatMap((call) => call.clientEnvironment === undefined ? [] : [call.clientEnvironment])).toEqual([{ CLAUDE_CODE_OAUTH_TOKEN: KEY }])
    expect(JSON.stringify(argsOf(docker.calls))).not.toContain(KEY)
    expect(JSON.stringify(argsOf(docker.calls))).not.toContain("ANTHROPIC_API_KEY")
  }))

live("the create line of a Codex run on a ChatGPT subscription names ULTRAFUZZ_CODEX_AUTH_JSON and no variable of an API key, and the text of the login is in the environment of the client and in no argument", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const { variable } = routeFor("codex", "subscription")
    const login = chatGptLogin({ refreshedAt: "2026-12-03T11:00:00.000Z" })
    yield* executor.launch({ record: run, stagingDirectory: yield* stagedRun(run), credential: { variable, value: login } })
    const passedByName = docker.find("create").flatMap((call) => call.args.flatMap((argument, index) => argument === "--env" ? [call.args[index + 1]] : []))
    expect(passedByName).toEqual(["ULTRAFUZZ_CODEX_AUTH_JSON"])
    expect(docker.calls.flatMap((call) => call.clientEnvironment === undefined ? [] : [call.clientEnvironment])).toEqual([{ ULTRAFUZZ_CODEX_AUTH_JSON: login }])
    const lines = JSON.stringify(argsOf(docker.calls))
    expect([...Object.values(LOGIN_TOKENS), "CODEX_API_KEY", "OPENAI_API_KEY"].filter((word) => lines.includes(word))).toEqual([])
  }))

live("a run without a configured image builds the Dockerfile of the package, from a context that holds only the runtime, and says so", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost("FROM scratch\n# one\n")
    yield* launchOf(executor, withoutImage())
    const [build] = docker.find("build")
    const tag = build?.args[2] ?? ""
    const context = build?.args.at(-1) ?? ""
    expect(tag).toMatch(/^ultrafuzz-worker:[a-f0-9]{16}$/)
    expect(build).toEqual({
      args: ["build", "--tag", tag, "--label", expect.stringMatching(new RegExp(`^ultrafuzz\\.dockerfile=${tag.split(":")[1]}[a-f0-9]{48}$`)), context],
      stdout: { _tag: "ShownOnStderr" }
    })
    expect(yield* TestConsole.errorLines).toEqual([`Building worker image ${tag}. The first build can take a long time.`])
    expect(docker.builds).toEqual([{ files: ["dist/", "dist/worker.js", "Dockerfile", "plugins/", "plugins/guard.js"], dockerfile: "FROM scratch\n# one\n" }])
    expect(yield* fs.exists(context)).toBe(false)
    expect(docker.find("create")[0]?.args).toContain(tag)
    expect(docker.verbs().slice(0, 4)).toEqual(["info", "image inspect", "build", "image inspect"])
  }))


live("the bundle in the build context can be read by every user of the image, also when the bundle of the package can be read by its owner only", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, root, executor } = yield* dockerHost()
    yield* fs.chmod(join(root, "dist/worker.js"), 0o600)
    yield* launchOf(executor, withoutImage())
    expect(docker.bundleModes).toEqual([0o644])
    expect((yield* fs.stat(join(root, "dist/worker.js"))).mode & 0o777).toBe(0o600)
  }))

live("the image of a Dockerfile is built once, and a Dockerfile with other content gets an image with another tag", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, root, executor } = yield* dockerHost("FROM scratch\n# one\n")
    yield* launchOf(executor, withoutImage())
    yield* launchOf(executor, withoutImage(OTHER_RUN))
    expect(docker.find("build")).toHaveLength(1)
    yield* fs.writeFileString(join(root, "Dockerfile"), "FROM scratch\n# two\n")
    yield* executor.prepare(withoutImage(OTHER_RUN))
    const tags = docker.find("build").map((build) => build.args[2])
    expect(tags).toHaveLength(2)
    expect(tags[1]).not.toBe(tags[0])
  }))

live("a build that ends well and leaves no image in the local store is an error that names the builder", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.daemon.buildLoadsImage = false
    const failure = yield* Effect.flip(executor.prepare(withoutImage()))
    expect(failure.message).toBe(
      `docker build finished, but image ${docker.find("build")[0]?.args[2]} is not in the local image store. Use the default docker builder, or set image under [docker] in ultrafuzz.toml.`
    )
  }))

live("a configured image is used as it is, and pulled with its output shown only when the local store does not have it", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    yield* executor.prepare(dockerRun())
    expect(docker.verbs()).toEqual(["info", "image inspect"])
    docker.images.clear()
    yield* executor.prepare(dockerRun())
    expect(yield* TestConsole.errorLines).toEqual(["Pulling worker image example/worker:1."])
    expect(docker.find("pull")).toEqual([{ args: ["pull", "example/worker:1"], stdout: { _tag: "ShownOnStderr" } }])
    expect(docker.find("build")).toHaveLength(0)
  }))

const withoutDockerCommand = Layer.succeed(
  DockerCli,
  DockerCli.of({ run: () => Effect.fail(new DockerCliFailure({ message: NO_DOCKER_COMMAND })), startAndLeaveRunning: () => Effect.fail(new DockerCliFailure({ message: NO_DOCKER_COMMAND })) })
)

live("on a host without the docker command each operation fails with the advice to install Docker or to use another executor", () =>
  Effect.gen(function*() {
    const executor = yield* executorOver(withoutDockerCommand, yield* packageRoot())
    const run = dockerRun()
    const failures = [
      yield* Effect.flip(executor.prepare(run)),
      yield* Effect.flip(launchOf(executor, run)),
      yield* Effect.flip(executor.observe(run)),
      yield* Effect.flip(executor.cancel(run)),
      yield* Effect.flip(executor.downloadOutputs({ record: run, destination: join(yield* temporaryDirectory, "out") })),
      yield* Effect.flip(executor.recoverRecords({ config }))
    ]
    expect(failures.map((failure) => failure.message)).toEqual(Array.from({ length: 6 }, () => NO_DOCKER_COMMAND))
  }))

live("a daemon that does not answer is named as the cause, for docker info that fails or prints no capacity and for a refused socket, and nothing is created", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const silent = "The Docker daemon did not answer. Start Docker, and check that this user may use it. Docker said: "
    const refusedConnection = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
    const refusedSocket = "permission denied while trying to connect to the Docker daemon socket"
    docker.scripts.set("info", exits({ code: 1, stderr: refusedConnection }))
    expect((yield* Effect.flip(executor.prepare(run))).message).toBe(`${silent}${refusedConnection}`)
    docker.scripts.set("info", exits({ stdout: "0 0 \n" }))
    expect((yield* Effect.flip(launchOf(executor, run))).message).toBe(`${silent}Cannot connect to the Docker daemon (docker info printed: 0 0)`)
    docker.scripts.set("container inspect", exits({ code: 1, stderr: refusedSocket }))
    expect((yield* Effect.flip(executor.observe(run))).message).toBe(`${silent}${refusedSocket}`)
    expect(docker.volumes.size + docker.containers.size).toBe(0)
  }))

live("a host with fewer CPUs or less memory than the run asks for, or with containers of another system, is refused after docker info and before anything else", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const tooLittleMemory = "The Docker host has 2048 MiB of memory, but the run asks for 4096 MiB. Lower memory_mib under [docker] in ultrafuzz.toml."
    docker.scripts.set("info", exits({ stdout: "1 16777216000 linux\n" }))
    const tooFewCpus = yield* Effect.flip(launchOf(executor, run))
    expect(tooFewCpus).toBeInstanceOf(LaunchNotStarted)
    expect(tooFewCpus.message).toBe("The Docker host has 1 CPUs, but the run asks for 2. Lower cpu under [docker] in ultrafuzz.toml.")
    docker.scripts.set("info", exits({ stdout: "8 2147483648 linux\n" }))
    expect((yield* Effect.flip(launchOf(executor, run))).message).toBe(tooLittleMemory)
    expect((yield* Effect.flip(executor.prepare(run))).message).toBe(tooLittleMemory)
    docker.scripts.set("info", exits({ stdout: "8 16777216000 windows\n" }))
    expect((yield* Effect.flip(executor.prepare(run))).message).toBe("This Docker Engine runs windows containers. Ultrafuzz needs Linux containers.")
    expect(docker.verbs().every((verb) => verb === "info")).toBe(true)
  }))

live("an answer of docker info without an operating system is refused in the words that name it undefined", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("info", exits({ stdout: "8 16777216000\n" }))
    expect((yield* Effect.flip(executor.prepare(dockerRun()))).message).toBe("This Docker Engine runs undefined containers. Ultrafuzz needs Linux containers.")
  }))

live("a launch whose container never started removes the container and its volume, and is LaunchNotStarted with what docker start said", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("start", NEVER_STARTS)
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchNotStarted)
    expect(failure.message).toBe("docker start failed (exit 125): Error response from daemon: failed to create task")
    expect(docker.verbs().slice(-3)).toEqual(["container inspect", "rm", "volume rm"])
    expect(argsOf(docker.find("rm"))).toEqual([["rm", NAME]])
    expect(docker.containers.size + docker.volumes.size).toBe(0)
  }))

live("a volume that Docker refuses to create is a launch that did not start, with what Docker said", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("volume create", exits({ code: 1, stderr: "Error response from daemon: no space left on device" }))
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchNotStarted)
    expect(failure.message).toBe("docker volume create failed (exit 1): Error response from daemon: no space left on device")
  }))

live("when the volume of a container that never started cannot be removed, the launch is unconfirmed and the volume stays", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("start", NEVER_STARTS)
    docker.scripts.set("volume rm", exits({ code: 1, stderr: "Error response from daemon: volume is in use" }))
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("docker start failed (exit 125): Error response from daemon: failed to create task")
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

live("a failed launch keeps a container that ran, with its volume, and is unconfirmed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.daemon.statusAfterStart = "exited"
    docker.scripts.set("start", (_, usual) => Effect.as(usual, exited({ code: 1, stderr: "connection reset" })))
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("docker start failed (exit 1): connection reset")
    expect(docker.verbs().at(-1)).toBe("container inspect")
    expect([docker.containers.has(NAME), docker.volumes.has(NAME)]).toEqual([true, true])
  }))

live("when Docker cannot be asked what a failed launch left, the launch error is kept and the launch is unconfirmed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("start", NEVER_STARTS)
    docker.scripts.set("container inspect", () => Effect.fail(new DockerCliFailure({ message: NO_DOCKER_COMMAND })))
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("docker start failed (exit 125): Error response from daemon: failed to create task")
    expect(docker.verbs().at(-1)).toBe("container inspect")
  }))

live("a staged input that is a link out of the staged run is refused before a volume is created", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const stagingDirectory = yield* stagedRun(run)
    for (const target of ["../../../outside", "/etc/hostname"]) {
      yield* fs.symlink(target, join(stagingDirectory, "reference/escape"))
      const failure = yield* Effect.flip(executor.launch({ record: run, stagingDirectory, credential: CREDENTIAL }))
      expect(failure.message).toBe("Input symlink escapes the staged run")
      yield* fs.remove(join(stagingDirectory, "reference/escape"))
    }
    expect(docker.verbs()).not.toContain("volume create")
  }))

live("a failure before anything is created is LaunchNotStarted, and a record of another executor or with unusable names is unconfirmed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("info", exits({ code: 1, stderr: "permission problem of another kind" }))
    const stagingDirectory = yield* stagedRun(dockerRun())
    const early = yield* Effect.flip(executor.launch({ record: dockerRun(), stagingDirectory, credential: CREDENTIAL }))
    expect(early).toBeInstanceOf(LaunchNotStarted)
    expect(early.message).toBe("docker info failed (exit 1): permission problem of another kind")
    const unusable: ReadonlyArray<readonly [RunRecord, string]> = [
      [dockerRun({ id: "../escape" }), "Run ../escape has invalid Docker resource names."],
      [withResources({ container_name: "-rm" }), `Run ${RUN} has invalid Docker resource names.`],
      [withResources({ volume_name: "--volume=/:/host" }), `Run ${RUN} has invalid Docker resource names.`],
      [
        dockerRun({ executor: { name: "modal", app: "a", cpu: 1, memory_mib: 1, timeout_seconds: 1, volume_name: RUN, runtime_id: null } }),
        `Run ${RUN} belongs to the modal executor, not Docker.`
      ]
    ]
    for (const [record, sentence] of unusable) {
      const refused = yield* Effect.flip(executor.launch({ record, stagingDirectory, credential: CREDENTIAL }))
      expect(refused).toBeInstanceOf(LaunchUnconfirmed)
      expect(refused.message).toBe(sentence)
    }
    expect(docker.verbs()).toEqual(["info"])
  }))

live("the worker bundle must exist before a launch or a build", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { root, executor } = yield* dockerHost()
    yield* fs.remove(join(root, "dist"), { recursive: true })
    for (const failure of [yield* Effect.flip(launchOf(executor, dockerRun())), yield* Effect.flip(executor.prepare(withoutImage()))]) {
      expect(failure.message).toBe("Worker bundle missing. Run bun run build before launching.")
    }
  }))

live("the container gets fractional CPUs, its memory in mebibytes and a timer that ends two minutes after the time limit of the run", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.images.add("image:tag")
    yield* launchOf(executor, withResources({ cpu: 0.5, memory_mib: 512, timeout_seconds: 7200, image: "image:tag" }))
    const args: ReadonlyArray<string> = docker.find("create")[0]?.args ?? []
    expect(args.slice(args.indexOf("--cpus"), args.indexOf("--cpus") + 4)).toEqual(["--cpus", "0.5", "--memory", "512m"])
    expect(args.slice(args.indexOf("image:tag"))).toEqual(["image:tag", "-s", "TERM", "-k", "300", "7320", ...WORKER_COMMAND])
  }))

live("launch returns the name of the container when docker create printed no container ID", () =>
  Effect.gen(function*() {
    const unnamed = yield* dockerHost()
    unnamed.docker.scripts.set("create", (_, usual) => Effect.as(usual, exited({ stdout: "WARNING: no swap limit support\n" })))
    expect(yield* launchOf(unnamed.executor, dockerRun())).toBe(NAME)
    const named = yield* dockerHost()
    named.docker.scripts.set("create", (_, usual) => Effect.as(usual, exited({ stdout: `WARNING: no swap limit support\n${CONTAINER_ID}\n` })))
    expect(yield* launchOf(named.executor, dockerRun())).toBe(CONTAINER_ID)
  }))

const latch = Effect.gen(function*() {
  const reached = yield* Deferred.make<DockerCommand>()
  const opened = yield* Deferred.make<void>()
  const holds: Script = (command, usual) => Effect.andThen(Deferred.succeed(reached, command), Effect.andThen(Deferred.await(opened), usual))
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
    const { docker, executor } = yield* dockerHost()
    const upload = yield* latch
    docker.scripts.set("cp", upload.holds)
    const interrupted = yield* interruptedWhile(launchOf(executor, dockerRun()), upload)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create", "create", "cp", "cp", "start"])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("an interruption in the call that creates the container does not cut it either", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const creation = yield* latch
    docker.scripts.set("create", creation.holds)
    const interrupted = yield* interruptedWhile(launchOf(executor, dockerRun()), creation)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs().slice(-4)).toEqual(["create", "cp", "cp", "start"])
  }))

live("an interruption before the container is created ends the launch at once, and what exists is left for a later status", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const volume = yield* latch
    docker.scripts.set("volume create", volume.holds)
    const fiber = yield* Effect.forkChild(launchOf(executor, dockerRun()))
    yield* volume.reached
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create"])
  }))

live("a caller that allows no interruption, as the engine, gets the container ID of a launch that was asked to stop while the store was filled", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const upload = yield* latch
    docker.scripts.set("cp", upload.holds)
    const handedBack: Array<string> = []
    const launchThenRecord = Effect.uninterruptible(Effect.tap(launchOf(executor, dockerRun()), (runtimeId) => Effect.sync(() => handedBack.push(runtimeId))))
    const interrupted = yield* interruptedWhile(launchThenRecord, upload)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs().slice(-4)).toEqual(["create", "cp", "cp", "start"])
    expect(handedBack).toEqual([CONTAINER_ID])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("an interruption before the container is created ends the launch at once also for a caller that allows no interruption", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const volume = yield* latch
    docker.scripts.set("volume create", volume.holds)
    const handedBack: Array<string> = []
    const stagingDirectory = yield* stagedRun(dockerRun())
    const launch = executor.launch({ record: dockerRun(), stagingDirectory, credential: CREDENTIAL })
    const fiber = yield* Effect.forkChild(Effect.uninterruptible(Effect.tap(launch, (launched) => Effect.sync(() => handedBack.push(launched.runtimeId)))))
    yield* volume.reached
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create"])
    expect(handedBack).toEqual([])
  }))

live("a launch that fails after a request to interrupt is still settled: the container that never started and its volume are removed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const upload = yield* latch
    docker.scripts.set("cp", upload.holds)
    docker.scripts.set("start", NEVER_STARTS)
    yield* interruptedWhile(launchOf(executor, dockerRun()), upload)
    expect(docker.verbs().slice(-4)).toEqual(["start", "container inspect", "rm", "volume rm"])
  }))

live("a volume that docker refused to create is still settled after a request to interrupt: docker is asked for the container, and the volume is removed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const inspection = yield* latch
    docker.scripts.set("volume create", exits({ code: 1, stderr: "Error response from daemon: no space left on device" }))
    docker.scripts.set("container inspect", inspection.holds)
    const interrupted = yield* interruptedWhile(launchOf(executor, dockerRun()), inspection)
    expect(interrupted.stillWorks).toBe(true)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create", "container inspect", "volume rm"])
    expect(Exit.hasInterrupts(interrupted.exit)).toBe(true)
  }))

live("when the private directory of a launch cannot be made, the launch is unconfirmed although nothing was created", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, root } = yield* dockerHost()
    const noSpace = PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "makeTempDirectory",
      description: "no space",
      cause: Object.assign(new Error("ENOSPC: no space left on device, mkdtemp"), { code: "ENOSPC" })
    })
    const fullTemporaryDirectory = Layer.succeed(FileSystem.FileSystem, { ...fs, makeTempDirectory: () => Effect.fail(noSpace) })
    const executor = yield* Effect.provide(executorOver(docker.layer, root), fullTemporaryDirectory)
    const failure = yield* Effect.flip(launchOf(executor, dockerRun()))
    expect(failure).toBeInstanceOf(LaunchUnconfirmed)
    expect(failure.message).toBe("ENOSPC: no space left on device, mkdtemp")
    expect(docker.verbs()).toEqual(["info", "image inspect"])
  }))

live("a directory at the place of the archive of the staging tree is still there after the launch", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const stagingDirectory = yield* stagedRun(dockerRun())
    const kept = join(`${stagingDirectory}.tar`, "keep.txt")
    yield* fs.makeDirectory(dirname(kept))
    yield* fs.writeFileString(kept, "not ours")
    const failure = yield* Effect.flip(executor.launch({ record: dockerRun(), stagingDirectory, credential: CREDENTIAL }))
    expect(failure).toBeInstanceOf(LaunchNotStarted)
    expect(docker.verbs()).toEqual(["info", "image inspect", "volume create", "create", "container inspect", "rm", "volume rm"])
    expect(yield* fs.readFileString(kept)).toBe("not ours")
  }))

live("a running, a paused and a restarting container are alive, and the status check asks for the container and for its completion record", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.holds(run)
    expect(yield* executor.observe(run)).toEqual({ _tag: "Alive", runtimeId: CONTAINER_ID })
    expect(docker.calls).toEqual([
      { args: ["container", "inspect", "--format", '{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "ultrafuzz.run"}}', NAME] },
      { args: ["cp", COMPLETION_RECORD, "-"], stdout: { _tag: "BoundedFile", file: expect.stringContaining("ultrafuzz-record-"), maxBytes: 17 * MEBIBYTE } }
    ])
    for (const status of ["paused", "restarting"]) {
      docker.holds(run, { status })
      expect(yield* executor.observe(run)).toEqual({ _tag: "Alive", runtimeId: CONTAINER_ID })
    }
  }))

live("a container that ended is completed when its volume holds the completion record of the run, and exited with its code when it holds none", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run, { complete: finished })
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: finished, runtimeId: CONTAINER_ID })
    docker.store.clear()
    for (const status of ["exited", "dead"]) {
      docker.holds(run, { status, exit: 137 })
      expect(yield* executor.observe(run)).toEqual({ _tag: "Exited", code: 137, runtimeId: CONTAINER_ID })
    }
    docker.scripts.set("cp", exits({ code: 1, stderr: `Error: No such container:path: ${COMPLETION_RECORD}` }))
    expect(yield* executor.observe(run)).toEqual({ _tag: "Exited", code: 137, runtimeId: CONTAINER_ID })
  }))

live("what docker says about a container decides what the run is: no object, never started, alive, ended", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const seen = Effect.fn("seen")(function*(answer: DockerAnswer) {
      docker.scripts.set("container inspect", () => Effect.succeed(answer))
      return yield* executor.observe(dockerRun())
    })
    docker.scripts.set("cp", exits({ code: 1, stderr: "Error: No such container:path: x" }))
    expect(yield* seen(exited({ code: 1, stderr: "Error: No such object: x" }))).toEqual({ _tag: "Unknown" })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} created 0 ${RUN}\n` }))).toEqual({ _tag: "Unknown" })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} restarting 0 ${RUN}\n` }))).toEqual({ _tag: "Alive", runtimeId: CONTAINER_ID })
    expect(yield* seen(exited({ stdout: `${CONTAINER_ID} removing 9 ${RUN}\n` }))).toEqual({ _tag: "Exited", code: 9, runtimeId: CONTAINER_ID })
    const unexpected = yield* Effect.flip(seen(exited({ stdout: `${CONTAINER_ID} exited\n` })))
    expect(unexpected.message).toBe(`docker container inspect returned an unexpected answer for ${NAME}.`)
  }))

live("a run without a container and without a volume is unknown after two questions", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    expect(yield* executor.observe(dockerRun())).toEqual({ _tag: "Unknown" })
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect"])
  }))

live("the completion record of a run whose container is gone is read through a reader container without network that mounts the volume read-only and is removed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const complete = dockerRun({ state: "finished", status: "failed", end: "cancelled" })
    docker.ended(run, { complete })
    docker.containers.clear()
    expect(yield* executor.observe(run)).toEqual({ _tag: "Completed", record: complete, runtimeId: undefined })
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    const reader = docker.find("create")[0]?.args[2] ?? ""
    expect(reader).toMatch(new RegExp(`^ultrafuzz-reader-${RUN}-[a-f0-9]{8}$`))
    expect(docker.find("create")).toEqual([{
      args: ["create", "--name", reader, "--label", `ultrafuzz.reader=${RUN}`, "--network", "none", "--mount", `type=volume,source=${NAME},target=/run-data,readonly`, "example/worker:1"]
    }])
    expect(docker.find("cp")[0]?.args[1]).toBe(`${reader}:/run-data/complete.json`)
    expect(argsOf(docker.find("rm"))).toEqual([["rm", "--force", reader]])
    expect(docker.containers.size).toBe(0)
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

live("a container that carries the label of another run is left alone: a status check and a cancel fail, and nothing is stopped", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.holds(run, { run: OTHER_RUN })
    for (const failure of [yield* Effect.flip(executor.observe(run)), yield* Effect.flip(executor.cancel(run))]) {
      expect(failure.message).toBe(`Docker container ${NAME} does not carry the label of run ${RUN}. It is left alone.`)
    }
    expect(docker.verbs()).not.toContain("stop")
  }))

live("a volume without the label of the run is left alone: its outputs are not downloaded", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.volumes.set(NAME, "")
    const failure = yield* Effect.flip(executor.downloadOutputs({ record: dockerRun(), destination: join(yield* temporaryDirectory, "out") }))
    expect(failure.message).toBe(`Docker volume ${NAME} does not carry the label of run ${RUN}. It is left alone.`)
  }))

live("a completion record of another run in the volume of the run fails the status check", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run, { complete: dockerRun({ id: OTHER_RUN, state: "finished" }) })
    expect((yield* Effect.flip(executor.observe(run))).message).toBe("Completion record belongs to another run")
  }))

const unusableCompletionRecords: ReadonlyArray<readonly [name: string, archive: Buffer, reason: string]> = [
  ["is not JSON", tarWithFile("complete.json", "{not json"), ""],
  ["is JSON behind a byte order mark", tarWithFile("complete.json", `\uFEFF${JSON.stringify(finished)}`), ""],
  ["has another schema", tarWithFile("complete.json", { schema: "ultrafuzz.run.v1" }), "Invalid v0.2 run record"],
  ["is a symbolic link", tarOf(tarEntry({ path: "complete.json", type: "SymbolicLink", linkpath: "/etc/hostname" })), "Invalid stored run record"],
  ["is a hard link", tarOf(tarEntry({ path: "complete.json", type: "Link", linkpath: "complete.json" })), "Invalid stored run record"],
  [
    "is a directory",
    tarOf(
      tarEntry({ path: "complete.json/", type: "Directory" }),
      tarEntry({ path: "complete.json/a" }, JSON.stringify(finished)),
      tarEntry({ path: "complete.json/b", type: "Link", linkpath: "complete.json/a" })
    ),
    "Invalid stored run record"
  ],
  ["is over 16 MiB", tarOf(tarEntry({ path: "complete.json" }, " ".repeat(16 * MEBIBYTE + 1))), "Invalid stored run record"]
]

for (const [name, archive, reason] of unusableCompletionRecords) {
  live(`a completion record that ${name} ends the run as a run without one, with one line on stderr unless the run has ended, also through a reader container`, () =>
    Effect.gen(function*() {
      const { docker, executor } = yield* dockerHost()
      const run = dockerRun()
      docker.ended(run, { exit: 1 })
      docker.store.set(COMPLETION_RECORD, archive)
      const first = yield* errorLinesOf(executor.observe(run))
      expect(first.result).toEqual({ _tag: "Exited", code: 1, runtimeId: CONTAINER_ID })
      expect(first.lines).toHaveLength(1)
      expect(first.lines[0]).toStartWith(`The completion record of run ${RUN} cannot be used (${reason}`)
      expect(first.lines[0]).toEndWith("). The run is handled as a run without one.")
      expect(yield* errorLinesOf(executor.observe({ ...run, state: "finished" }))).toEqual({ result: { _tag: "Exited", code: 1, runtimeId: CONTAINER_ID }, lines: [] })
      docker.containers.clear()
      const throughReader = yield* errorLinesOf(executor.observe(run))
      expect(throughReader.result).toEqual({ _tag: "Unknown" })
      expect(throughReader.lines.join("\n")).toContain("cannot be used")
      expect(docker.containers.size).toBe(0)
      expect(docker.find("cp").every((copy) => copy.stdout?._tag === "BoundedFile" && copy.stdout.maxBytes === 17 * MEBIBYTE)).toBe(true)
    }))
}

live("a copy of the completion record that reaches the limit of the copy ends the run as a run without one", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run)
    docker.scripts.set("cp", () => Effect.succeed({ _tag: "OutputLimitReached", stderr: "" }))
    const seen = yield* errorLinesOf(executor.observe(run))
    expect(seen.result).toEqual({ _tag: "Exited", code: 0, runtimeId: CONTAINER_ID })
    expect(seen.lines.join("\n")).toContain("cannot be used (Invalid stored run record)")
  }))

live("a copy of a record that this machine could not write is an error of the status check and of recover for that run, not a damaged record", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run, { complete: finished })
    docker.scripts.set("cp", (command) =>
      Effect.fail(
        new DockerCliFailure({ message: `Could not write the output of the command to ${fileOfStdout(command)}: ENOSPC: no space left on device, write` })
      ))
    for (const failure of [yield* Effect.flip(executor.observe(run)), yield* Effect.flip(executor.recoverRecords({ config, id: RUN }))]) {
      expect(failure.message).toContain("ENOSPC: no space left on device")
    }
    expect(yield* TestConsole.errorLines).toEqual([])
  }))

live("an archive of a completion record that the tar library refuses fails the status check at each read", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run)
    docker.store.set(COMPLETION_RECORD, Buffer.from("this is not a tar archive".repeat(100)))
    for (const _ of [1, 2]) expect(yield* Effect.flip(executor.observe(run))).toBeInstanceOf(ExecutorFailure)
    expect(yield* TestConsole.errorLines).toEqual([])
  }))

live("a failure of the copy of the completion record fails the status check with what docker said", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    docker.ended(run, { exit: 137 })
    docker.scripts.set("cp", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    expect((yield* Effect.flip(executor.observe(run))).message).toBe("docker cp failed (exit 1): Error response from daemon: driver failed")
  }))

live("the read of a record never makes a copy for a link entry", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    const outside = yield* temporaryDirectory
    docker.ended(run, { exit: 1 })
    docker.store.set(
      COMPLETION_RECORD,
      tarOf(
        tarEntry({ path: "complete.json/", type: "Directory" }),
        tarEntry({ path: "complete.json/a" }, "x".repeat(4096)),
        tarEntry({ path: "complete.json/empty" }),
        tarEntry({ path: "complete.json/window/b", type: "Link", linkpath: "complete.json/a" }),
        tarEntry({ path: "complete.json/window/c", type: "Link", linkpath: "complete.json/empty" })
      )
    )
    const plantsALinkToTheOutside = Effect.fn("plantsALinkToTheOutside")(function*(command: DockerCommand) {
      const files = join(dirname(fileOfStdout(command)), "files/complete.json")
      yield* fs.makeDirectory(files, { recursive: true })
      yield* fs.symlink(outside, join(files, "window"))
    }, Effect.orDie)
    docker.scripts.set("cp", (command, usual) => Effect.tap(usual, () => plantsALinkToTheOutside(command)))
    const seen = yield* errorLinesOf(executor.observe(run))
    expect(seen.result).toEqual({ _tag: "Exited", code: 1, runtimeId: CONTAINER_ID })
    expect(seen.lines.join("\n")).toContain("cannot be used (Invalid stored run record)")
    expect(yield* fs.readDirectory(outside)).toEqual([])
  }))

const withoutContainer = Effect.map(dockerHost(), (host) => {
  host.docker.volumes.set(NAME, RUN)
  return host
})

live("the reader container is removed after a read that failed, and a removal that fails does not replace the result", () =>
  Effect.gen(function*() {
    const failing = yield* withoutContainer
    failing.docker.scripts.set("cp", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    failing.docker.scripts.set("rm", () => Effect.fail(new DockerCliFailure({ message: "the client broke" })))
    const failure = yield* Effect.flip(failing.executor.observe(dockerRun()))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(failure.message).toBe("docker cp failed (exit 1): Error response from daemon: driver failed")
    expect(failing.docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    const absent = yield* withoutContainer
    absent.docker.scripts.set("cp", exits({ code: 1, stderr: "lstat /var/lib/docker/volumes/x/_data/complete.json: no such file or directory" }))
    absent.docker.scripts.set("rm", exits({ code: 1, stderr: "removal refused" }))
    expect(yield* absent.executor.observe(dockerRun())).toEqual({ _tag: "Unknown" })
  }))

live("a removal of the reader container that never ends is given up after the time limit of a cleanup", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* withoutContainer
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", finished))
    docker.scripts.set("rm", () => Effect.never)
    const started = performance.now()
    const seen = yield* executor.observe(dockerRun()).pipe(Effect.provideService(CleanupTimeLimit, "100 millis"))
    expect(seen).toEqual({ _tag: "Completed", record: finished, runtimeId: undefined })
    expect(performance.now() - started).toBeGreaterThanOrEqual(95)
    expect(performance.now() - started).toBeLessThan(3000)
  }))

live("an interruption of a read removes the reader container and the private directory of the read", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* withoutContainer
    const read = yield* latch
    docker.scripts.set("cp", read.holds)
    const fiber = yield* Effect.forkChild(executor.observe(dockerRun()))
    const scratch = dirname(fileOfStdout(yield* read.reached))
    expect([scratch.includes("ultrafuzz-record-"), yield* fs.exists(scratch)]).toEqual([true, true])
    yield* Fiber.interrupt(fiber)
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    expect(docker.calls.at(-1)?.args.slice(0, 2)).toEqual(["rm", "--force"])
    expect(yield* fs.exists(scratch)).toBe(false)
  }))

live("an interruption while the reader container is created ends the read at once and removes a reader that the daemon may have", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* withoutContainer
    const creation = yield* latch
    docker.scripts.set("create", creation.holds)
    const fiber = yield* Effect.forkChild(executor.observe(dockerRun()))
    const reader = (yield* creation.reached).args[2]
    const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    expect(Exit.hasInterrupts(exit)).toBe(true)
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create", "rm"])
    expect(docker.calls.at(-1)?.args).toEqual(["rm", "--force", String(reader)])
  }))

live("a reader container that docker did not create is not removed", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* withoutContainer
    docker.scripts.set("create", exits({ code: 125, stderr: "Error response from daemon: no such image" }))
    const failure = yield* Effect.flip(executor.observe(dockerRun()))
    expect(failure.message).toBe("docker create failed (exit 125): Error response from daemon: no such image")
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create"])
  }))

live("a failed command, pull or build names the exit code of its client in its sentence, and none has the property code that callers read for a system code", () =>
  Effect.gen(function*() {
    const refused = (code: number) => exits({ code, stderr: "Error response from daemon: refused" })
    const info = yield* dockerHost()
    info.docker.scripts.set("info", refused(125))
    const pull = yield* dockerHost()
    pull.docker.images.clear()
    pull.docker.scripts.set("pull", refused(7))
    const build = yield* dockerHost()
    build.docker.scripts.set("build", refused(9))
    const failures = [
      yield* Effect.flip(info.executor.prepare(dockerRun())),
      yield* Effect.flip(pull.executor.prepare(dockerRun())),
      yield* Effect.flip(build.executor.prepare(withoutImage()))
    ]
    for (const failure of failures) expect(failure.cause).not.toHaveProperty("code")
    expect(failures.map((failure) => failure.message)).toEqual([
      "docker info failed (exit 125): Error response from daemon: refused",
      "docker pull example/worker:1 failed (exit 7). Check image under [docker] in ultrafuzz.toml. The output of docker is above.",
      "docker build failed (exit 9). The output of docker is above."
    ])
  }))

const outputsOfAWorker = (): Buffer =>
  tarOf(
    tarEntry({ path: "outputs/", type: "Directory", mode: 0o700 }),
    tarEntry({ path: "outputs/run.yml", mode: 0o600 }, "id: run\n"),
    tarEntry({ path: "outputs/raw/", type: "Directory", mode: 0o500 }),
    tarEntry({ path: "outputs/raw/report.md", mode: 0o4000 }, "# Report\n"),
    tarEntry({ path: "outputs/raw/outside-link", type: "SymbolicLink", linkpath: "/etc/hostname" }),
    tarEntry({ path: "outputs/raw/sessions", type: "SymbolicLink", linkpath: "../../../.." }),
    tarEntry({ path: "outputs/raw/sessions/planted.json" }, "{}"),
    tarEntry({ path: "outputs/raw/pipe", type: "FIFO" }),
    tarEntry({ path: "outputs/raw/device", type: "CharacterDevice" }),
    tarEntry({ path: "outputs/raw/again.md", type: "Link", linkpath: "outputs/raw/report.md" })
  )

live("a download copies the regular files and the directories of the outputs, with modes 644 and 755, and records links and special files as omitted", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "finished" })
    const home = yield* temporaryDirectory
    const destination = join(home, "collected")
    docker.ended(run, { outputs: outputsOfAWorker() })
    const omitted = yield* executor.downloadOutputs({ record: run, destination })
    expect(docker.calls).toEqual([
      { args: ["container", "inspect", "--format", expect.any(String), NAME] },
      { args: ["cp", `${NAME}:/run-data/outputs`, "-"], stdout: { _tag: "File", file: `${destination}.tar` } }
    ])
    expect(yield* listing(home)).toEqual([
      "collected/",
      "collected/raw/",
      "collected/raw/again.md",
      "collected/raw/report.md",
      "collected/raw/sessions/",
      "collected/raw/sessions/planted.json",
      "collected/run.yml"
    ])
    expect(yield* fs.readFileString(join(destination, "raw/report.md"))).toBe("# Report\n")
    expect(yield* fs.readFileString(join(destination, "raw/again.md"))).toBe("# Report\n")
    const secondName = yield* statOf(join(destination, "raw/again.md"))
    expect(secondName.links).toBe(1n)
    expect(secondName.inode).not.toBe((yield* statOf(join(destination, "raw/report.md"))).inode)
    expect(omitted.map((item) => item.path).sort()).toEqual(["raw/device", "raw/outside-link", "raw/pipe", "raw/sessions"])
    expect(omitted.find((item) => item.path === "raw/outside-link")?.reason).toBe("symbolic link excluded; the original stays in the Docker volume")
    expect(omitted.find((item) => item.path === "raw/pipe")?.reason).toContain("special file")
    for (const path of yield* listing(destination)) {
      expect(yield* statOf(join(destination, path))).toMatchObject(path.endsWith("/") ? { type: "Directory", mode: 0o755 } : { type: "File", mode: 0o644 })
    }
  }))

live("a download works after the container was removed, through a reader container", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "finished" })
    const destination = join(yield* temporaryDirectory, "collected")
    docker.ended(run, { outputs: outputsOfAWorker() })
    docker.containers.clear()
    expect(yield* executor.downloadOutputs({ record: run, destination })).toHaveLength(4)
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "image inspect", "create", "cp", "rm"])
    expect(yield* fs.readFileString(join(destination, "run.yml"))).toBe("id: run\n")
  }))

live("a download for a run without a container and without a volume says that the outputs cannot be collected", () =>
  Effect.gen(function*() {
    const { executor } = yield* dockerHost()
    const failure = yield* Effect.flip(executor.downloadOutputs({ record: dockerRun(), destination: join(yield* temporaryDirectory, "collected") }))
    expect(failure.message).toBe(`Docker volume ${NAME} was not found. The outputs of run ${RUN} cannot be collected.`)
  }))

live("a report that is the second name of a hard-linked file is collected as a file of its own; a link without a regular file of this archive is omitted", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "finished" })
    const home = yield* temporaryDirectory
    const destination = join(home, "collected")
    const reason = "hard link excluded; the original stays in the Docker volume"
    docker.ended(run, {
      outputs: tarOf(
        tarEntry({ path: "outputs/", type: "Directory" }),
        tarEntry({ path: "outputs/raw/", type: "Directory" }),
        tarEntry({ path: "outputs/raw/report-draft.md", mode: 0o4755 }, "# Report\n"),
        tarEntry({ path: "outputs/raw/report.md", type: "Link", linkpath: "outputs/raw/report-draft.md" }),
        tarEntry({ path: "outputs/raw/deep/a/copy.md", type: "Link", linkpath: "outputs/raw/report-draft.md" }),
        tarEntry({ path: "outputs/raw/absent.md", type: "Link", linkpath: "outputs/raw/no-such-file.md" }),
        tarEntry({ path: "outputs/raw/host.md", type: "Link", linkpath: "/etc/hostname" }),
        tarEntry({ path: "outputs/raw/above.md", type: "Link", linkpath: "outputs/../../etc/hostname" }),
        tarEntry({ path: "outputs/raw/other.md", type: "Link", linkpath: "elsewhere/report.md" }),
        tarEntry({ path: "outputs/raw/pointer", type: "SymbolicLink", linkpath: "/etc/hostname" }),
        tarEntry({ path: "outputs/raw/through.md", type: "Link", linkpath: "outputs/raw/pointer" }),
        tarEntry({ path: "outputs/raw/folder.md", type: "Link", linkpath: "outputs/raw" }),
        tarEntry({ path: "outputs/raw/report-draft.md", type: "Link", linkpath: "outputs/raw/report-draft.md" }),
        tarEntry({ path: "outputs/raw/from-earlier.md", type: "Link", linkpath: "outputs/raw/earlier.md" })
      )
    })
    yield* fs.makeDirectory(join(destination, "raw"), { recursive: true })
    yield* fs.writeFileString(join(destination, "raw/earlier.md"), "from an earlier download\n")
    const omitted = yield* executor.downloadOutputs({ record: run, destination })
    expect(yield* listing(destination)).toEqual(["raw/", "raw/deep/", "raw/deep/a/", "raw/deep/a/copy.md", "raw/earlier.md", "raw/report-draft.md", "raw/report.md"])
    for (const path of ["raw/report.md", "raw/deep/a/copy.md"]) {
      expect(yield* fs.readFileString(join(destination, path))).toBe("# Report\n")
      expect(yield* statOf(join(destination, path))).toMatchObject({ mode: 0o644, links: 1n })
    }
    expect(omitted).toEqual([
      { path: "raw/pointer", reason: "symbolic link excluded; the original stays in the Docker volume" },
      ...["raw/absent.md", "raw/host.md", "raw/above.md", "raw/other.md", "raw/through.md", "raw/folder.md", "raw/report-draft.md", "raw/from-earlier.md"].map((path) => ({ path, reason }))
    ])
    for (const path of yield* listing(home)) expect((yield* statOf(join(home, path))).type).not.toBe("SymbolicLink")
  }))

live("the copies of hard-linked names get at most as many bytes as the archive has, and the names after that are omitted", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "finished" })
    const destination = join(yield* temporaryDirectory, "collected")
    const names = Array.from({ length: 40 }, (_, index) => `raw/copy-${String(index).padStart(2, "0")}.bin`)
    const outputs = tarOf(
      tarEntry({ path: "outputs/", type: "Directory" }),
      tarEntry({ path: "outputs/raw/", type: "Directory" }),
      tarEntry({ path: "outputs/raw/big.bin" }, "x".repeat(MEBIBYTE)),
      tarEntry({ path: "outputs/raw/note.md" }, "note\n"),
      ...names.map((name) => tarEntry({ path: `outputs/${name}`, type: "Link", linkpath: "outputs/raw/big.bin" })),
      tarEntry({ path: "outputs/raw/second-note.md", type: "Link", linkpath: "outputs/raw/note.md" })
    )
    docker.ended(run, { outputs })
    const omitted = yield* executor.downloadOutputs({ record: run, destination })
    const collected = yield* listing(destination)
    const files = collected.filter((path) => !path.endsWith("/"))
    expect(collected).toEqual(["raw/", "raw/big.bin", "raw/copy-00.bin", "raw/note.md", "raw/second-note.md"])
    expect(yield* fs.readFileString(join(destination, "raw/second-note.md"))).toBe("note\n")
    expect((yield* statOf(join(destination, "raw/copy-00.bin"))).size).toBe(MEBIBYTE)
    expect(omitted).toEqual(
      names.slice(1).map((path) => ({
        path,
        reason: "hard link excluded: the copies of hard-linked files reached their size limit; the original stays in the Docker volume"
      }))
    )
    const sizes = yield* Effect.forEach(files, (path) => Effect.map(statOf(join(destination, path)), (stat) => stat.size), { concurrency: 1 })
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(2 * outputs.length)
  }))

live("a store without outputs gives an empty directory", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "finished" })
    const destination = join(yield* temporaryDirectory, "collected")
    docker.ended(run)
    expect(yield* executor.downloadOutputs({ record: run, destination })).toEqual([])
    expect([yield* fs.readDirectory(destination), yield* fs.exists(`${destination}.tar`)]).toEqual([[], false])
  }))

const archivesThatLeaveTheOutputs: ReadonlyArray<readonly [name: string, archive: Buffer]> = [
  ["climbs out of the outputs", tarOf(tarEntry({ path: "outputs/", type: "Directory" }), tarEntry({ path: "outputs/../../climbed" }, "x"))],
  ["has an entry beside the outputs", tarOf(tarEntry({ path: "outputs/", type: "Directory" }), tarEntry({ path: "elsewhere/file" }, "x"))],
  ["has an absolute path", tarOf(tarEntry({ path: "/tmp/absolute" }, "x"))],
  ["starts above the outputs", tarOf(tarEntry({ path: "../climbed" }, "x"))]
]

for (const [name, outputs] of archivesThatLeaveTheOutputs) {
  live(`an archive of the outputs that ${name} is refused and writes nothing outside the destination`, () =>
    Effect.gen(function*() {
      const { docker, executor } = yield* dockerHost()
      const run = dockerRun({ state: "finished" })
      const home = yield* temporaryDirectory
      docker.ended(run, { outputs })
      expect(yield* Effect.flip(executor.downloadOutputs({ record: run, destination: join(home, "inner/collected") }))).toBeInstanceOf(ExecutorFailure)
      expect(yield* listing(home)).toEqual(["inner/", "inner/collected/"])
    }))
}

live("a directory at the place of the archive of the outputs is still there after the download", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { docker, executor } = yield* dockerHost()
    const destination = join(yield* temporaryDirectory, "collected/outputs")
    const kept = join(`${destination}.tar`, "keep.txt")
    yield* fs.makeDirectory(dirname(kept), { recursive: true })
    yield* fs.writeFileString(kept, "not ours")
    docker.ended(finished)
    docker.scripts.set("cp", exits({}))
    const failure = yield* Effect.flip(executor.downloadOutputs({ record: finished, destination }))
    expect(failure).toBeInstanceOf(ExecutorFailure)
    expect(docker.verbs()).toEqual(["container inspect", "cp"])
    expect(yield* fs.readFileString(kept)).toBe("not ours")
  }))

live("a cancel marks the store for the worker and then leaves the stop, with the grace period, to the Docker daemon", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "running" })
    docker.holds(run)
    expect(yield* executor.cancel(run)).toBe("stop-requested")
    expect(docker.calls.slice(1)).toEqual([
      { args: ["exec", NAME, "touch", "/run-data/cancelled"] },
      { args: ["stop", "-t", "300", NAME], leftRunning: true }
    ])
  }))

live("a cancel mark that cannot be written does not prevent the stop, and a cancel removes no volume", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun({ state: "running" })
    docker.holds(run)
    docker.scripts.set("exec", exits({ code: 126, stderr: "exec failed" }))
    yield* executor.cancel(run)
    expect(docker.verbs()).toEqual(["container inspect", "exec", "stop"])
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

live("a cancel asks Docker for nothing more when the container is gone, ended or never started, and says when Docker has no container", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const run = dockerRun()
    expect(yield* executor.cancel(run)).toBe("runtime-unknown")
    for (const status of ["exited", "dead", "created"]) {
      docker.holds(run, { status })
      expect(yield* executor.cancel(run)).toBe("stop-requested")
    }
    expect(docker.verbs().every((verb) => verb === "container inspect")).toBe(true)
  }))

const STORE_FORMAT = '{{.Name}} {{.CreatedAt}} {{index .Labels "ultrafuzz.run"}} {{index .Labels "ultrafuzz.schema"}}'
const STORE: StoreIdentity = { kind: "docker-volume", name: NAME, id: `${NAME}@${VOLUME_CREATED_AT}`, createdAt: VOLUME_CREATED_AT }
const CONTAINER: RunResource = { kind: "docker-container", name: NAME, id: CONTAINER_ID }
const VOLUME: RunResource = { kind: "docker-volume", name: NAME, id: STORE.id }
const READERS_HINT = `Remove reader containers of the run: docker ps -aq --filter label=ultrafuzz.reader=${RUN}`
const NOT_OF_THE_RUN = `Docker volume ${NAME} does not carry the label of run ${RUN}. It is left alone.`

const recorded = withResources({ runtime_id: CONTAINER_ID })

const hostWithEndedRun = Effect.map(dockerHost(), (host) => {
  host.docker.ended(recorded)
  return host
})

live("the look at the store of a run asks docker once, for the name, the creation time and both labels of the volume, and a run without a volume has no store", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    expect(yield* executor.inspectStore(recorded)).toEqual(Option.some(STORE))
    expect(docker.calls).toEqual([{ args: ["volume", "inspect", "--format", STORE_FORMAT, NAME] }])
    docker.volumeFacts.set(NAME, { createdAt: "" })
    expect(yield* executor.inspectStore(recorded)).toEqual(Option.some({ kind: "docker-volume", name: NAME, id: `${NAME}@`, createdAt: null }))
    docker.volumes.clear()
    expect(yield* executor.inspectStore(recorded)).toEqual(Option.none())
    expect(docker.verbs()).toEqual(["volume inspect", "volume inspect", "volume inspect"])
  }))

live("the removal of a store asks for the container, removes it by its full ID without force, looks at the volume again and removes it by name: four docker commands, in this order", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    const removed = yield* executor.removeStore({ record: recorded, expected: STORE })
    expect(argsOf(docker.calls)).toEqual([
      ["container", "inspect", "--format", '{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "ultrafuzz.run"}}', NAME],
      ["rm", CONTAINER_ID],
      ["volume", "inspect", "--format", STORE_FORMAT, NAME],
      ["volume", "rm", NAME]
    ])
    expect(removed).toEqual([{ ...CONTAINER, outcome: "deleted" }, { ...VOLUME, outcome: "deleted" }])
    expect(docker.containers.size + docker.volumes.size).toBe(0)
    expect([...docker.images]).toEqual(["example/worker:1"])
  }))

live("a volume that docker refuses to remove, as one that a reader container still uses, is retained with the words of docker and the command that lists the readers", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    const inUse = `Error response from daemon: remove ${NAME}: volume is in use - [${"ab".repeat(32)}]`
    docker.scripts.set("volume rm", exits({ code: 1, stderr: `${inUse}\n` }))
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, outcome: "deleted" },
      { ...VOLUME, outcome: "retained", error: `docker volume rm failed (exit 1): ${inUse} ${READERS_HINT}` }
    ])
    expect(docker.verbs()).toEqual(["container inspect", "rm", "volume inspect", "volume rm"])
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

type FakeDocker = Effect.Success<ReturnType<typeof dockerHost>>["docker"]

const volumesOfSomeoneElse: ReadonlyArray<readonly [name: string, change: (docker: FakeDocker) => void, reason: string]> = [
  ["lost the label of the run", (docker) => docker.volumes.set(NAME, ""), NOT_OF_THE_RUN],
  ["carries the label of another run", (docker) => docker.volumes.set(NAME, OTHER_RUN), NOT_OF_THE_RUN],
  [
    "carries another schema label",
    (docker) => docker.volumeFacts.set(NAME, { schema: "ultrafuzz.run.v3" }),
    `Docker volume ${NAME} does not carry the label ultrafuzz.schema=ultrafuzz.run.v2. It is left alone.`
  ],
  [
    "has another creation time",
    (docker) => docker.volumeFacts.set(NAME, { createdAt: "2026-12-01T08:00:00Z" }),
    `Docker volume ${NAME} has the identity ${NAME}@2026-12-01T08:00:00Z, not ${STORE.id}. It is left alone.`
  ],
  [
    "carries a run label that holds the run ID, a space and the schema, and no schema label",
    (docker) => {
      docker.volumes.set(NAME, `${RUN} ultrafuzz.run.v2`)
      docker.volumeFacts.set(NAME, { schema: "" })
    },
    `docker volume inspect returned an unexpected answer for ${NAME}.`
  ]
]

for (const [name, change, reason] of volumesOfSomeoneElse) {
  live(`a volume that ${name} at the second look is left alone with the reason, and docker is not asked to remove it`, () =>
    Effect.gen(function*() {
      const { docker, executor } = yield* hostWithEndedRun
      const expected = Option.getOrThrow(yield* executor.inspectStore(recorded))
      change(docker)
      const removed = yield* executor.removeStore({ record: recorded, expected })
      expect(removed).toEqual([{ ...CONTAINER, outcome: "deleted" }, { ...VOLUME, outcome: "retained", error: reason }])
      expect(docker.verbs()).toEqual(["volume inspect", "container inspect", "rm", "volume inspect"])
      expect(docker.volumes.has(NAME)).toBe(true)
    }))
}

live("a container with the label of another run stops the removal: docker is asked for nothing more, and the container and the volume are retained with that reason", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    docker.holds(recorded, { status: "exited", run: OTHER_RUN })
    const error = `Docker container ${NAME} does not carry the label of run ${RUN}. It is left alone.`
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, outcome: "retained", error },
      { ...VOLUME, outcome: "retained", error }
    ])
    expect(docker.verbs()).toEqual(["container inspect"])
    expect([docker.containers.has(NAME), docker.volumes.has(NAME)]).toEqual([true, true])
  }))

live("a container that still runs, pauses or restarts stops the removal with the words that it still runs, and it is not stopped", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    for (const status of ["running", "paused", "restarting"]) {
      docker.holds(recorded, { status })
      expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
        { ...CONTAINER, outcome: "retained", error: "the container still runs", runtime: "alive" },
        { ...VOLUME, outcome: "retained", error: "the container still runs" }
      ])
    }
    expect(docker.verbs()).toEqual(["container inspect", "container inspect", "container inspect"])
    expect([docker.containers.has(NAME), docker.volumes.has(NAME)]).toEqual([true, true])
  }))

live("a container with another ID than the full ID in the record stops the removal, and a container that never started is removed as one that ended", () =>
  Effect.gen(function*() {
    const other = yield* hostWithEndedRun
    const otherId = "f".repeat(64)
    other.docker.holds(recorded, { status: "exited", id: otherId })
    const error = `Docker container ${NAME} has ID ${otherId}, not ${CONTAINER_ID}. It is left alone.`
    expect(yield* other.executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, id: otherId, outcome: "retained", error },
      { ...VOLUME, outcome: "retained", error }
    ])
    expect(other.docker.verbs()).toEqual(["container inspect"])
    const unstarted = yield* hostWithEndedRun
    unstarted.docker.holds(recorded, { status: "created" })
    const byName = withResources({ runtime_id: NAME })
    expect((yield* unstarted.executor.removeStore({ record: byName, expected: STORE })).map((resource) => resource.outcome)).toEqual(["deleted", "deleted"])
    expect(argsOf(unstarted.docker.find("rm"))).toEqual([["rm", CONTAINER_ID]])
  }))

live("a run without a container has its volume removed, and a container or a volume that docker no longer has is absent, also when it goes between the look and the removal", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    docker.containers.clear()
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([{ ...CONTAINER, outcome: "absent" }, { ...VOLUME, outcome: "deleted" }])
    expect(docker.verbs()).toEqual(["container inspect", "volume inspect", "volume rm"])
    expect(yield* executor.removeStore({ record: withResources({}), expected: STORE })).toEqual([{ ...CONTAINER, id: null, outcome: "absent" }, { ...VOLUME, outcome: "absent" }])
    expect(docker.verbs().slice(3)).toEqual(["container inspect", "volume inspect"])
    const racing = yield* hostWithEndedRun
    racing.docker.scripts.set("rm", exits({ code: 1, stderr: `Error response from daemon: No such container: ${CONTAINER_ID}` }))
    racing.docker.scripts.set("volume rm", exits({ code: 1, stderr: `Error response from daemon: get ${NAME}: no such volume` }))
    expect(yield* racing.executor.removeStore({ record: recorded, expected: STORE })).toEqual([{ ...CONTAINER, outcome: "absent" }, { ...VOLUME, outcome: "absent" }])
  }))

live("a container that docker refuses to remove is retained with the words of docker, and its volume is not looked at", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    docker.scripts.set("rm", exits({ code: 1, stderr: "Error response from daemon: removal of the container is already in progress" }))
    const error = "docker rm failed (exit 1): Error response from daemon: removal of the container is already in progress"
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, outcome: "retained", error },
      { ...VOLUME, outcome: "retained", error }
    ])
    expect(docker.verbs()).toEqual(["container inspect", "rm"])
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

live("a docker that cannot be asked for the container or for the volume fails the look and the removal, and a volume that cannot be looked at after its container went is retained with the words of docker", () =>
  Effect.gen(function*() {
    const absent = yield* executorOver(withoutDockerCommand, yield* packageRoot())
    for (const failure of [yield* Effect.flip(absent.inspectStore(recorded)), yield* Effect.flip(absent.removeStore({ record: recorded, expected: STORE }))]) {
      expect(failure).toBeInstanceOf(ExecutorFailure)
      expect(failure.message).toBe(NO_DOCKER_COMMAND)
    }
    const { docker, executor } = yield* hostWithEndedRun
    docker.scripts.set("volume inspect", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    expect((yield* Effect.flip(executor.inspectStore(recorded))).message).toBe("docker volume inspect failed (exit 1): Error response from daemon: driver failed")
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, outcome: "deleted" },
      { ...VOLUME, outcome: "retained", error: "docker volume inspect failed (exit 1): Error response from daemon: driver failed" }
    ])
    docker.scripts.set("container inspect", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    expect((yield* Effect.flip(executor.removeStore({ record: recorded, expected: STORE }))).message).toBe("docker container inspect failed (exit 1): Error response from daemon: driver failed")
    expect(docker.verbs()).not.toContain("volume rm")
    const ofModal = dockerRun({ executor: { name: "modal", app: "a", cpu: 1, memory_mib: 1, timeout_seconds: 1, volume_name: RUN, runtime_id: null } })
    expect((yield* Effect.flip(executor.inspectStore(ofModal))).message).toBe(`Run ${RUN} belongs to the modal executor, not Docker.`)
  }))

live("an answer about a volume that does not start with the name of the volume and hold four fields fails the look, and at the removal the volume is retained", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* hostWithEndedRun
    const unexpected = `docker volume inspect returned an unexpected answer for ${NAME}.`
    for (const stdout of ["", "\n", `other ${STORE.createdAt} ${RUN} ultrafuzz.run.v2\n`, `${NAME} ${STORE.createdAt} ${RUN}\n`]) {
      docker.scripts.set("volume inspect", exits({ stdout }))
      const failure = yield* Effect.flip(executor.inspectStore(recorded))
      expect(failure).toBeInstanceOf(ExecutorFailure)
      expect(failure.message).toBe(unexpected)
    }
    expect(yield* executor.removeStore({ record: recorded, expected: STORE })).toEqual([
      { ...CONTAINER, outcome: "deleted" },
      { ...VOLUME, outcome: "retained", error: unexpected }
    ])
    expect(docker.verbs()).not.toContain("volume rm")
    expect(docker.volumes.has(NAME)).toBe(true)
  }))

const twoStores = Effect.map(dockerHost(), (host) => {
  const done = dockerRun({ state: "finished", status: "succeeded", end: "completed" })
  const active = dockerRun({ id: OTHER_RUN, state: "running" })
  host.docker.volumes.set(NAME, RUN).set(OTHER_NAME, OTHER_RUN).set("unrelated", "")
  host.docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", done))
  host.docker.store.set(`${OTHER_NAME}:/run-data/run.json`, tarWithFile("run.json", active))
  return { ...host, done, active }
})

live("recover lists the labelled volumes and reads the completion record of each, or else its run record, through readers that it removes", () =>
  Effect.gen(function*() {
    const { docker, executor, done, active } = yield* twoStores
    expect(yield* executor.recoverRecords({ config })).toEqual({ records: [done, active], failures: [] })
    expect(argsOf(docker.find("volume ls"))).toEqual([["volume", "ls", "--filter", "label=ultrafuzz.run", "--format", '{{.Name}} {{.Label "ultrafuzz.run"}}']])
    expect(docker.find("create").map((call) => call.args[call.args.indexOf("--mount") + 1])).toEqual([
      `type=volume,source=${NAME},target=/run-data,readonly`,
      `type=volume,source=${OTHER_NAME},target=/run-data,readonly`
    ])
    expect(docker.find("cp").map((call) => call.args[1]?.split(":")[1])).toEqual(["/run-data/complete.json", "/run-data/complete.json", "/run-data/run.json"])
    expect(docker.find("rm")).toHaveLength(2)
    expect(docker.containers.size).toBe(0)
    for (const verb of ["start", "volume create", "volume rm", "exec", "stop"]) expect(docker.verbs()).not.toContain(verb)
  }))

live("recover for one run asks for the volumes with the label of that run, and a run without a volume gives nothing", () =>
  Effect.gen(function*() {
    const { docker, executor, active } = yield* twoStores
    expect(yield* executor.recoverRecords({ config, id: OTHER_RUN })).toEqual({ records: [active], failures: [] })
    expect(docker.find("volume ls")[0]?.args[3]).toBe(`label=ultrafuzz.run=${OTHER_RUN}`)
    expect(yield* executor.recoverRecords({ config, id: "20200101-000000-00000000" })).toEqual({ records: [], failures: [] })
  }))

live("recover refuses an ID that is not a run ID, and a configuration without a docker table", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    expect((yield* Effect.flip(executor.recoverRecords({ config, id: "../escape" }))).message).toBe("Invalid run id")
    expect((yield* Effect.flip(executor.recoverRecords({ config: { ...config, docker: undefined } }))).message).toBe(
      "Executor docker is not configured. Add a [docker] table to ultrafuzz.toml."
    )
    expect(docker.calls).toEqual([])
  }))

live("recover reads the stores in the order of the listing, skips lines that are not a volume and a run, and uses the image of the configuration", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.scripts.set("volume ls", exits({ stdout: `${OTHER_NAME} ${OTHER_RUN}\n\n--rm ${RUN}\nunlabelled\n${NAME} ${RUN}\n${NAME} not-a-run\n` }))
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", finished))
    docker.images.add("configured/image:2")
    expect(yield* executor.recoverRecords({ config: { ...config, docker: { cpu: 2, memory_mib: 4096, timeout_seconds: 3600, image: "configured/image:2" } } })).toEqual({
      records: [finished],
      failures: [{ store: OTHER_NAME, reason: "The store has no run record" }]
    })
    const readers = docker.find("create")
    expect(readers.map((command) => command.args.at(-1))).toEqual(["configured/image:2", "configured/image:2"])
    expect(readers.map((command) => command.args[command.args.indexOf("--mount") + 1])).toEqual([
      `type=volume,source=${OTHER_NAME},target=/run-data,readonly`,
      `type=volume,source=${NAME},target=/run-data,readonly`
    ])
  }))

live("a full recover skips a store whose record cannot be used, with a line on stderr, and a store with the record of another run; recover for that run fails", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.volumes.set(NAME, RUN)
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", "{not json"))
    const scan = yield* errorLinesOf(executor.recoverRecords({ config }))
    expect(scan.result).toEqual({ records: [], failures: [{ store: NAME, reason: "JSON Parse error: Expected '}'" }] })
    expect(scan.lines.join("\n")).toContain(`Skipped Docker volume ${NAME}`)
    expect(yield* Effect.flip(executor.recoverRecords({ config, id: RUN }))).toBeInstanceOf(ExecutorFailure)
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", dockerRun({ id: OTHER_RUN })))
    expect(yield* executor.recoverRecords({ config })).toEqual({
      records: [],
      failures: [{ store: NAME, reason: "The stored run record does not match its store (id, executor.volume_name)" }]
    })
    expect(docker.containers.size).toBe(0)
  }))

live("a failure of Docker at the read of a store fails recover for that run with no line, the reader is removed, and a failed listing fails the full recover", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.volumes.set(NAME, RUN)
    docker.scripts.set("cp", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    const failure = yield* Effect.flip(executor.recoverRecords({ config, id: RUN }))
    expect(failure.message).toBe("docker cp failed (exit 1): Error response from daemon: driver failed")
    expect(yield* TestConsole.errorLines).toEqual([])
    expect(docker.containers.size).toBe(0)
    docker.scripts.set("volume ls", exits({ code: 1, stderr: "Error response from daemon: listing failed" }))
    expect((yield* Effect.flip(executor.recoverRecords({ config }))).message).toBe("docker volume ls failed (exit 1): Error response from daemon: listing failed")
    expect(yield* TestConsole.errorLines).toEqual([])
  }))

const STORES = {
  old: "20261104-000001-aaaaaaaa",
  empty: "20261104-000002-bbbbbbbb",
  foreign: "20261104-000003-cccccccc",
  unread: "20261104-000004-dddddddd",
  good: "20261104-000005-eeeeeeee"
}

const DRIVER_FAILED = "docker cp failed (exit 1): Error response from daemon: driver failed"

live("a full recover reports a record that cannot be used, a store without a record, a record of another store and a store that Docker could not read, each once, and still reads the other stores", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    const good = dockerRun({ id: STORES.good, state: "running" })
    for (const run of Object.values(STORES)) docker.volumes.set(`ultrafuzz-${run}`, run)
    docker.store.set(`ultrafuzz-${STORES.old}:/run-data/run.json`, tarWithFile("run.json", { ...dockerRun({ id: STORES.old }), schema: "ultrafuzz.run.v1" }))
    docker.store.set(`ultrafuzz-${STORES.foreign}:/run-data/complete.json`, tarWithFile("complete.json", dockerRun({ id: OTHER_RUN })))
    docker.store.set(`ultrafuzz-${STORES.good}:/run-data/run.json`, tarWithFile("run.json", good))
    docker.scripts.set("cp", (command, usual) =>
      command.args[1]?.startsWith(`ultrafuzz-reader-${STORES.unread}-`) ? Effect.succeed(exited({ code: 1, stderr: "Error response from daemon: driver failed" })) : usual)
    const scan = yield* errorLinesOf(executor.recoverRecords({ config }))
    const failures = [
      { store: `ultrafuzz-${STORES.old}`, reason: "Invalid v0.2 run record" },
      { store: `ultrafuzz-${STORES.empty}`, reason: "The store has no run record" },
      { store: `ultrafuzz-${STORES.foreign}`, reason: "The stored run record does not match its store (id, executor.volume_name)" },
      { store: `ultrafuzz-${STORES.unread}`, reason: DRIVER_FAILED }
    ]
    expect(scan.result).toEqual({ records: [good], failures })
    expect(scan.lines).toEqual(failures.map(({ store, reason }) => `Skipped Docker volume ${store}: ${reason}`))
    expect(docker.containers.size).toBe(0)
  }))

const NAME_OF_A_HOST_CREDENTIAL = "ULTRAFUZZ_DOCKER_TEST_HOST_TOKEN"

const HOST_SECRET = "host-secret-of-the-recover-test"

live("a full recover replaces a secret of the host in the reason of a store that Docker could not read, in the line on stderr and in the failure that it returns", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ [NAME_OF_A_HOST_CREDENTIAL]: HOST_SECRET })
    const { docker, executor } = yield* dockerHost()
    docker.volumes.set(NAME, RUN)
    docker.scripts.set("cp", exits({ code: 1, stderr: `Error response from daemon: access denied for ${HOST_SECRET}` }))
    const scan = yield* errorLinesOf(executor.recoverRecords({ config }))
    const reason = "docker cp failed (exit 1): Error response from daemon: access denied for [REDACTED]"
    expect(scan.result).toEqual({ records: [], failures: [{ store: NAME, reason }] })
    expect(scan.lines).toEqual([`Skipped Docker volume ${NAME}: ${reason}`])
  }))

live("recover for one run reports a store without a record and a record of another store, and fails for a record that cannot be used and for a store that Docker could not read", () =>
  Effect.gen(function*() {
    const { docker, executor } = yield* dockerHost()
    docker.volumes.set(NAME, RUN)
    expect(yield* executor.recoverRecords({ config, id: RUN })).toEqual({ records: [], failures: [{ store: NAME, reason: "The store has no run record" }] })
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", { ...finished, executor: { ...finished.executor, name: "modal" } }))
    expect((yield* executor.recoverRecords({ config, id: RUN })).failures).toEqual([{ store: NAME, reason: "The stored run record does not match its store (executor.name)" }])
    docker.store.set(COMPLETION_RECORD, tarWithFile("complete.json", { ...finished, schema: "ultrafuzz.run.v1" }))
    expect((yield* Effect.flip(executor.recoverRecords({ config, id: RUN }))).message).toBe("Invalid v0.2 run record")
    docker.scripts.set("cp", exits({ code: 1, stderr: "Error response from daemon: driver failed" }))
    expect((yield* Effect.flip(executor.recoverRecords({ config, id: RUN }))).message).toBe(DRIVER_FAILED)
  }))

live("the executor that the application loads for docker runs the docker command of this host", () =>
  Effect.gen(function*() {
    yield* withEnvironment({ PATH: yield* temporaryDirectory })
    const observed = ExecutorRegistry.use((registry) => Effect.flatMap(registry.get("docker"), (executor) => Effect.flip(executor.observe(dockerRun()))))
    expect((yield* Effect.provide(observed, applicationLayer)).message).toBe(NO_DOCKER_COMMAND)
  }))

const ENVIRONMENT = { ULTRAFUZZ_DOCKER_UNIT_KEY: KEY }

const engineOnDocker = Effect.fn("engineOnDocker")(function*(resources: string) {
  const { home } = yield* workspaceWithSource({
    tables: `[docker]\n${resources}\ntimeout_seconds=3600\nimage="example/worker:1"\n`,
    results: "none",
    keyVariable: "ULTRAFUZZ_DOCKER_UNIT_KEY"
  })
  const { docker, executor } = yield* dockerHost()
  const executors = Layer.succeed(ExecutorRegistry, ExecutorRegistry.of({ get: () => Effect.succeed(executor) }))
  const services = yield* Layer.build(engineWith({ home, executors }))
  return { home, docker, engine: Context.get(services, Engine), registry: Context.get(services, RunRegistry) }
})

const failedLaunch = Effect.fn("failedLaunch")(function*(engine: Engine["Service"], label: string) {
  const failure = yield* Effect.flip(engine.launch({ repository: "example", label }))
  return { message: failure.message, id: /Run (\S+):/.exec(failure.message)?.[1] ?? "" }
}, Effect.provideService(HostEnvironment, ENVIRONMENT))

live("through the engine, a host that is too small fails the launch as a settled run with nothing created, and later commands ask Docker for nothing", () =>
  Effect.gen(function*() {
    const { docker, engine, registry } = yield* engineOnDocker("cpu=64\nmemory_mib=1024")
    const failure = yield* failedLaunch(engine, "small")
    expect(failure.message).toContain("The Docker host has 8 CPUs, but the run asks for 64. Lower cpu under [docker] in ultrafuzz.toml.")
    expect(failure.message).not.toContain("reconcile")
    const run = yield* registry.read(failure.id)
    expect(run).toMatchObject({ state: "finished", status: "failed", end: "error" })
    expect(docker.verbs()).toEqual(["info"])
    for (const later of [yield* engine.status(run.id), yield* engine.collect({ id: run.id, downloadAgain: false }), yield* engine.wait(run.id)]) {
      expect(later.collection).toEqual({ state: "collected", path: null, report: null })
      expect(later.error).toContain("The Docker host has 8 CPUs")
      expect(settled(later)).toBe(true)
    }
    expect(docker.verbs()).toEqual(["info"])
  }))

live("through the engine, a container that Docker cannot start leaves a settled run at once, and a status check and a watch ask Docker for nothing", () =>
  Effect.gen(function*() {
    const { docker, engine, registry } = yield* engineOnDocker("cpu=2\nmemory_mib=2048")
    docker.scripts.set("start", NEVER_STARTS)
    const failure = yield* failedLaunch(engine, "no-start")
    expect(failure.message).toContain("docker start failed (exit 125)")
    expect(failure.message).not.toContain("reconcile")
    const run = yield* registry.read(failure.id)
    expect(run).toMatchObject({ state: "finished", status: "failed", end: "error", collection: { state: "collected", path: null, report: null } })
    expect(settled(run)).toBe(true)
    expect(docker.containers.size + docker.volumes.size).toBe(0)
    const calls = docker.calls.length
    expect(yield* engine.status(run.id)).toEqual(run)
    expect(yield* engine.watch({ selection: { _tag: "Unsettled" }, intervalMs: 60_000, once: true })).toEqual([])
    expect(docker.calls.length).toBe(calls)
  }))

live("through the engine, a cancel that reaches a Docker host without the run stops nothing and says so; the run is not ended", () =>
  Effect.gen(function*() {
    const { docker, engine, registry } = yield* engineOnDocker("cpu=2\nmemory_mib=2048")
    const run = yield* engine.launch({ repository: "example", label: "elsewhere" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    const real = { containers: new Map(docker.containers), volumes: new Map(docker.volumes) }
    docker.containers.clear()
    docker.volumes.clear()
    expect((yield* Effect.flip(engine.cancel(run.id))).message).toContain("the docker executor does not know this run, so nothing was stopped")
    expect(docker.verbs()).not.toContain("stop")
    expect(yield* registry.read(run.id)).toMatchObject({ state: "running", end: null })
    const status = yield* errorLinesOf(engine.status(run.id))
    expect(status.result).toMatchObject({ state: "running", end: null })
    expect(status.lines.join("\n")).toContain("does not know this run")
    for (const [name, container] of real.containers) docker.containers.set(name, container)
    for (const [name, owner] of real.volumes) docker.volumes.set(name, owner)
    expect(yield* engine.cancel(run.id)).toMatchObject({ state: "running", end: "cancelled" })
    expect(docker.verbs()).toContain("stop")
  }))

live("through the engine, launch, status, collection and recover use docker commands only and remove nothing but reader containers", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { home, docker, engine } = yield* engineOnDocker("cpu=2\nmemory_mib=2048")
    const run = yield* engine.launch({ repository: "example", label: "local" }).pipe(Effect.provideService(HostEnvironment, ENVIRONMENT))
    const name = `ultrafuzz-${run.id}`
    expect(run).toMatchObject({ state: "running", executor: { name: "docker", runtime_id: CONTAINER_ID, container_name: name, volume_name: name } })
    expect(Object.keys(run.executor).at(-1)).toBe("runtime_id")
    expect((yield* engine.status(run.id)).state).toBe("running")

    const stored = docker.uploads.at(-1)?.run
    expect(stored?.id).toBe(run.id)
    docker.ended(run, {
      complete: { ...stored, state: "finished", status: "succeeded", end: "completed", exit_code: 0, finished_at: DateTime.formatIso(yield* DateTime.now) },
      outputs: tarOf(
        tarEntry({ path: "outputs/", type: "Directory" }),
        tarEntry({ path: "outputs/prompt.txt" }, "Audit."),
        tarEntry({ path: "outputs/raw/", type: "Directory" }),
        tarEntry({ path: "outputs/raw/report.md" }, "# Report\nNo findings.\n"),
        tarEntry({ path: "outputs/raw/transcript.jsonl" }, '{"text":"work"}\n'),
        tarEntry({ path: "outputs/raw/profile/", type: "Directory" }),
        tarEntry({ path: "outputs/raw/profile/prompt.mdx" }, "Audit."),
        tarEntry({ path: "outputs/raw/outside-link", type: "SymbolicLink", linkpath: "/etc/hostname" })
      )
    })
    const done = yield* engine.status(run.id)
    expect(done).toMatchObject({ state: "finished", status: "succeeded", end: "completed", collection: { state: "collected" }, publication: { state: "disabled" } })
    expect(yield* fs.readFileString(done.collection.report ?? "")).toContain("No findings.")
    expect(done.omitted.map((item) => item.path)).toContain("raw/outside-link")
    expect(yield* textOfRegularFiles(join(home, "runs", run.id))).not.toContain(KEY)
    expect(JSON.stringify(argsOf(docker.calls))).not.toContain(KEY)

    yield* fs.remove(join(home, "runs", run.id), { recursive: true })
    expect((yield* engine.recover()).runs.map((found) => found.id)).toEqual([run.id])
    expect((yield* engine.status(run.id)).collection.state).toBe("collected")
    expect(docker.verbs()).not.toContain("volume rm")
    expect(docker.find("rm").every((call) => call.args[2]?.startsWith(`ultrafuzz-reader-${run.id}-`))).toBe(true)
    expect([docker.volumes.has(name), docker.containers.has(name)]).toEqual([true, true])
  }))
