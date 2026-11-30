import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { resolve } from "node:path"
import { type Duration, Effect, Fiber, FileSystem, Layer, Option, Schedule, Stream } from "effect"
import { exitCode, KillGrace, SpawnError, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const SUBPROCESS_MODULE = resolve(import.meta.dir, "../src/subprocess.ts")

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const killGroup = (pid: number): void => {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    return
  }
}

const aliveAfter = (pid: number, pause: Duration.Input) => Effect.sleep(pause).pipe(Effect.map(() => isAlive(pid)))

const appears = <E, R>(exists: Effect.Effect<boolean, E, R>) =>
  exists.pipe(Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("10 millis") }))

const lines = (text: string): ReadonlyArray<string> => text.split("\n").filter((line) => line !== "")

live("run gives the input, the working directory and the environment to the child, and returns both streams and the exit code", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const result = yield* subprocess.run(["sh", "-c", "cat; pwd; echo \"$UF_VALUE ${HOME:-no-home}\"; echo problem >&2; exit 3"], {
      input: "prompt text\n",
      cwd: directory,
      env: { PATH: "/usr/bin:/bin", UF_VALUE: "given" }
    })
    expect(result).toEqual({
      stdout: `prompt text\n${directory}\ngiven no-home\n`,
      stderr: "problem\n",
      ending: { _tag: "Exited", code: 3 }
    })
    expect(exitCode(result.ending)).toBe(3)
  }))

live("run passes arguments without a shell", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["printf", "%s|", "a b", "c'd", "$HOME", "*"])
    expect(result.stdout).toBe("a b|c'd|$HOME|*|")
  }))

live("a program that does not exist is a SpawnError with the code and the text of the system", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const error = yield* Effect.flip(subprocess.run(["ultrafuzz-no-such-program", "x"]))
    expect(error).toBeInstanceOf(SpawnError)
    expect(error).toMatchObject({ _tag: "SpawnError", program: "ultrafuzz-no-such-program", code: "ENOENT" })
    expect(error.message).toStartWith("Could not run ultrafuzz-no-such-program: ")
    const spawned = yield* Effect.flip(Effect.scoped(subprocess.spawn(["ultrafuzz-no-such-program"])))
    expect(spawned).toMatchObject({ _tag: "SpawnError", code: "ENOENT" })
    const left = yield* Effect.flip(subprocess.detached(["ultrafuzz-no-such-program"]))
    expect(left).toMatchObject({ _tag: "SpawnError", code: "ENOENT" })
  }))

live("an input file that does not exist is a RedirectError, so it cannot be taken for a missing program", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const error = yield* Effect.flip(subprocess.run(["cat"], { input: { file: `${directory}/absent` } }))
    expect(error).toMatchObject({ _tag: "RedirectError", file: `${directory}/absent`, code: "ENOENT" })
    expect(error.message).toStartWith(`Could not open ${directory}/absent: `)
    const unwritable = yield* Effect.flip(subprocess.run(["echo", "x"], { output: { file: `${directory}/no-directory/out` } }))
    expect(unwritable).toMatchObject({ _tag: "RedirectError", file: `${directory}/no-directory/out`, code: "ENOENT" })
  }))

live("the user and group IDs reach the system: the own IDs work, and other IDs are refused for a caller that is not root", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const uid = process.getuid?.() ?? 0
    const gid = process.getgid?.() ?? 0
    const own = yield* subprocess.run(["id", "-u"], { uid, gid })
    expect(own.stdout.trim()).toBe(String(uid))
    if (uid === 0) return
    const other = yield* Effect.flip(subprocess.run(["id", "-u"], { uid: 12345, gid: 12345 }))
    expect(other).toMatchObject({ _tag: "SpawnError", program: "id", code: "EPERM" })
  }))

live("a child that a signal ended is a value with the signal, and its output is kept", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "echo before; kill -TERM $$"])
    expect(result).toEqual({ stdout: "before\n", stderr: "", ending: { _tag: "Signaled", signal: "SIGTERM" } })
    expect(exitCode(result.ending)).toBeNull()
  }))

live("at the timeout the whole process group is killed, and the output up to then is returned", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "trap '' TERM; sleep 300 & echo $!; echo partial; wait"], { timeout: "300 millis" })
    const [descendant, ...rest] = lines(result.stdout)
    expect(rest).toEqual(["partial"])
    expect(result.ending).toEqual({ _tag: "TimedOut" })
    expect(yield* aliveAfter(Number(descendant), "100 millis")).toBe(false)
  }))

live("a child that ends before the timeout did not time out", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "exit 0"], { timeout: "10 seconds" })
    expect(result.ending).toEqual({ _tag: "Exited", code: 0 })
  }))

live("an interrupted run asks the group to end with SIGTERM, and a child that obeys can clean up", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const script = `trap 'echo cleaned > ${directory}/trace; exit 0' TERM; echo ready > ${directory}/ready; while :; do sleep 0.05; done`
    const fiber = yield* Effect.forkChild(subprocess.run(["sh", "-c", script]))
    yield* appears(fs.exists(`${directory}/ready`))
    yield* Fiber.interrupt(fiber)
    expect(yield* fs.readFileString(`${directory}/trace`)).toBe("cleaned\n")
  }))

live("an interrupted run kills a group that ignores SIGTERM after the grace period", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const script = `trap '' TERM; sleep 300 & echo $! > ${directory}/descendant; echo $$ > ${directory}/lead; wait`
    const fiber = yield* Effect.forkChild(subprocess.run(["sh", "-c", script]))
    yield* appears(fs.exists(`${directory}/lead`))
    const started = performance.now()
    yield* Fiber.interrupt(fiber)
    expect(performance.now() - started).toBeGreaterThanOrEqual(140)
    expect(performance.now() - started).toBeLessThan(2000)
    const lead = Number(yield* fs.readFileString(`${directory}/lead`))
    const descendant = Number(yield* fs.readFileString(`${directory}/descendant`))
    expect([yield* aliveAfter(lead, "100 millis"), isAlive(descendant)]).toEqual([false, false])
  }).pipe(Effect.provideService(KillGrace, "150 millis")))

live("the output of a child that ends at once is never lost", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const results = yield* Effect.forEach(Array.from({ length: 40 }), () => subprocess.run(["echo", "hi"]), { concurrency: 4 })
    expect(results.filter((result) => result.stdout !== "hi\n")).toEqual([])
    const late = yield* Effect.scoped(Effect.gen(function*() {
      const handle = yield* subprocess.spawn(["sh", "-c", "echo out; echo err >&2"])
      yield* handle.closed
      yield* Effect.sleep("50 millis")
      return {
        stdout: yield* Stream.mkString(Stream.decodeText(handle.stdout)),
        stderr: yield* Stream.mkString(Stream.decodeText(handle.stderr))
      }
    }))
    expect(late).toEqual({ stdout: "out\n", stderr: "err\n" })
  }))

live("run keeps megabytes of both streams whole, and a character that two chunks share is decoded once", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "head -c 8000000 /dev/zero | tr '\\0' o; head -c 3000000 /dev/zero | tr '\\0' e >&2"])
    expect([result.stdout.length, result.stderr.length]).toEqual([8_000_000, 3_000_000])
    expect(result.stdout.replaceAll("o", "") + result.stderr.replaceAll("e", "")).toBe("")
    const wide = yield* subprocess.run(["sh", "-c", "i=0; while [ $i -lt 60000 ]; do printf '\\360\\237\\246\\212'; i=$((i+1)); done"])
    expect(wide.stdout).toBe("\u{1F98A}".repeat(60_000))
  }))

live("with a tail limit run keeps only the last characters of each stream", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(
      ["sh", "-c", "head -c 300000 /dev/zero | tr '\\0' x; echo END; echo first >&2; echo last >&2"],
      { tail: { stdout: 10, stderr: 5 } }
    )
    expect(result).toMatchObject({ stdout: "xxxxxxEND\n", stderr: "last\n" })
    const nothing = yield* subprocess.run(["echo", "dropped"], { tail: { stdout: 0, stderr: 0 } })
    expect(nothing.stdout).toBe("")
  }))

live("input and output can be files: the child reads and writes the descriptors itself, and the output file is private", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(`${directory}/in`, "from the input file\n")
    const result = yield* subprocess.run(["sh", "-c", "cat; echo note >&2"], {
      input: { file: `${directory}/in` },
      output: { file: `${directory}/out` }
    })
    expect(result).toEqual({ stdout: "", stderr: "note\n", ending: { _tag: "Exited", code: 0 } })
    expect(yield* fs.readFileString(`${directory}/out`)).toBe("from the input file\n")
    expect((yield* fs.stat(`${directory}/out`)).mode & 0o777).toBe(0o600)
  }))

live("with the output on the parent's stderr, both streams of the child go to descriptor 2 of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(`${directory}/parent.ts`, [
      "import { Effect } from \"effect\"",
      `import { Subprocess } from ${JSON.stringify(SUBPROCESS_MODULE)}`,
      "const shown = Subprocess.use((subprocess) => subprocess.run([\"sh\", \"-c\", \"echo shown-out; echo shown-err >&2; exit 6\"], { output: \"parent-stderr\" }))",
      "const result = await Effect.runPromise(shown.pipe(Effect.provide(Subprocess.layer)))",
      "process.stdout.write(JSON.stringify(result))"
    ].join("\n"))
    const parent = yield* subprocess.run([process.execPath, `${directory}/parent.ts`])
    expect(JSON.parse(parent.stdout)).toEqual({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 6 } })
    expect(lines(parent.stderr)).toEqual(["shown-out", "shown-err"])
  }))

live("spawn gives the output as streams while the child runs, and a signal to the group ends it as a value", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "cat; echo '{\"n\":1}'; echo warn >&2; sleep 300"], { input: "first line\n" })
    const seen = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(2), Stream.runCollect)
    expect([...seen]).toEqual(["first line", "{\"n\":1}"])
    expect(isAlive(handle.pid)).toBe(true)
    yield* handle.signal("SIGTERM")
    expect(yield* handle.closed).toEqual({ _tag: "Signaled", signal: "SIGTERM" })
    expect(yield* Stream.mkString(Stream.decodeText(handle.stderr))).toBe("warn\n")
  }))

live("the lead can exit while a descendant keeps the pipe open: exited comes first, closed when the pipe closes", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "(sleep 0.3; echo late) & echo lead; exit 4"])
    const started = performance.now()
    expect(yield* handle.exited).toEqual({ _tag: "Exited", code: 4 })
    const exitedAfter = performance.now() - started
    const [output, closed] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.closed], { concurrency: "unbounded" })
    expect(exitedAfter).toBeLessThan(250)
    expect(performance.now() - started).toBeGreaterThanOrEqual(250)
    expect({ output, closed }).toEqual({ output: "lead\nlate\n", closed: { _tag: "Exited", code: 4 } })
  }))

live("when the scope closes the group gets SIGTERM, so descendants do not outlive it", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const pids = yield* Effect.scoped(Effect.gen(function*() {
      const handle = yield* subprocess.spawn(["sh", "-c", "sleep 300 & echo $!; wait"])
      const first = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runCollect)
      const descendant = Number([...first].join(""))
      expect([isAlive(handle.pid), isAlive(descendant)]).toEqual([true, true])
      return { lead: handle.pid, descendant }
    }))
    expect([yield* aliveAfter(pids.lead, "100 millis"), isAlive(pids.descendant)]).toEqual([false, false])
  }))

live("a child that nobody reads is held back by the pipe instead of filling the memory of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "head -c 67108864 /dev/zero"])
    const early = yield* handle.exited.pipe(Effect.timeoutOption("300 millis"))
    expect(Option.isNone(early)).toBe(true)
    const bytes = yield* handle.stdout.pipe(Stream.runFold(() => 0, (total, chunk) => total + chunk.length))
    expect(bytes).toBe(67_108_864)
    expect(yield* handle.closed).toEqual({ _tag: "Exited", code: 0 })
  }))

live("closing the scope ends a child that is blocked on a pipe that nobody reads", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const started = performance.now()
    const pid = yield* Effect.scoped(Effect.map(subprocess.spawn(["sh", "-c", "head -c 67108864 /dev/zero"]), (handle) => handle.pid))
    expect(performance.now() - started).toBeLessThan(2000)
    expect(yield* aliveAfter(pid, "50 millis")).toBe(false)
  }))

live("a child leads its own process group unless it inherits the group of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const groupOf = "echo $$; ps -o pgid= -p $$"
    const own = lines((yield* subprocess.run(["sh", "-c", groupOf])).stdout).map((value) => Number(value))
    const inherited = lines((yield* subprocess.run(["sh", "-c", groupOf], { group: "inherited" })).stdout).map((value) => Number(value))
    expect(own[1]).toBe(own[0])
    expect(inherited[1]).not.toBe(inherited[0])
    const handle = yield* subprocess.spawn(["sh", "-c", "echo ready; exec sleep 300"], { group: "inherited" })
    yield* handle.stdout.pipe(Stream.take(1), Stream.runDrain)
    yield* handle.signal("SIGKILL")
    expect(yield* handle.exited).toEqual({ _tag: "Signaled", signal: "SIGKILL" })
  }))

live("a detached command is not awaited: the call returns its process ID and the process keeps running", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const started = performance.now()
    const pid = yield* subprocess.detached(["sh", "-c", "sleep 0.4; echo done > finished; sleep 300"], { cwd: directory })
    yield* Effect.addFinalizer(() => Effect.sync(() => killGroup(pid)))
    expect(performance.now() - started).toBeLessThan(300)
    expect(yield* fs.exists(`${directory}/finished`)).toBe(false)
    yield* appears(fs.exists(`${directory}/finished`))
    expect(isAlive(pid)).toBe(true)
  }))

it.effect("a test replaces the service with a layer of fakes", () =>
  Effect.gen(function*() {
    const fake = Layer.succeed(Subprocess, Subprocess.of({
      run: (command) => Effect.succeed({ stdout: `fake ${command.join(" ")}\n`, stderr: "", ending: { _tag: "Exited", code: 0 } }),
      spawn: () => Effect.die("not used"),
      detached: () => Effect.die("not used")
    }))
    const result = yield* Subprocess.use((subprocess) => subprocess.run(["git", "status"])).pipe(Effect.provide(fake))
    expect(result.stdout).toBe("fake git status\n")
  }))
