import { Console, Layer } from "effect"

const line = (parts: ReadonlyArray<unknown>): string =>
  `${parts.map((part) => typeof part === "string" ? part : Bun.inspect(part)).join(" ")}\n`

const toStdout = (...parts: ReadonlyArray<unknown>): void => {
  process.stdout.write(line(parts))
}

const toStderr = (...parts: ReadonlyArray<unknown>): void => {
  process.stderr.write(line(parts))
}

const unsupported = (method: string) => (): never => {
  throw new Error(`ProcessConsole does not support Console.${method}. Use Console.log or Console.error.`)
}

const processConsole: Console.Console = {
  log: toStdout,
  info: toStdout,
  debug: toStdout,
  error: toStderr,
  warn: toStderr,
  assert: unsupported("assert"),
  clear: unsupported("clear"),
  count: unsupported("count"),
  countReset: unsupported("countReset"),
  dir: unsupported("dir"),
  dirxml: unsupported("dirxml"),
  group: unsupported("group"),
  groupCollapsed: unsupported("groupCollapsed"),
  groupEnd: unsupported("groupEnd"),
  table: unsupported("table"),
  time: unsupported("time"),
  timeEnd: unsupported("timeEnd"),
  timeLog: unsupported("timeLog"),
  trace: unsupported("trace")
}

export const ProcessConsole = Layer.succeed(Console.Console, processConsole)
