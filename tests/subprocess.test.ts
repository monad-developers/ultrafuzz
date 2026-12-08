import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { writeSync } from "node:fs"
import { resolve } from "node:path"
import { type Duration, Effect, Fiber, FileSystem, Layer, Option, Schedule, Stream } from "effect"
import { exitCode, KillGrace, OutputWrite, type RunOptions, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"

const live = it.liveLayer(Layer.mergeAll(Subprocess.layer, BunFileSystem.layer))

const PARENT = resolve(import.meta.dir, "fixtures/subprocess/parent.ts")

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const killOne = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    return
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

const written = Effect.fn("written")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  yield* appears(fs.exists(file))
  return yield* fs.readFileString(file)
})

const FOREIGN_ID = 12345

const startOutcome = (ids: Pick<RunOptions, "uid" | "gid">) =>
  Subprocess.use((subprocess) => subprocess.run(["id"], ids)).pipe(
    Effect.match({
      onSuccess: () => "started",
      onFailure: (error) => error._tag === "SpawnError" ? `SpawnError ${error.code}` : error._tag
    })
  )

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
      ending: { _tag: "Exited", code: 3 },
      cutoff: "none"
    })
    expect(exitCode(result.ending)).toBe(3)
  }))

live("without an environment in the options, the child of run and the detached command get the environment of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const parent = yield* subprocess.run([process.execPath, PARENT, "inherited", directory], {
      env: { PATH: "/usr/bin:/bin", UF_INHERITED: "from the parent" }
    })
    expect(parent.stderr).toBe("")
    expect(JSON.parse(parent.stdout)).toBe("from the parent\n")
    expect(yield* written(`${directory}/inherited`)).toBe("from the parent\n")
  }))

live("without input the child has no stdin to wait for: a command that reads stdin sees its end at once", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const ran = yield* subprocess.run(["cat"]).pipe(Effect.timeoutOption("3 seconds"))
    expect(ran).toEqual(Option.some({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 0 }, cutoff: "none" }))
    const handle = yield* subprocess.spawn(["cat"])
    expect(yield* handle.closed.pipe(Effect.timeoutOption("3 seconds"))).toEqual(Option.some({ _tag: "Exited", code: 0 }))
  }))

live("a child that ends without reading megabytes of input gives the normal result, and the broken pipe is not an error of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["true"], { input: "x".repeat(5_000_000) })
    expect(result).toEqual({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 0 }, cutoff: "none" })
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
    const unwritable = yield* Effect.flip(subprocess.run(["echo", "x"], { output: { _tag: "File", file: `${directory}/no-directory/out` } }))
    expect(unwritable).toMatchObject({ _tag: "RedirectError", file: `${directory}/no-directory/out`, code: "ENOENT" })
  }))

live("the user ID and the group ID each reach the system: an own ID alone works, and another ID is refused for a caller that is not root, alone and next to the own ID of the other kind", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const uid = process.getuid?.() ?? 0
    const gid = process.getgid?.() ?? 0
    const asUser = yield* subprocess.run(["id", "-u"], { uid })
    const asGroup = yield* subprocess.run(["id", "-g"], { gid })
    expect([asUser.stdout.trim(), asGroup.stdout.trim()]).toEqual([String(uid), String(gid)])
    if (uid === 0) return
    const outcomes = yield* Effect.all({
      otherUser: startOutcome({ uid: FOREIGN_ID }),
      otherGroup: startOutcome({ gid: FOREIGN_ID }),
      otherUserWithOwnGroup: startOutcome({ uid: FOREIGN_ID, gid }),
      otherGroupWithOwnUser: startOutcome({ uid, gid: FOREIGN_ID })
    }, { concurrency: 1 })
    expect(outcomes).toEqual({
      otherUser: "SpawnError EPERM",
      otherGroup: "SpawnError EPERM",
      otherUserWithOwnGroup: "SpawnError EPERM",
      otherGroupWithOwnUser: "SpawnError EPERM"
    })
  }))

live("a child that a signal ended is a value with the signal, and its output is kept", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "echo before; kill -TERM $$"])
    expect(result).toEqual({ stdout: "before\n", stderr: "", ending: { _tag: "Signaled", signal: "SIGTERM" }, cutoff: "none" })
    expect(exitCode(result.ending)).toBeNull()
  }))

live("at the timeout the whole process group is killed, and the output up to then is returned", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "trap '' TERM; sleep 300 & echo $!; echo partial; wait"], { timeout: "300 millis" })
    const [descendant, ...rest] = lines(result.stdout)
    expect(rest).toEqual(["partial"])
    expect([result.ending, result.cutoff]).toEqual([{ _tag: "Signaled", signal: "SIGKILL" }, "timed-out"])
    expect(yield* aliveAfter(Number(descendant), "100 millis")).toBe(false)
  }))

live("a child that ends before the timeout did not time out", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "exit 0"], { timeout: "10 seconds" })
    expect([result.ending, result.cutoff]).toEqual([{ _tag: "Exited", code: 0 }, "none"])
  }))

live("a lead process that ended before the timeout keeps its exit code when a descendant holds the pipe until the kill", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const started = performance.now()
    const result = yield* subprocess.run(["sh", "-c", "echo out; sleep 300 & echo $! >&2; exit 0"], { timeout: "400 millis" })
    expect(performance.now() - started).toBeGreaterThanOrEqual(390)
    expect(result).toMatchObject({ stdout: "out\n", ending: { _tag: "Exited", code: 0 }, cutoff: "timed-out" })
    expect(exitCode(result.ending)).toBe(0)
    expect(yield* aliveAfter(Number(result.stderr), "100 millis")).toBe(false)
  }))

live("a child that a real-time signal ended is reported as exited with code 0, because node:child_process of Bun 1.4.4 reports it so", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const endedBy = (signal: number) => Effect.map(subprocess.run(["sh", "-c", `echo before; kill -${signal} $$; sleep 1; echo after`]), (result) => [result.stdout, result.ending])
    expect(yield* endedBy(31)).toEqual(["before\n", { _tag: "Signaled", signal: "SIGSYS" }])
    for (const signal of [32, 34, 64]) expect([signal, ...(yield* endedBy(signal))]).toEqual([signal, "before\n", { _tag: "Exited", code: 0 }])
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

live("run keeps megabytes of both streams whole, also 60,000 characters of four bytes each", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(["sh", "-c", "head -c 8000000 /dev/zero | tr '\\0' o; head -c 3000000 /dev/zero | tr '\\0' e >&2"])
    expect([result.stdout.length, result.stderr.length]).toEqual([8_000_000, 3_000_000])
    expect(result.stdout.replaceAll("o", "") + result.stderr.replaceAll("e", "")).toBe("")
    const wide = yield* subprocess.run(["sh", "-c", "i=0; while [ $i -lt 60000 ]; do printf '\\360\\237\\246\\212'; i=$((i+1)); done"])
    expect(wide.stdout).toBe("\u{1F98A}".repeat(60_000))
  }))

live("run decodes each stream as one text: a character whose bytes come in two chunks is one character, and a leading byte order mark is removed", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const firstHalfThenSecondHalf = "printf '\\360\\237'; sleep 0.3; printf '\\246\\212'"
    const split = yield* subprocess.run(["sh", "-c", `${firstHalfThenSecondHalf}; { ${firstHalfThenSecondHalf}; } >&2`])
    expect([split.stdout, split.stderr]).toEqual(["\u{1F98A}", "\u{1F98A}"])
    const marked = yield* subprocess.run(["sh", "-c", "printf '\\357\\273\\277{}'; printf '\\357\\273\\277warning' >&2"])
    expect([marked.stdout, marked.stderr]).toEqual(["{}", "warning"])
  }))

live("with a tail limit run keeps only the last characters of each stream", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const result = yield* subprocess.run(
      ["sh", "-c", "head -c 300000 /dev/zero | tr '\\0' x; echo END; echo first >&2; echo last >&2"],
      { output: { _tag: "Captured", stdoutTail: 10, stderrTail: 5 } }
    )
    expect(result).toMatchObject({ stdout: "xxxxxxEND\n", stderr: "last\n" })
    const nothing = yield* subprocess.run(["echo", "dropped"], { output: { _tag: "Captured", stdoutTail: 0, stderrTail: 0 } })
    expect(nothing.stdout).toBe("")
    const onlyStdout = yield* subprocess.run(["sh", "-c", "echo 0123456789; echo first >&2; echo last >&2"], { output: { _tag: "Captured", stdoutTail: 4 } })
    expect(onlyStdout).toMatchObject({ stdout: "789\n", stderr: "first\nlast\n" })
  }))

live("with the output in a file, with or without a byte limit, the tail limit of stderr still holds", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const script = "echo kept-whole; echo first >&2; echo last >&2"
    const plain = yield* subprocess.run(["sh", "-c", script], { output: { _tag: "File", file: `${directory}/plain`, stderrTail: 5 } })
    const bounded = yield* subprocess.run(["sh", "-c", script], { output: { _tag: "BoundedFile", file: `${directory}/bounded`, limit: 1000, stderrTail: 5 } })
    expect([plain.stderr, bounded.stderr]).toEqual(["last\n", "last\n"])
    expect([yield* fs.readFileString(`${directory}/plain`), yield* fs.readFileString(`${directory}/bounded`)]).toEqual(["kept-whole\n", "kept-whole\n"])
  }))

live("input and output can be files: the child reads and writes the descriptors itself, and the output file is private", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    yield* fs.writeFileString(`${directory}/in`, "from the input file\n")
    const result = yield* subprocess.run(["sh", "-c", "cat; echo note >&2"], {
      input: { file: `${directory}/in` },
      output: { _tag: "File", file: `${directory}/out` }
    })
    expect(result).toEqual({ stdout: "", stderr: "note\n", ending: { _tag: "Exited", code: 0 }, cutoff: "none" })
    expect(yield* fs.readFileString(`${directory}/out`)).toBe("from the input file\n")
    expect((yield* fs.stat(`${directory}/out`)).mode & 0o777).toBe(0o600)
  }))

live("an output file with a byte limit gets the whole output of a command that stays within the limit", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const result = yield* subprocess.run(["sh", "-c", "head -c 300000 /dev/zero | tr '\\0' x; echo note >&2"], {
      output: { _tag: "BoundedFile", file: `${directory}/out`, limit: 300_000 }
    })
    expect(result).toEqual({ stdout: "", stderr: "note\n", ending: { _tag: "Exited", code: 0 }, cutoff: "none" })
    expect(yield* fs.readFileString(`${directory}/out`)).toBe("x".repeat(300_000))
    expect((yield* fs.stat(`${directory}/out`)).mode & 0o777).toBe(0o600)
  }))

live("a command that prints without end is killed at the byte limit: the file never passes the limit, and the result comes at once", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const started = performance.now()
    const large = yield* subprocess.run(["sh", "-c", "echo $$ >&2; exec cat /dev/zero"], { output: { _tag: "BoundedFile", file: `${directory}/large`, limit: 17 * 1024 * 1024 } })
    const small = yield* subprocess.run(["sh", "-c", "exec yes"], { output: { _tag: "BoundedFile", file: `${directory}/small`, limit: 100_000 } })
    expect(performance.now() - started).toBeLessThan(5000)
    expect([large.cutoff, small.cutoff]).toEqual(["output-limit-reached", "output-limit-reached"])
    expect([large.ending, small.ending]).toEqual([{ _tag: "Signaled", signal: "SIGKILL" }, { _tag: "Signaled", signal: "SIGKILL" }])
    expect([exitCode(large.ending), large.stdout]).toEqual([null, ""])
    expect(isAlive(Number(large.stderr))).toBe(false)
    expect(Number((yield* fs.stat(`${directory}/large`)).size)).toBeGreaterThan(64 * 65_536)
    expect(Number((yield* fs.stat(`${directory}/large`)).size)).toBeLessThanOrEqual(17 * 1024 * 1024)
    expect(Number((yield* fs.stat(`${directory}/small`)).size)).toBeLessThanOrEqual(100_000)
  }))

live("output that passed the limit is reported also when the command has ended before the limit was noticed", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const result = yield* subprocess.run(["sh", "-c", "head -c 5000 /dev/zero"], { output: { _tag: "BoundedFile", file: `${directory}/out`, limit: 4999 } })
    expect(result.cutoff).toBe("output-limit-reached")
    expect(Number((yield* fs.stat(`${directory}/out`)).size)).toBeLessThanOrEqual(4999)
  }))

live("a chunk that one write call takes only in part is written to its end", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const bytes = Uint8Array.from({ length: 200_000 }, (_, index) => index % 251)
    yield* fs.writeFile(`${directory}/in`, bytes)
    const calls = { count: 0 }
    const short = (descriptor: number, rest: Uint8Array): number => {
      calls.count++
      return writeSync(descriptor, rest, 0, Math.min(1000, rest.length))
    }
    const result = yield* subprocess.run(["cat"], { input: { file: `${directory}/in` }, output: { _tag: "BoundedFile", file: `${directory}/out`, limit: 300_000 } }).pipe(
      Effect.provideService(OutputWrite, short)
    )
    expect([result.ending, result.cutoff]).toEqual([{ _tag: "Exited", code: 0 }, "none"])
    expect(Buffer.from(yield* fs.readFile(`${directory}/out`)).equals(Buffer.from(bytes))).toBe(true)
    expect(calls.count).toBeGreaterThanOrEqual(200)
  }))

live("a write error of the output file is a WriteError of this machine without a code, and the command is stopped", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const error = yield* Effect.flip(subprocess.run(["sh", "-c", "head -c 65536 /dev/zero"], { output: { _tag: "BoundedFile", file: "/dev/full", limit: 17 * 1024 * 1024 } }))
    expect(error._tag).toBe("WriteError")
    expect(error.message).toStartWith("Could not write the output of the command to /dev/full: ")
    expect(error.message).toContain("ENOSPC")
    expect(error).not.toHaveProperty("code")
    const started = performance.now()
    const endless = yield* Effect.flip(subprocess.run(["sh", "-c", "exec yes"], { output: { _tag: "BoundedFile", file: "/dev/full", limit: 1024 * 1024 } }))
    expect(endless).toMatchObject({ _tag: "WriteError", file: "/dev/full" })
    expect(performance.now() - started).toBeLessThan(5000)
  }))

live("an output file with a limit that cannot be opened is a RedirectError, and the command does not start", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const error = yield* Effect.flip(subprocess.run(["sh", "-c", `echo started > ${directory}/trace`], {
      output: { _tag: "BoundedFile", file: `${directory}/no-directory/out`, limit: 1000 }
    }))
    expect(error).toMatchObject({ _tag: "RedirectError", file: `${directory}/no-directory/out`, code: "ENOENT" })
    yield* Effect.sleep("100 millis")
    expect(yield* fs.exists(`${directory}/trace`)).toBe(false)
  }))

live("this process keeps no copy of a redirect descriptor: after 100 runs, also runs that fail, none of its descriptors is a redirect file", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    yield* fs.writeFileString(`${directory}/in`, "twelve bytes")
    const parent = yield* subprocess.run([process.execPath, PARENT, "descriptors", directory])
    expect(parent.stderr).toBe("")
    expect(JSON.parse(parent.stdout)).toEqual({
      seenWhileOpen: [`${directory}/in`],
      outcomes: ["none", "none", "output-limit-reached", "RedirectError", "SpawnError"],
      heldAfterTheRuns: []
    })
  }), 30_000)

live("with the output on the parent's stderr, both streams of the child go to descriptor 2 of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const parent = yield* subprocess.run([process.execPath, PARENT, "shown"])
    expect(JSON.parse(parent.stdout)).toEqual({ stdout: "", stderr: "", ending: { _tag: "Exited", code: 6 }, cutoff: "none" })
    expect(lines(parent.stderr)).toEqual(["shown-out", "shown-err"])
  }))

live("spawn gives the output as streams while the child runs, and a signal to the group ends it as a value", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "cat; echo warn >&2; echo '{\"n\":1}'; sleep 300"], { input: "first line\n" })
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

live("a caller that leaves the output of a child that has ended gets closed at once, with what the child wrote, while a process outside the group holds the pipe", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "setsid sleep 300 </dev/null & echo $!; echo lead; exit 4"])
    expect(yield* handle.exited).toEqual({ _tag: "Exited", code: 4 })
    yield* Effect.sleep(100)
    yield* handle.leaveOutput
    const closed = yield* Effect.timeoutOption(handle.closed, 2_000)
    const [holder, ...written] = (yield* Stream.mkString(Stream.decodeText(handle.stdout))).trim().split("\n")
    yield* Effect.addFinalizer(() => Effect.sync(() => killOne(Number(holder))))
    expect({ closed, written }).toEqual({ closed: Option.some({ _tag: "Exited", code: 4 }), written: ["lead"] })
    expect(isAlive(Number(holder))).toBe(true)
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

live("when a descendant that the signals do not reach keeps a pipe open, closing the scope stops waiting after two grace periods", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const closing = { startedAt: 0 }
    const pids = yield* Effect.scoped(Effect.gen(function*() {
      const handle = yield* subprocess.spawn(["sh", "-c", "sleep 300 & echo $!; wait"], { group: "inherited" })
      const first = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runCollect)
      closing.startedAt = performance.now()
      return { lead: handle.pid, descendant: Number([...first].join("")) }
    }))
    const waited = performance.now() - closing.startedAt
    yield* Effect.addFinalizer(() => Effect.sync(() => killOne(pids.descendant)))
    expect(waited).toBeGreaterThanOrEqual(290)
    expect(waited).toBeLessThan(2000)
    expect([isAlive(pids.lead), isAlive(pids.descendant)]).toEqual([false, true])
  }).pipe(Effect.provideService(KillGrace, "150 millis")))

live("a signal through the handle reaches the group also after the lead has ended", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "sleep 300 & echo $!"])
    const first = yield* handle.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runCollect)
    const descendant = Number([...first].join(""))
    expect(yield* handle.exited).toEqual({ _tag: "Exited", code: 0 })
    expect(isAlive(descendant)).toBe(true)
    yield* handle.signal("SIGKILL")
    expect(yield* handle.closed.pipe(Effect.timeoutOption("3 seconds"))).toEqual(Option.some({ _tag: "Exited", code: 0 }))
    expect(yield* aliveAfter(descendant, "100 millis")).toBe(false)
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

live("both streams of a spawned child must be read at the same time: a reader of stdout alone waits for a child that first fills stderr", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "head -c 67108864 /dev/zero >&2; echo after"])
    const stdoutAlone = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString, Effect.timeoutOption("300 millis"))
    expect(stdoutAlone).toEqual(Option.none())
    const [stdout, bytesOfStderr] = yield* Effect.all([
      handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
      handle.stderr.pipe(Stream.runFold(() => 0, (total, chunk) => total + chunk.length))
    ], { concurrency: "unbounded" })
    expect([stdout, bytesOfStderr]).toEqual(["after\n", 67_108_864])
    expect(yield* handle.closed).toEqual({ _tag: "Exited", code: 0 })
  }))

live("each stream of a spawned child has one reader: a reader that stops early discards the output that was queued with what it took", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const handle = yield* subprocess.spawn(["sh", "-c", "printf first; sleep 0.2; printf second; sleep 0.2; printf third"])
    yield* handle.closed
    const taken = yield* handle.stdout.pipe(Stream.take(1), Stream.decodeText(), Stream.mkString)
    const leftForASecondReader = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString)
    expect([taken, leftForASecondReader]).toEqual(["first", ""])
  }))

live("closing the scope ends a child that is blocked on a pipe that nobody reads", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const started = performance.now()
    const pid = yield* Effect.scoped(Effect.map(subprocess.spawn(["sh", "-c", "head -c 67108864 /dev/zero"]), (handle) => handle.pid))
    expect(performance.now() - started).toBeLessThan(2000)
    expect(yield* aliveAfter(pid, "50 millis")).toBe(false)
  }))

live("after the lead has ended, closed does not wait for a reader: the rest of the output is kept for a later reader", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const left = yield* subprocess.spawn(["sh", "-c", "exec cat /dev/zero"])
    yield* left.stdout.pipe(Stream.take(1), Stream.runDrain)
    const unread = yield* subprocess.spawn(["sh", "-c", "exec cat /dev/zero"])
    yield* Effect.sleep("300 millis")
    expect([isAlive(left.pid), isAlive(unread.pid)]).toEqual([true, true])
    yield* left.signal("SIGKILL")
    yield* unread.signal("SIGKILL")
    const closed = yield* Effect.all([left.closed, unread.closed], { concurrency: "unbounded" }).pipe(Effect.timeoutOption("3 seconds"))
    expect(closed).toEqual(Option.some([{ _tag: "Signaled", signal: "SIGKILL" }, { _tag: "Signaled", signal: "SIGKILL" }]))
    const rest = yield* unread.stdout.pipe(Stream.runFold(() => 0, (total, chunk) => total + chunk.length))
    expect(rest).toBeGreaterThanOrEqual(64 * 4096)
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

live("this process can end while a detached command still runs", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const parent = yield* subprocess.run([process.execPath, PARENT, "left", directory])
    const pid = Number(parent.stdout)
    yield* Effect.addFinalizer(() => Effect.sync(() => killGroup(pid)))
    expect(parent.ending).toEqual({ _tag: "Exited", code: 0 })
    expect([isAlive(pid), yield* fs.exists(`${directory}/finished`)]).toEqual([true, false])
    yield* appears(fs.exists(`${directory}/finished`))
    expect(isAlive(pid)).toBe(true)
  }))

live("a detached command leads its own process group", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const pid = yield* subprocess.detached(["sh", "-c", "ps -o pgid= -p $$ > partial; mv partial group"], { cwd: directory })
    yield* Effect.addFinalizer(() => Effect.sync(() => killGroup(pid)))
    expect(Number(yield* written(`${directory}/group`))).toBe(pid)
  }))

live("the three standard descriptors of a detached command are /dev/null, so it holds no pipe of this process", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const pid = yield* subprocess.detached(
      ["sh", "-c", "links=$(readlink /proc/$$/fd/0 /proc/$$/fd/1 /proc/$$/fd/2); echo \"$links\" > partial; mv partial descriptors"],
      { cwd: directory }
    )
    yield* Effect.addFinalizer(() => Effect.sync(() => killGroup(pid)))
    expect(lines(yield* written(`${directory}/descriptors`))).toEqual(["/dev/null", "/dev/null", "/dev/null"])
  }))

it.effect("a test replaces the service with a layer of fakes", () =>
  Effect.gen(function*() {
    const fake = Layer.succeed(Subprocess, Subprocess.of({
      run: (command) => Effect.succeed({ stdout: `fake ${command.join(" ")}\n`, stderr: "", ending: { _tag: "Exited", code: 0 }, cutoff: "none" }),
      spawn: () => Effect.die("not used"),
      detached: () => Effect.die("not used")
    }))
    const result = yield* Subprocess.use((subprocess) => subprocess.run(["tool", "status"])).pipe(Effect.provide(fake))
    expect(result.stdout).toBe("fake tool status\n")
  }))
