import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, Fiber, FileSystem, Layer, Schedule } from "effect"
import { DockerCli, DockerClientFailed, DockerCommandNotFound } from "../src/docker-cli"
import { exitCode, KillGrace, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { withEnvironment } from "./support/host-tools"

const live = it.liveLayer(Layer.mergeAll(Layer.provide(DockerCli.layer, Subprocess.layer), Subprocess.layer, BunFileSystem.layer))

const SHOWN = resolve(import.meta.dir, "fixtures/docker/shown.ts")

const valueOf = (name: string): string | undefined => process.env[name]

const searchPath = (first: string) => withEnvironment({ PATH: `${first}:${valueOf("PATH") ?? "/usr/bin:/bin"}` })

const environmentWithSearchPath = (first: string): Record<string, string | undefined> => ({ ...process.env, PATH: `${first}:${valueOf("PATH") ?? ""}` })

const directoryWithClient = Effect.fn("directoryWithClient")(function*(script: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "ultrafuzz-docker-cli-test-" }))
  yield* fs.writeFileString(join(directory, "docker"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return directory
})

const clientFirstOnPath = Effect.fn("clientFirstOnPath")(function*(script: string) {
  const directory = yield* directoryWithClient(script)
  yield* searchPath(directory)
  return directory
})

const appears = <E, R>(exists: Effect.Effect<boolean, E, R>) =>
  exists.pipe(Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("10 millis") }))

live("the program is docker on the search path of this process, and the arguments reach it without a shell", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("printf '%s|' \"$0\" \"$@\"; echo problem >&2; exit 3")
    const answer = yield* docker.run({ args: ["a b", "$HOME", "; exit 9"] })
    expect(answer).toMatchObject({ _tag: "Exited", code: 3, stderr: "problem\n" })
    expect(answer._tag === "Exited" ? answer.stdout.split("|").slice(1) : []).toEqual(["a b", "$HOME", "; exit 9", ""])
    expect(answer._tag === "Exited" ? answer.stdout.split("|")[0] : "").toEndWith("/docker")
  }))

live("the client gets the environment of this process as it is at each call, and the extra variables of the command win", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("printf '%s %s' \"$UF_DOCKER_CLI_HOST\" \"$UF_DOCKER_CLI_KEY\"")
    yield* withEnvironment({ UF_DOCKER_CLI_HOST: "first", UF_DOCKER_CLI_KEY: "of-the-process" })
    expect(yield* docker.run({ args: ["info"] })).toMatchObject({ stdout: "first of-the-process" })
    yield* withEnvironment({ UF_DOCKER_CLI_HOST: "second" })
    expect(yield* docker.run({ args: ["info"], clientEnvironment: { UF_DOCKER_CLI_KEY: "of-the-command" } })).toMatchObject({ stdout: "second of-the-command" })
    expect(valueOf("UF_DOCKER_CLI_KEY")).toBe("of-the-process")
  }))

live("stdin is a text or a file, also when stdout goes to a file, and without one the client has no stdin to wait for", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const fs = yield* FileSystem.FileSystem
    const directory = yield* clientFirstOnPath("cat")
    yield* fs.writeFileString(join(directory, "in"), "from a file")
    expect(yield* docker.run({ args: ["cp"], stdin: "from a text" })).toMatchObject({ code: 0, stdout: "from a text" })
    expect(yield* docker.run({ args: ["cp"], stdin: { file: join(directory, "in") } })).toMatchObject({ code: 0, stdout: "from a file" })
    expect(yield* docker.run({ args: ["cp"] })).toEqual({ _tag: "Exited", code: 0, stdout: "", stderr: "" })
    const answer = yield* docker.run({ args: ["cp"], stdin: { file: join(directory, "in") }, stdout: { _tag: "File", file: join(directory, "out") } })
    expect([answer, yield* fs.readFileString(join(directory, "out"))]).toEqual([{ _tag: "Exited", code: 0, stdout: "", stderr: "" }, "from a file"])
  }))

live("stdout goes to a file that only this user can read, and a file with a limit stops the client at the limit", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const fs = yield* FileSystem.FileSystem
    const directory = yield* clientFirstOnPath("if [ \"$1\" = endless ]; then echo warning >&2; exec yes; fi; printf twelve-bytes")
    const file = join(directory, "out")
    expect(yield* docker.run({ args: ["cp"], stdout: { _tag: "File", file } })).toEqual({ _tag: "Exited", code: 0, stdout: "", stderr: "" })
    expect([yield* fs.readFileString(file), (yield* fs.stat(file)).mode & 0o777]).toEqual(["twelve-bytes", 0o600])
    expect(yield* docker.run({ args: ["cp"], stdout: { _tag: "BoundedFile", file, maxBytes: 12 } })).toEqual({ _tag: "Exited", code: 0, stdout: "", stderr: "" })
    expect(yield* fs.readFileString(file)).toBe("twelve-bytes")
    expect(yield* docker.run({ args: ["endless"], stdout: { _tag: "BoundedFile", file, maxBytes: 100_000 } })).toEqual({ _tag: "OutputLimitReached", stderr: "warning\n" })
    expect(Number((yield* fs.stat(file)).size)).toBeLessThanOrEqual(100_000)
  }))

live("output that is kept in memory is the end of it: four mebibytes of stdout and 64 kibibytes of stderr", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("head -c 5000000 /dev/zero | tr '\\0' o; printf END; head -c 100000 /dev/zero | tr '\\0' e >&2; printf END >&2")
    const answer = yield* docker.run({ args: ["logs"] })
    const kept = answer._tag === "Exited" ? answer : { stdout: "", stderr: "" }
    expect([kept.stdout.length, kept.stdout.slice(-4)]).toEqual([4 * 1024 * 1024, "oEND"])
    expect([kept.stderr.length, kept.stderr.slice(-4)]).toEqual([64 * 1024, "eEND"])
  }))

live("the stderr of a client whose stdout goes to a file, with or without a limit, is the last 64 kibibytes of it too", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const directory = yield* clientFirstOnPath("printf archive; head -c 100000 /dev/zero | tr '\\0' e >&2; printf END >&2")
    const file = join(directory, "out")
    const answers = [
      yield* docker.run({ args: ["cp"], stdout: { _tag: "File", file } }),
      yield* docker.run({ args: ["cp"], stdout: { _tag: "BoundedFile", file, maxBytes: 1024 } })
    ]
    for (const answer of answers) {
      expect([answer._tag, answer.stderr.length, answer.stderr.slice(-4)]).toEqual(["Exited", 64 * 1024, "eEND"])
    }
  }))

live("shown output goes to descriptor 2 of this process, never to descriptor 1", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const directory = yield* directoryWithClient("echo shown-out; echo shown-err >&2; exit 6")
    const parent = yield* subprocess.run([process.execPath, SHOWN], { env: environmentWithSearchPath(directory) })
    expect(parent.stdout).toBe(`${JSON.stringify({ _tag: "Exited", code: 6, stdout: "", stderr: "" })}\n`)
    expect(parent.stderr.split("\n")).toEqual(["shown-out", "shown-err", ""])
  }))

live("a client that a signal ended has exit code 1", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("echo before; kill -KILL $$")
    expect(yield* docker.run({ args: ["start"] })).toEqual({ _tag: "Exited", code: 1, stdout: "before\n", stderr: "" })
  }))

live("a client that is given up while it runs gets SIGTERM, and one that ignores it is killed after the kill grace period", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const quietPause = "sleep 0.1 < /dev/null > /dev/null 2>&1"
    const directory = yield* clientFirstOnPath(`trap '' TERM; echo $$ > "$0.pid"; i=0; while [ $i -lt 300 ]; do i=$((i+1)); ${quietPause}; done`)
    const fiber = yield* Effect.forkChild(docker.run({ args: ["rm", "--force", "reader"] }))
    yield* appears(fs.exists(join(directory, "docker.pid")))
    const started = performance.now()
    yield* Fiber.interrupt(fiber)
    expect(performance.now() - started).toBeGreaterThanOrEqual(290)
    expect(performance.now() - started).toBeLessThan(3000)
    const client = (yield* fs.readFileString(join(directory, "docker.pid"))).trim()
    expect(exitCode((yield* subprocess.run(["ps", "-p", client])).ending)).toBe(1)
  }).pipe(Effect.provideService(KillGrace, "300 millis")))

live("the client runs in the process group of this process, so the terminal's interrupt key reaches it", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const subprocess = yield* Subprocess
    yield* clientFirstOnPath("ps -o pgid= -p $$")
    const own = yield* subprocess.run(["ps", "-o", "pgid=", "-p", String(process.pid)])
    const answer = yield* docker.run({ args: ["build"] })
    expect(answer).toMatchObject({ code: 0, stdout: own.stdout })
    expect(own.stdout.trim()).not.toBe("")
  }))

live("no docker on the search path is DockerCommandNotFound with the advice, for a command and for a client that is left running", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const fs = yield* FileSystem.FileSystem
    const empty = yield* fs.makeTempDirectoryScoped()
    yield* withEnvironment({ PATH: empty })
    const sentence = "The docker command was not found. Install Docker Engine and make sure docker is on PATH, or use another executor (--executor modal)."
    for (const failure of [yield* Effect.flip(docker.run({ args: ["info"] })), yield* Effect.flip(docker.startAndLeaveRunning(["stop", "x"]))]) {
      expect(failure).toBeInstanceOf(DockerCommandNotFound)
      expect(failure.message).toBe(sentence)
    }
  }))

live("a file of this machine that cannot be opened is a failure in the words of the system, not a missing docker command", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const directory = yield* clientFirstOnPath("echo started > \"$0.trace\"; cat")
    const fs = yield* FileSystem.FileSystem
    const absent = join(directory, "no-such-directory/file")
    const failures = [
      yield* Effect.flip(docker.run({ args: ["cp"], stdin: { file: absent } })),
      yield* Effect.flip(docker.run({ args: ["cp"], stdout: { _tag: "File", file: absent } })),
      yield* Effect.flip(docker.run({ args: ["cp"], stdout: { _tag: "BoundedFile", file: absent, maxBytes: 10 } }))
    ]
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(DockerClientFailed)
      expect(failure.message).toStartWith("ENOENT: no such file or directory, open ")
      expect(failure.message).toContain(absent)
    }
    expect(yield* fs.exists(join(directory, "docker.trace"))).toBe(false)
  }))

live("a client that the system refuses to start for another reason than a missing program is a failure in the words of the system", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("exit 0")
    const failure = yield* Effect.flip(docker.run({ args: ["info", "x".repeat(200_000)] }))
    expect(failure).toBeInstanceOf(DockerClientFailed)
    expect(failure.message).toContain("E2BIG")
  }))

live("a write error of a limited output file has the sentence of the Subprocess module and no system code", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    yield* clientFirstOnPath("head -c 65536 /dev/zero")
    const failure = yield* Effect.flip(docker.run({ args: ["cp"], stdout: { _tag: "BoundedFile", file: "/dev/full", maxBytes: 1024 * 1024 } }))
    expect(failure).toBeInstanceOf(DockerClientFailed)
    expect(failure.message).toStartWith("Could not write the output of the command to /dev/full: ENOSPC")
    expect(failure).not.toHaveProperty("code")
  }))

live("a client that is left running is not awaited and gets the environment of this process", () =>
  Effect.gen(function*() {
    const docker = yield* DockerCli
    const fs = yield* FileSystem.FileSystem
    const directory = yield* clientFirstOnPath("sleep 0.5; printf '%s %s' \"$UF_DOCKER_CLI_HOST\" \"$*\" > \"$0.partial\"; mv \"$0.partial\" \"$0.done\"")
    yield* withEnvironment({ UF_DOCKER_CLI_HOST: "inherited" })
    const started = performance.now()
    yield* docker.startAndLeaveRunning(["stop", "-t", "300", "name"])
    expect(performance.now() - started).toBeLessThan(400)
    expect(yield* fs.exists(join(directory, "docker.done"))).toBe(false)
    yield* appears(fs.exists(join(directory, "docker.done")))
    expect(yield* fs.readFileString(join(directory, "docker.done"))).toBe("inherited stop -t 300 name")
  }))
