import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { closeSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { Clock, DateTime, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, PlatformError, Predicate } from "effect"
import { adapterOf, usageFromEvents } from "../src/harness-adapters"
import { harnessCommand } from "../src/harnesses"
import { Stop, type StopSignal } from "../src/runtime"
import { exitCode, Subprocess } from "../src/subprocess"
import { HARNESSES } from "../src/types"
import { JobInvalid, JobNotJson, splitAtSafeCut, WorkerLimits } from "../src/worker"
import * as it from "./support/effect"
import { TestTime } from "./support/time"
import { FIXTURE_KEY, preparedHarness, stagedJob, stagedRun, workerOn } from "./support/worker"

const live = it.liveLayer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))
const timed = it.layer(Layer.mergeAll(BunFileSystem.layer, Subprocess.layer))

const WORKER_ENTRY = resolve(import.meta.dir, "../src/worker.ts")
const ENTRY_WITH_A_READ_THAT_NEVER_ENDS = resolve(import.meta.dir, "fixtures/worker/entry-with-a-read-that-never-ends.ts")

const SESSION = `echo '{"type":"text","sessionID":"ses_test"}'`

const untilThere = Effect.fn("untilThere")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  while (!(yield* fs.exists(path))) yield* Effect.sleep(10)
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
    expect(splitAtSafeCut("abc", { key, last: false })).toEqual({ ready: "", held: "abc", redactions: Option.some(0) })
    expect(splitAtSafeCut("a line of output 01234", { key, last: false })).toEqual({ ready: "a line of out", held: "put 01234", redactions: Option.some(0) })
    expect(splitAtSafeCut("put 0123456789 and 0123456789 more", { key, last: false })).toEqual({
      ready: "put [REDACTED] and [REDAC",
      held: "TED] more",
      redactions: Option.some(2)
    })
    expect(splitAtSafeCut("TED] more", { key, last: true })).toEqual({ ready: "TED] more", held: "", redactions: Option.some(0) })
    const rocket = "\u{1F680}"
    expect(splitAtSafeCut(`ab${rocket}123456789`, { key, last: false })).toEqual({ ready: `ab${rocket}`, held: "123456789", redactions: Option.some(0) })
    expect(splitAtSafeCut(`ab${rocket}12345678`, { key, last: false })).toEqual({ ready: "ab", held: `${rocket}12345678`, redactions: Option.some(0) })
    expect(splitAtSafeCut("no key, so nothing waits", { key: "", last: false })).toEqual({ ready: "no key, so nothing waits", held: "", redactions: Option.none() })
  }))

live("each harness has its whole command line: the model, the effort and the session to continue", () =>
  Effect.gen(function*() {
    const lines: Record<string, ReadonlyArray<string>> = {}
    for (const harness of HARNESSES) {
      const staged = yield* stagedJob(harness)
      staged.job.record.harness.effort = "high"
      const context = yield* preparedHarness(staged, "secret")
      lines[harness] = [harnessCommand(context).join(" "), harnessCommand({ ...context, effort: undefined }, "ses_1").join(" ")]
      expect(adapterOf(harness).name).toBe(harness)
    }
    expect(lines).toEqual({
      "claude-code": [
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model vendor/model --effort high",
        "claude --print --verbose --output-format stream-json --permission-mode bypassPermissions --strict-mcp-config --setting-sources user --model vendor/model --resume ses_1"
      ],
      opencode: ["opencode run --format json --model openrouter/vendor/model --variant high", "opencode run --format json --model openrouter/vendor/model --session ses_1"],
      codex: ["codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -", "codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox resume ses_1 -"]
    })
  }))

live("an accounting event of an unexpected shape counts as unknown and does not end the worker", () =>
  Effect.sync(() => {
    const unknownTotals = { input_tokens: null, output_tokens: null, cost_usd: null }
    expect(usageFromEvents("opencode", [{ type: "step_finish" }, { type: "step_finish", part: "text" }])).toEqual({
      ...unknownTotals,
      cost_provenance: "OpenCode completed lead step_finish.cost; estimate, subagents may be absent"
    })
    expect(usageFromEvents("claude-code", [{ type: "result", modelUsage: { "vendor/model": null }, total_cost_usd: 1 }])).toEqual({
      input_tokens: null,
      output_tokens: null,
      cost_usd: 1,
      cost_provenance: "Claude Code latest cumulative result.total_cost_usd per session; estimate"
    })
    expect(usageFromEvents("codex", [{ type: "turn.completed", usage: null }])).toEqual({
      ...unknownTotals,
      cost_provenance: "Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent"
    })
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
      expect(failure).toBeInstanceOf(JobInvalid)
      expect(failure.message).toBe(`Invalid worker job: ${job}`)
    }
    yield* fs.writeFileString(job, JSON.stringify({ ...staged.job, record: { ...staged.job.record, harness: { name: "cursor", model: "m" } } }))
    expect((yield* Effect.flip(workerOn(staged))).message).toBe(`Invalid worker job: ${job}`)
    yield* fs.writeFileString(job, '{"record":')
    const malformed = yield* Effect.flip(workerOn(staged))
    expect(malformed).toBeInstanceOf(JobNotJson)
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
    const complete = JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(complete).toEqual(JSON.parse(JSON.stringify(finished)))
    expect(Object.keys(complete)).toEqual([...Object.keys(record), "redactions"])
    expect(complete).toMatchObject({ added_by_a_later_version: { n: 1 }, executor: { note: "kept" }, last_key: [1, 2], status: "succeeded" })
    expect(yield* fs.readFileString(join(staged.root, "run.json"))).toBe(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect((yield* fs.readDirectory(staged.root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  }), 20_000)

live("a stop request is a value: the worker stops the harness, exports and writes its record with the end cancelled", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      harness: "claude-code",
      afterVersion: ({ root, raw }) =>
        `cat >/dev/null\necho '{"type":"system","session_id":"c1a0de00-0000-4000-8000-00000000e901"}'\ntrap 'echo "# Written at the stop" > "${raw}/report.md"; exit 0' TERM\n: > '${root}/ready'\nfor i in $(seq 1 300); do sleep 0.1; done`
    })
    const received = yield* Deferred.make<StopSignal>()
    const exits: Array<number> = []
    const worker = yield* Effect.forkChild(
      workerOn(staged, { stop: Layer.succeed(Stop, Stop.of({ claim: Effect.succeed(received) })), limits: { grace: 60_000, exit: (code) => exits.push(code) } })
    )
    yield* untilThere(join(staged.root, "ready"))
    yield* Deferred.succeed(received, "SIGINT")
    const record = yield* Fiber.join(worker)
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "cancelled", exit_code: 0, continuation: null })
    expect(exits).toEqual([])
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
    expect((yield* fs.readFileString(staged.syncCalls)).trim().split("\n")).toEqual([`-f ${staged.root}`, staged.root, `-f ${staged.root}`, staged.root])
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
        open: (path: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) => path === transcript ? Effect.map(files.open(path, options), refusingEveryWrite) : files.open(path, options)
      }))
    )
    const started = yield* Clock.currentTimeMillis
    const record = yield* workerOn(staged, { files: Layer.provide(transcriptTakesNoWrite, BunFileSystem.layer) })
    expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(10_000)
    expect(isRunning(yield* harnessProcess(staged.raw))).toBe(false)
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: null, continuation: null, error: "ENOSPC: no space left on device, write" })
    expect(yield* fs.readFileString(transcript)).toBe("")
    expect(yield* fs.readFileString(join(staged.raw, "worker.log"))).toContain(" ENOSPC: no space left on device, write\n")
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
    expect((yield* fs.readFileString(staged.syncCalls)).trim().split("\n")).toEqual([`-f ${staged.root}`, staged.root, `-f ${staged.root}`, staged.root])
  }), 20_000)

const descriptorOf = (file: FileSystem.File): number | undefined =>
  Predicate.hasProperty(file, "fd") && Predicate.isNumber(file.fd) ? file.fd : undefined

const whereTheCloseOfOneFileIsRefused = (path: string): Layer.Layer<FileSystem.FileSystem> =>
  Layer.provide(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (files) => ({
        ...files,
        open: (opened: string, options?: Parameters<FileSystem.FileSystem["open"]>[1]) =>
          opened === path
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
  )

live("a close of worker.log that the system refuses does not stop the worker: the line of a failed sync is written, and the completion record follows", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'\nexit 0` })
    yield* fs.writeFileString(join(staged.bin, "sync"), "#!/bin/sh\necho refused >&2\nexit 1\n")
    const log = join(staged.raw, "worker.log")
    const record = yield* workerOn(staged, { files: whereTheCloseOfOneFileIsRefused(log) })
    expect(record).toMatchObject({ state: "finished", status: "succeeded", end: "completed", exit_code: 0 })
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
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
        stop: Layer.succeed(Stop, Stop.of({ claim: Effect.succeed(received) })),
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
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
  }), 20_000)

live("a harness that the system cannot start is recorded as unavailable in the words of the system, and the worker completes", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({ afterVersion: () => "exit 0" })
    yield* fs.remove(join(staged.bin, "opencode"))
    const record = yield* workerOn(staged)
    expect(record).toMatchObject({ state: "finished", status: "failed", end: "error", exit_code: null })
    expect(record.error).toBe('Harness unavailable: Executable not found in $PATH: "opencode"')
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
  }), 20_000)

live("a character that the export command writes in two parts is one character in the session file", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const staged = yield* stagedRun({
      afterVersion: ({ raw }) =>
        `if [ "$1" = "export" ]; then printf '{"text":"\\360\\237'; sleep 0.3; printf '\\232\\200"}\\n'; exit 0; fi\ncat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'`
    })
    const directory = join(staged.root, "state/home/.local/share/opencode")
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.sync(() => {
      const database = new Database(join(directory, "opencode.db"))
      database.exec("CREATE TABLE session (id TEXT); CREATE TABLE part (data TEXT); INSERT INTO session (id) VALUES ('ses_split')")
      database.close()
    })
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
      Effect.map(FileSystem.FileSystem, (files) => ({ ...files, readFile: (path: string) => path === stuck ? Effect.never : files.readFile(path) }))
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
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toEqual(record)
  }), 20_000)

live("the entry prints the run and its status and exits with 0, and a root that it cannot write ends it with the words of the system and 1", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const subprocess = yield* Subprocess
    const staged = yield* stagedRun({ afterVersion: ({ raw }) => `cat >/dev/null\n${SESSION}\necho '# Report' > '${raw}/report.md'` })
    const env = { PATH: `${staged.bin}:${dirname(process.execPath)}:/usr/bin:/bin`, OPENROUTER_API_KEY: FIXTURE_KEY }
    const done = yield* subprocess.run([process.execPath, WORKER_ENTRY, "--unknown", "--root", staged.root], { env, cwd: staged.root })
    expect({ code: exitCode(done.ending), stdout: done.stdout, stderr: done.stderr }).toEqual({ code: 0, stdout: `{"id":"${staged.job.record.id}","status":"succeeded"}\n`, stderr: "" })
    expect(JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))).toMatchObject({ state: "finished", status: "succeeded", end: "completed" })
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
    const complete = JSON.parse(yield* fs.readFileString(join(staged.root, "complete.json")))
    expect(complete.omitted).toEqual([{ path: ".", reason: "Worker redaction pass stopped at the time limit; the collector redacts again before it packages" }])
  }), 40_000)
