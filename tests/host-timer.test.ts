import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { expect } from "bun:test"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { HostTimer, TimerPlace } from "../src/host-timer"
import { SpawnError, Subprocess } from "../src/subprocess"
import * as it from "./support/effect"
import { temporaryDirectory } from "./support/workspace"

const live = it.liveLayer(BunFileSystem.layer)

const HOME = "/home/operator/.ultrafuzz"

const unitOf = (home: string): string => `ultrafuzz-cleanup-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`

type Answer = (command: ReadonlyArray<string>) => { readonly code: number; readonly stderr: string } | "systemctl is missing"

const hostWhoseSystemctl = Effect.fn("hostWhoseSystemctl")(function*(answer: Answer, paths: Partial<Pick<TimerPlace, "runtime" | "entry">> = {}) {
  const fs = yield* FileSystem.FileSystem
  const unitDirectory = join(yield* temporaryDirectory, "systemd/user")
  const calls: Array<string> = []
  const subprocess = Layer.succeed(Subprocess, Subprocess.of({
    run: (command) =>
      Effect.suspend(() => {
        calls.push(command.join(" "))
        const answered = answer(command)
        if (answered === "systemctl is missing") {
          return Effect.fail(new SpawnError({ program: "systemctl", reason: "spawn systemctl ENOENT", code: "ENOENT", cause: new Error("spawn systemctl ENOENT") }))
        }
        return Effect.succeed({ stdout: "", stderr: answered.stderr, ending: { _tag: "Exited", code: answered.code } as const, cutoff: "none" as const })
      }),
    spawn: () => Effect.die("The timer starts no process that it does not wait for."),
    detached: () => Effect.die("The timer starts no process that it does not wait for.")
  }))
  const place: TimerPlace = { unitDirectory, runtime: paths.runtime ?? "/usr/local/bin/bun", entry: paths.entry ?? "/opt/ultrafuzz/dist/cli.js" }
  const timer = yield* Effect.provide(Effect.map(HostTimer, (service) => service), Layer.provide(HostTimer.layer, subprocess)).pipe(
    Effect.provideService(TimerPlace, place)
  )
  const unitFiles = Effect.map(Effect.orElseSucceed(fs.readDirectory(unitDirectory), () => []), (names) => [...names].sort())
  return { timer, calls, unitDirectory, unitFiles, textOf: (name: string) => fs.readFileString(join(unitDirectory, name)) }
})

const answers: Answer = () => ({ code: 0, stderr: "" })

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
