import { Console, Effect, Layer } from "effect"

const line = (parts: ReadonlyArray<unknown>): string =>
  `${parts.map((part) => typeof part === "string" ? part : Bun.inspect(part)).join(" ")}\n`

const toStdout = (...parts: ReadonlyArray<unknown>): void => {
  process.stdout.write(line(parts))
}

const toStderr = (...parts: ReadonlyArray<unknown>): void => {
  process.stderr.write(line(parts))
}

export const ProcessConsole = Layer.effect(
  Console.Console,
  Effect.map(Console.Console, (inherited): Console.Console => ({
    ...inherited,
    log: toStdout,
    info: toStdout,
    debug: toStdout,
    error: toStderr,
    warn: toStderr
  }))
)
