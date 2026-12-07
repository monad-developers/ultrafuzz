import { resolve } from "node:path"
import { Schema } from "effect"

export type OptionKind = "switch" | "takes-a-value"

export type Options = ReadonlyMap<string, OptionKind>

export interface CommandTree {
  readonly globalOptions: Options
  readonly optionsOfCommand: ReadonlyMap<string, Options>
}

const ENTRY_OF_THE_COMMAND_LINE = resolve(import.meta.dir, "../src/cli.ts")

const HelpLine = Schema.fromJsonString(Schema.Struct({ help: Schema.String }))

const MARK_OF_A_SWITCH = "[=boolean]"

const helpOf = async (command: ReadonlyArray<string>): Promise<string> => {
  const child = Bun.spawn({ cmd: [process.execPath, ENTRY_OF_THE_COMMAND_LINE, ...command, "--help", "--json"], stdout: "pipe", stderr: "inherit" })
  return Schema.decodeUnknownSync(HelpLine)(await new Response(child.stdout).text()).help
}

const sectionOf = (help: string, title: string): ReadonlyArray<string> => {
  const lines = help.split("\n")
  const start = lines.indexOf(title)
  const end = lines.indexOf("", start)
  return start < 0 ? [] : lines.slice(start + 1, end < 0 ? lines.length : end)
}

const optionsIn = (lines: ReadonlyArray<string>): Options =>
  new Map(lines.flatMap((line) => {
    const [signature = ""] = line.trim().split(/ {2,}/)
    const kind: OptionKind = signature.endsWith(MARK_OF_A_SWITCH) ? "switch" : "takes-a-value"
    return signature.split(/[, ]+/).filter((word) => word.startsWith("-")).map((name) => [name, kind] as const)
  }))

export const commandTreeOfThisCheckout = async (): Promise<CommandTree> => {
  const helpOfTheRoot = await helpOf([])
  const commands = sectionOf(helpOfTheRoot, "SUBCOMMANDS").map((line) => line.trim().split(" ")[0] ?? "")
  const helps = await Promise.all(commands.map((command) => helpOf([command])))
  return {
    globalOptions: optionsIn(sectionOf(helpOfTheRoot, "GLOBAL FLAGS")),
    optionsOfCommand: new Map(commands.map((command, index) => [command, optionsIn(sectionOf(helps[index] ?? "", "FLAGS"))]))
  }
}
