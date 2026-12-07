import { createHash } from "node:crypto"
import { join } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { HostTimer } from "../../src/host-timer"
import { SpawnError, Subprocess } from "../../src/subprocess"
import { temporaryDirectory } from "./workspace"

export const unitOf = (home: string): string => `ultrafuzz-cleanup-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`

export type Answer = (command: ReadonlyArray<string>) => { readonly code: number; readonly stderr: string } | "systemctl is missing" | "no answer"

export const systemctlAnswers: Answer = () => ({ code: 0, stderr: "" })

interface Exit {
  readonly code: number
  readonly stderr: string
  readonly cutoff: "none" | "timed-out"
}

const exited = ({ code, stderr, cutoff }: Exit) => ({ stdout: "", stderr, ending: { _tag: "Exited", code } as const, cutoff })

type TimerPlace = Parameters<typeof HostTimer.layerAt>[0]

const startsNoProcess = () => Effect.die("The timer starts no process that it does not wait for.")

export const hostWhoseSystemctl = Effect.fn("hostWhoseSystemctl")(function*(answer: Answer, paths: Partial<Pick<TimerPlace, "runtime" | "entry">> = {}) {
  const fs = yield* FileSystem.FileSystem
  const unitDirectory = join(yield* temporaryDirectory, "systemd/user")
  const calls: Array<string> = []
  const subprocess = Layer.succeed(Subprocess, Subprocess.of({
    run: (command, options) =>
      Effect.suspend(() => {
        calls.push(command.join(" "))
        const answered = answer(command)
        if (answered === "no answer") {
          return options?.timeout === undefined
            ? Effect.never
            : Effect.as(Effect.sleep(options.timeout), exited({ code: 0, stderr: "", cutoff: "timed-out" }))
        }
        if (answered === "systemctl is missing") {
          return Effect.fail(new SpawnError({ program: "systemctl", reason: "spawn systemctl ENOENT", code: "ENOENT", cause: new Error("spawn systemctl ENOENT") }))
        }
        return Effect.succeed(exited({ ...answered, cutoff: "none" }))
      }),
    spawn: startsNoProcess,
    detached: startsNoProcess
  }))
  const place: TimerPlace = { unitDirectory, runtime: paths.runtime ?? "/usr/local/bin/bun", entry: paths.entry ?? "/opt/ultrafuzz/dist/cli.js" }
  const layer = Layer.fresh(Layer.provide(HostTimer.layerAt(place), subprocess))
  const timer = yield* Effect.provide(Effect.map(HostTimer, (service) => service), layer)
  const unitFiles = Effect.map(Effect.orElseSucceed(fs.readDirectory(unitDirectory), () => []), (names) => [...names].sort())
  return { timer, layer, calls, unitDirectory, unitFiles, textOf: (name: string) => fs.readFileString(join(unitDirectory, name)) }
})

export const failedReloadSaying = Effect.fn("failedReloadSaying")(function*(stderr: string) {
  const host = yield* hostWhoseSystemctl(() => ({ code: 1, stderr }))
  return yield* Effect.flip(host.timer.install("/home/of/a/failed/reload"))
})
