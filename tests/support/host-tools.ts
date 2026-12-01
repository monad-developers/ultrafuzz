import { join } from "node:path"
import { Effect, FileSystem, Schedule } from "effect"

const environmentValue = (name: string): string | undefined => process.env[name]

const setEnvironmentValue = (name: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

export const withEnvironment = Effect.fn("withEnvironment")(function*(values: Readonly<Record<string, string>>) {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const before = Object.keys(values).map((name) => [name, environmentValue(name)] as const)
      for (const [name, value] of Object.entries(values)) setEnvironmentValue(name, value)
      return before
    }),
    (before) =>
      Effect.sync(() => {
        for (const [name, value] of before) setEnvironmentValue(name, value)
      })
  )
})

export interface RecordedCall {
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly input: string
  readonly environment: Readonly<Record<string, string>>
}

const recorder = (directory: string, recordedVariables: ReadonlyArray<string>): string =>
  [
    "#!/bin/sh",
    `home=${JSON.stringify(directory)}`,
    `call="$home/calls/$(ls "$home/calls" | wc -l | tr -d ' ')"`,
    `mkdir "$call"`,
    `for argument in "$@"; do printf '%s\\0' "$argument"; done > "$call/args"`,
    `pwd > "$call/cwd"`,
    ...recordedVariables.map((name) => `[ "\${${name}+set}" = set ] && printf '%s' "$${name}" > "$call/env.${name}"`),
    `cat > "$call/input"`,
    `if [ -f "$home/behaviour" ]; then . "$home/behaviour"; fi`,
    ""
  ].join("\n")

export const fakeTool = Effect.fn("fakeTool")(function*(tool: { readonly name: string; readonly recordedVariables?: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: `ultrafuzz-fake-${tool.name}-` })
  const recordedVariables = tool.recordedVariables ?? []
  yield* fs.makeDirectory(join(directory, "bin"))
  yield* fs.makeDirectory(join(directory, "calls"))
  yield* fs.writeFileString(join(directory, "bin", tool.name), recorder(directory, recordedVariables))
  yield* fs.chmod(join(directory, "bin", tool.name), 0o755)
  yield* withEnvironment({ PATH: `${join(directory, "bin")}:${environmentValue("PATH") ?? ""}` })

  const call = Effect.fn("fakeTool.call")(function*(index: number) {
    const place = join(directory, "calls", String(index))
    const environment: Record<string, string> = {}
    for (const name of recordedVariables) {
      if (yield* fs.exists(join(place, `env.${name}`))) environment[name] = yield* fs.readFileString(join(place, `env.${name}`))
    }
    const recorded: RecordedCall = {
      args: (yield* fs.readFileString(join(place, "args"))).split("\0").slice(0, -1),
      cwd: (yield* fs.readFileString(join(place, "cwd"))).trim(),
      input: yield* fs.readFileString(join(place, "input")),
      environment
    }
    return recorded
  })

  const calls = Effect.gen(function*() {
    const count = (yield* fs.readDirectory(join(directory, "calls"))).length
    return yield* Effect.forEach(Array.from({ length: count }, (_, index) => index), call, { concurrency: 1 })
  })

  return {
    directory,
    calls,
    behaves: (shell: string) => fs.writeFileString(join(directory, "behaviour"), `${shell}\n`),
    appears: (file: string) =>
      fs.exists(join(directory, file)).pipe(
        Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("10 millis") }),
        Effect.andThen(fs.readFileString(join(directory, file)))
      )
  }
})

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
