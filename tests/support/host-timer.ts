import { createHash } from "node:crypto"
import { join } from "node:path"
import { Effect, FileSystem, Layer } from "effect"
import { HostTimer, TimerPlace } from "../../src/host-timer"
import { SpawnError, Subprocess } from "../../src/subprocess"
import { temporaryDirectory } from "./workspace"

export const unitOf = (home: string): string => `ultrafuzz-cleanup-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`

export type Answer = (command: ReadonlyArray<string>) => { readonly code: number; readonly stderr: string } | "systemctl is missing"

export const systemctlAnswers: Answer = () => ({ code: 0, stderr: "" })

const startsNoProcess = () => Effect.die("The timer starts no process that it does not wait for.")

export const hostWhoseSystemctl = Effect.fn("hostWhoseSystemctl")(function*(answer: Answer, paths: Partial<Pick<TimerPlace, "runtime" | "entry">> = {}) {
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
    spawn: startsNoProcess,
    detached: startsNoProcess
  }))
  const place: TimerPlace = { unitDirectory, runtime: paths.runtime ?? "/usr/local/bin/bun", entry: paths.entry ?? "/opt/ultrafuzz/dist/cli.js" }
  const layer = Layer.provide(HostTimer.layer, Layer.merge(subprocess, Layer.succeed(TimerPlace, place)))
  const timer = yield* Effect.provide(Effect.map(HostTimer, (service) => service), layer)
  const unitFiles = Effect.map(Effect.orElseSucceed(fs.readDirectory(unitDirectory), () => []), (names) => [...names].sort())
  return { timer, layer, calls, unitDirectory, unitFiles, textOf: (name: string) => fs.readFileString(join(unitDirectory, name)) }
})
