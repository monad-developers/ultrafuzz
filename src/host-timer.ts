import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { Context, Duration, Effect, FileSystem, Layer, Schema } from "effect"
import { existsFollowingLinks } from "./files"
import { exitCode, Subprocess } from "./subprocess"

class HostTimerFailure extends Schema.TaggedError<HostTimerFailure>()("HostTimerFailure", { message: Schema.String }) {}

const failed = (message: string): HostTimerFailure => new HostTimerFailure({ message })

interface TimerPlace {
  readonly unitDirectory: string
  readonly runtime: string
  readonly entry: string
}

const placeOfThisProgram = (): TimerPlace => ({
  unitDirectory: join(process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "systemd/user"),
  runtime: process.execPath,
  entry: Bun.main
})

const SYSTEMCTL_LIMIT: Duration.Input = "30 seconds"
const SAID_BY_SYSTEMCTL = 500
const UNIT_FILE_MODE = 0o644
const ENDS_A_UNIT_LINE_OR_A_QUOTE = /["\n\r]/
const UNIT_FILE_REMOVAL_LIMIT = Duration.seconds(10)

const unitNameOf = (home: string): string => `ultrafuzz-cleanup-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`

export const timerUnitOf = (home: string): string => `${unitNameOf(home)}.timer`

const insideQuotesOfExecStart = (path: string): string =>
  path.replaceAll("\\", () => "\\\\").replaceAll("%", () => "%%").replaceAll("$", () => "$$")

const serviceText = (place: TimerPlace, home: string): string =>
  [
    "[Unit]",
    "Description=Remove the stores of old ultrafuzz runs",
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=${[place.runtime, place.entry].map((path) => `"${insideQuotesOfExecStart(path)}"`).join(" ")} --home "${insideQuotesOfExecStart(home)}" cleanup`,
    ""
  ].join("\n")

const TIMER_TEXT = [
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

export class HostTimer extends Context.Service<HostTimer, {
  readonly install: (home: string) => Effect.Effect<{ readonly unit: string }, HostTimerFailure>
  readonly remove: (home: string) => Effect.Effect<void, HostTimerFailure>
}>()("ultrafuzz/HostTimer") {
  static readonly layerAt = (place: TimerPlace) =>
    Layer.effect(
      HostTimer,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const subprocess = yield* Subprocess

        const onDisk = Effect.provideService(FileSystem.FileSystem, fs)

        const filesOf = (home: string) => {
          const timer = timerUnitOf(home)
          return { timer, paths: [join(place.unitDirectory, `${unitNameOf(home)}.service`), join(place.unitDirectory, timer)] as const }
        }

        const systemctl = Effect.fn("HostTimer.systemctl")(function*(...args: ReadonlyArray<string>) {
          const done = yield* Effect.mapError(
            subprocess.run(["systemctl", "--user", ...args], { timeout: SYSTEMCTL_LIMIT }),
            (failure) => failed(failure.message)
          )
          if (done.cutoff === "none" && exitCode(done.ending) === 0) return
          const said = (done.stderr || done.stdout).trim().slice(-SAID_BY_SYSTEMCTL)
          return yield* failed(`systemctl --user ${args.join(" ")} failed (${done.cutoff === "timed-out" ? "no answer in time" : exitCode(done.ending) ?? "signal"})${said ? `: ${said}` : "."}`)
        })

        const inWordsOfTheSystem = <A>(work: Effect.Effect<A, { readonly message: string }>, doing: string) =>
          Effect.mapError(work, (failure) => failed(`The timer units in ${place.unitDirectory} could not be ${doing}: ${failure.message}`))

        const notDeletedInTime = failed(
          `The timer units in ${place.unitDirectory} could not be removed: the file system did not answer in ${Duration.toSeconds(UNIT_FILE_REMOVAL_LIMIT)} seconds.`
        )

        const deleted = (paths: ReadonlyArray<string>) =>
          inWordsOfTheSystem(Effect.forEach(paths, (path) => fs.remove(path, { force: true }), { concurrency: 1, discard: true }), "removed").pipe(
            Effect.timeoutOrElse({ duration: UNIT_FILE_REMOVAL_LIMIT, orElse: () => Effect.fail(notDeletedInTime) })
          )

        const install = Effect.fn("HostTimer.install")(function*(home: string) {
          const unsafe = [place.runtime, place.entry, home].find((path) => ENDS_A_UNIT_LINE_OR_A_QUOTE.test(path))
          if (unsafe !== undefined) return yield* failed(`A path with a double quote or a line break cannot be written to a systemd unit: ${JSON.stringify(unsafe)}`)
          if (place.runtime.includes("$")) return yield* failed(`A program path with a dollar sign cannot be written to a systemd unit: ${JSON.stringify(place.runtime)}`)
          const { paths, timer } = filesOf(home)
          const [service, schedule] = paths
          const withdrawn = Effect.ignore(deleted(paths))
          const written = Effect.gen(function*() {
            yield* fs.makeDirectory(place.unitDirectory, { recursive: true })
            yield* fs.writeFileString(service, serviceText(place, home), { mode: UNIT_FILE_MODE })
            yield* fs.writeFileString(schedule, TIMER_TEXT, { mode: UNIT_FILE_MODE })
          })
          yield* Effect.onError(inWordsOfTheSystem(written, "written"), () => withdrawn)
          yield* Effect.onError(systemctl("daemon-reload"), () => withdrawn)
          yield* Effect.onError(
            systemctl("enable", "--now", timer),
            () => Effect.ignore(systemctl("disable", "--now", timer)).pipe(Effect.andThen(withdrawn), Effect.andThen(Effect.ignore(systemctl("daemon-reload"))))
          )
          return { unit: timer }
        })

        const remove = Effect.fn("HostTimer.remove")(function*(home: string) {
          const { paths, timer } = filesOf(home)
          const present = yield* inWordsOfTheSystem(Effect.forEach(paths, (path) => onDisk(existsFollowingLinks(path)), { concurrency: 1 }), "read")
          if (!present.includes(true)) return
          const disabled = yield* Effect.exit(systemctl("disable", "--now", timer))
          yield* deleted(paths)
          yield* systemctl("daemon-reload")
          yield* disabled
        })

        return HostTimer.of({ install, remove })
      })
    )

  static readonly layer = Layer.unwrap(Effect.sync(() => HostTimer.layerAt(placeOfThisProgram())))
}
