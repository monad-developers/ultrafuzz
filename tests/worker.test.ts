import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Database } from "bun:sqlite"
import { expect, spyOn } from "bun:test"
import { closeSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { parse } from "yaml"
import { Clock, DateTime, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, PlatformError, Predicate, Result, Schema } from "effect"
import { BuildOfThisProgram, type ProgramBuild } from "../src/build"
import { adapterOf } from "../src/harness-adapters"
import type { StopSignal } from "../src/runtime"
import { type Command, exitCode, Subprocess } from "../src/subprocess"
import type { RunRecord, WorkerJob } from "../src/types"
import { deadlines, splitAtSafeCut, WorkerLimits } from "../src/worker"
import { packaged } from "./support/artifacts"
import { chatGptLogin, LOGIN_TOKENS, LOGIN_VARIABLE, REFRESHED_TOKENS } from "./support/codex-login"
import * as it from "./support/effect"
import { memberAt, objectAt, objectIn } from "./support/json"
import { isThisFile } from "./support/open-file"
import { stopOn } from "./support/stop"
import { TestTime } from "./support/time"
import { FIXTURE_KEY, type StagedRun, stagedRun, workerOn } from "./support/worker"
import { bundledProfiles, catalogAt } from "./support/workspace"

const live = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))
const timed = it.layer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

const WORKER_ENTRY = resolve(import.meta.dir, "../src/worker.ts")
const ENTRY_WITH_A_READ_THAT_NEVER_ENDS = resolve(import.meta.dir, "fixtures/worker/entry-with-a-read-that-never-ends.ts")
const ENTRY_WHERE_ONE_PATH_LOOKS_REGULAR = resolve(import.meta.dir, "fixtures/worker/entry-where-one-path-looks-regular.ts")

const SESSION = `echo '{"type":"text","sessionID":"ses_test"}'`

const untilThere = Effect.fn("untilThere")(function*(path: string, pause = 10) {
  const fs = yield* FileSystem.FileSystem
  while (!(yield* fs.exists(path))) yield* Effect.sleep(pause)
})

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const harnessProcess = Effect.fn("harnessProcess")(function*(raw: string) {
  const fs = yield* FileSystem.FileSystem
  return Number(yield* fs.readFileString(join(raw, "harness.pid")))
})

const reaches = (opened: string, path: string): boolean => basename(opened) === basename(path) && (opened === path || opened.startsWith("/proc/self/fd/"))

const refusedForLackOfSpace = (method: string): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method,
    cause: Object.assign(new Error(`ENOSPC: no space left on device, ${method}`), { code: "ENOSPC" })
  })

live("the limits of the worker are five minutes of grace, twenty seconds for each sync, a look at the marker every 200 milliseconds of export and a heartbeat every ten seconds", () =>
  Effect.gen(function*() {
    const limits = yield* WorkerLimits
    expect([limits.stopGrace, limits.syncTimeout, limits.exportYieldInterval, limits.heartbeatInterval].map(Duration.toMillis)).toEqual([300_000, 20_000, 200, 10_000])
  }))

live("the text that is written is all but the end that could start the key, and never half a character", () =>
  Effect.sync(() => {
    const key = "0123456789"
    expect(splitAtSafeCut("abc", { secrets: [key], last: false })).toEqual({ ready: "", held: "abc", redactions: Option.some(0) })
    expect(splitAtSafeCut("a line of output 01234", { secrets: [key], last: false })).toEqual({ ready: "a line of out", held: "put 01234", redactions: Option.some(0) })
    expect(splitAtSafeCut("put 0123456789 and 0123456789 more", { secrets: [key], last: false })).toEqual({
      ready: "put [REDACTED] and [REDAC",
      held: "TED] more",
      redactions: Option.some(2)
    })
    expect(splitAtSafeCut("TED] more", { secrets: [key], last: true })).toEqual({ ready: "TED] more", held: "", redactions: Option.some(0) })
    const rocket = "\u{1F680}"
    expect(splitAtSafeCut(`ab${rocket}123456789`, { secrets: [key], last: false })).toEqual({ ready: `ab${rocket}`, held: "123456789", redactions: Option.some(0) })
    expect(splitAtSafeCut(`ab${rocket}12345678`, { secrets: [key], last: false })).toEqual({ ready: "ab", held: `${rocket}12345678`, redactions: Option.some(0) })
    expect(splitAtSafeCut("no key, so nothing waits", { secrets: [""], last: false })).toEqual({ ready: "no key, so nothing waits", held: "", redactions: Option.none() })
  }))

live("with several secrets each one is replaced, and the end that is held back is as long as the longest of them could need", () =>
  Effect.sync(() => {
    const secrets = ["0123456789", "abc"]
    expect(splitAtSafeCut("one abc two 0123456789 three 0123", { secrets, last: false })).toEqual({
      ready: "one [REDACTED] two [REDACTED] t",
      held: "hree 0123",
      redactions: Option.some(2)
    })
    expect(splitAtSafeCut("hree 0123456789 ab", { secrets, last: true })).toEqual({ ready: "hree [REDACTED] ab", held: "", redactions: Option.some(1) })
    expect(splitAtSafeCut("nothing is known", { secrets: [], last: false })).toEqual({ ready: "nothing is known", held: "", redactions: Option.none() })
  }))

live("a job that is not JSON or lacks what a completion record needs ends the worker before it writes anything but its process ID", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    const job = join(staged.root, "job.json")
    yield* fs.remove(staged.job.output_dir, { recursive: true })
    for (const text of ["{}", "null", "[]", '"text"', JSON.stringify({ ...staged.job, output_dir: 5 }), JSON.stringify({ ...staged.job, record: { ...staged.job.record, omitted: null } })]) {
      yield* fs.writeFileString(job, text)
      const failure = yield* Effect.flip(workerOn(staged))
      expect(failure.message).toBe(`Invalid worker job: ${job}`)
    }
    yield* fs.writeFileString(job, JSON.stringify({ ...staged.job, record: { ...staged.job.record, harness: { name: "cursor", model: "m" } } }))
    expect((yield* Effect.flip(workerOn(staged))).message).toBe(`Invalid worker job: ${job}`)
    yield* fs.writeFileString(job, '{"record":')
    const malformed = yield* Effect.flip(workerOn(staged))
    expect(malformed.message).toBe("JSON Parse error: Unexpected EOF")
    expect(yield* fs.exists(staged.job.output_dir)).toBe(false)
    expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    expect(yield* fs.readFileString(join(staged.root, "worker.pid"))).toBe(String(process.pid))
  }))

live("a job with fields that the worker does not know keeps them, in their place, in every record it writes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'` })
    const { schema, id, ...rest } = staged.job.record
    const record = { schema, added_by_a_later_version: { n: 1 }, id, ...rest, executor: { ...rest.executor, note: "kept" }, last_key: [1, 2] }
    yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify({ ...staged.job, record }))
    const finished = yield* workerOn(staged)
    const complete = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect<unknown>(complete).toEqual(JSON.parse(JSON.stringify(finished)))
    expect(Object.keys(complete)).toEqual([...Object.keys(record), "redactions"])
    expect(complete).toMatchObject({ added_by_a_later_version: { n: 1 }, executor: { note: "kept" }, last_key: [1, 2], status: "succeeded" })
    expect(yield* fs.readFileString(join(staged.root, "run.json"))).toBe(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect((yield* fs.readDirectory(staged.root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  }), 20_000)

const WRITES_A_REPORT = ({ raw }: { readonly raw: string }): string => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'`

const BUILD_OF_THE_COMMAND_LINE: ProgramBuild = { kind: "bundle", commit: "c".repeat(40), tree: "clean" }

const BUILD_OF_ANOTHER_COMMIT: ProgramBuild = { kind: "bundle", commit: "d".repeat(40), tree: "modified" }

const stagedRunLaunchedWith = Effect.fn("stagedRunLaunchedWith")(function*(ultrafuzz_build: unknown) {
  const fs = yield* FileSystem.FileSystem
  const staged = yield* stagedRun({ afterVersion: WRITES_A_REPORT })
  const record = { ...staged.job.record, ultrafuzz_build }
  yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify({ ...staged.job, record }))
  return { staged, keysOfTheJobRecord: Object.keys(record) }
})

live("the worker adds the build that it runs from to the build of ultrafuzz that the launch wrote, as its last key, in the completion record, in run.json and in run.yml of the outputs", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const launched = { command_line: BUILD_OF_THE_COMMAND_LINE, worker_sha256: "f".repeat(64) }
    const { staged, keysOfTheJobRecord } = yield* stagedRunLaunchedWith(launched)
    const finished = yield* workerOn(staged)
    expect(finished.ultrafuzz_build).toEqual({ ...launched, worker: { kind: "source" } })
    const complete = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(complete.ultrafuzz_build).toEqual({ ...launched, worker: { kind: "source" } })
    expect(Object.keys(objectAt(complete, "ultrafuzz_build"))).toEqual(["command_line", "worker_sha256", "worker"])
    expect(Object.keys(complete)).toEqual([...keysOfTheJobRecord, "redactions"])
    expect(yield* fs.readFileString(join(staged.root, "run.json"))).toBe(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(parse(yield* fs.readFileString(join(staged.job.output_dir, "run.yml"))).ultrafuzz_build).toEqual(complete.ultrafuzz_build)
  }), 20_000)

live("a worker that was built from another commit than the command line says so in the completion record: the two builds differ", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { staged } = yield* stagedRunLaunchedWith({ command_line: BUILD_OF_THE_COMMAND_LINE, worker_sha256: "f".repeat(64) })
    yield* Effect.provideService(workerOn(staged), BuildOfThisProgram, BUILD_OF_ANOTHER_COMMIT)
    const complete = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(complete.ultrafuzz_build).toEqual({ command_line: BUILD_OF_THE_COMMAND_LINE, worker_sha256: "f".repeat(64), worker: BUILD_OF_ANOTHER_COMMIT })
  }), 20_000)

live("the worker gives a record without a build of ultrafuzz none, and it keeps a value there that is no build as the launch wrote it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const older = yield* stagedRun({ afterVersion: WRITES_A_REPORT })
    expect(Object.keys(yield* workerOn(older))).not.toContain("ultrafuzz_build")
    expect(Object.keys(objectIn(yield* fs.readFileString(join(older.root, "complete.json"))))).not.toContain("ultrafuzz_build")
    for (const ofALaterVersion of ["a later form", { command_line: "a later form", worker_sha256: "f".repeat(64) }]) {
      const { staged } = yield* stagedRunLaunchedWith(ofALaterVersion)
      yield* workerOn(staged)
      const complete = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
      expect([complete.status, complete.ultrafuzz_build]).toEqual(["succeeded", ofALaterVersion])
    }
  }), 30_000)

live("a stop request is a value: the worker stops the harness, exports and writes its record with the end cancelled", () =>
  Effect.gen(function*() {
    const staged = yield* stagedRun({
      harness: "claude-code",
      afterVersion: ({ root, raw }) =>
        `cat >/dev/null\necho '{"type":"system","session_id":"c1a0de00-0000-4000-8000-00000000e901"}'\ntrap 'echo "# Written at the stop" > "${raw}/report.md"; exit 0' TERM\n: > '${root}/ready'\nfor i in $(seq 1 300); do sleep 0.1; done`
    })
    const received = yield* Deferred.make<StopSignal>()
    const exits: Array<number> = []
    const worker = yield* Effect.forkChild(
      workerOn(staged, { stop: stopOn(received), limits: { grace: 60_000, exit: (code) => exits.push(code) } })
    )
    yield* untilThere(join(staged.root, "ready"))
    yield* Deferred.succeed(received, "SIGINT")
    const record = yield* Fiber.join(worker)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", exit_code: 0, continuation: null })
    expect(exits).toEqual([])
    expect(yield* completionOf(staged)).toEqual(record)
    expect(yield* syncCallsOf(staged)).toEqual(flushedAndCommittedTwice(staged))
  }), 20_000)

live("a heartbeat write that the system refuses ends the worker in the words of the system: the harness is stopped, no temporary file is left and there is no completion record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ root, raw }) =>
        `cat >/dev/null\n${SESSION}\necho $$ > '${raw}/harness.pid'\nuntil mkdir '${root}/run.json' 2>/dev/null; do rm -f '${root}/run.json'; done\nsleep 30`
    })
    const started = yield* Clock.currentTimeMillis
    const failure = yield* Effect.flip(workerOn(staged, { limits: { heartbeat: 100 } }))
    const took = (yield* Clock.currentTimeMillis) - started
    const record = join(staged.root, "run.json")
    const temporary = String(failure.message.match(/rename '([^']+)'/)?.[1])
    expect(temporary.startsWith(`${record}.${process.pid}.`) && temporary.endsWith(".tmp")).toBe(true)
    expect(failure.message).toBe(`EISDIR: illegal operation on a directory, rename '${temporary}' -> '${record}'`)
    expect((yield* fs.readDirectory(staged.root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    expect(took).toBeLessThan(10_000)
    expect(isRunning(yield* harnessProcess(staged.raw))).toBe(false)
    expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    expect(yield* fs.exists(staged.syncCalls)).toBe(false)
  }), 20_000)

live("a heartbeat write that is in flight when the harness ends, and that the system then refuses, ends the worker in the same way", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho $$ > '${raw}/harness.pid'\n: > '${raw}/ready'\nsleep 0.5\necho '# Report' > '${raw}/report.md'`
    })
    const record = join(staged.root, "run.json")
    const nextWrite: { is: "passed-on" | "held-then-refused" } = { is: "passed-on" }
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const heldThenRefused = Effect.suspend(() => {
      nextWrite.is = "passed-on"
      return Effect.andThen(Deferred.succeed(entered, undefined), Effect.andThen(Deferred.await(release), Effect.fail(refusedForLackOfSpace("rename"))))
    })
    const holdsTheRecordWrite = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        rename: (from: string, to: string) => to === record && nextWrite.is === "held-then-refused" ? heldThenRefused : files.rename(from, to)
      }))
    )
    const worker = yield* Effect.forkChild(workerOn(staged, { limits: { heartbeat: 50 }, files: Layer.provide(holdsTheRecordWrite, BunFileSystem.layer) }))
    yield* untilThere(join(staged.raw, "ready"))
    nextWrite.is = "held-then-refused"
    yield* Deferred.await(entered)
    const harness = yield* harnessProcess(staged.raw)
    while (isRunning(harness)) yield* Effect.sleep(10)
    yield* Effect.sleep(300)
    yield* Deferred.succeed(release, undefined)
    const failure = yield* Effect.flip(Fiber.join(worker))
    expect(failure.message).toBe("ENOSPC: no space left on device, rename")
    expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    expect(yield* fs.exists(staged.syncCalls)).toBe(false)
  }), 20_000)

live("the record has one writer at a time, and each save has a temporary file of its own name: the save before a continuation waits for a heartbeat write that is in flight", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) =>
        [
          "cat >/dev/null",
          SESSION,
          `if [ -e '${raw}/first-call-made' ]; then echo '# Report' > '${raw}/report.md'; exit 0; fi`,
          `: > '${raw}/first-call-made'`,
          `echo $$ > '${raw}/harness.pid'`,
          `: > '${raw}/ready'`,
          "sleep 0.5"
        ].join("\n")
    })
    const record = join(staged.root, "run.json")
    const hold: { is: "not-asked" | "asked" | "in-flight" | "over" } = { is: "not-asked" }
    const temporaries: Array<string> = []
    const startedWhileHeld: Array<string> = []
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const holdsOneRecordWrite = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files): FileSystem.FileSystem => ({
        ...files,
        writeFileString: (path, text, options) =>
          Effect.suspend(() => {
            if (path.startsWith(`${record}.`)) temporaries.push(path)
            if (path.startsWith(`${record}.`) && hold.is === "in-flight") startedWhileHeld.push(path)
            return files.writeFileString(path, text, options)
          }),
        rename: (from, to) =>
          Effect.suspend(() => {
            if (to !== record || hold.is !== "asked") return files.rename(from, to)
            hold.is = "in-flight"
            return Effect.andThen(Deferred.succeed(entered, undefined), Effect.andThen(Deferred.await(release), files.rename(from, to)))
          })
      }))
    )
    const worker = yield* Effect.forkChild(workerOn(staged, { limits: { heartbeat: 50 }, files: Layer.provide(holdsOneRecordWrite, BunFileSystem.layer) }))
    yield* untilThere(join(staged.raw, "ready"))
    hold.is = "asked"
    yield* Deferred.await(entered)
    const harness = yield* harnessProcess(staged.raw)
    while (isRunning(harness)) yield* Effect.sleep(10)
    yield* Effect.sleep(300)
    expect(startedWhileHeld).toEqual([])
    hold.is = "over"
    yield* Deferred.succeed(release, undefined)
    const completed = yield* Fiber.join(worker)
    expect([completed.status, completed.error, completed.continuation?.report_after]).toEqual(["succeeded", undefined, true])
    expect(temporaries.length).toBeGreaterThanOrEqual(2)
    expect(new Set(temporaries).size).toBe(temporaries.length)
    expect((yield* fs.readDirectory(staged.root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  }), 20_000)

timed("the removal of the temporary file of a save of the record that failed is given up after 10 seconds: the worker ends with the failure of the save after its two saves", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const staged = yield* stagedRun({ afterVersion: () => `cat >/dev/null\n${SESSION}\nexit 0` })
    const record = join(staged.root, "run.json")
    const removals = { started: 0 }
    const neverEndingRemoval = Effect.suspend(() => {
      removals.started++
      return Effect.never
    })
    const whereNoSaveOfTheRecordEnds = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        rename: (from: string, to: string) => to === record ? Effect.fail(refusedForLackOfSpace("rename")) : files.rename(from, to),
        remove: (path: string, options?: Parameters<FileSystem.FileSystem["remove"]>[1]) =>
          path.startsWith(`${record}.`) && path.endsWith(".tmp") ? neverEndingRemoval : files.remove(path, options)
      }))
    )
    const worker = workerOn(staged, { limits: { heartbeat: 7_000 }, files: Layer.provide(whereNoSaveOfTheRecordEnds, BunFileSystem.layer) })
    const started = yield* Clock.currentTimeMillis
    const failure = yield* time.pace(Effect.flip(worker), 10_000)
    expect(failure.message).toBe("ENOSPC: no space left on device, rename")
    expect({ removals: removals.started, waited: (yield* Clock.currentTimeMillis) - started }).toEqual({ removals: 2, waited: 20_000 })
  }), 20_000)

const refusingEveryWrite = (file: FileSystem.File): FileSystem.File => ({
  [FileSystem.FileTypeId]: FileSystem.FileTypeId,
  stat: file.stat,
  sync: file.sync,
  seek: (offset, from) => file.seek(offset, from),
  read: (buffer, options) => file.read(buffer, options),
  readAlloc: (size, options) => file.readAlloc(size, options),
  truncate: (length) => file.truncate(length),
  write: () => Effect.fail(refusedForLackOfSpace("write")),
  writeAll: () => Effect.fail(refusedForLackOfSpace("write"))
})

live("a log write that the system refuses during a harness call stops the harness, and the worker records the failure in the words of the system and completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\necho $$ > '${raw}/harness.pid'\n${SESSION}\necho 'to the other log' >&2\nsleep 30` })
    const transcript = join(staged.raw, "transcript.jsonl")
    const transcriptTakesNoWrite = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (path: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) => reaches(path, transcript) ? Effect.map(files.open(path, options), refusingEveryWrite) : files.open(path, options)
      }))
    )
    const started = yield* Clock.currentTimeMillis
    const record = yield* workerOn(staged, { files: Layer.provide(transcriptTakesNoWrite, BunFileSystem.layer) })
    expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(10_000)
    expect(isRunning(yield* harnessProcess(staged.raw))).toBe(false)
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: null, continuation: null, error: "ENOSPC: no space left on device, write" })
    expect(yield* fs.readFileString(transcript)).toBe("")
    expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain(" ENOSPC: no space left on device, write\n")
    expect(yield* completionOf(staged)).toEqual(record)
    expect(yield* syncCallsOf(staged)).toEqual(flushedAndCommittedTwice(staged))
  }), 20_000)

const descriptorOf = (file: FileSystem.File): number | undefined =>
  Predicate.hasProperty(file, "fd") && Predicate.isNumber(file.fd) ? file.fd : undefined

const whereTheCloseOfOneFileIsRefused = (path: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (opened: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
          reaches(opened, path)
            ? Effect.tap(files.open(opened, options), (file) => {
              const descriptor = descriptorOf(file)
              return descriptor === undefined
                ? Effect.die(new Error("An open file of this FileSystem layer does not show its descriptor."))
                : Effect.addFinalizer(() => Effect.sync(() => closeSync(descriptor)))
            })
            : files.open(opened, options)
      }))
    ),
    BunFileSystem.layer
  ))

live("a close of worker.log that the system refuses does not stop the worker: the line of a failed sync is written, and the completion record follows", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nexit 0` })
    yield* fs.writeFileString(join(staged.bin, "sync"), "#!/bin/sh\necho refused >&2\nexit 1\n")
    const log = join(staged.raw, "worker.log")
    const record = yield* workerOn(staged, { files: whereTheCloseOfOneFileIsRefused(log) })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0 })
    expect(yield* completionOf(staged)).toEqual(record)
    expect((yield* fs.readFileString(log)).trim().split("\n").map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
      `Unable to synchronize run output (sync -f ${staged.root}): refused`,
      `Unable to synchronize run output (sync ${staged.root}): refused`,
      `Unable to synchronize run output (sync -f ${staged.root}): refused`,
      `Unable to synchronize run output (sync ${staged.root}): refused`
    ])
  }), 20_000)

live("a close of worker.log that the system refuses does not keep the worker from its exit at the end of the grace period", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: ({ root }) => `cat >/dev/null\n${SESSION}\ntrap 'sleep 1; exit 0' TERM\n: > '${root}/ready'\nsleep 20 & wait` })
    const received = yield* Deferred.make<StopSignal>()
    const exits: Array<number> = []
    const worker = yield* Effect.forkChild(
      workerOn(staged, {
        stop: stopOn(received),
        limits: { grace: 300, exit: (code) => exits.push(code) },
        files: whereTheCloseOfOneFileIsRefused(join(staged.raw, "worker.log"))
      })
    )
    yield* untilThere(join(staged.root, "ready"))
    yield* Deferred.succeed(received, "SIGTERM")
    const record = yield* Fiber.join(worker)
    expect(exits).toEqual([1])
    expect(record).toMatchObject({ state: "finished", end: "cancelled" })
    expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain(" The grace period ended before the worker finished. The worker exits now.\n")
  }), 20_000)

live("a close of worker.log that the system refuses does not stop the worker that records a failed harness call: the completion record has the failure", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => `cat >/dev/null\n${SESSION}\nexit 0` })
    yield* fs.remove(join(staged.root, "prompt.txt"))
    const log = join(staged.raw, "worker.log")
    const record = yield* workerOn(staged, { files: whereTheCloseOfOneFileIsRefused(log) })
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: null })
    expect(record.error).toBe(`ENOENT: no such file or directory, open '${join(staged.root, "prompt.txt")}'`)
    expect(yield* fs.readFileString(log)).toContain(` ${record.error}\n`)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a harness that the system cannot start is recorded as unavailable in the words of the system, and the worker completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    yield* fs.remove(join(staged.bin, "opencode"))
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: null })
    expect(record.error).toBe('Harness unavailable: Executable not found in $PATH: "opencode"')
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a character that the export command writes in two parts is one character in the session file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) =>
        `if [ "$1" = "export" ]; then printf '{"text":"\\360\\237'; sleep 0.3; printf '\\232\\200"}\\n'; exit 0; fi\ncat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'`
    })
    yield* openCodeSessions(staged.root, ["ses_split"])
    yield* workerOn(staged)
    expect(yield* fs.readFileString(join(staged.raw, "sessions/ses_split.json"))).toBe('{"text":"\u{1F680}"}\n')
  }), 20_000)

live("the worker does not wait for a redaction pass that is stuck in one file: it writes its record at the limit and says that the pass stopped", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    const stuck = join(staged.raw, "stuck.txt")
    yield* fs.makeDirectory(staged.raw, { recursive: true })
    yield* fs.writeFileString(join(staged.raw, "a-first.txt"), `${FIXTURE_KEY}\n`)
    yield* fs.writeFileString(stuck, `${FIXTURE_KEY}\n`)
    const job = { ...staged.job, deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { milliseconds: 1500 })) }
    yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify(job))
    const neverReadsOneFile = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({ ...files, readFile: (path: string) => isThisFile(path, stuck) ? Effect.never : files.readFile(path) }))
    )
    const started = yield* Clock.currentTimeMillis
    const record = yield* workerOn(staged, { limits: { grace: 1000 }, files: Layer.provide(neverReadsOneFile, BunFileSystem.layer) })
    const took = (yield* Clock.currentTimeMillis) - started
    expect(took).toBeGreaterThanOrEqual(1000)
    expect(took).toBeLessThan(6000)
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "timeout", error: "Stopped during source preparation" })
    expect(record.omitted).toEqual([{ path: ".", reason: "Worker redaction pass stopped at the time limit; the collector redacts again before it packages" }])
    expect(record.redactions).toBeUndefined()
    expect(yield* fs.readFileString(join(staged.raw, "a-first.txt"))).toBe("[REDACTED]\n")
    expect(yield* fs.readFileString(stuck)).toBe(`${FIXTURE_KEY}\n`)
    expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain("Output redaction stopped at the time limit.")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("the entry prints the run and its status and exits with 0, and a root that it cannot write ends it with the words of the system and 1", () =>
  Effect.gen(function*() {
    const subprocess = yield* Subprocess
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'` })
    const env = { PATH: `${staged.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, OPENROUTER_API_KEY: FIXTURE_KEY }
    const done = yield* subprocess.run([process.execPath, WORKER_ENTRY, "--unknown", "--root", staged.root], { env, cwd: staged.root })
    expect({ code: exitCode(done.ending), stdout: done.stdout, stderr: done.stderr }).toEqual({ code: 0, stdout: `{"id":"${staged.job.record.id}","status":"succeeded"}\n`, stderr: "" })
    expect(yield* completionOf(staged)).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    const absent = join(staged.root, "no-such-root")
    const refused = yield* subprocess.run([process.execPath, WORKER_ENTRY, "--root", absent], { env, cwd: staged.root })
    expect({ code: exitCode(refused.ending), stdout: refused.stdout, stderr: refused.stderr }).toEqual({
      code: 1,
      stdout: "",
      stderr: `ENOENT: no such file or directory, open '${join(absent, "worker.pid")}'\n`
    })
  }), 30_000)

live("the worker process exits while an abandoned redaction pass is still running", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const subprocess = yield* Subprocess
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    const neverRead = join(staged.raw, "never-read.txt")
    const proof = join(staged.root, "proof-of-the-read.txt")
    yield* fs.makeDirectory(staged.raw, { recursive: true })
    yield* fs.writeFileString(neverRead, `${FIXTURE_KEY}\n`)
    const job = { ...staged.job, deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { milliseconds: 1500 })) }
    yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify(job))
    const env = { PATH: `${staged.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, OPENROUTER_API_KEY: FIXTURE_KEY }
    const command = [process.execPath, ENTRY_WITH_A_READ_THAT_NEVER_ENDS, "--never-read", neverRead, "--proof", proof, "--root", staged.root] as const
    const done = yield* subprocess.run(command, { env, cwd: staged.root, timeout: 15_000 })
    expect({ cutoff: done.cutoff, code: exitCode(done.ending), stdout: done.stdout, stderr: done.stderr }).toEqual({
      cutoff: "none",
      code: 0,
      stdout: `{"id":"${staged.job.record.id}","status":"failed"}\n`,
      stderr: ""
    })
    const lines = (yield* fs.readFileString(proof)).trim().split("\n")
    expect([...new Set(lines)]).toEqual(["reading"])
    expect(yield* fs.readFileString(neverRead)).toBe(`${FIXTURE_KEY}\n`)
    const complete = objectIn(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(complete.omitted).toEqual([{ path: ".", reason: "Worker redaction pass stopped at the time limit; the collector redacts again before it packages" }])
  }), 40_000)

const CODEX_THREAD = `echo '{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}'`

const modeOf = Effect.fn("modeOf")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.stat(path)).mode & 0o777
})

const openCodeSessions = Effect.fn("openCodeSessions")(function*(root: string, ids: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const directory = join(root, "state/home/.local/share/opencode")
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* Effect.sync(() => {
    const database = new Database(join(directory, "opencode.db"))
    database.exec("CREATE TABLE session (id TEXT); CREATE TABLE part (data TEXT)")
    for (const id of ids) database.query("INSERT INTO session (id) VALUES (?)").run(id)
    database.close()
  })
})

live("a key that arrives in two chunks never reaches the log", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const halves = `"\${OPENROUTER_API_KEY:0:10}"; sleep 0.4; printf '%s\\n' "\${OPENROUTER_API_KEY:10} end"`
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\nprintf 'split %s' ${halves}\n{ printf 'split %s' ${halves}; } >&2\necho '# Report' > '${raw}/report.md'`
    })
    const record = yield* workerOn(staged)
    const transcript = yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))
    const errors = yield* fs.readFileString(join(staged.raw, "stderr.log"))
    expect(transcript).toBe('{"type":"text","sessionID":"ses_test"}\nsplit [REDACTED] end\n')
    expect(errors).toBe("split [REDACTED] end\n")
    expect(`${transcript}${errors}`).not.toContain(FIXTURE_KEY.slice(0, 10))
    expect(record.redactions).toBe(2)
    expect(record.status).toBe("succeeded")
  }), 20_000)

live("descendants that hold the output pipes do not keep the invocation open", () =>
  Effect.gen(function*() {
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nsleep 30 &\nexit 0`
    })
    const started = yield* Clock.currentTimeMillis
    const record = yield* workerOn(staged)
    expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(10_000)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0, session_id: "ses_test" })
  }), 20_000)

live("a last write that the system refuses ends the worker in the words of the system, without a completion record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ root, raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nmkdir '${root}/outputs/usage.yml'`
    })
    const failure = yield* Effect.flip(workerOn(staged, { limits: { exit: () => {} } }))
    expect(failure.message).toBe(`EISDIR: illegal operation on a directory, open '${join(staged.job.output_dir, "usage.yml")}'`)
    expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "run.json")))).toMatchObject({ state: "running", status: "pending" })
  }), 20_000)

live("an exported session is written as the harness printed it, with a leading byte order mark", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) =>
        `if [ "$1" = "export" ]; then printf '\\357\\273\\277{"id":"%s"}\\n' "$2"; exit 0; fi\ncat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'`
    })
    yield* openCodeSessions(staged.root, ["ses_marked"])
    const record = yield* workerOn(staged)
    const exported = join(staged.raw, "sessions/ses_marked.json")
    expect([...(yield* fs.readFile(exported))]).toEqual([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"id":"ses_marked"}\n')])
    expect(yield* modeOf(exported)).toBe(0o600)
    expect(record.omitted).toEqual([])
    expect(record.usage).toEqual({
      input_tokens: null,
      uncached_input_tokens: null,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: null,
      reasoning_output_tokens: null,
      cost_usd: null,
      cost_provenance: "unavailable"
    })
  }), 20_000)

const ROLLOUT = [
  '{"type":"session_meta","payload":{"id":"0199c0de-0000-7000-8000-00000000e902","model":"gpt-example"}}',
  '{"type":"token_usage_record","payload":{"response_id":"resp_1","usage":{"input_tokens":1000,"cached_input_tokens":200,"output_tokens":100}}}'
]

const codexRun = stagedRun({
  harness: "codex",
  afterVersion: ({ raw }) =>
    `cat >/dev/null\n${CODEX_THREAD}\nmkdir -p "$CODEX_HOME/sessions"\nprintf '%s\\n' ${ROLLOUT.map((line) => `'${line}'`).join(" ")} > "$CODEX_HOME/sessions/rollout-a.jsonl"\necho '# Report' > '${raw}/report.md'`
})

const networkAnswers = (answer: () => Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const requests: Array<{ readonly url: string; readonly timed: boolean }> = []
      const answered = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
        requests.push({ url: String(input), timed: init?.signal instanceof AbortSignal })
        return answer()
      }
      const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(answered, { preconnect: fetch.preconnect }))
      return { requests, spy }
    }),
    ({ spy }) => Effect.sync(() => spy.mockRestore())
  )

const catalog = (pricing: Readonly<Record<string, string>>) => () =>
  Promise.resolve(Response.json({ data: [{ id: "vendor/other", pricing: { prompt: "9", completion: "9" } }, { id: "gpt-example", pricing }] }))

const TOKENS_OF_THE_ROLLOUT = {
  input_tokens: 1000,
  uncached_input_tokens: 800,
  cached_input_tokens: 200,
  cache_write_input_tokens: null,
  output_tokens: 100,
  reasoning_output_tokens: null
}

const TOKENS_WITHOUT_A_PRICE = {
  ...TOKENS_OF_THE_ROLLOUT,
  cost_usd: null,
  cost_provenance: "Codex native response tokens; no cost estimate: the price table has no price for the model ID gpt-example"
}

live("a Codex run with a model that the price table does not hold has its native tokens and no cost, its usage says why, and the worker makes no request to the network and keeps no price file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { requests } = yield* networkAnswers(catalog({ prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000005" }))
    const staged = yield* codexRun
    const record = yield* workerOn(staged)
    expect(requests).toEqual([])
    expect(record.usage).toEqual(TOKENS_WITHOUT_A_PRICE)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", harness: { name: "codex", provider: "openai", auth: "api-key" } })
    expect(yield* fs.exists(join(staged.raw, "pricing.json"))).toBe(false)
    expect(yield* fs.readFileString(join(staged.job.output_dir, "usage.yml"))).toContain("cost_usd: null\n")
    expect(yield* fs.readFileString(join(staged.job.output_dir, "run.yml"))).toContain("harness:\n  name: codex\n  model: gpt-example\n  provider: openai\n  auth: api-key\n  version: 1.19.3\n")
  }), 20_000)

for (const [title, answer] of [
  ["a catalog that prices the model", catalog({ prompt: "0.000002", completion: "0.00001" })],
  ["a request that fails", () => Promise.reject(new Error("offline"))],
  ["an answer that is not a success", () => Promise.resolve(new Response("unavailable", { status: 503 }))],
  ["an answer that is not JSON", () => Promise.resolve(new Response("<html>"))],
  ["a catalog without the model", () => Promise.resolve(Response.json({ data: [{ id: "vendor/other", pricing: { prompt: "1", completion: "1" } }] }))],
  ["a price that is not a number", catalog({ prompt: "free", completion: "0.00001" })],
  ["a negative price", catalog({ prompt: "0.000002", completion: "-1" })]
] as const) {
  live(`the usage of a Codex run does not depend on what the network would answer: ${title}`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { requests } = yield* networkAnswers(answer)
      const staged = yield* codexRun
      const record = yield* workerOn(staged)
      expect(requests).toEqual([])
      expect(record.usage).toEqual(TOKENS_WITHOUT_A_PRICE)
      expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(yield* fs.exists(join(staged.raw, "pricing.json"))).toBe(false)
    }), 20_000)
}

live("a run of the bundled Pareto profile on Codex with another model than its review defaults keeps its tokens and gets no cost, and no price is looked up", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { requests } = yield* networkAnswers(catalog({ prompt: "0.000002", completion: "0.00001" }))
    const staged = yield* codexRun
    const profiles = yield* catalogAt(bundledProfiles)
    yield* fs.remove(staged.job.profile_dir, { recursive: true })
    yield* profiles.stage(yield* profiles.load("v2/pareto", "codex"), staged.job.profile_dir)
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.usage).toEqual(TOKENS_WITHOUT_A_PRICE)
    expect(requests).toEqual([])
    expect(yield* fs.exists(join(staged.raw, "pricing.json"))).toBe(false)
  }), 20_000)

const ROUTE_VARIABLES = [["opencode", "OPENROUTER_API_KEY"], ["codex", "CODEX_API_KEY"], ["claude-code", "ANTHROPIC_API_KEY"]] as const

const CREDENTIAL_NAMES = `env | cut -d= -f1 | grep -E 'KEY|TOKEN|SECRET|AUTH' | sort | tr '\\n' ' '`

for (const [harness, variable] of ROUTE_VARIABLES) {
  live(`a ${harness} run without ${variable} ends as failed with the name of the variable, also when the worker holds the key of another route`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const ofOtherRoutes = Object.fromEntries(ROUTE_VARIABLES.flatMap(([, other]) => other === variable ? [] : [[other, FIXTURE_KEY]]))
      for (const credentials of [{}, ofOtherRoutes]) {
        const staged = yield* stagedRun({ harness, afterVersion: ({ raw }) => `echo started > '${raw}/started.txt'` })
        const record = yield* workerOn(staged, { credentials })
        expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", error: `${variable} is required`, started_at: null })
        expect(yield* fs.exists(join(staged.raw, "started.txt"))).toBe(false)
      }
    }), 20_000)

  live(`the ${harness} harness is started with ${variable} as its one credential, whatever else the environment of the worker holds`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* stagedRun({
        harness,
        afterVersion: ({ root, raw }) =>
          `cat >/dev/null\n${CREDENTIAL_NAMES} > '${root}/names.txt'\nprintf '%s' "$${variable}" | wc -c > '${root}/length.txt'\necho '# Report' > '${raw}/report.md'`
      })
      const ofTheWorker = {
        OPENROUTER_API_KEY: "key-of-openrouter",
        CODEX_API_KEY: "key-of-openai",
        OPENAI_API_KEY: "key-of-the-host",
        ANTHROPIC_API_KEY: "key-of-anthropic",
        ANTHROPIC_AUTH_TOKEN: "bearer-of-a-gateway",
        MODAL_TOKEN_SECRET: "as-of-modal"
      }
      const record = yield* workerOn(staged, { credentials: { ...ofTheWorker, [variable]: FIXTURE_KEY } })
      expect(record.status).toBe("succeeded")
      expect(yield* fs.readFileString(join(staged.root, "names.txt"))).toBe(`${variable} `)
      expect((yield* fs.readFileString(join(staged.root, "length.txt"))).trim()).toBe(String(FIXTURE_KEY.length))
    }), 20_000)
}

for (const harness of ["opencode"] as const) {
  live(`a ${harness} run whose record holds an auth mode without a route ends as failed with the sentence of the route table, also when the worker holds the key of every route, and the harness is not started`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const ofEveryRoute = Object.fromEntries(ROUTE_VARIABLES.map(([, name]) => [name, FIXTURE_KEY]))
      const staged = yield* stagedRun({ harness, afterVersion: ({ raw }) => `echo started > '${raw}/started.txt'` })
      const asked = { ...staged.job.record.harness, auth: "subscription" as const }
      yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify({ ...staged.job, record: { ...staged.job.record, harness: asked } }))
      const record = yield* workerOn(staged, { credentials: ofEveryRoute })
      expect(record).toMatchObject({
        state: "finished",
        status: "failed",
        end: "error",
        error: `The harness ${harness} does not offer the auth mode subscription. It offers: api-key.`,
        started_at: null
      })
      expect(record.harness).toEqual(asked)
      expect(yield* fs.exists(join(staged.raw, "started.txt"))).toBe(false)
    }), 20_000)
}

const SUBSCRIPTION_TOKEN = "subscription-token-without-a-known-shape"

const CLAUDE_SESSION = "c1a0de00-0000-4000-8000-0000000c0de2"

const SUBSCRIPTION_ESTIMATE =
  "Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code latest cumulative result.total_cost_usd per session; estimate"

live("a Claude Code run on a subscription without CLAUDE_CODE_OAUTH_TOKEN ends as failed with the name of the variable, also when the worker holds an Anthropic API key, and the harness is not started", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    for (const credentials of [{}, { ANTHROPIC_API_KEY: FIXTURE_KEY, ANTHROPIC_AUTH_TOKEN: FIXTURE_KEY }, { CLAUDE_CODE_OAUTH_TOKEN: "" }]) {
      const staged = yield* stagedRun({ harness: "claude-code", auth: "subscription", afterVersion: ({ raw }) => `echo started > '${raw}/started.txt'` })
      const record = yield* workerOn(staged, { credentials })
      expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", error: "CLAUDE_CODE_OAUTH_TOKEN is required", started_at: null })
      expect(record.harness).toMatchObject({ provider: "anthropic", auth: "subscription" })
      expect(yield* fs.exists(join(staged.raw, "started.txt"))).toBe(false)
    }
  }), 20_000)

const textsOfFilesBelow = Effect.fn("textsOfFilesBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const texts: Array<string> = []
  for (const name of yield* fs.readDirectory(directory, { recursive: true })) {
    if ((yield* fs.lstat(join(directory, name))).type === "File") texts.push(yield* fs.readFileString(join(directory, name)))
  }
  return texts.join("\n")
})

live("a Claude Code run on a subscription starts the harness with CLAUDE_CODE_OAUTH_TOKEN as its one credential, and the token that the harness prints and writes is in no output of the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      harness: "claude-code",
      auth: "subscription",
      afterVersion: ({ root, raw }) =>
        [
          "cat >/dev/null",
          `${CREDENTIAL_NAMES} > '${root}/names.txt'`,
          `echo '{"type":"system","session_id":"${CLAUDE_SESSION}"}'`,
          `printf 'token %s end\\n' "$CLAUDE_CODE_OAUTH_TOKEN"`,
          `printf 'token %s end\\n' "$CLAUDE_CODE_OAUTH_TOKEN" >&2`,
          `printf '%s\\n' "$CLAUDE_CODE_OAUTH_TOKEN" > '${raw}/note.txt'`,
          `mkdir -p "$CLAUDE_CONFIG_DIR/projects"`,
          `printf '{"token":"%s"}\\n' "$CLAUDE_CODE_OAUTH_TOKEN" > "$CLAUDE_CONFIG_DIR/projects/session.jsonl"`,
          `printf '# Report\\n%s\\n' "$CLAUDE_CODE_OAUTH_TOKEN" > '${raw}/report.md'`,
          `echo '{"type":"result","session_id":"${CLAUDE_SESSION}","total_cost_usd":0.5,"usage":{"input_tokens":6,"output_tokens":3}}'`
        ].join("\n")
    })
    const ofTheWorker = { OPENROUTER_API_KEY: "key-of-openrouter", ANTHROPIC_API_KEY: "key-of-anthropic", ANTHROPIC_AUTH_TOKEN: "bearer-of-a-gateway", ANTHROPIC_BASE_URL: "https://gateway.invalid" }
    const record = yield* workerOn(staged, { credentials: { ...ofTheWorker, CLAUDE_CODE_OAUTH_TOKEN: SUBSCRIPTION_TOKEN } })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", session_id: CLAUDE_SESSION })
    expect(record.harness).toMatchObject({ name: "claude-code", provider: "anthropic", auth: "subscription" })
    expect(yield* fs.readFileString(join(staged.root, "names.txt"))).toBe("CLAUDE_CODE_OAUTH_TOKEN ")
    expect((yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).split("\n")[1]).toBe("token [REDACTED] end")
    expect(yield* fs.readFileString(join(staged.raw, "stderr.log"))).toBe("token [REDACTED] end\n")
    expect(yield* fs.readFileString(join(staged.raw, "note.txt"))).toBe("[REDACTED]\n")
    expect(yield* fs.readFileString(join(staged.raw, "report.md"))).toBe("# Report\n[REDACTED]\n")
    expect(yield* fs.readFileString(join(staged.raw, "sessions/session.jsonl"))).toBe('{"token":"[REDACTED]"}\n')
    const stored = `${yield* textsOfFilesBelow(staged.job.output_dir)}\n${yield* fs.readFileString(join(staged.root, "complete.json"))}\n${JSON.stringify(record)}`
    expect(stored).not.toContain(SUBSCRIPTION_TOKEN)
    expect(record.usage).toEqual({
      input_tokens: 6,
      uncached_input_tokens: 6,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: 3,
      reasoning_output_tokens: null,
      cost_usd: 0.5,
      cost_provenance: SUBSCRIPTION_ESTIMATE
    })
    expect(yield* fs.readFileString(join(staged.job.output_dir, "usage.yml"))).toContain("cost_usd: 0.5\n")
    expect(yield* fs.readFileString(join(staged.job.output_dir, "run.yml"))).toContain("  provider: anthropic\n  auth: subscription\n")
  }), 20_000)

const SESSION_STARTS = {
  opencode: SESSION,
  codex: CODEX_THREAD,
  "claude-code": `echo '{"type":"system","session_id":"${CLAUDE_SESSION}"}'`
} as const

const LINKING_SEEN = `{ printenv FOUNDRY_DYNAMIC_TEST_LINKING || echo unset; }`

for (const [harness, variable] of ROUTE_VARIABLES) {
  live(`the ${harness} harness runs its version check, its first call and its continuation with the dynamic test linking of Forge switched off, also when the worker holds another value`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* stagedRun({
        harness,
        afterVersion: ({ root, raw }) =>
          ["cat >/dev/null", SESSION_STARTS[harness], `if [ -s '${root}/linking.txt' ]; then ${reportIn(raw)}; fi`, `${LINKING_SEEN} >> '${root}/linking.txt'`].join("\n")
      })
      const started: Array<{ readonly command: ReadonlyArray<string>; readonly env: Readonly<Record<string, string | undefined>> | undefined }> = []
      const record = yield* workerOn(staged, { credentials: { [variable]: FIXTURE_KEY, FOUNDRY_DYNAMIC_TEST_LINKING: "true" }, spawned: (spawn) => started.push(spawn) })
      expect(record).toMatchObject({ status: "succeeded", continuation: { initial_exit_code: 0, exit_code: 0, report_after: true } })
      const calls = started.filter((spawn) => spawn.command[0] === adapterOf(harness).executable)
      expect(calls.map((spawn) => [spawn.command[1] === "--version" ? "version check" : "call", spawn.env?.["FOUNDRY_DYNAMIC_TEST_LINKING"]])).toEqual([
        ["version check", "false"],
        ["call", "false"],
        ["call", "false"]
      ])
      expect(yield* fs.readFileString(join(staged.root, "linking.txt"))).toBe("false\nfalse\n")
    }), 20_000)
}

const LOGIN = chatGptLogin({ refreshedAt: "2026-12-03T11:00:00.000Z" })

const LOGIN_BELOW_ROOT = "state/home/.codex/auth.json"

const CHATGPT_USAGE = { ...TOKENS_OF_THE_ROLLOUT, cost_usd: null, cost_provenance: "ChatGPT subscription; no charge per token; token counts from the native rollouts." }

const quoted = (values: Readonly<Record<string, string>>): string => Object.values(values).map((value) => `'${value}'`).join(" ")

const printedEverywhere = (tokens: Readonly<Record<string, string>>, raw: string, name: string): ReadonlyArray<string> => [
  `printf 'tokens %s %s %s %s end\\n' ${quoted(tokens)}`,
  `printf 'tokens %s %s %s %s end\\n' ${quoted(tokens)} >&2`,
  `printf '%s\\n' ${quoted(tokens)} > '${raw}/${name}.txt'`,
  `printf '{"token":"%s"}\\n' ${quoted(tokens)} > "$CODEX_HOME/sessions/${name}.jsonl"`
]

const codexOnChatGpt = (behaviour: (place: { readonly root: string; readonly raw: string }) => ReadonlyArray<string>) =>
  stagedRun({
    harness: "codex",
    auth: "subscription",
    afterVersion: (place) =>
      [
        "cat >/dev/null",
        CODEX_THREAD,
        `mkdir -p "$CODEX_HOME/sessions"`,
        `printf '%s\\n' ${ROLLOUT.map((line) => `'${line}'`).join(" ")} > "$CODEX_HOME/sessions/rollout-a.jsonl"`,
        ...behaviour(place),
        `echo '# Report' > '${place.raw}/report.md'`
      ].join("\n")
  })

const withLogin = { credentials: { [LOGIN_VARIABLE]: LOGIN, CODEX_API_KEY: "key-of-openai", OPENAI_API_KEY: "key-of-the-host", OPENROUTER_API_KEY: "key-of-openrouter" } }

const everythingKeptOf = Effect.fn("everythingKeptOf")(function*(staged: StagedRun) {
  const fs = yield* FileSystem.FileSystem
  const records = yield* Effect.forEach(["complete.json", "run.json"], (name) => fs.readFileString(join(staged.root, name)), { concurrency: 1 })
  return `${yield* textsOfFilesBelow(staged.job.output_dir)}\n${records.join("\n")}`
})

const namedAuthJsonBelow = Effect.fn("namedAuthJsonBelow")(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  return (yield* fs.readDirectory(directory, { recursive: true })).filter((name) => name.endsWith("auth.json"))
})

const isAbsent = (path: string) => Effect.map(Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.result(fs.lstat(path))), Result.isFailure)

const syncThatLooksFor = (staged: StagedRun, path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.writeFileString(
      join(staged.bin, "sync"),
      `#!/bin/sh\nif [ -e '${path}' ] || [ -L '${path}' ]; then echo there; else echo gone; fi >> '${staged.root}/login-at-sync.txt'\n[ -e '${staged.root}/complete.json' ] && echo complete >> '${staged.root}/login-at-sync.txt'\necho "$*" >> '${staged.syncCalls}'\n`
    ))

live("a Codex run on a subscription without ULTRAFUZZ_CODEX_AUTH_JSON ends as failed with the name of the variable, also when the worker holds an OpenAI API key, and the harness is not started", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    for (const credentials of [{}, { CODEX_API_KEY: FIXTURE_KEY, OPENAI_API_KEY: FIXTURE_KEY }, { [LOGIN_VARIABLE]: "" }]) {
      const staged = yield* codexOnChatGpt(({ raw }) => [`echo started > '${raw}/started.txt'`])
      const record = yield* workerOn(staged, { credentials })
      expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", error: "ULTRAFUZZ_CODEX_AUTH_JSON is required", started_at: null })
      expect(record.harness).toMatchObject({ provider: "openai", auth: "subscription" })
      expect(record.omitted).toEqual([])
      expect(yield* fs.exists(join(staged.raw, "started.txt"))).toBe(false)
      expect(yield* namedAuthJsonBelow(staged.root)).toEqual([])
    }
  }), 20_000)

live("a Codex run on a subscription starts the harness with the login as auth.json of its home, for the owner alone, and with no credential in its environment, and the file is gone before the first sync and the completion record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* codexOnChatGpt(({ root }) => [
      `${CREDENTIAL_NAMES} > '${root}/names.txt'`,
      `stat -c '%a %u' "$CODEX_HOME/auth.json" > '${root}/mode.txt'`,
      `cmp -s "$CODEX_HOME/auth.json" '${root}/expected.json' && echo same > '${root}/same.txt'`,
      `grep -c 'forced_login_method = "chatgpt"' "$CODEX_HOME/config.toml" > '${root}/forced.txt'`,
      `ls '${root}/outputs/raw/profile/installed/codex' > '${root}/snapshot.txt'`
    ])
    yield* fs.writeFileString(join(staged.root, "expected.json"), LOGIN)
    yield* syncThatLooksFor(staged, join(staged.root, LOGIN_BELOW_ROOT))
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", omitted: [] })
    expect(record.harness).toMatchObject({ name: "codex", provider: "openai", auth: "subscription" })
    expect(yield* fs.readFileString(join(staged.root, "names.txt"))).toBe("")
    expect(yield* fs.readFileString(join(staged.root, "mode.txt"))).toBe(`600 ${process.getuid?.()}\n`)
    expect(yield* fs.readFileString(join(staged.root, "same.txt"))).toBe("same\n")
    expect(yield* fs.readFileString(join(staged.root, "forced.txt"))).toBe("1\n")
    expect(yield* fs.readFileString(join(staged.root, "snapshot.txt"))).toBe("config.toml\n")
    expect(yield* fs.readFileString(join(staged.root, "login-at-sync.txt"))).toBe("gone\ngone\ngone\ncomplete\ngone\ncomplete\n")
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
    expect(yield* namedAuthJsonBelow(staged.root)).toEqual([])
    expect(yield* completionOf(staged)).toEqual(record)
    expect(record.usage).toEqual(CHATGPT_USAGE)
    expect(yield* fs.readFileString(join(staged.job.output_dir, "usage.yml"))).toContain("cost_usd: null\n")
    expect(yield* fs.readFileString(join(staged.job.output_dir, "run.yml"))).toContain("  provider: openai\n  auth: subscription\n")
  }), 20_000)

live("every token value of the login that a Codex run on a subscription prints and writes is replaced in the transcript, the error output, the record, the exported sessions and the package, and no auth.json is in the outputs or the package", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* codexOnChatGpt(({ raw }) => [
      ...printedEverywhere(LOGIN_TOKENS, raw, "printed"),
      `cat "$CODEX_HOME/auth.json"`,
      `echo "the harness failed with ${LOGIN_TOKENS.refresh_token}" >&2`,
      `echo '# Report' > '${raw}/report.md'`,
      "exit 3"
    ])
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "error", exit_code: 3 })
    const fourReplaced = "tokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] end\n"
    const loginWithoutTokens = chatGptLogin({ refreshedAt: "2026-12-03T11:00:00.000Z", tokens: Object.fromEntries(Object.keys(LOGIN_TOKENS).map((name) => [name, "[REDACTED]"])) })
    expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(`{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}\n${fourReplaced}${loginWithoutTokens}`)
    expect(yield* fs.readFileString(join(staged.raw, "stderr.log"))).toBe(`${fourReplaced}the harness failed with [REDACTED]\n`)
    expect(yield* fs.readFileString(join(staged.raw, "printed.txt"))).toBe("[REDACTED]\n".repeat(4))
    expect(yield* fs.readFileString(join(staged.raw, "sessions/printed.jsonl"))).toBe('{"token":"[REDACTED]"}\n'.repeat(4))
    const kept = `${yield* everythingKeptOf(staged)}\n${JSON.stringify(record)}`
    expect(Object.values(LOGIN_TOKENS).filter((token) => kept.includes(token))).toEqual([])
    expect(yield* namedAuthJsonBelow(staged.job.output_dir)).toEqual([])
    const destination = join(staged.root, "package")
    yield* packaged({ source: staged.job.output_dir, destination, record })
    expect(yield* namedAuthJsonBelow(destination)).toEqual([])
    const inThePackage = yield* textsOfFilesBelow(destination)
    expect(Object.values(LOGIN_TOKENS).filter((token) => inThePackage.includes(token))).toEqual([])
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
  }), 20_000)

live("a harness that writes new tokens into auth.json, as a refresh does, leaves no old and no new token value in any output, and the file is gone when the run is complete", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const refreshed = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS })
    const staged = yield* codexOnChatGpt(({ root, raw }) => [
      ...printedEverywhere(LOGIN_TOKENS, raw, "before"),
      `cat '${root}/refreshed.json' > "$CODEX_HOME/auth.json"`,
      ...printedEverywhere(REFRESHED_TOKENS, raw, "after"),
      `echo "refused: ${REFRESHED_TOKENS.refresh_token}" >&2`,
      `echo '# Report' > '${raw}/report.md'`,
      "exit 4"
    ])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    const record = yield* workerOn(staged, withLogin)
    yield* fs.remove(join(staged.root, "refreshed.json"))
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "error", exit_code: 4, omitted: [] })
    const fourReplaced = "tokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] end\n"
    expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(`{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}\n${fourReplaced}${fourReplaced}`)
    expect(yield* fs.readFileString(join(staged.raw, "stderr.log"))).toBe(`${fourReplaced}${fourReplaced}refused: [REDACTED]\n`)
    expect(yield* fs.readFileString(join(staged.raw, "after.txt"))).toBe("[REDACTED]\n".repeat(4))
    expect(yield* fs.readFileString(join(staged.raw, "sessions/after.jsonl"))).toBe('{"token":"[REDACTED]"}\n'.repeat(4))
    const kept = `${yield* everythingKeptOf(staged)}\n${JSON.stringify(record)}`
    expect([...Object.values(LOGIN_TOKENS), ...Object.values(REFRESHED_TOKENS)].filter((token) => kept.includes(token))).toEqual([])
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
    expect(yield* namedAuthJsonBelow(staged.root)).toEqual([])
    expect(record.usage).toEqual(CHATGPT_USAGE)
  }), 20_000)

const RecordWithOmissions = Schema.fromJsonString(Schema.Struct({ omitted: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })) }))

live("a link that the harness left at the raw directory after it wrote new tokens into auth.json is not followed: a log with that name behind the link keeps its text, and the record says that the values may remain", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const refreshed = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS })
    const behindTheLink = `not a log of this run: ${REFRESHED_TOKENS.refresh_token}\n`
    const staged = yield* codexOnChatGpt(({ root, raw }) => [
      `cat '${root}/refreshed.json' > "$CODEX_HOME/auth.json"`,
      `mkdir -p '${root}/outside'`,
      `printf '%s' '${behindTheLink.trimEnd()}' > '${root}/outside/transcript.jsonl'`,
      `echo >> '${root}/outside/transcript.jsonl'`,
      `mv '${raw}' '${raw}-moved'`,
      `ln -s '${root}/outside' '${raw}'`,
      "exit 4"
    ])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    yield* Effect.exit(workerOn(staged, withLogin))
    expect(yield* fs.readFileString(join(staged.root, "outside/transcript.jsonl"))).toBe(behindTheLink)
    const stored = Schema.decodeUnknownSync(RecordWithOmissions)(yield* fs.readFileString(join(staged.root, "run.json")))
    expect(stored.omitted.filter((item: { readonly path: string }) => item.path === "raw/transcript.jsonl").map((item: { readonly reason: string }) => item.reason.split(":")[0])).toEqual([
      "Token values that the harness wrote into its login file may remain"
    ])
  }), 20_000)

const THREAD_LINE = '{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}\n'

const NEW_TOKENS_ONLY_OUT_OF_LIVE_LOGS = {
  path: ".",
  reason: "Token values that the harness wrote into its login file are replaced in raw/transcript.jsonl, raw/stderr.log and raw/worker.log only; the collector does not know them"
}

live("a stop that cuts the redaction pass short leaves no token value that the harness wrote into auth.json in the transcript, the error output, the log of the worker or the package, and the record says what the collector does not know", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const refreshed = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS })
    const staged = yield* codexOnChatGpt(({ root, raw }) => [
      `cat '${root}/refreshed.json' > "$CODEX_HOME/auth.json"`,
      ...[LOGIN_TOKENS, REFRESHED_TOKENS].flatMap((tokens) => [`printf 'tokens %s %s %s %s end\\n' ${quoted(tokens)}`, `printf 'tokens %s %s %s %s end\\n' ${quoted(tokens)} >&2`]),
      `echo '# Report' > '${raw}/report.md'`,
      `: > '${root}/ready'`,
      "sleep 30"
    ])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    const received = yield* Deferred.make<StopSignal>()
    const worker = yield* Effect.forkChild(workerOn(staged, { ...withLogin, stop: stopOn(received), limits: { grace: 20, breath: 0, exit: () => {} } }))
    yield* untilThere(join(staged.root, "ready"))
    yield* Deferred.succeed(received, "SIGTERM")
    const record = yield* Fiber.join(worker)
    yield* fs.remove(join(staged.root, "refreshed.json"))
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled" })
    expect(record.omitted).toEqual([EXPORT_STOPPED, REDACTION_STOPPED, NEW_TOKENS_ONLY_OUT_OF_LIVE_LOGS])
    const fourReplaced = "tokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] end\n"
    expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(`${THREAD_LINE}${fourReplaced}${fourReplaced}`)
    expect(yield* fs.readFileString(join(staged.raw, "stderr.log"))).toBe(`${fourReplaced}${fourReplaced}`)
    expect(yield* modeOf(join(staged.raw, "transcript.jsonl"))).toBe(0o644)
    const kept = `${yield* everythingKeptOf(staged)}\n${JSON.stringify(record)}`
    expect([...Object.values(LOGIN_TOKENS), ...Object.values(REFRESHED_TOKENS)].filter((token) => kept.includes(token))).toEqual([])
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
    const destination = join(staged.root, "package")
    yield* packaged({ source: staged.job.output_dir, destination, record, secrets: Object.values(LOGIN_TOKENS) })
    const inThePackage = yield* textsOfFilesBelow(destination)
    expect(Object.values(REFRESHED_TOKENS).filter((token) => inThePackage.includes(token))).toEqual([])
  }), 20_000)

live("a redaction pass that runs to its end on a ChatGPT run whose harness wrote new tokens lists nothing in omitted, and the new token values count among the replacements of the record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const refreshed = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS })
    const staged = yield* codexOnChatGpt(({ root }) => [`cat '${root}/refreshed.json' > "$CODEX_HOME/auth.json"`, `printf 'tokens %s %s %s %s end\\n' ${quoted(REFRESHED_TOKENS)}`])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ status: "succeeded", omitted: [], redactions: 4 })
    expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(`${THREAD_LINE}tokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] end\n`)
  }), 20_000)

live("the transcript of a ChatGPT run is written while the harness runs: its end is held back by the length of the longest token value, not by the length of the login file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const said = "x".repeat(150)
    const staged = yield* codexOnChatGpt(({ root }) => [`echo '${said}'`, `: > '${root}/ready'`, `until [ -e '${root}/go' ]; do sleep 0.05; done`])
    const longest = Math.max(...Object.values(LOGIN_TOKENS).map((token) => token.length))
    const shown = `${THREAD_LINE}${said}\n`.slice(0, 1 - longest)
    expect(Buffer.byteLength(LOGIN)).toBeGreaterThan(`${THREAD_LINE}${said}\n`.length)
    const worker = yield* Effect.forkChild(workerOn(staged, withLogin))
    yield* untilThere(join(staged.root, "ready"))
    const transcript = join(staged.raw, "transcript.jsonl")
    for (let waited = 0; waited < 200 && (yield* fs.readFileString(transcript)).length < shown.length; waited++) yield* Effect.sleep(10)
    const whileTheHarnessRuns = yield* fs.readFileString(transcript)
    yield* fs.writeFileString(join(staged.root, "go"), "")
    const record = yield* Fiber.join(worker)
    expect(whileTheHarnessRuns).toBe(shown)
    expect(record).toMatchObject({ status: "succeeded", omitted: [] })
    expect(yield* fs.readFileString(transcript)).toBe(`${THREAD_LINE}${said}\n`)
  }), 20_000)

const NOT_REGULAR = "it is not a regular file, so it was removed without being read"

const LEFT_AT_THE_PATH: ReadonlyArray<{ readonly title: string; readonly left: (root: string) => ReadonlyArray<string>; readonly reason: string }> = [
  { title: "a named pipe", left: () => [`rm "$CODEX_HOME/auth.json"`, `mkfifo "$CODEX_HOME/auth.json"`], reason: NOT_REGULAR },
  { title: "a symbolic link to another file", left: (root) => [`rm "$CODEX_HOME/auth.json"`, `ln -s '${root}/elsewhere.json' "$CODEX_HOME/auth.json"`], reason: NOT_REGULAR },
  { title: "a symbolic link to nothing", left: (root) => [`rm "$CODEX_HOME/auth.json"`, `ln -s '${root}/nothing.json' "$CODEX_HOME/auth.json"`], reason: NOT_REGULAR },
  {
    title: "a directory with a file in it",
    left: () => [`rm "$CODEX_HOME/auth.json"`, `mkdir "$CODEX_HOME/auth.json"`, `echo kept > "$CODEX_HOME/auth.json/inside.txt"`],
    reason: NOT_REGULAR
  },
  {
    title: "a file of one byte more than 64 KiB",
    left: () => [`head -c 65537 /dev/zero | tr '\\0' 'a' > "$CODEX_HOME/auth.json"`],
    reason: "it is larger than 65536 bytes, so it was removed without being read"
  }
]

const ELSEWHERE_TOKEN = "token-of-a-file-that-is-not-the-login"

for (const { title, left, reason } of LEFT_AT_THE_PATH) {
  live(`${title} at the path of auth.json when the harness ends does not hold up the worker: it is not followed and not read, it is removed and listed in omitted, and the tokens of the login are replaced all the same`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* codexOnChatGpt(({ root, raw }) => [...left(root), ...printedEverywhere(LOGIN_TOKENS, raw, "printed"), `echo 'elsewhere ${ELSEWHERE_TOKEN}'`])
      const elsewhere = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: { access_token: ELSEWHERE_TOKEN } })
      yield* fs.writeFileString(join(staged.root, "elsewhere.json"), elsewhere)
      const record = yield* workerOn(staged, withLogin)
      expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(record.omitted).toEqual([{ path: LOGIN_BELOW_ROOT, reason: `Login file in the run store, not in the outputs: ${reason}` }])
      expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
      expect(yield* fs.readFileString(join(staged.root, "elsewhere.json"))).toBe(elsewhere)
      expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(
        `{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}\ntokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] end\nelsewhere ${ELSEWHERE_TOKEN}\n`
      )
      const kept = yield* everythingKeptOf(staged)
      expect(Object.values(LOGIN_TOKENS).filter((token) => kept.includes(token))).toEqual([])
      expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain(`The login file of the run was not read back: ${reason}\n`)
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

live("a file of exactly 64 KiB at the path of auth.json is read, so the token values in it are replaced, and it is removed without an entry in omitted", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const padded = (text: string): string => text.replace('"auth_mode"', `"padding": "${"p".repeat(64 * 1024 - Buffer.byteLength(text) - 15)}", "auth_mode"`)
    const refreshed = padded(chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS }))
    expect(Buffer.byteLength(refreshed)).toBe(64 * 1024)
    const staged = yield* codexOnChatGpt(({ root }) => [`cat '${root}/refreshed.json' > "$CODEX_HOME/auth.json"`, `echo 'new ${REFRESHED_TOKENS.refresh_token}'`])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ status: "succeeded", omitted: [] })
    expect((yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).split("\n")[1]).toBe("new [REDACTED]")
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
  }), 20_000)

live("a value of the tokens object that the harness wrote is replaced from 8 characters on, and a shorter one is left, so that a short word cannot blank the outputs", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const written = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: { short: "seven77", atTheFloor: "eight888", number: "12345678" } }).replace('"12345678"', "12345678")
    const staged = yield* codexOnChatGpt(({ root }) => [`cat '${root}/written.json' > "$CODEX_HOME/auth.json"`, "echo 'seven77 eight888 12345678'"])
    yield* fs.writeFileString(join(staged.root, "written.json"), written)
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ status: "succeeded", omitted: [] })
    expect((yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).split("\n")[1]).toBe("seven77 [REDACTED] 12345678")
  }), 20_000)

live("a home of Codex that the harness replaced by a link is not followed: the file behind the link is not read and not removed, and the record says so", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* codexOnChatGpt(({ root }) => [`mv "$CODEX_HOME" "$HOME/moved"`, `ln -s '${root}/elsewhere' "$CODEX_HOME"`, `echo 'elsewhere ${ELSEWHERE_TOKEN}'`])
    const elsewhere = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: { access_token: ELSEWHERE_TOKEN } })
    yield* fs.makeDirectory(join(staged.root, "elsewhere"))
    yield* fs.writeFileString(join(staged.root, "elsewhere/auth.json"), elsewhere)
    const record = yield* workerOn(staged, withLogin)
    expect(record.state).toBe("finished")
    expect(record.omitted).toContainEqual({
      path: LOGIN_BELOW_ROOT,
      reason: "Login file in the run store, not in the outputs: its directory was replaced by something that is not a directory, so nothing was read and nothing was removed"
    })
    expect(yield* fs.readFileString(join(staged.root, "elsewhere/auth.json"))).toBe(elsewhere)
    expect((yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).split("\n")[1]).toBe(`elsewhere ${ELSEWHERE_TOKEN}`)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

const homeSwappedBeforeTheRemoval = (root: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (real) => {
        const swap = { done: false }
        const home = join(root, "state/home")
        const moveHomeAndLeaveALink = Effect.orDie(Effect.andThen(real.rename(join(home, ".codex"), join(home, "moved")), real.symlink(join(root, "elsewhere"), join(home, ".codex"))))
        const remove: FileSystem.FileSystem["remove"] = (path, options) =>
          Effect.suspend(() => {
            if (swap.done || !path.endsWith("/auth.json")) return real.remove(path, options)
            swap.done = true
            return Effect.andThen(moveHomeAndLeaveALink, real.remove(path, options))
          })
        return { ...real, remove }
      })
    ),
    BunFileSystem.layer
  ))

live("a home of Codex that a link replaces after the worker looked at it and before the login is removed does not move the removal: the login is removed where it is, and the file behind the link stays", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* codexOnChatGpt(() => ["echo started"])
    const elsewhere = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: { access_token: ELSEWHERE_TOKEN } })
    yield* fs.makeDirectory(join(staged.root, "elsewhere"))
    yield* fs.writeFileString(join(staged.root, "elsewhere/auth.json"), elsewhere)
    const record = yield* workerOn(staged, { ...withLogin, files: homeSwappedBeforeTheRemoval(staged.root) })
    expect(record.state).toBe("finished")
    expect(yield* isAbsent(join(staged.root, "elsewhere/auth.json"))).toBe(false)
    expect(yield* fs.readFileString(join(staged.root, "elsewhere/auth.json"))).toBe(elsewhere)
    expect(yield* isAbsent(join(staged.root, "state/home/moved/auth.json"))).toBe(true)
    expect(record.omitted.filter((item) => item.path === LOGIN_BELOW_ROOT)).toEqual([])
  }), 20_000)

const NOT_WHERE_IT_WAS_WRITTEN = {
  path: LOGIN_BELOW_ROOT,
  reason: "Login file in the run store, not in the outputs: it was not found where it was written, so it may remain in the run store under another name"
}

const MOVED_AWAY: ReadonlyArray<{ readonly title: string; readonly moved: string; readonly remains: string }> = [
  { title: "a home of Codex that the harness moved away", moved: `mv "$CODEX_HOME" "$HOME/moved"`, remains: "state/home/moved/auth.json" },
  { title: "a login file that the harness gave another name", moved: `mv "$CODEX_HOME/auth.json" "$CODEX_HOME/kept.json"`, remains: "state/home/.codex/kept.json" }
]

for (const { title, moved, remains } of MOVED_AWAY) {
  live(`${title} is not searched for: the record lists in omitted that the login file may remain in the run store, and the log of the worker says so`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* codexOnChatGpt(() => [moved])
      const record = yield* workerOn(staged, withLogin)
      expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(record.omitted).toContainEqual(NOT_WHERE_IT_WAS_WRITTEN)
      expect(yield* fs.readFileString(join(staged.root, remains))).toBe(LOGIN)
      expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain(
        "The login file of the run was not read back: it was not found where it was written, so it may remain in the run store under another name\n"
      )
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

const writtenAgainAndAgain = (root: string): string =>
  [
    "turn=0",
    "while [ $turn -lt 100 ]",
    `do cp '${root}/refreshed.json' '${root}/next.json' && mv '${root}/next.json' "$CODEX_HOME/auth.json"`,
    `: > '${root}/written-once'`,
    "sleep 0.05",
    "turn=$((turn + 1))",
    "done"
  ].join("; ")

live("a process of the harness that does not heed the end of its group and writes new tokens into auth.json after the harness ended is ended before the file is taken back, so the file is gone and the new token values are replaced", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const refreshed = chatGptLogin({ refreshedAt: "2026-12-03T12:30:00.000Z", tokens: REFRESHED_TOKENS })
    const staged = yield* codexOnChatGpt(({ root, raw }) => [
      `printf '%s\\n' ${quoted(REFRESHED_TOKENS)} > '${raw}/after.txt'`,
      `( trap '' TERM; ${writtenAgainAndAgain(root)} ) >/dev/null 2>&1 &`,
      `while [ ! -e '${root}/written-once' ]; do sleep 0.01; done`
    ])
    yield* fs.writeFileString(join(staged.root, "refreshed.json"), refreshed)
    const record = yield* workerOn(staged, withLogin)
    yield* Effect.sleep(600)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", omitted: [] })
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
    expect(yield* namedAuthJsonBelow(staged.root)).toEqual([])
    expect(yield* fs.readFileString(join(staged.raw, "after.txt"))).toBe("[REDACTED]\n".repeat(4))
    const kept = yield* everythingKeptOf(staged)
    expect(Object.values(REFRESHED_TOKENS).filter((token) => kept.includes(token))).toEqual([])
  }), 20_000)

live("a worker on a ChatGPT subscription that is killed while the harness runs does not take the login file back: the file stays in the run store, and there is no completion record", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const subprocess = yield* Subprocess
    const staged = yield* codexOnChatGpt(({ root, raw }) => [`echo $$ > '${raw}/harness.pid'`, `: > '${root}/ready'`, "sleep 30"])
    const env = { PATH: `${staged.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, [LOGIN_VARIABLE]: LOGIN }
    const worker = yield* subprocess.spawn([process.execPath, WORKER_ENTRY, "--root", staged.root], { env, cwd: staged.root })
    yield* untilThere(join(staged.root, "ready"))
    const harness = yield* harnessProcess(staged.raw)
    yield* Effect.sync(() => process.kill(worker.pid, "SIGKILL"))
    expect(yield* worker.exited).toEqual({ _tag: "Signaled", signal: "SIGKILL" })
    yield* Effect.sync(() => process.kill(-harness, "SIGKILL"))
    while (isRunning(harness)) yield* Effect.sleep(10)
    expect(yield* fs.readFileString(join(staged.root, LOGIN_BELOW_ROOT))).toBe(LOGIN)
    expect(yield* isThere(join(staged.root, "complete.json"))).toBe(false)
  }), 20_000)

live("a string at any depth of the tokens object that the harness wrote is replaced, in an object and in a list, and a number and a string of fewer than 8 characters are left at any depth", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const tokens = { ...LOGIN_TOKENS, inner: { token: "token-in-an-object", short: "seven77", count: 12345678 }, list: ["token-in-a-list", { deeper: ["token-two-levels-down"] }, null] }
    const written = JSON.stringify({ auth_mode: "chatgpt", tokens, last_refresh: "2026-12-03T12:30:00.000Z", beside: "string-beside-the-tokens" })
    const staged = yield* codexOnChatGpt(({ root }) => [
      `cat '${root}/written.json' > "$CODEX_HOME/auth.json"`,
      "echo 'token-in-an-object seven77 12345678 token-in-a-list token-two-levels-down string-beside-the-tokens'"
    ])
    yield* fs.writeFileString(join(staged.root, "written.json"), written)
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ status: "succeeded", omitted: [] })
    expect((yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).split("\n")[1]).toBe("[REDACTED] seven77 12345678 [REDACTED] [REDACTED] string-beside-the-tokens")
  }), 20_000)

live("a worker on a ChatGPT subscription that ends on a refused heartbeat write, without a completion record, has removed the login file all the same", () =>
  Effect.gen(function*() {
    const staged = yield* codexOnChatGpt(({ root }) => [`until mkdir '${root}/run.json' 2>/dev/null; do rm -f '${root}/run.json'; done`, "sleep 30"])
    const failure = yield* Effect.flip(workerOn(staged, { ...withLogin, limits: { heartbeat: 100 } }))
    expect(failure.message).toMatch(/EISDIR|directory/i)
    expect(yield* isThere(join(staged.root, "complete.json"))).toBe(false)
    expect(yield* isAbsent(join(staged.root, LOGIN_BELOW_ROOT))).toBe(true)
    expect(yield* namedAuthJsonBelow(staged.root)).toEqual([])
  }), 20_000)

const PROVIDER_SHAPED_KEYS = [
  `sk-ant-api03-${"aB3_".repeat(20)}-AA`,
  `sk-ant-oat01-${"Zy9-".repeat(20)}`,
  `sk-proj-${"Qw7_".repeat(30)}`,
  `sk-svcacct-${"Er5-".repeat(30)}`,
  `sk-${"Ty4u".repeat(12)}`
]

live("a provider key of each shape that the harness prints in two parts is in no log and no output file when the run is complete, also when it is not the key of the run", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const [, , keyOfTheRun = ""] = PROVIDER_SHAPED_KEYS
    const [inAFile = ""] = PROVIDER_SHAPED_KEYS
    const inTwoParts = PROVIDER_SHAPED_KEYS.map((key) => `printf 'key %s' '${key.slice(0, 14)}'; sleep 0.2; printf '%s end\\n' '${key.slice(14)}'`).join("; ")
    const staged = yield* stagedRun({
      harness: "codex",
      afterVersion: ({ raw }) =>
        `cat >/dev/null\n${CODEX_THREAD}\n${inTwoParts}\n{ ${inTwoParts}; } >&2\nprintf '%s\\n' '${inAFile}' > '${raw}/note.txt'\necho '# Report' > '${raw}/report.md'`
    })
    const record = yield* workerOn(staged, { credentials: { CODEX_API_KEY: keyOfTheRun } })
    const fiveLines = "key [REDACTED] end\n".repeat(5)
    expect(yield* fs.readFileString(join(staged.raw, "transcript.jsonl"))).toBe(`{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-00000000e902"}\n${fiveLines}`)
    expect(yield* fs.readFileString(join(staged.raw, "stderr.log"))).toBe(fiveLines)
    expect(yield* fs.readFileString(join(staged.raw, "note.txt"))).toBe("[REDACTED]\n")
    expect(record.redactions).toBe(11)
    expect(record.status).toBe("succeeded")
  }), 30_000)

const openCodeRun = (behaviour: (place: { readonly root: string; readonly raw: string }) => string, sources: Readonly<Record<string, string>> = {}) =>
  stagedRun({ afterVersion: (place) => `cat >/dev/null\n${SESSION}\n${behaviour(place)}`, sources })

const reportIn = (raw: string): string => `echo '# Report' > '${raw}/report.md'`

const completionOf = (staged: StagedRun) => Effect.map(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(join(staged.root, "complete.json"))), objectIn)

const textOf = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path))

const isThere = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(path))

const stagedAgain = Effect.fn("stagedAgain")(function*(staged: StagedRun, change: (job: WorkerJob) => void) {
  const fs = yield* FileSystem.FileSystem
  change(staged.job)
  yield* fs.writeFileString(join(staged.root, "job.json"), JSON.stringify(staged.job))
})

const deadlineIn = (milliseconds: number) => Effect.map(DateTime.now, (now) => DateTime.formatIso(DateTime.add(now, { milliseconds })))

const syncThatTakes = (staged: StagedRun, seconds: number) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(join(staged.bin, "sync"), `#!/bin/sh\nsleep ${seconds}\necho "$*" >> '${staged.syncCalls}'\n`))

const syncCallsOf = (staged: StagedRun) => Effect.map(textOf(staged.syncCalls), (calls) => calls.trim().split("\n"))

const flushedAndCommittedTwice = (staged: StagedRun): Array<string> => [`-f ${staged.root}`, staged.root, `-f ${staged.root}`, staged.root]

const EXPORT_STOPPED = { path: "raw/workspace", reason: "Export stopped at the time limit; the workspace stays in the run store" }
const REDACTION_STOPPED = { path: ".", reason: "Worker redaction pass stopped at the time limit; the collector redacts again before it packages" }

const MISSING_REPORT = "report.md is missing or empty"

const runWithoutSession = (behaviour: (place: { readonly root: string; readonly raw: string }) => string) =>
  stagedRun({ afterVersion: (place) => `cat >/dev/null\n${behaviour(place)}` })

const unlessRoot = process.getuid?.() === 0 ? live.skip : live

live("the cutoffs of the first call, of the continuation and of the export are fixed shares of the configured time before one deadline, also for a short run", () =>
  Effect.sync(() => {
    const cutoffs = (start: number, end: number, configuredDuration = end - start) => Result.getOrThrow(deadlines({ start, end, configuredDuration }))
    expect(cutoffs(0, 3600_000)).toEqual({ initial: 1800_000, continuation: 3000_000, export: 3600_000 })
    expect(cutoffs(0, 60_000)).toEqual({ initial: 30_000, continuation: 50_000, export: 60_000 })
    expect(cutoffs(120_000, 3600_000, 3600_000)).toEqual({ initial: 1800_000, continuation: 3000_000, export: 3600_000 })
  }))

live("a missing report gets exactly one continuation in the same session, and the evidence of both calls is kept", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `if [[ "$*" == *"--session ses_test"* ]]; then echo finished > '${raw}/report.md'; fi\necho "$OPENROUTER_API_KEY" >&2`)
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({
      status: "succeeded",
      session_id: "ses_test",
      continuation: { initial_end: "completed", initial_exit_code: 0, exit_code: 0, report_after: true }
    })
    expect((yield* textOf(join(staged.raw, "transcript.jsonl"))).split("ses_test").length - 1).toBe(2)
    expect(yield* textOf(join(staged.raw, "stderr.log"))).not.toContain(FIXTURE_KEY)
    expect(yield* completionOf(staged)).toEqual(record)
    expect(yield* isThere(join(staged.job.output_dir, "run.yml"))).toBe(true)
    expect("continuation_skipped" in record).toBe(false)
  }), 20_000)

live("a key that the worker replaces in prompt.txt is counted for the prompt in the record, and run.yml of the package has that count", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    yield* fs.writeFileString(staged.job.prompt_path, `Use ${FIXTURE_KEY} to read the fork.\nThen forget ${FIXTURE_KEY}.\n`)
    const record = yield* workerOn(staged)
    expect(yield* textOf(join(staged.job.output_dir, "prompt.txt"))).toBe("Use [REDACTED] to read the fork.\nThen forget [REDACTED].\n")
    expect([record.prompt_redactions, record.redactions]).toEqual([2, 2])
    expect((yield* completionOf(staged)).prompt_redactions).toBe(2)
    const destination = join(staged.root, "package")
    yield* packaged({ source: staged.job.output_dir, destination, record })
    const run = parse(yield* textOf(join(destination, "run.yml")))
    expect([run.prompt, run.prompt_redactions]).toEqual(["Use [REDACTED] to read the fork.\nThen forget [REDACTED].\n", 2])
  }), 20_000)

live("a first call that reached its time limit stays in the record after a continuation that completed, and the worker keeps the profile digest that the host made", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `if [[ "$*" == *"--session ses_test"* ]]; then ${reportIn(raw)}; else sleep 30; fi`)
    const deadline = yield* deadlineIn(15 * 60_000 + 1200)
    yield* stagedAgain(staged, (job) => {
      job.deadline_at = deadline
      job.record.executor.timeout_seconds = 1800
      job.record.profile.sha256 = "d".repeat(64)
    })
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ status: "succeeded", end: "completed", exit_code: 0 })
    expect(record.continuation).toMatchObject({ trigger: "missing-report", initial_end: "timeout", initial_exit_code: null, exit_code: 0, report_after: true })
    expect(record.profile.sha256).toBe("d".repeat(64))
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

unlessRoot("one entry that cannot be copied does not end the workspace export, and the record says that it is incomplete", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ raw }) =>
      `mkdir -p notes sealed agents; for i in $(seq 1 30); do echo n > notes/$i.txt; done; echo x > notes/locked.txt; chmod 000 notes/locked.txt; echo y > sealed/inside.txt; chmod 000 sealed; echo plan > agents/plan.md; ${reportIn(raw)}`
    )
    yield* Effect.addFinalizer(() => Effect.forEach(["notes/locked.txt", "sealed"], (name) => Effect.ignore(fs.chmod(join(staged.job.workspace, name), 0o700)), { concurrency: 1 }))
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect((yield* fs.readDirectory(join(staged.raw, "workspace/notes"))).length).toBe(30)
    expect((yield* fs.readDirectory(join(staged.raw, "workspace"))).sort()).toEqual(["agents", "notes"])
    expect(yield* textOf(join(staged.raw, "agents/plan.md"))).toBe("plan\n")
    expect(record.omitted.filter((item) => item.path === "raw/workspace")).toEqual([
      { path: "raw/workspace", reason: "Export incomplete: 2 entries could not be copied; the workspace stays in the run store" }
    ])
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain("Workspace export incomplete; source remains in the run store: 2 entries could not be copied. First error:")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a second missing report ends the run as failed without a third call, and the one continuation message says that a link is not a report", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(() => `echo '{"type":"step_finish","part":{"id":"step","cost":0.02,"tokens":{"input":4,"output":2}}}'`)
    const record = yield* workerOn(staged)
    expect([record.status, record.continuation?.report_after]).toEqual(["failed", false])
    expect((yield* textOf(join(staged.raw, "transcript.jsonl"))).split("ses_test").length - 1).toBe(2)
    expect(yield* textOf(join(staged.raw, "continuation.txt"))).toEndWith(
      "write report.md before time runs out. report.md must be a regular file with the report text, not a link to another file."
    )
  }), 20_000)

const TWENTY_SESSIONS = Array.from({ length: 20 }, (_, index) => `ses_${String(index).padStart(2, "0")}`)

const runWithSlowExports = Effect.fn("runWithSlowExports")(function*(seconds: number) {
  const staged = yield* openCodeRun(({ root, raw }) =>
    `if [ "$1" = "export" ]; then touch '${root}/exporting'; sleep ${seconds}; echo "{\\"id\\":\\"$2\\"}"; exit 0; fi\n${reportIn(raw)}`
  )
  yield* openCodeSessions(staged.root, TWENTY_SESSIONS)
  return staged
})

const NOT_EXPORTED = ["Session export unavailable; native database retained in the run store", "Session export failed; native database retained in the run store"]

const exportedAndSkipped = Effect.fn("exportedAndSkipped")(function*(staged: StagedRun, omitted: ReadonlyArray<{ readonly path: string; readonly reason: string }>) {
  const fs = yield* FileSystem.FileSystem
  const exported = (yield* fs.readDirectory(join(staged.raw, "sessions"))).length
  const skipped = omitted.filter((item) => NOT_EXPORTED.includes(item.reason)).map((item) => item.path)
  return { exported, skipped }
})

live("a stop request during the session export is honoured: the rest is skipped and the completion record is written in time", () =>
  Effect.gen(function*() {
    const staged = yield* runWithSlowExports(0.5)
    const received = yield* Deferred.make<StopSignal>()
    const exits: Array<number> = []
    const worker = yield* Effect.forkChild(workerOn(staged, { stop: stopOn(received), limits: { grace: 6000, exit: (code) => exits.push(code) } }))
    yield* untilThere(join(staged.root, "exporting"))
    const stoppedAt = yield* Clock.currentTimeMillis
    yield* Deferred.succeed(received, "SIGTERM")
    const record = yield* Fiber.join(worker)
    expect(exits).toEqual([])
    expect((yield* Clock.currentTimeMillis) - stoppedAt).toBeLessThan(6000)
    expect(yield* completionOf(staged)).toEqual(record)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", session_id: "ses_test" })
    const { exported, skipped } = yield* exportedAndSkipped(staged, record.omitted)
    expect(exported).toBeGreaterThan(0)
    expect(exported).toBeLessThan(12)
    expect(exported + skipped.length).toBe(20)
    expect(skipped).toContain("raw/sessions/ses_19.json")
  }), 20_000)

live("the marker of a stop request is seen during the session export, for a worker that the signal did not reach", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* runWithSlowExports(0.3)
    const exits: Array<number> = []
    const worker = yield* Effect.forkChild(workerOn(staged, { limits: { grace: 4000, exit: (code) => exits.push(code) } }))
    yield* untilThere(join(staged.root, "exporting"))
    yield* fs.writeFileString(join(staged.root, "cancelled"), "")
    const record = yield* Fiber.join(worker)
    expect(exits).toEqual([])
    expect(yield* completionOf(staged)).toEqual(record)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", exit_code: 0, session_id: "ses_test" })
    const { exported, skipped } = yield* exportedAndSkipped(staged, record.omitted)
    expect(exported).toBeGreaterThan(0)
    expect(exported).toBeLessThan(14)
    expect(exported + skipped.length).toBe(20)
    expect(skipped).toContain("raw/sessions/ses_19.json")
  }), 20_000)

for (const way of ["signal", "marker"] as const) {
  live(`a stop request that comes as a ${way} during the export of the workspace stops the export before all files are copied`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun(({ raw }) => `for i in $(seq 1 400); do echo new > "file-$i.sol"; done; ${reportIn(raw)}`)
      const copied = join(staged.raw, "workspace")
      const received = yield* Deferred.make<StopSignal>()
      const worker = yield* Effect.forkChild(workerOn(staged, { stop: stopOn(received), limits: { grace: 2, breath: 0, exit: () => {} } }))
      yield* untilThere(copied, 0)
      yield* (way === "signal" ? Deferred.succeed(received, "SIGTERM") : fs.writeFileString(join(staged.root, "cancelled"), ""))
      const record = yield* Fiber.join(worker)
      expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled" })
      expect(record.omitted).toContainEqual(EXPORT_STOPPED)
      expect((yield* fs.readDirectory(copied)).length).toBeLessThan(400)
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

live("the logs keep characters outside the Basic Multilingual Plane whole", () =>
  Effect.gen(function*() {
    const rockets = "\u{1F680}".repeat(100)
    const chunks = ["", "a", "ab", "abc"].map((prefix) => `${prefix}${rockets}`)
    const printed = chunks.map((chunk) => `${chunk}\n`).join("")
    const staged = yield* openCodeRun(({ raw }) =>
      `${chunks.map((chunk) => `printf '%s\\n' '${chunk}'; printf '%s\\n' '${chunk}' >&2; sleep 0.15`).join("\n")}\n${reportIn(raw)}`
    )
    expect(FIXTURE_KEY).toHaveLength(25)
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    const transcript = yield* textOf(join(staged.raw, "transcript.jsonl"))
    expect(transcript).not.toContain("�")
    expect(transcript).toBe(`{"type":"text","sessionID":"ses_test"}\n${printed}`)
    expect(yield* textOf(join(staged.raw, "stderr.log"))).toBe(printed)
    expect(record.redactions ?? 0).toBe(0)
  }), 20_000)

live("a stop request during the first call keeps the transcript and gives no continuation, although no report was written", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ root }) => `: > '${root}/ready'\nsleep 20`)
    const received = yield* Deferred.make<StopSignal>()
    const worker = yield* Effect.forkChild(workerOn(staged, { stop: stopOn(received) }))
    yield* untilThere(join(staged.root, "ready"))
    yield* Deferred.succeed(received, "SIGTERM")
    const record = yield* Fiber.join(worker)
    expect([record.end, record.continuation]).toEqual(["cancelled", null])
    expect(record.continuation_skipped).toBe("cancelled")
    expect(yield* isThere(join(staged.raw, "transcript.jsonl"))).toBe(true)
    expect(yield* isThere(join(staged.root, "complete.json"))).toBe(true)
  }), 20_000)

live("a stop marker that is there before the worker starts keeps the harness from being called", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(() => "exit 99")
    yield* fs.writeFileString(join(staged.root, "cancelled"), "")
    const record = yield* workerOn(staged)
    expect([record.end, record.started_at]).toEqual(["cancelled", null])
    expect(yield* isThere(join(staged.root, "worker.pid"))).toBe(true)
    expect(yield* isThere(join(staged.raw, "transcript.jsonl"))).toBe(false)
    expect(yield* isThere(join(staged.root, "complete.json"))).toBe(true)
  }), 20_000)

live("a run that reaches the deadline of its job during the first call ends as a timeout without a continuation, and the transcript so far is kept", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(() => "sleep 20")
    const deadline = yield* deadlineIn(3000)
    yield* stagedAgain(staged, (job) => {
      job.deadline_at = deadline
      job.record.executor.timeout_seconds = 3
    })
    const record = yield* workerOn(staged)
    expect([record.end, record.continuation]).toEqual(["timeout", null])
    expect([record.session_id, record.continuation_skipped]).toEqual(["ses_test", "insufficient-time"])
    expect([record.exit_code, record.error]).toEqual([null, MISSING_REPORT])
    expect(yield* textOf(join(staged.raw, "transcript.jsonl"))).toContain("ses_test")
  }), 20_000)

live("the store is flushed and committed before and after the completion record, and a run without a failure writes no worker.log", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    const record = yield* workerOn(staged)
    expect("continuation_skipped" in record).toBe(false)
    expect(yield* syncCallsOf(staged)).toEqual(flushedAndCommittedTwice(staged))
    expect(yield* isThere(join(staged.raw, "worker.log"))).toBe(false)
  }), 20_000)

live("after the deadline the optional export is skipped and recorded, and each sync keeps its time", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `echo changed > new.sol; echo ${FIXTURE_KEY} > '${raw}/note.txt'; trap 'sleep 2; exit 0' TERM; sleep 20 & wait`)
    yield* syncThatTakes(staged, 0.3)
    const deadline = yield* deadlineIn(3000)
    yield* stagedAgain(staged, (job) => {
      job.deadline_at = deadline
      job.record.executor.timeout_seconds = 3
    })
    const record = yield* workerOn(staged, { limits: { grace: 1000 } })
    expect(yield* Clock.currentTimeMillis).toBeGreaterThan(Date.parse(deadline))
    expect(record).toMatchObject({ state: "finished", end: "timeout", session_id: "ses_test" })
    expect(record.omitted).toContainEqual(EXPORT_STOPPED)
    expect(record.omitted).toContainEqual(REDACTION_STOPPED)
    expect(yield* isThere(join(staged.raw, "workspace"))).toBe(false)
    expect(yield* textOf(join(staged.raw, "note.txt"))).toContain(FIXTURE_KEY)
    expect(yield* completionOf(staged)).toEqual(record)
    expect(yield* syncCallsOf(staged)).toEqual(flushedAndCommittedTwice(staged))
    expect(yield* textOf(join(staged.raw, "worker.log"))).not.toContain("Unable to synchronize")
  }), 20_000)

const TWO_HOURS_MS = 2 * 3600_000

const twoHoursLaterWhen = <A, E, R>(isLate: () => boolean, work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Clock.Clock, (clock) => {
    const millis = (): number => clock.currentTimeMillisUnsafe() + (isLate() ? TWO_HOURS_MS : 0)
    const nanos = (): bigint => clock.currentTimeNanosUnsafe() + (isLate() ? BigInt(TWO_HOURS_MS) * 1_000_000n : 0n)
    return Effect.provideService(work, Clock.Clock, {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) => clock.sleep(duration)
    })
  })

live("a redaction pass that reaches its time limit stops before the next file, and the record says so", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `printf '${FIXTURE_KEY}\\n' > '${raw}/a-first.txt'; printf '${FIXTURE_KEY}\\n' > '${raw}/z-last.txt'; ${reportIn(raw)}`)
    yield* syncThatTakes(staged, 0.2)
    const first = join(staged.raw, "a-first.txt")
    const firstFile = { redacted: false }
    const noticesTheFirstRedaction = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        rename: (from: string, to: string) =>
          Effect.tap(files.rename(from, to), () =>
            Effect.sync(() => {
              firstFile.redacted ||= reaches(to, first)
            }))
      }))
    )
    const record = yield* twoHoursLaterWhen(() => firstFile.redacted, workerOn(staged, { files: Layer.provide(noticesTheFirstRedaction, BunFileSystem.layer) }))
    expect(firstFile.redacted).toBe(true)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(yield* textOf(first)).toBe("[REDACTED]\n")
    expect(yield* textOf(join(staged.raw, "z-last.txt"))).toBe(`${FIXTURE_KEY}\n`)
    expect(record.redactions).toBe(1)
    expect(record.omitted).toContainEqual(REDACTION_STOPPED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain("Output redaction stopped at the time limit.")
    expect(record.collection.state).toBe("pending")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("an agents directory that cannot be exported is one omitted entry, and the workspace export continues", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `mkdir -p agents; echo plan > agents/plan.md; echo changed > new.sol; echo block > '${raw}/agents'; ${reportIn(raw)}`)
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect(record.omitted.filter((item) => /^raw\/(agents|workspace)/.test(item.path))).toEqual([
      { path: "raw/agents", reason: "Export incomplete; the workspace stays in the run store" }
    ])
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain("Export of the agents directory incomplete; it remains in the run store:")
    expect(yield* textOf(join(staged.raw, "agents"))).toBe("block\n")
    expect(yield* textOf(join(staged.raw, "workspace/agents/plan.md"))).toBe("plan\n")
    expect(yield* textOf(join(staged.raw, "workspace/new.sol"))).toBe("changed\n")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a generated directory is one omitted entry with a file count, its new files are not copied, and an unchanged one has no entry", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(
      ({ raw }) =>
        `mkdir -p corpus/a test/out .venv/lib/python3.11/site-packages/pkg; echo z > .venv/lib/python3.11/site-packages/pkg/mod.py; echo z > .venv/pyvenv.cfg; for i in $(seq 1 30); do echo x > corpus/a/$i; done; echo y > test/out/build.json; echo '{"changed":true}' > artifacts/abi.json; echo changed > new.sol; ${reportIn(raw)}`,
      { "artifacts/abi.json": "{}", "cache/keep.txt": "kept" }
    )
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    const reason = (count: number) => `Generated cache/corpus retained in the run store (${count} new or changed ${count === 1 ? "file" : "files"})`
    expect(record.omitted.filter((item) => item.path.startsWith("raw/workspace")).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "raw/workspace/.venv", reason: reason(2) },
      { path: "raw/workspace/artifacts", reason: reason(1) },
      { path: "raw/workspace/corpus", reason: reason(30) },
      { path: "raw/workspace/test/out", reason: reason(1) }
    ])
    expect(yield* fs.readDirectory(join(staged.raw, "workspace"))).toEqual(["new.sol"])
  }), 20_000)

const completedFrom = Effect.fn("completedFrom")(function*(staged: Partial<RunRecord>) {
  const run = yield* stagedRun({ afterVersion: ({ raw }) => reportIn(raw) })
  yield* stagedAgain(run, (job) => Object.assign(job.record, staged))
  const record = yield* workerOn(run)
  expect(yield* completionOf(run)).toEqual(record)
  return record
})

live("a completion record that is too large with no omitted path left to cut keeps one line that counts them, and a long error is cut", () =>
  Effect.gen(function*() {
    const omitted = Array.from({ length: 4 }, (_, index) => ({ path: `raw/workspace/${index}`, reason: "kept in the run store" }))
    const heavy = yield* completedFrom({ label: "l".repeat(2 * 1024 * 1024), omitted })
    expect(heavy.omitted).toEqual([{ path: ".", reason: "4 more omitted entries are not listed; the files stay in the run store" }])
    expect(heavy.label.length).toBe(2 * 1024 * 1024)
    const failed = yield* completedFrom({ error: "e".repeat(3 * 1024 * 1024), omitted })
    expect(failed.error).toBe(`${"e".repeat(4000)} [shortened]`)
    expect(failed.omitted).toEqual(omitted)
    const short = yield* completedFrom({ error: "e".repeat(4000), label: "l".repeat(2 * 1024 * 1024), omitted: [] })
    expect(short.error).toBe("e".repeat(4000))
    expect(short.omitted).toEqual([])
  }), 20_000)

live("a completion record with very many omitted paths is cut to far below the size that its readers accept, with one line that counts the rest, and a small record stays as it is", () =>
  Effect.gen(function*() {
    const omitted = Array.from({ length: 200_000 }, (_, index) => ({
      path: `raw/workspace/corpus/${String(index).padStart(60, "0")}`,
      reason: "Generated cache/corpus retained in the run store"
    }))
    expect(Buffer.byteLength(JSON.stringify(omitted, null, 2))).toBeGreaterThan(16 * 1024 * 1024)
    const bounded = yield* completedFrom({ omitted })
    expect(Buffer.byteLength(JSON.stringify(bounded, null, 2))).toBeLessThan(1024 * 1024)
    const listed = bounded.omitted.length - 1
    expect(bounded.omitted.slice(0, -1)).toEqual(omitted.slice(0, listed))
    expect(bounded.omitted.at(-1)).toEqual({ path: ".", reason: `${200_000 - listed} more omitted entries are not listed; the files stay in the run store` })
    const small = omitted.slice(0, 4)
    expect((yield* completedFrom({ label: "small", omitted: small })).omitted).toEqual(small)
  }), 20_000)

live("the error of a harness that prints two mebibytes before it fails is cut, and both records stay small", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    yield* fs.writeFileString(join(staged.bin, "opencode"), "#!/usr/bin/env bash\nhead -c 2097152 /dev/zero | tr '\\0' 'e' >&2\nexit 1\n")
    const record = yield* workerOn(staged)
    expect(record.error).toStartWith("Harness unavailable: eeee")
    expect(record.error?.length).toBeLessThan(5000)
    for (const name of ["complete.json", "run.json"]) expect(Number((yield* fs.stat(join(staged.root, name))).size)).toBeLessThan(64 * 1024)
  }), 20_000)

live("the harness cannot point the worker's log writes at another file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ root, raw }) =>
      `if [[ "$*" != *"--session"* ]]; then rm -f '${raw}/transcript.jsonl' '${raw}/worker.log'; ln -s '${root}/forged.json' '${raw}/transcript.jsonl'; ln -s '${root}/forged.json' '${raw}/worker.log'; echo '{"forged":true}'; fi`
    )
    const record = yield* workerOn(staged)
    expect(yield* isThere(join(staged.root, "forged.json"))).toBe(false)
    expect(yield* fs.readLink(join(staged.raw, "transcript.jsonl"))).toBe(join(staged.root, "forged.json"))
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", session_id: "ses_test" })
    expect(record.error).toMatch(/ELOOP|symbolic link/i)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

unlessRoot("an output redaction failure is a collection problem, not a publication one", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ raw }) => `${reportIn(raw)}; echo note > '${raw}/locked.txt'; chmod 000 '${raw}/locked.txt'`)
    yield* Effect.addFinalizer(() => Effect.ignore(fs.chmod(join(staged.raw, "locked.txt"), 0o600)))
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect(record.error).toContain("Output redaction failed")
    expect(record.collection).toEqual({ state: "failed", path: null, report: null, error: record.error })
    expect(record.publication.state).toBe("disabled")
    expect(memberAt(yield* completionOf(staged), "collection", "state")).toBe("failed")
  }), 20_000)

const FILES_A_HARNESS_READS_BY_ITSELF = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "opencode.json", "opencode.jsonc", ".mcp.json"]

const DIRECTORIES_A_HARNESS_READS_BY_ITSELF = [".agents", ".claude", ".codex", ".opencode"]

const readByAHarnessItselfIn = (directory: string): Readonly<Record<string, string>> =>
  Object.fromEntries([
    ...FILES_A_HARNESS_READS_BY_ITSELF.map((name) => [join(directory, name), "planted instructions"]),
    ...DIRECTORIES_A_HARNESS_READS_BY_ITSELF.map((name) => [join(directory, name, "planted.md"), "planted instructions"])
  ])

live("the files and directories that a harness reads by itself are gone from the copy of the source before the harness starts, and the source files stay", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(
      ({ root, raw }) => `find . -mindepth 1 | LC_ALL=C sort > '${root}/seen-by-the-harness.txt'; ${reportIn(raw)}`,
      { ...readByAHarnessItselfIn(""), ...readByAHarnessItselfIn("nested"), "nested/source.sol": "code" }
    )
    expect((yield* workerOn(staged)).status).toBe("succeeded")
    expect(yield* textOf(join(staged.root, "seen-by-the-harness.txt"))).toBe("./nested\n./nested/source.sol\n./source.sol\n")
  }), 20_000)

const withEachName = (names: ReadonlyArray<string>, entry: (name: string) => readonly [string, string]): Readonly<Record<string, string>> =>
  Object.fromEntries(names.map(entry))

live("a link, a directory with the name of a file and a file with the name of a directory are gone from the copy of the source too when a harness reads that name by itself, and what a link pointed to stays", () =>
  Effect.gen(function*() {
    const staged = yield* stagedRun({
      afterVersion: ({ root, raw }) => `cat >/dev/null\n${SESSION}\nfind . -mindepth 1 | LC_ALL=C sort > '${root}/seen-by-the-harness.txt'; ${reportIn(raw)}`,
      sources: {
        "linked/source.sol": "code",
        "linked/library/source.sol": "code",
        "other-type/source.sol": "code",
        ...withEachName(FILES_A_HARNESS_READS_BY_ITSELF, (name) => [join("other-type", name, "planted.md"), "planted instructions"]),
        ...withEachName(DIRECTORIES_A_HARNESS_READS_BY_ITSELF, (name) => [join("other-type", name), "planted instructions"])
      },
      links: {
        ...withEachName(FILES_A_HARNESS_READS_BY_ITSELF, (name) => [join("linked", name), "source.sol"]),
        ...withEachName(DIRECTORIES_A_HARNESS_READS_BY_ITSELF, (name) => [join("linked", name), "library"])
      }
    })
    expect((yield* workerOn(staged)).status).toBe("succeeded")
    expect(yield* textOf(join(staged.root, "seen-by-the-harness.txt"))).toBe(
      ["./linked", "./linked/library", "./linked/library/source.sol", "./linked/source.sol", "./other-type", "./other-type/source.sol", "./source.sol", ""].join("\n")
    )
  }), 20_000)

live("a report of white space only and a link to a report are not a report: the run fails and says that the report is missing or empty", () =>
  Effect.gen(function*() {
    const blank = yield* workerOn(yield* stagedRun({ afterVersion: ({ raw }) => `printf ' \\n\\t' > '${raw}/report.md'` }))
    expect([blank.status, blank.end, blank.error]).toEqual(["failed", "completed", "report.md is missing or empty"])
    const linked = yield* workerOn(yield* stagedRun({ afterVersion: ({ raw }) => `echo '# Report' > '${raw}/real.md'; ln -s real.md '${raw}/report.md'` }))
    expect([linked.status, linked.end, linked.error]).toEqual(["failed", "completed", "report.md is missing or empty"])
  }), 20_000)

live("a run without a report and without a session ID gets no continuation, and every record of the worker says why", () =>
  Effect.gen(function*() {
    const staged = yield* runWithoutSession(() => "exit 0")
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ status: "failed", end: "completed", exit_code: 0, session_id: null, continuation: null, continuation_skipped: "no-session" })
    expect(record.error).toBe(MISSING_REPORT)
    expect(yield* completionOf(staged)).toEqual(record)
    expect(objectIn(yield* textOf(join(staged.root, "run.json"))).continuation_skipped).toBe("no-session")
    expect(parse(yield* textOf(join(staged.job.output_dir, "run.yml"))).continuation_skipped).toBe("no-session")
    expect(yield* isThere(join(staged.raw, "continuation.txt"))).toBe(false)
  }), 20_000)

live("the reason for no continuation is the first that holds: a stop request, then no session ID, then fewer than five minutes", () =>
  Effect.gen(function*() {
    const stopped = yield* runWithoutSession(({ root }) => `: > '${root}/ready'\nsleep 20`)
    const deadline = yield* deadlineIn(50_000)
    yield* stagedAgain(stopped, (job) => {
      job.deadline_at = deadline
      job.record.executor.timeout_seconds = 60
    })
    const received = yield* Deferred.make<StopSignal>()
    const worker = yield* Effect.forkChild(workerOn(stopped, { stop: stopOn(received) }))
    yield* untilThere(join(stopped.root, "ready"))
    yield* Deferred.succeed(received, "SIGTERM")
    expect(yield* Fiber.join(worker)).toMatchObject({ end: "cancelled", session_id: null, continuation: null, continuation_skipped: "cancelled" })
    const late = yield* runWithoutSession(() => "sleep 20")
    const soon = yield* deadlineIn(1000)
    yield* stagedAgain(late, (job) => {
      job.deadline_at = soon
      job.record.executor.timeout_seconds = 1
    })
    expect(yield* workerOn(late)).toMatchObject({ end: "timeout", session_id: null, continuation: null, continuation_skipped: "no-session" })
  }), 30_000)

live("a run that failed before the harness was called has no reason for a skipped continuation", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* runWithoutSession(() => "exit 0")
    yield* fs.remove(join(staged.bin, "opencode"))
    const record = yield* workerOn(staged)
    expect(record.error).toStartWith("Harness unavailable: ")
    expect("continuation_skipped" in record).toBe(false)
  }), 20_000)

const missingReportAfter = (code: number, said?: string): string => `${MISSING_REPORT}. Harness exited with code ${code}${said === undefined ? "" : `: ${said}`}`

live("a harness that fails without a report adds its exit code and its last line of error output, redacted, to the stored sentence, and the evidence is kept", () =>
  Effect.gen(function*() {
    const staged = yield* runWithoutSession(() =>
      `echo '{"type":"result","result":"on standard output"}'\necho 'first line' >&2\nprintf 'Invalid API key %s  \\r\\n\\n  \\n' "$OPENROUTER_API_KEY" >&2\nexit 1`
    )
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ status: "failed", end: "error", exit_code: 1, continuation: null, continuation_skipped: "no-session" })
    expect(record.error).toBe(missingReportAfter(1, "Invalid API key [REDACTED]"))
    expect(yield* textOf(join(staged.raw, "stderr.log"))).toBe("first line\nInvalid API key [REDACTED]  \r\n\n  \n")
    expect(yield* textOf(join(staged.raw, "transcript.jsonl"))).toBe('{"type":"result","result":"on standard output"}\n')
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("without error output the last line of standard output is added, and a harness that printed nothing adds its exit code only", () =>
  Effect.gen(function*() {
    const event = '{"type":"result","is_error":true,"result":"Not logged in"}'
    const spoke = yield* runWithoutSession(() => `echo '{"type":"system"}'\necho '${event}'\necho\nexit 2`)
    expect((yield* workerOn(spoke)).error).toBe(missingReportAfter(2, event))
    const silent = yield* runWithoutSession(() => "exit 3")
    expect((yield* workerOn(silent)).error).toBe(missingReportAfter(3))
  }), 20_000)

live("the added line is redacted first and then cut to 500 characters, and never in the middle of a character", () =>
  Effect.gen(function*() {
    const long = yield* runWithoutSession(() => `head -c 600 /dev/zero | tr '\\0' 'e' >&2\nexit 1`)
    expect((yield* workerOn(long)).error).toBe(missingReportAfter(1, "e".repeat(500)))
    const keyAtTheCut = yield* runWithoutSession(() => `printf '%s%s\\n' "$(head -c 495 /dev/zero | tr '\\0' 'e')" "$OPENROUTER_API_KEY" >&2\nexit 1`)
    expect((yield* workerOn(keyAtTheCut)).error).toBe(missingReportAfter(1, `${"e".repeat(495)}[REDA`))
    const pairAtTheCut = yield* runWithoutSession(() => `printf '%s🦊 tail\\n' "$(head -c 499 /dev/zero | tr '\\0' 'e')" >&2\nexit 1`)
    expect((yield* workerOn(pairAtTheCut)).error).toBe(missingReportAfter(1, "e".repeat(499)))
  }), 20_000)

const HEX_KEY = "0123456789abcdef".repeat(4)

live("the added line has each row of control characters replaced by one space before it is redacted, a line of control characters only is no line with text, and the log keeps the bytes of the harness", () =>
  Effect.gen(function*() {
    const moved = yield* runWithoutSession(() =>
      `printf 'model refused\\n' >&2\nprintf '\\r\\033[2Kauthentication\\tfailed\\033[1A\\302\\233K\\177at\\000once\\n\\007\\033\\n' >&2\nexit 1`
    )
    const record = yield* workerOn(moved)
    expect(record.error).toBe(missingReportAfter(1, "[2Kauthentication failed [1A K at once"))
    expect(yield* textOf(join(moved.raw, "stderr.log"))).toBe("model refused\n\r\u001b[2Kauthentication\tfailed\u001b[1A\u009bK\u007fat\u0000once\n\u0007\u001b\n")
    expect(yield* completionOf(moved)).toEqual(record)
    const divided = yield* runWithoutSession(() => `printf 'private_key\\001=\\001${HEX_KEY}\\n' >&2\nexit 1`)
    expect((yield* workerOn(divided)).error).toBe(missingReportAfter(1, "private_key = [REDACTED PRIVATE KEY]"))
  }), 20_000)

live("the output of a version check that fails has each row of control characters replaced by one space in the stored sentence, and its line ends stay", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    yield* fs.writeFileString(
      join(staged.bin, "opencode"),
      "#!/usr/bin/env bash\nprintf 'bad\\r\\033[2K\\033[1Aoverwritten\\tnow\\302\\233K\\177at\\000once\\nsecond line\\n' >&2\nexit 2\n"
    )
    const record = yield* workerOn(staged)
    expect(record.error).toBe("Harness unavailable: bad [2K [1Aoverwritten now K at once\nsecond line\n")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a last line longer than the kept characters whose kept part has control characters only adds the exit code only: not the line before it, and not the last line of standard output", () =>
  Effect.gen(function*() {
    const staged = yield* runWithoutSession(() =>
      `printf 'on standard output\\n'\nprintf 'earlier\\n' >&2\nhead -c 17000 /dev/zero | tr '\\0' '\\001' >&2\nprintf 'tail\\n' >&2\nexit 1`
    )
    expect((yield* workerOn(staged)).error).toBe(missingReportAfter(1))
  }), 20_000)

live("the last line of a Codex run on a ChatGPT subscription that fails without a report has each token value of the login replaced before it is cut, so no part of a token is in the stored sentence", () =>
  Effect.gen(function*() {
    const staged = yield* codexOnChatGpt(() => [`printf '%s%s\\n' "$(head -c 495 /dev/zero | tr '\\0' 'e')" '${LOGIN_TOKENS.refresh_token}' >&2`, "exit 3"])
    const record = yield* workerOn(staged, withLogin)
    expect(record).toMatchObject({ status: "failed", end: "error", exit_code: 3 })
    expect(record.error).toBe(missingReportAfter(3, `${"e".repeat(495)}[REDA`))
    expect(yield* textOf(join(staged.root, "complete.json"))).not.toContain("made-up-re")
  }), 20_000)

const SIGNED_TOKEN_HEAD = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")

const SIGNED_TOKEN_OF_16_000 = `${SIGNED_TOKEN_HEAD}.${Buffer.from(JSON.stringify({ p: "x".repeat(11_950) })).toString("base64url")}.sig`

live("a last line longer than the 16,384 characters that are kept adds the exit code only, so no part of a secret that the cut divided is shown", () =>
  Effect.gen(function*() {
    const padding = 16_384 - SIGNED_TOKEN_OF_16_000.length - 1 - 10
    const keyOnTheCut = yield* runWithoutSession(() =>
      `printf '%s %s%s tail\\n' '${SIGNED_TOKEN_OF_16_000}' "$(head -c ${padding} /dev/zero | tr '\\0' 'p')" "$OPENROUTER_API_KEY" >&2\nexit 1`
    )
    const collapsed = yield* workerOn(keyOnTheCut)
    expect(collapsed.error).toBe(missingReportAfter(1))
    expect(yield* textOf(join(keyOnTheCut.root, "complete.json"))).not.toContain("test-secre")
    expect(yield* textOf(join(keyOnTheCut.raw, "stderr.log"))).toBe(`[REDACTED JWT] ${"p".repeat(padding)}[REDACTED] tail\n`)
    const long = yield* runWithoutSession(() => `printf 'start %s\\n' "$(head -c 20000 /dev/zero | tr '\\0' 'e')" >&2\nexit 1`)
    expect((yield* workerOn(long)).error).toBe(missingReportAfter(1))
    const whole = yield* runWithoutSession(() => `printf 'start %s\\n' "$(head -c 16378 /dev/zero | tr '\\0' 'e')" >&2\nexit 1`)
    expect((yield* workerOn(whole)).error).toBe(missingReportAfter(1, `start ${"e".repeat(494)}`))
  }), 30_000)

live("a harness that exits with 0 and without a report keeps the sentence as it is, whatever it wrote as error output", () =>
  Effect.gen(function*() {
    const staged = yield* runWithoutSession(() => "echo 'some error' >&2\nexit 0")
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ end: "completed", exit_code: 0, error: MISSING_REPORT, continuation_skipped: "no-session" })
    expect(yield* textOf(join(staged.raw, "stderr.log"))).toBe("some error\n")
  }), 20_000)

live("after a continuation the added exit code and line are those of the second call, and a second call that exits with 0 leaves the sentence as it is", () =>
  Effect.gen(function*() {
    const failedTwice = yield* openCodeRun(() => `if [[ "$*" == *"--session ses_test"* ]]; then echo 'second failure' >&2; exit 2; fi\necho 'first failure' >&2\nexit 1`)
    const twice = yield* workerOn(failedTwice)
    expect(twice.continuation).toMatchObject({ initial_exit_code: 1, exit_code: 2, report_after: false })
    expect(twice.error).toBe(missingReportAfter(2, "second failure"))
    const failedOnce = yield* openCodeRun(() => `if [[ "$*" == *"--session ses_test"* ]]; then exit 0; fi\necho 'first failure' >&2\nexit 1`)
    const once = yield* workerOn(failedOnce)
    expect(once.continuation).toMatchObject({ initial_exit_code: 1, exit_code: 0, report_after: false })
    expect(once.error).toBe(MISSING_REPORT)
    expect("continuation_skipped" in once).toBe(false)
  }), 30_000)

const linkedOutside = (root: string): string => join(root, "outside")

const plantedLink = (at: string, to: { readonly root: string; readonly file?: string }): string =>
  `mkdir -p '${linkedOutside(to.root)}' '${dirname(at)}'; ln -s '${join(linkedOutside(to.root), to.file ?? "")}' '${at}'`

const refusedLink = (path: string): string => `Error: Refused to write through a link: ${path}`

const INCOMPLETE_AGENTS = { path: "raw/agents", reason: "Export incomplete; the workspace stays in the run store" }
const ONE_ENTRY_NOT_COPIED = { path: "raw/workspace", reason: "Export incomplete: 1 entry could not be copied; the workspace stays in the run store" }

interface LinkedExport {
  readonly place: string
  readonly harness: (place: { readonly root: string; readonly raw: string }) => string
  readonly omitted: ReadonlyArray<{ readonly path: string; readonly reason: string }>
  readonly logged: string
}

const LINKED_EXPORTS: ReadonlyArray<LinkedExport> = [
  {
    place: "raw/workspace",
    harness: ({ root, raw }) => `${plantedLink(`${raw}/workspace`, { root })}; echo changed > new.sol`,
    omitted: [ONE_ENTRY_NOT_COPIED],
    logged: "Workspace export incomplete; source remains in the run store: 1 entry could not be copied. First error: "
  },
  {
    place: "raw/workspace/deep",
    harness: ({ root, raw }) => `${plantedLink(`${raw}/workspace/deep`, { root })}; mkdir deep; echo changed > deep/new.sol`,
    omitted: [ONE_ENTRY_NOT_COPIED],
    logged: "Workspace export incomplete; source remains in the run store: 1 entry could not be copied. First error: "
  },
  {
    place: "raw/workspace/new.sol",
    harness: ({ root, raw }) => `${plantedLink(`${raw}/workspace/new.sol`, { root, file: "written.sol" })}; echo changed > new.sol`,
    omitted: [ONE_ENTRY_NOT_COPIED],
    logged: "Workspace export incomplete; source remains in the run store: 1 entry could not be copied. First error: "
  },
  {
    place: "raw/agents",
    harness: ({ root, raw }) => `${plantedLink(`${raw}/agents`, { root })}; mkdir agents; echo plan > agents/plan.md`,
    omitted: [INCOMPLETE_AGENTS],
    logged: "Export of the agents directory incomplete; it remains in the run store: "
  },
  {
    place: "raw/agents/deep",
    harness: ({ root, raw }) => `${plantedLink(`${raw}/agents/deep`, { root })}; mkdir -p agents/deep; echo plan > agents/deep/plan.md`,
    omitted: [INCOMPLETE_AGENTS],
    logged: "Export of the agents directory incomplete; it remains in the run store: "
  }
]

for (const linked of LINKED_EXPORTS) {
  live(`a link that the harness left at ${linked.place} is not followed by the export: nothing is written behind it, and the record says that the export is incomplete`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun((place) => `${linked.harness(place)}; ${reportIn(place.raw)}`)
      const record = yield* workerOn(staged)
      expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
      expect((yield* fs.lstat(join(staged.job.output_dir, linked.place))).type).toBe("SymbolicLink")
      expect(record.status).toBe("succeeded")
      expect(record.omitted.filter((item) => /^raw\/(agents|workspace)/.test(item.path))).toEqual([...linked.omitted])
      expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(`${linked.logged}${refusedLink(join(staged.job.output_dir, linked.place))}\n`)
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

const NAMES_IN_NO_ORDER = ["m3", "a1", "z9", "k5", "A0", "c2", "q7", "B4", "_8"]
const FIRST_OF_THE_NAMES = "A0"

live("the generated directories of a workspace are listed in the order of their names, not in the order in which the file system lists them", () =>
  Effect.gen(function*() {
    const made = ["venv", "out", "corpus", "pkg/cache", ".tox", "site-packages", "__pycache__", "a/out", "cache", "artifacts"]
    const staged = yield* openCodeRun(({ raw }) => `for d in ${made.join(" ")}; do mkdir -p $d; echo x > $d/new.txt; done; ${reportIn(raw)}`)
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect(record.omitted.map((item) => item.path).filter((path) => path.startsWith("raw/workspace/"))).toEqual([
      "raw/workspace/.tox",
      "raw/workspace/__pycache__",
      "raw/workspace/a/out",
      "raw/workspace/artifacts",
      "raw/workspace/cache",
      "raw/workspace/corpus",
      "raw/workspace/out",
      "raw/workspace/pkg/cache",
      "raw/workspace/site-packages",
      "raw/workspace/venv"
    ])
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

unlessRoot("the first error of a workspace export is the error of the entry whose name is first, not of the entry that the file system lists first", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const locked = NAMES_IN_NO_ORDER.map((name) => `${name}.txt`)
    const staged = yield* openCodeRun(({ raw }) => `for f in ${locked.join(" ")}; do echo x > $f; chmod 000 $f; done; ${reportIn(raw)}`)
    yield* Effect.addFinalizer(() => Effect.forEach(locked, (name) => Effect.ignore(fs.chmod(join(staged.job.workspace, name), 0o600)), { concurrency: 1 }))
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Workspace export incomplete; source remains in the run store: 9 entries could not be copied. First error: Error: EACCES: permission denied, open '${join(staged.job.workspace, FIRST_OF_THE_NAMES)}.txt'\n`
    )
  }), 20_000)

live("the refusal of an agents export names the link whose name is first, not the link that the file system lists first", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ root, raw }) =>
      [
        ...NAMES_IN_NO_ORDER.map((name) => `${plantedLink(`${raw}/agents/${name}`, { root })}; mkdir -p agents/${name}; echo plan > agents/${name}/plan.md`),
        reportIn(raw)
      ].join("; ")
    )
    const record = yield* workerOn(staged)
    expect(record.status).toBe("succeeded")
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Export of the agents directory incomplete; it remains in the run store: ${refusedLink(join(staged.raw, "agents", FIRST_OF_THE_NAMES))}\n`
    )
  }), 20_000)

const SESSIONS_NOT_EXPORTED = [
  { path: "raw/sessions", reason: "Native export failed; state retained in the run store" },
  { path: "raw/sessions", reason: "Native session files unavailable; transcript retained" }
]

for (const place of ["raw/sessions", "raw/sessions/2026"]) {
  live(`a link that the harness left at ${place} is not followed by the copy of the native sessions: nothing is written behind it, and the record says that the sessions were not exported`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* stagedRun({
        harness: "codex",
        afterVersion: ({ root, raw }) =>
          [
            "cat >/dev/null",
            CODEX_THREAD,
            'mkdir -p "$CODEX_HOME/sessions/2026"',
            `printf '%s\\n' ${ROLLOUT.map((line) => `'${line}'`).join(" ")} > "$CODEX_HOME/sessions/2026/rollout-a.jsonl"`,
            plantedLink(join(root, "outputs", place), { root }),
            reportIn(raw)
          ].join("\n")
      })
      const record = yield* workerOn(staged)
      expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
      expect(record.status).toBe("succeeded")
      expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
      expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
        `Session export incomplete; native state retained in the run store: ${refusedLink(join(staged.job.output_dir, place))}\n`
      )
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

live("a link that the harness left at the file of an exported session is not followed: nothing is written behind it, and the record says that the sessions were not exported", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ root, raw }) =>
      `if [ "$1" = "export" ]; then echo "{\\"id\\":\\"$2\\"}"; exit 0; fi\n${plantedLink(`${raw}/sessions/ses_linked.json`, { root, file: "session.json" })}\n${reportIn(raw)}`
    )
    yield* openCodeSessions(staged.root, ["ses_linked"])
    const record = yield* workerOn(staged)
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect(record.status).toBe("succeeded")
    expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Session export incomplete; native state retained in the run store: ${refusedLink(join(staged.raw, "sessions/ses_linked.json"))}\n`
    )
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a link that the harness left at raw/pricing.json is not followed: the worker writes no price file and asks no price, and the tokens are still recorded", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const { requests } = yield* networkAnswers(catalog({ prompt: "0.000002", completion: "0.00001" }))
    const staged = yield* stagedRun({
      harness: "codex",
      afterVersion: ({ root, raw }) =>
        [
          "cat >/dev/null",
          CODEX_THREAD,
          'mkdir -p "$CODEX_HOME/sessions"',
          `printf '%s\\n' ${ROLLOUT.map((line) => `'${line}'`).join(" ")} > "$CODEX_HOME/sessions/rollout-a.jsonl"`,
          plantedLink(`${raw}/pricing.json`, { root, file: "pricing.json" }),
          reportIn(raw)
        ].join("\n")
    })
    const record = yield* workerOn(staged)
    expect(requests).toEqual([])
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect((yield* fs.lstat(join(staged.raw, "pricing.json"))).type).toBe("SymbolicLink")
    expect(record.usage).toEqual(TOKENS_WITHOUT_A_PRICE)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
  }), 20_000)

live("a link that the harness left at raw/continuation.txt is not followed: no continuation is sent, and the run ends with the refusal as its error", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ root, raw }) => plantedLink(`${raw}/continuation.txt`, { root, file: "continuation.txt" }))
    const record = yield* workerOn(staged)
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error" })
    expect(record.error).toBe(`Refused to write through a link: ${join(staged.raw, "continuation.txt")}`)
    expect((yield* textOf(join(staged.raw, "transcript.jsonl"))).split("ses_test").length - 1).toBe(1)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

const whoseVersionCheckFirstRuns = (staged: StagedRun, command: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.writeFileString(join(staged.bin, "opencode"), `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then ${command}; echo '1.19.3'; exit 0; fi\ncat >/dev/null\n${SESSION}\n`))

for (const name of ["prompt.txt", "raw/transcript.jsonl", "raw/stderr.log"]) {
  live(`a link that the version check of the harness left at ${name} is not followed: nothing is written behind it, and the run ends with the refusal as its error`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
      const path = join(staged.job.output_dir, name)
      yield* whoseVersionCheckFirstRuns(staged, `rm -f '${path}'; ${plantedLink(path, { root: staged.root, file: basename(name) })}`)
      const record = yield* workerOn(staged)
      expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
      expect((yield* fs.lstat(path)).type).toBe("SymbolicLink")
      expect(record).toMatchObject({ state: "finished", status: "failed", end: "error" })
      expect(record.error).toBe(`Refused to write through a link: ${path}`)
      expect(yield* completionOf(staged)).toEqual(record)
    }), 20_000)
}

for (const name of ["usage.yml", "run.yml"]) {
  live(`a link that the harness left at ${name} is not followed: the worker ends with the refusal, without a completion record`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun(({ root, raw }) => `${plantedLink(`${root}/outputs/${name}`, { root, file: name })}; ${reportIn(raw)}`)
      const failure = yield* Effect.flip(workerOn(staged, { limits: { exit: () => {} } }))
      expect(failure.message).toBe(`Refused to write through a link: ${join(staged.job.output_dir, name)}`)
      expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
      expect(yield* fs.exists(join(staged.root, "complete.json"))).toBe(false)
    }), 20_000)
}

live("a link that the harness left at outputs/raw itself is not followed by a log line of the worker: nothing is written behind it, and the worker completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ root, raw }) => `mkdir '${linkedOutside(root)}'; mv '${raw}' '${raw}.real'; ln -s '${linkedOutside(root)}' '${raw}'`)
    const record = yield* workerOn(staged)
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect((yield* fs.lstat(staged.raw)).type).toBe("SymbolicLink")
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", error: `Refused to write through a link: ${staged.raw}` })
    expect(yield* isThere(`${staged.raw}.real/worker.log`)).toBe(false)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

const whereRawBecomesALinkAtAnOpen = (staged: StagedRun, opened: { readonly log: string; readonly count: number }): Layer.Layer<FileSystem.FileSystem> => {
  const opens = { count: 0 }
  const swap = Effect.fn("swap")(function*(files: FileSystem.FileSystem) {
    yield* files.makeDirectory(linkedOutside(staged.root))
    yield* files.rename(staged.raw, `${staged.raw}.real`)
    yield* files.symlink(linkedOutside(staged.root), staged.raw)
  })
  return Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (path: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
          reaches(path, join(staged.raw, opened.log)) && ++opens.count === opened.count ? Effect.andThen(swap(files), files.open(path, options)) : files.open(path, options)
      }))
    ),
    BunFileSystem.layer
  ))
}

live("a link that takes the place of outputs/raw in the moment before the worker opens worker.log is not followed: the line is written to the directory that was there", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(({ raw }) => `mkdir -p agents; echo plan > agents/plan.md; echo block > '${raw}/agents'; ${reportIn(raw)}`)
    const record = yield* workerOn(staged, { files: whereRawBecomesALinkAtAnOpen(staged, { log: "worker.log", count: 1 }) })
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect((yield* fs.lstat(staged.raw)).type).toBe("SymbolicLink")
    expect(yield* textOf(`${staged.raw}.real/worker.log`)).toContain("Export of the agents directory incomplete; it remains in the run store:")
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a link that takes the place of outputs/raw in the moment before the worker opens the logs of a continuation is not followed: both logs are written to the directory that was there", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRun(() => "echo 'to the other log' >&2")
    const record = yield* workerOn(staged, { files: whereRawBecomesALinkAtAnOpen(staged, { log: "stderr.log", count: 2 }) })
    expect(yield* fs.readDirectory(linkedOutside(staged.root))).toEqual([])
    expect((yield* fs.lstat(staged.raw)).type).toBe("SymbolicLink")
    expect((yield* textOf(`${staged.raw}.real/transcript.jsonl`)).split("ses_test").length - 1).toBe(2)
    expect(yield* textOf(`${staged.raw}.real/stderr.log`)).toBe("to the other log\nto the other log\n")
    expect(record).toMatchObject({ state: "finished", status: "failed", continuation: { exit_code: 0, report_after: false } })
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a sync that is planted earlier in PATH is not run: the worker calls the sync of the system by its absolute path", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    const record = yield* workerOn(staged, { sync: "of-the-system" })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(yield* isThere(join(staged.bin, "sync"))).toBe(true)
    expect(yield* isThere(staged.syncCalls)).toBe(false)
    expect(yield* isThere(join(staged.raw, "worker.log"))).toBe(false)
  }), 20_000)

live("the export child and the sync of the system start with an empty environment: no variable of the worker, and so not its key, reaches them", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    const started: Array<{ readonly command: ReadonlyArray<string>; readonly env: Readonly<Record<string, string | undefined>> | undefined }> = []
    const record = yield* workerOn(staged, { spawned: (spawn) => started.push(spawn) })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(started.filter((spawn) => spawn.command.includes("--export-as-harness-user")).map((spawn) => spawn.env)).toEqual([{}, {}, {}, {}])
    expect(started.filter((spawn) => spawn.command[0] === "/usr/bin/sync").map((spawn) => spawn.env)).toEqual([{}, {}, {}, {}])
    expect(started.filter((spawn) => spawn.command[0] === "opencode").map((spawn) => spawn.env?.["OPENROUTER_API_KEY"])).toEqual([FIXTURE_KEY, FIXTURE_KEY])
  }), 20_000)

const notOpened = (path: string): string => `Refused to open what is no regular file: ${path}`

const heldOpenForReading = (pipe: string, root: string): string =>
  `setsid sh -c 'echo $$ > "${root}/holder.pid"; exec cat <> "${pipe}" > "${root}/received"' </dev/null >/dev/null 2>&1 & while [ ! -e '${root}/received' ]; do sleep 0.05; done`

const pipeAt = (path: string, root: string, end: "no-other-end" | "held-open"): string =>
  `rm -f '${path}'; mkfifo '${path}'${end === "held-open" ? `; ${heldOpenForReading(path, root)}` : ""}`

const holderIsStoppedAtTheEnd = (root: string) =>
  Effect.addFinalizer(() =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const holder = yield* Effect.option(fs.readFileString(join(root, "holder.pid")))
      if (Option.isSome(holder) && isRunning(Number(holder.value))) process.kill(Number(holder.value), "SIGKILL")
    })
  )

const WORKER_PROCESS_LIMIT_MS = 15_000

const workerProcessOn = Effect.fn("workerProcessOn")(function*(staged: StagedRun, entry: ReadonlyArray<string> = [WORKER_ENTRY]) {
  const subprocess = yield* Subprocess
  yield* holderIsStoppedAtTheEnd(staged.root)
  const env = { PATH: `${staged.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, OPENROUTER_API_KEY: FIXTURE_KEY }
  const done = yield* subprocess.run([process.execPath, ...entry, "--root", staged.root], { env, cwd: staged.root, timeout: WORKER_PROCESS_LIMIT_MS })
  return { cutoff: done.cutoff, code: exitCode(done.ending), stderr: done.stderr }
})

const ENDED_BY_ITSELF = { cutoff: "none", code: 0, stderr: "" } as const

const PIPE_ENDS = ["no-other-end", "held-open"] as const

for (const end of PIPE_ENDS) {
  for (const log of ["transcript.jsonl", "stderr.log"]) {
    live(`a named pipe that the harness left at raw/${log} (${end}) is not opened: the next call is refused, nothing is written into the pipe, and the worker completes`, () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const staged = yield* openCodeRun(({ root, raw }) => `if [[ "$*" != *"--session"* ]]; then ${pipeAt(`${raw}/${log}`, root, end)}; fi`)
        expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
        const refusal = notOpened(join(staged.raw, log))
        expect(yield* completionOf(staged)).toMatchObject({ state: "finished", status: "failed", end: "error", session_id: "ses_test", error: refusal })
        expect((yield* fs.lstat(join(staged.raw, log))).type).toBe("FIFO")
        expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(` ${refusal}\n`)
        if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
      }), 30_000)
  }

  live(`a named pipe that the harness left at raw/worker.log (${end}) is not opened: the log line is lost, nothing is written into the pipe, and the worker completes`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun(({ root, raw }) =>
        `${pipeAt(`${raw}/worker.log`, root, end)}; mkdir -p agents; echo plan > agents/plan.md; echo block > '${raw}/agents'; ${reportIn(raw)}`
      )
      expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
      const completion = yield* completionOf(staged)
      expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(completion.omitted).toContainEqual(INCOMPLETE_AGENTS)
      expect((yield* fs.lstat(join(staged.raw, "worker.log"))).type).toBe("FIFO")
      if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
    }), 30_000)

  live(`a named pipe at the session database of OpenCode (${end}) is not opened: the sessions are not exported, and the worker completes`, () =>
    Effect.gen(function*() {
      const staged = yield* openCodeRun(({ root, raw }) =>
        `mkdir -p "$XDG_DATA_HOME/opencode"; ${pipeAt(`${root}/state/home/.local/share/opencode/opencode.db`, root, end)}; ${reportIn(raw)}`
      )
      expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
      const completion = yield* completionOf(staged)
      expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(completion.omitted).toEqual(SESSIONS_NOT_EXPORTED)
      expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
        `Session export incomplete; native state retained in the run store: Error: ${notOpened(join(staged.root, "state/home/.local/share/opencode/opencode.db"))}\n`
      )
    }), 30_000)
}

for (const end of PIPE_ENDS) {
  for (const name of ["usage.yml", "run.yml"]) {
    live(`a named pipe that the harness left at ${name} (${end}) is not opened: the worker ends with the refusal, without a completion record, and nothing is written into the pipe`, () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const staged = yield* openCodeRun(({ root, raw }) => `${pipeAt(`${root}/outputs/${name}`, root, end)}; ${reportIn(raw)}`)
        const refusal = notOpened(join(staged.job.output_dir, name))
        expect(yield* workerProcessOn(staged)).toEqual({ cutoff: "none", code: 1, stderr: `${refusal}\n` })
        expect(yield* isThere(join(staged.root, "complete.json"))).toBe(false)
        expect((yield* fs.lstat(join(staged.job.output_dir, name))).type).toBe("FIFO")
        if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
      }), 30_000)
  }

  live(`a named pipe that the harness left at raw/continuation.txt (${end}) is not opened: no continuation is sent, the refusal is the error of the run, and the worker completes`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* openCodeRun(({ root, raw }) => pipeAt(`${raw}/continuation.txt`, root, end))
      expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
      const refusal = notOpened(join(staged.raw, "continuation.txt"))
      expect(yield* completionOf(staged)).toMatchObject({ state: "finished", status: "failed", end: "error", error: refusal })
      expect((yield* textOf(join(staged.raw, "transcript.jsonl"))).split("ses_test").length - 1).toBe(1)
      expect((yield* fs.lstat(join(staged.raw, "continuation.txt"))).type).toBe("FIFO")
      if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
    }), 30_000)
}

live("a named pipe that the harness left at the file of an exported session is not opened: the sessions are not exported, and the worker completes", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ root, raw }) =>
      `if [ "$1" = "export" ]; then echo "{\\"id\\":\\"$2\\"}"; exit 0; fi\nmkdir -p '${raw}/sessions'; ${pipeAt(`${raw}/sessions/ses_piped.json`, root, "no-other-end")}\n${reportIn(raw)}`
    )
    yield* openCodeSessions(staged.root, ["ses_piped"])
    expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
    const completion = yield* completionOf(staged)
    expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(completion.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Session export incomplete; native state retained in the run store: Error: ${notOpened(join(staged.raw, "sessions/ses_piped.json"))}\n`
    )
  }), 30_000)

const EXPORT_CHILDREN_OF_A_RUN = ["the files before the first call", "the sessions", "the workspace", "usage.yml and run.yml"] as const

const stoppedAtItsStart = (which: typeof EXPORT_CHILDREN_OF_A_RUN[number]) =>
  Effect.gen(function*() {
    const children = { started: 0 }
    const stopped: Array<number> = []
    yield* Effect.addFinalizer(() => Effect.sync(() => stopped.filter(isRunning).forEach((pid) => process.kill(pid, "SIGKILL"))))
    const spawned = (spawn: { readonly command: ReadonlyArray<string>; readonly pid: number }): void => {
      if (!spawn.command.includes("--export-as-harness-user") || EXPORT_CHILDREN_OF_A_RUN[children.started++] !== which) return
      process.kill(spawn.pid, "SIGSTOP")
      stopped.push(spawn.pid)
    }
    return { spawned, stopped }
  })

const NO_ANSWER_IN_HALF_A_SECOND = "The export process gave no answer in 0.5 seconds and was ended."

live("an export child that a process of the harness user stopped during the write of the sessions is ended at its time limit: the sessions are not exported, and the worker completes", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    const child = yield* stoppedAtItsStart("the sessions")
    const record = yield* workerOn(staged, { limits: { write: 500 }, spawned: child.spawned })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Session export incomplete; native state retained in the run store: ExportChildFailure: ${NO_ANSWER_IN_HALF_A_SECOND}\n`
    )
    expect(child.stopped.map(isRunning)).toEqual([false])
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("an export child that a process of the harness user stopped during the copy of the workspace is ended five seconds after the export limit: the export counts as stopped, and the worker completes", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => `echo changed > new.sol; ${reportIn(raw)}`)
    const child = yield* stoppedAtItsStart("the workspace")
    const record = yield* twoHoursLaterWhen(() => child.stopped.length > 0, workerOn(staged, { spawned: child.spawned }))
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toContainEqual(EXPORT_STOPPED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain("Workspace export stopped at the time limit.")
    expect(yield* isThere(join(staged.raw, "workspace"))).toBe(false)
    expect(child.stopped.map(isRunning)).toEqual([false])
    expect(yield* completionOf(staged)).toEqual(record)
  }), 30_000)

live("an export child that a process of the harness user stopped during the last writes is ended at its time limit: the worker ends with the sentence, without a completion record", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    const child = yield* stoppedAtItsStart("usage.yml and run.yml")
    const failure = yield* Effect.flip(workerOn(staged, { limits: { write: 500, exit: () => {} }, spawned: child.spawned }))
    expect(failure.message).toBe(NO_ANSWER_IN_HALF_A_SECOND)
    expect(child.stopped.map(isRunning)).toEqual([false])
    expect(yield* isThere(join(staged.root, "complete.json"))).toBe(false)
  }), 20_000)

const holderOfItsOutput = (root: string): string =>
  `setsid sh -c 'echo $$ > "${root}/holder.pid"; exec sleep 300' </dev/null & while [ ! -e '${root}/holder.pid' ]; do sleep 0.05; done`

const withItsOutputHeld = (held: { readonly which: typeof EXPORT_CHILDREN_OF_A_RUN[number]; readonly root: string; readonly then: "answers" | "gives-no-answer" }) => {
  const children = { started: 0 }
  return (command: Command): Command => {
    if (!command.includes("--export-as-harness-user") || EXPORT_CHILDREN_OF_A_RUN[children.started++] !== held.which) return command
    return ["/bin/sh", "-c", `${holderOfItsOutput(held.root)}; exec ${held.then === "answers" ? '"$@"' : "sleep 300"}`, "sh", ...command]
  }
}

const holderOf = (root: string) => Effect.map(textOf(join(root, "holder.pid")), Number)

live("a process outside the group that holds the output of the export child of the last writes open is not waited for: the answer of the child counts, and the worker completes", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    yield* holderIsStoppedAtTheEnd(staged.root)
    const record = yield* workerOn(staged, { startedAs: withItsOutputHeld({ which: "usage.yml and run.yml", root: staged.root, then: "answers" }) })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(isRunning(yield* holderOf(staged.root))).toBe(true)
    expect(yield* textOf(join(staged.job.output_dir, "run.yml"))).toContain("status: succeeded\n")
    expect(yield* isThere(join(staged.raw, "worker.log"))).toBe(false)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("an export child that gives no answer while a process outside the group holds its output open is ended at its time limit and not waited for: the sessions are not exported, and the worker completes", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ raw }) => reportIn(raw))
    yield* holderIsStoppedAtTheEnd(staged.root)
    const startedAs = withItsOutputHeld({ which: "the sessions", root: staged.root, then: "gives-no-answer" })
    const record = yield* workerOn(staged, { limits: { write: 500 }, startedAs })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      `Session export incomplete; native state retained in the run store: ExportChildFailure: ${NO_ANSWER_IN_HALF_A_SECOND}\n`
    )
    expect(isRunning(yield* holderOf(staged.root))).toBe(true)
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

live("a named pipe at raw/transcript.jsonl is refused before any open: a process that waits at the pipe for a writer stays waiting", () =>
  Effect.gen(function*() {
    const staged = yield* openCodeRun(({ root, raw }) => {
      const waiting = `setsid sh -c 'echo $$ > "${root}/holder.pid"; exec cat < "${raw}/transcript.jsonl" > "${root}/received"' </dev/null >/dev/null 2>&1 &`
      return `if [[ "$*" != *"--session"* ]]; then ${pipeAt(`${raw}/transcript.jsonl`, root, "no-other-end")}; ${waiting} while [ ! -e '${root}/holder.pid' ]; do sleep 0.05; done; sleep 0.3; fi`
    })
    expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
    expect(yield* completionOf(staged)).toMatchObject({ state: "finished", end: "error", error: notOpened(join(staged.raw, "transcript.jsonl")) })
    expect(yield* isThere(join(staged.root, "received"))).toBe(false)
    expect(isRunning(Number(yield* textOf(join(staged.root, "holder.pid"))))).toBe(true)
  }), 30_000)

const BESIDE_THE_DATABASE: ReadonlyArray<{ readonly what: string; readonly file: string; readonly left: (path: string, root: string) => string }> = [
  { what: "a named pipe at the rollback journal", file: "opencode.db-journal", left: (path, root) => pipeAt(path, root, "no-other-end") },
  { what: "a link at the write-ahead log", file: "opencode.db-wal", left: (path, root) => `ln -s '${root}/job.json' '${path}'` },
  { what: "a link at the database itself", file: "opencode.db", left: (path, root) => `mv '${path}' '${root}/moved.db'; ln -s '${root}/moved.db' '${path}'` }
]

for (const beside of BESIDE_THE_DATABASE) {
  live(`${beside.what} of the session database of OpenCode is not opened: the sessions are not exported, and the worker completes`, () =>
    Effect.gen(function*() {
      const staged = yield* openCodeRun(({ root, raw }) => `${beside.left(`${root}/state/home/.local/share/opencode/${beside.file}`, root)}; ${reportIn(raw)}`)
      yield* openCodeSessions(staged.root, ["ses_test"])
      expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
      const completion = yield* completionOf(staged)
      expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(completion.omitted).toEqual(SESSIONS_NOT_EXPORTED)
      expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
        `Session export incomplete; native state retained in the run store: Error: ${notOpened(join(staged.root, "state/home/.local/share/opencode", beside.file))}\n`
      )
      expect(yield* isThere(join(staged.root, "state/opencode.snapshot.sqlite"))).toBe(false)
    }), 30_000)
}

const SESSION_DATABASE = "state/home/.local/share/opencode/opencode.db"

const openCodeRunThatExports = (behaviour: (place: { readonly root: string; readonly raw: string }) => string) =>
  stagedRun({ afterVersion: (place) => `if [ "$1" = "export" ]; then echo "{\\"id\\":\\"$2\\"}"; exit 0; fi\ncat >/dev/null\n${SESSION}\n${behaviour(place)}` })

for (const end of PIPE_ENDS) {
  live(`a named pipe that takes the place of the session database of OpenCode after the worker looked at the path (${end}) is not waited for: the sessions are not exported, and the worker completes`, () =>
    Effect.gen(function*() {
      const staged = yield* openCodeRunThatExports(({ root, raw }) =>
        `mv '${root}/${SESSION_DATABASE}' '${root}/moved.db'; ${pipeAt(`${root}/${SESSION_DATABASE}`, root, end)}; ${reportIn(raw)}`
      )
      yield* openCodeSessions(staged.root, ["ses_test"])
      const database = join(staged.root, SESSION_DATABASE)
      yield* openersAreReleasedAtTheEnd(database)
      const entry = [ENTRY_WHERE_ONE_PATH_LOOKS_REGULAR, "--looked-at", database, "--seen-as", join(staged.root, "moved.db")]
      expect(yield* workerProcessOn(staged, entry)).toEqual(ENDED_BY_ITSELF)
      const completion = yield* completionOf(staged)
      expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
      expect(completion.omitted).toEqual(SESSIONS_NOT_EXPORTED)
      expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
        `Session export incomplete; native state retained in the run store: Error: ${notOpened(database)}\n`
      )
      expect(yield* isThere(join(staged.root, "state/opencode.snapshot.sqlite"))).toBe(false)
      if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
    }), 30_000)
}

for (const end of PIPE_ENDS) {
  live(`a named pipe that takes the place of raw/report.md after the worker looked at the path (${end}) is not waited for: the run has no report, and the worker completes`, () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const staged = yield* stagedRun({
        afterVersion: ({ root, raw }) => `cat >/dev/null\necho '# Report' > '${root}/moved.md'; ${pipeAt(`${raw}/report.md`, root, end)}`
      })
      const report = join(staged.raw, "report.md")
      yield* openersAreReleasedAtTheEnd(report)
      const entry = [ENTRY_WHERE_ONE_PATH_LOOKS_REGULAR, "--looked-at", report, "--seen-as", join(staged.root, "moved.md")]
      expect(yield* workerProcessOn(staged, entry)).toEqual(ENDED_BY_ITSELF)
      expect(yield* completionOf(staged)).toMatchObject({ state: "finished", status: "failed", end: "completed", error: "report.md is missing or empty" })
      expect((yield* fs.lstat(report)).type).toBe("FIFO")
      if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
    }), 30_000)
}

live("a named pipe at the shared memory file beside the session database of OpenCode is never opened: the sessions are exported, and the worker completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRunThatExports(({ root, raw }) => `${pipeAt(`${root}/${SESSION_DATABASE}-shm`, root, "no-other-end")}; ${reportIn(raw)}`)
    yield* openCodeSessions(staged.root, ["ses_test"])
    expect(yield* workerProcessOn(staged)).toEqual(ENDED_BY_ITSELF)
    const completion = yield* completionOf(staged)
    expect(completion).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(completion.omitted).toEqual([])
    expect(yield* textOf(join(staged.raw, "sessions/ses_test.json"))).toBe('{"id":"ses_test"}\n')
    expect((yield* fs.lstat(join(staged.root, `${SESSION_DATABASE}-shm`))).type).toBe("FIFO")
  }), 30_000)

live("the sessions of OpenCode are read from a copy that only the worker can reach: a session that is still in the write-ahead log is exported, the snapshot holds it, and the copy is removed", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRunThatExports(({ raw }) => reportIn(raw))
    const database = join(staged.root, SESSION_DATABASE)
    const writing = join(staged.root, "writing.db")
    yield* fs.makeDirectory(dirname(database), { recursive: true })
    const open = new Database(writing)
    yield* Effect.addFinalizer(() => Effect.sync(() => open.close()))
    open.exec("PRAGMA journal_mode = WAL; CREATE TABLE session (id TEXT); CREATE TABLE part (data TEXT); INSERT INTO session (id) VALUES ('ses_in_the_log')")
    yield* fs.copyFile(writing, database)
    yield* fs.copyFile(`${writing}-wal`, `${database}-wal`)
    const before = yield* fs.readFile(database)
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toEqual([])
    expect(yield* textOf(join(staged.raw, "sessions/ses_in_the_log.json"))).toBe('{"id":"ses_in_the_log"}\n')
    expect((yield* fs.readDirectory(join(staged.root, "state"))).sort()).toEqual(["home", "opencode.snapshot.sqlite"])
    expect(yield* fs.readFile(database)).toEqual(before)
    expect((yield* fs.readDirectory(dirname(database))).sort()).toEqual(["opencode.db", "opencode.db-wal"])
    const snapshot = new Database(join(staged.root, "state/opencode.snapshot.sqlite"), { readonly: true })
    yield* Effect.addFinalizer(() => Effect.sync(() => snapshot.close()))
    expect(snapshot.query("SELECT id FROM session").all()).toEqual([{ id: "ses_in_the_log" }])
  }), 20_000)

const notExportedBecause = (sentence: string): string => `Session export incomplete; native state retained in the run store: Error: ${sentence}\n`

live("a session database of OpenCode above 1024 MiB is not copied: the sessions are not exported, no copy is left in the run store, and the worker completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRunThatExports(({ root, raw }) => `truncate -s 1073741825 '${root}/${SESSION_DATABASE}'; ${reportIn(raw)}`)
    yield* fs.makeDirectory(dirname(join(staged.root, SESSION_DATABASE)), { recursive: true })
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      notExportedBecause(`Refused to copy a file of the session database above 1024 MiB: ${join(staged.root, SESSION_DATABASE)}`)
    )
    expect(yield* fs.readDirectory(join(staged.root, "state"))).toEqual(["home"])
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

const whereTimePassesAtEachReadOf = (path: string, passes: Effect.Effect<void>): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (opened: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
          opened !== path ? files.open(opened, options) : Effect.map(files.open(opened, options), (file): FileSystem.File => ({
            [FileSystem.FileTypeId]: FileSystem.FileTypeId,
            stat: file.stat,
            sync: file.sync,
            seek: (offset, from) => file.seek(offset, from),
            read: (buffer, read) => file.read(buffer, read),
            readAlloc: (size, read) => Effect.andThen(passes, file.readAlloc(size, read)),
            truncate: (length) => file.truncate(length),
            write: (buffer) => file.write(buffer),
            writeAll: (buffer) => file.writeAll(buffer)
          }))
      }))
    ),
    BunFileSystem.layer
  ))

timed("the copy of the session database of OpenCode has 10 seconds: a copy that does not end by then is stopped, the sessions are not exported, no copy is left in the run store, and the worker completes", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const fs = yield* FileSystem.FileSystem
    const staged = yield* openCodeRunThatExports(({ raw }) => reportIn(raw))
    yield* openCodeSessions(staged.root, ["ses_test"])
    const database = join(staged.root, SESSION_DATABASE)
    const record = yield* workerOn(staged, { files: whereTimePassesAtEachReadOf(database, time.advance("10 seconds")) })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
    expect(record.omitted).toEqual(SESSIONS_NOT_EXPORTED)
    expect(yield* textOf(join(staged.raw, "worker.log"))).toContain(
      notExportedBecause(`The copy of the session database did not end in 10 seconds and was stopped: ${database}`)
    )
    expect(yield* fs.readDirectory(join(staged.root, "state"))).toEqual(["home"])
    expect(yield* completionOf(staged)).toEqual(record)
  }), 20_000)

const whereOnePathLooksLikeAFile = (path: string, regular: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.fresh(Layer.provide(
    Layer.effect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, (files) => ({ ...files, lstat: (looked: string) => files.lstat(reaches(looked, path) ? regular : looked) }))),
    BunFileSystem.layer
  ))

const openersAreReleasedAtTheEnd = (pipe: string) =>
  Effect.addFinalizer(() => Effect.ignore(Effect.scoped(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.open(pipe, { flag: "r+" })))))

for (const end of PIPE_ENDS) {
  live(`a named pipe that takes the place of raw/transcript.jsonl after the worker looked at the path (${end}) is opened without a wait and refused by its type`, () =>
    Effect.gen(function*() {
      const staged = yield* openCodeRun(({ root, raw }) => `if [[ "$*" != *"--session"* ]]; then ${pipeAt(`${raw}/transcript.jsonl`, root, end)}; fi`)
      const transcript = join(staged.raw, "transcript.jsonl")
      yield* holderIsStoppedAtTheEnd(staged.root)
      yield* openersAreReleasedAtTheEnd(transcript)
      const worker = workerOn(staged, { files: whereOnePathLooksLikeAFile(transcript, join(staged.root, "job.json")) })
      const record = yield* Effect.timeoutOption(worker, WORKER_PROCESS_LIMIT_MS)
      expect(Option.map(record, (ended) => ended.error)).toEqual(Option.some(notOpened(transcript)))
      if (end === "held-open") expect(yield* textOf(join(staged.root, "received"))).toBe("")
    }), 30_000)
}

const whereTheFirstOpenNeverReturns = (path: string): Layer.Layer<FileSystem.FileSystem> => {
  const opens = { count: 0 }
  return Layer.fresh(Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (opened: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
          reaches(opened, path) && opens.count++ === 0 ? Effect.uninterruptible(Effect.never) : files.open(opened, options)
      }))
    ),
    BunFileSystem.layer
  ))
}

live("a log line that waits does not keep the worker from its exit at the end of the grace period: the exit follows about one second later", () =>
  Effect.gen(function*() {
    const staged = yield* stagedRun({ afterVersion: ({ root }) => `cat >/dev/null\n${SESSION}\ntrap 'sleep 3; exit 0' TERM\n: > '${root}/ready'\nsleep 20 & wait` })
    const received = yield* Deferred.make<StopSignal>()
    const exits: Array<{ readonly code: number; readonly afterMs: number }> = []
    const asked = { at: 0 }
    const worker = yield* Effect.forkChild(
      workerOn(staged, {
        stop: stopOn(received),
        limits: { grace: 300, exit: (code) => exits.push({ code, afterMs: performance.now() - asked.at }) },
        files: whereTheFirstOpenNeverReturns(join(staged.raw, "worker.log"))
      })
    )
    yield* untilThere(join(staged.root, "ready"))
    asked.at = performance.now()
    yield* Deferred.succeed(received, "SIGTERM")
    const record = yield* Fiber.join(worker)
    expect(exits.map((exit) => exit.code)).toEqual([1])
    expect(exits[0]?.afterMs).toBeGreaterThanOrEqual(1300)
    expect(exits[0]?.afterMs).toBeLessThan(2300)
    expect(record).toMatchObject({ state: "finished", end: "cancelled" })
  }), 20_000)
