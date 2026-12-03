import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { join } from "node:path"
import { Effect, Fiber, FileSystem, PlatformError } from "effect"
import { HostTimer } from "../src/host-timer"
import * as it from "./support/effect"
import { hostWhoseSystemctl, systemctlAnswers as answers, unitOf } from "./support/host-timer"
import { TestTime } from "./support/time"

const live = it.liveLayer(BunFileSystem.layer)
const timed = it.layer(BunFileSystem.layer)

const HOME = "/home/operator/.ultrafuzz"

const TIMER_UNIT = [
  "[Unit]",
  "Description=Remove the stores of old ultrafuzz runs every hour",
  "",
  "[Timer]",
  "OnCalendar=hourly",
  "RandomizedDelaySec=10min",
  "Persistent=true",
  "",
  "[Install]",
  "WantedBy=timers.target",
  ""
].join("\n")

type Host = Effect.Success<ReturnType<typeof hostWhoseSystemctl>>

const timerOn = (host: Host, fs: FileSystem.FileSystem) =>
  Effect.provide(Effect.map(HostTimer, (service) => service), host.layer).pipe(Effect.provideService(FileSystem.FileSystem, fs))

const serviceUnit = (execStart: string): string =>
  ["[Unit]", "Description=Remove the stores of old ultrafuzz runs", "", "[Service]", "Type=oneshot", `ExecStart=${execStart}`, ""].join("\n")

live("the install writes a oneshot service that runs cleanup on the workspace and an hourly timer, both named after the workspace, and then reloads systemd and enables the timer", () =>
  Effect.gen(function*() {
    const host = yield* hostWhoseSystemctl(answers)
    const unit = unitOf(HOME)
    expect(yield* host.timer.install(HOME)).toEqual({ unit: `${unit}.timer` })
    expect(yield* host.unitFiles).toEqual([`${unit}.service`, `${unit}.timer`])
    expect(yield* host.textOf(`${unit}.service`)).toBe(serviceUnit(`"/usr/local/bin/bun" "/opt/ultrafuzz/dist/cli.js" --home "/home/operator/.ultrafuzz" cleanup`))
    expect(yield* host.textOf(`${unit}.timer`)).toBe(TIMER_UNIT)
    expect(host.calls).toEqual(["systemctl --user daemon-reload", `systemctl --user enable --now ${unit}.timer`])
    const service = yield* host.textOf(`${unit}.service`)
    for (const never of ["Environment", "--executor", "TOKEN", "--json"]) expect(service).not.toContain(never)
  }))

live("a space, a percent sign, a dollar sign and a backslash in a path are written so that systemd reads the path as it is, and each workspace has units of its own", () =>
  Effect.gen(function*() {
    const home = "/home/an operator/100% $HOME\\runs"
    const host = yield* hostWhoseSystemctl(answers, { runtime: "/opt/my tools/bun", entry: "/opt/50%/cli.js" })
    yield* host.timer.install(home)
    yield* host.timer.install(HOME)
    expect(unitOf(home)).not.toBe(unitOf(HOME))
    expect(yield* host.unitFiles).toEqual([`${unitOf(HOME)}.service`, `${unitOf(HOME)}.timer`, `${unitOf(home)}.service`, `${unitOf(home)}.timer`].sort())
    expect(yield* host.textOf(`${unitOf(home)}.service`)).toBe(
      serviceUnit(`"/opt/my tools/bun" "/opt/50%%/cli.js" --home "/home/an operator/100%% $$HOME\\\\runs" cleanup`)
    )
  }))

live("a path with a double quote or a line break is refused before a unit is written or systemctl is run", () =>
  Effect.gen(function*() {
    for (const home of ['/home/a"b', "/home/a\nb", "/home/a\rb"]) {
      const host = yield* hostWhoseSystemctl(answers)
      const failure = yield* Effect.flip(host.timer.install(home))
      expect([failure._tag, failure.message]).toEqual([
        "HostTimerFailure",
        `A path with a double quote or a line break cannot be written to a systemd unit: ${JSON.stringify(home)}`
      ])
      expect([yield* host.unitFiles, host.calls]).toEqual([[], []])
    }
    const host = yield* hostWhoseSystemctl(answers, { entry: '/opt/"quoted"/cli.js' })
    expect((yield* Effect.flip(host.timer.install(HOME))).message).toContain('\\"quoted\\"')
    expect(yield* host.unitFiles).toEqual([])
  }))

live("a host without systemctl fails the install with a tagged failure and is left without a unit file", () =>
  Effect.gen(function*() {
    const host = yield* hostWhoseSystemctl(() => "systemctl is missing")
    const failure = yield* Effect.flip(host.timer.install(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", "Could not run systemctl: spawn systemctl ENOENT"])
    expect(yield* host.unitFiles).toEqual([])
    expect(host.calls).toEqual(["systemctl --user daemon-reload"])
  }))

live("a host without a systemd user session fails the install with the words of systemctl and is left without a unit file", () =>
  Effect.gen(function*() {
    const noBus = "Failed to connect to bus: No medium found\n"
    const host = yield* hostWhoseSystemctl(() => ({ code: 1, stderr: noBus }))
    const failure = yield* Effect.flip(host.timer.install(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", "systemctl --user daemon-reload failed (1): Failed to connect to bus: No medium found"])
    expect(yield* host.unitFiles).toEqual([])
  }))

live("a timer that systemd does not enable is taken back: the timer is disabled, both unit files are deleted and systemd is reloaded", () =>
  Effect.gen(function*() {
    const host = yield* hostWhoseSystemctl((command) => command.includes("enable") ? { code: 1, stderr: "" } : { code: 0, stderr: "" })
    const unit = unitOf(HOME)
    const failure = yield* Effect.flip(host.timer.install(HOME))
    expect(failure.message).toBe(`systemctl --user enable --now ${unit}.timer failed (1).`)
    expect(yield* host.unitFiles).toEqual([])
    expect(host.calls).toEqual([
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${unit}.timer`,
      `systemctl --user disable --now ${unit}.timer`,
      "systemctl --user daemon-reload"
    ])
  }))

live("the removal disables the timer, deletes both unit files of the workspace and reloads systemd, and leaves the units of another workspace", () =>
  Effect.gen(function*() {
    const host = yield* hostWhoseSystemctl(answers)
    const other = "/srv/other-workspace"
    yield* host.timer.install(HOME)
    yield* host.timer.install(other)
    host.calls.length = 0
    yield* host.timer.remove(HOME)
    expect(host.calls).toEqual([`systemctl --user disable --now ${unitOf(HOME)}.timer`, "systemctl --user daemon-reload"])
    expect(yield* host.unitFiles).toEqual([`${unitOf(other)}.service`, `${unitOf(other)}.timer`].sort())
  }))

live("the removal of a timer that was never installed runs no systemctl, and a removal on a host whose systemctl fails still deletes the unit files and then fails", () =>
  Effect.gen(function*() {
    const never = yield* hostWhoseSystemctl(() => "systemctl is missing")
    yield* never.timer.remove(HOME)
    expect(never.calls).toEqual([])
    const broken = { now: false }
    const host = yield* hostWhoseSystemctl(() => broken.now ? { code: 1, stderr: "Failed to connect to bus" } : { code: 0, stderr: "" })
    yield* host.timer.install(HOME)
    broken.now = true
    const failure = yield* Effect.flip(host.timer.remove(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", "systemctl --user daemon-reload failed (1): Failed to connect to bus"])
    expect(yield* host.unitFiles).toEqual([])
  }))

live("a runtime path with a dollar sign is refused before a unit is written or systemctl is run, and a dollar sign in the entry or in the workspace is doubled", () =>
  Effect.gen(function*() {
    const refused = yield* hostWhoseSystemctl(answers, { runtime: "/opt/$tools/bun" })
    const failure = yield* Effect.flip(refused.timer.install(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", 'A program path with a dollar sign cannot be written to a systemd unit: "/opt/$tools/bun"'])
    expect([yield* refused.unitFiles, refused.calls]).toEqual([[], []])
    const home = "/home/$USER/runs"
    const host = yield* hostWhoseSystemctl(answers, { entry: "/opt/$tools/cli.js" })
    yield* host.timer.install(home)
    expect(yield* host.textOf(`${unitOf(home)}.service`)).toBe(serviceUnit(`"/usr/local/bin/bun" "/opt/$$tools/cli.js" --home "/home/$$USER/runs" cleanup`))
  }))

timed("a failed install does not wait longer than 10 seconds for a unit file that the file system does not delete", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const time = yield* TestTime
    const host = yield* hostWhoseSystemctl(() => ({ code: 1, stderr: "" }))
    const neverDeletes = FileSystem.FileSystem.of({ ...fs, remove: () => Effect.never })
    const timer = yield* timerOn(host, neverDeletes)
    const install = yield* Effect.forkChild(Effect.flip(timer.install(HOME)))
    yield* time.asleep(10_000)
    yield* time.advance("10 seconds")
    expect((yield* Fiber.join(install)).message).toBe("systemctl --user daemon-reload failed (1).")
  }))

timed("a removal does not wait longer than 10 seconds for a unit file that the file system does not delete, also where it cannot be interrupted, and fails then without a reload", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const time = yield* TestTime
    const host = yield* hostWhoseSystemctl(answers)
    yield* host.timer.install(HOME)
    host.calls.length = 0
    const timer = yield* timerOn(host, FileSystem.FileSystem.of({ ...fs, remove: () => Effect.never }))
    const removal = yield* Effect.forkChild(Effect.flip(Effect.uninterruptible(timer.remove(HOME))))
    yield* time.asleep(10_000)
    yield* time.advance("10 seconds")
    const failure = yield* Fiber.join(removal)
    expect([failure._tag, failure.message]).toEqual([
      "HostTimerFailure",
      `The timer units in ${host.unitDirectory} could not be removed: the file system did not answer in 10 seconds.`
    ])
    expect(host.calls).toEqual([`systemctl --user disable --now ${unitOf(HOME)}.timer`])
  }), 5000)

live("a removal whose disable fails still deletes both unit files and reloads systemd, and then fails with the words of the disable", () =>
  Effect.gen(function*() {
    const host = yield* hostWhoseSystemctl((command) => command.includes("disable") ? { code: 1, stderr: "Failed to disable unit\n" } : { code: 0, stderr: "" })
    const timer = `${unitOf(HOME)}.timer`
    yield* host.timer.install(HOME)
    host.calls.length = 0
    const failure = yield* Effect.flip(host.timer.remove(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", `systemctl --user disable --now ${timer} failed (1): Failed to disable unit`])
    expect(host.calls).toEqual([`systemctl --user disable --now ${timer}`, "systemctl --user daemon-reload"])
    expect(yield* host.unitFiles).toEqual([])
  }))

timed("each systemctl call of an install and of a removal is given up after 30 seconds, and a call that was given up is a failure also when it ended with code 0", () =>
  Effect.gen(function*() {
    const time = yield* TestTime
    const timer = `${unitOf(HOME)}.timer`
    const silent = yield* hostWhoseSystemctl(() => "no answer")
    const reload = yield* Effect.forkChild(Effect.flip(silent.timer.install(HOME)))
    yield* time.asleep(30_000)
    yield* time.advance("30 seconds")
    expect((yield* Fiber.join(reload)).message).toBe("systemctl --user daemon-reload failed (no answer in time).")
    expect([silent.calls, yield* silent.unitFiles]).toEqual([["systemctl --user daemon-reload"], []])
    const enabling = yield* hostWhoseSystemctl((command) => command.includes("enable") ? "no answer" : { code: 0, stderr: "" })
    expect((yield* time.pace(Effect.flip(enabling.timer.install(HOME)), 30_000)).message).toBe(`systemctl --user enable --now ${timer} failed (no answer in time).`)
    const session = { answers: true }
    const host = yield* hostWhoseSystemctl(() => session.answers ? { code: 0, stderr: "" } : "no answer")
    yield* host.timer.install(HOME)
    session.answers = false
    host.calls.length = 0
    expect((yield* time.pace(Effect.flip(host.timer.remove(HOME)), 30_000)).message).toBe("systemctl --user daemon-reload failed (no answer in time).")
    expect([host.calls, yield* host.unitFiles]).toEqual([[`systemctl --user disable --now ${timer}`, "systemctl --user daemon-reload"], []])
  }), 5000)

const refusedWrite = PlatformError.systemError({
  _tag: "Unknown",
  module: "FileSystem",
  method: "writeFile",
  cause: Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" })
})

live("both unit files are written with mode 0644", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const host = yield* hostWhoseSystemctl(answers)
    const modes: Array<readonly [string, number | undefined]> = []
    const noting = FileSystem.FileSystem.of({
      ...fs,
      writeFileString: (path, data, options) => {
        modes.push([path, options?.mode])
        return fs.writeFileString(path, data, options)
      }
    })
    yield* (yield* timerOn(host, noting)).install(HOME)
    expect(modes).toEqual([[join(host.unitDirectory, `${unitOf(HOME)}.service`), 0o644], [join(host.unitDirectory, `${unitOf(HOME)}.timer`), 0o644]])
  }))

live("the removal acts also when only one of the two unit files is left", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    for (const gone of ["service", "timer"]) {
      const host = yield* hostWhoseSystemctl(answers)
      yield* host.timer.install(HOME)
      yield* fs.remove(join(host.unitDirectory, `${unitOf(HOME)}.${gone}`))
      host.calls.length = 0
      yield* host.timer.remove(HOME)
      expect(host.calls).toEqual([`systemctl --user disable --now ${unitOf(HOME)}.timer`, "systemctl --user daemon-reload"])
      expect(yield* host.unitFiles).toEqual([])
    }
  }))

live("an install whose second unit file cannot be written deletes the first one, runs no systemctl and fails in the words of the system", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const host = yield* hostWhoseSystemctl(answers)
    const written: Array<string> = []
    const full = FileSystem.FileSystem.of({
      ...fs,
      writeFileString: (path, data, options) =>
        path.endsWith(".timer") ? Effect.fail(refusedWrite) : Effect.andThen(fs.writeFileString(path, data, options), Effect.sync(() => written.push(path)))
    })
    const failure = yield* Effect.flip((yield* timerOn(host, full)).install(HOME))
    expect([failure._tag, failure.message]).toEqual(["HostTimerFailure", `The timer units in ${host.unitDirectory} could not be written: ${refusedWrite.message}`])
    expect([written, yield* host.unitFiles, host.calls]).toEqual([[join(host.unitDirectory, `${unitOf(HOME)}.service`)], [], []])
  }))
