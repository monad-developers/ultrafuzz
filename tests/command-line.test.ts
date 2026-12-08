import { expect } from "bun:test"
import { join, resolve } from "node:path"
import { Effect, FileSystem, Schema } from "effect"
import {
  commandLineRun,
  commandsOfTheTree,
  flagsOfCommand,
  globalFlagsOfTheTree,
  hostOfCommandTests,
  type Outcome,
  refusal,
  refusalAsJson,
  workspace
} from "./support/commands"
import * as it from "./support/effect"

const live = it.liveLayer(hostOfCommandTests)

const cli = (...args: ReadonlyArray<string>) => commandLineRun(args)

const NO_RUNS: Outcome = { code: 0, out: "No runs yet.\n", err: "" }
const NO_RUNS_AS_JSON: Outcome = { code: 0, out: `{"schema":"ultrafuzz.list.v2","runs":[]}\n`, err: "" }

live("--home and --json are accepted before and after the command", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli("--home", home, "--json", "list")).toEqual(NO_RUNS_AS_JSON)
    expect(yield* cli("list", "--json", "--home", home)).toEqual(NO_RUNS_AS_JSON)
    expect(yield* cli("--json", "list", `--home=${home}`)).toEqual(NO_RUNS_AS_JSON)
    expect(yield* cli("--home", home, "list")).toEqual(NO_RUNS)
  }))

live("an option that is given again takes its last value", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli("list", "--home", join(home, "absent"), "--home", home)).toEqual(NO_RUNS)
    expect(yield* cli("list", "--json", "--json", "--home", home)).toEqual(NO_RUNS_AS_JSON)
    expect(yield* cli("list", "--json", "--json=false", "--home", home)).toEqual(NO_RUNS)
    expect(yield* cli("watch", "--interval", "4", "--interval", "5", "--once", "--home", home)).toEqual({ code: 0, out: "No runs to watch.\n", err: "" })
  }))

live("a switch does not take the next argument as its value, and it has no negated form", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli("watch", "--once", "false", "--home", home)).toEqual(refusal("Invalid run ID: false"))
    expect(yield* cli("list", "--json", "true", "--home", home)).toEqual(refusalAsJson(`Unexpected positional argument: "true"`))
    for (const [negated, command] of [["--no-once", "watch"], ["--no-force", "collect"], ["--no-publish", "launch"]] as const) {
      expect(yield* cli(command, negated, "--home", home)).toEqual(refusal(`Unrecognized flag: ${negated} in command ultrafuzz ${command}`))
    }
    expect(yield* cli("--no-json", "list", "--home", home)).toEqual(refusal("Unrecognized flag: --no-json in command ultrafuzz"))
    expect(yield* cli("--no-help")).toEqual(refusal("Unrecognized flag: --no-help in command ultrafuzz"))
    expect(yield* cli("--no-version")).toEqual(refusal("Unrecognized flag: --no-version in command ultrafuzz"))
  }))

live("the only built-in options are help, version and shell completions", () =>
  Effect.gen(function*() {
    for (const args of [["--wizard"], ["--log-level", "debug", "list"], ["-v"]]) {
      expect((yield* cli(...args)).err).toStartWith(`Error: Unrecognized flag: ${args[0]} in command ultrafuzz`)
    }
    const script = yield* cli("--completions", "bash")
    expect([script.code, script.err]).toEqual([0, ""])
    expect(script.out).toStartWith("###-begin-ultrafuzz-completions-###\n")
    expect(script.out).toContain("--interval")
    expect(yield* cli("--completions", "tcsh")).toEqual(
      refusal(`Invalid value for flag --completions: "tcsh". Expected: "bash" | "zsh" | "fish" | "powershell" | "sh" | "pwsh"`)
    )
  }))

live("help is answered for the command line and for each command, and with --json it is one line", () =>
  Effect.gen(function*() {
    const whole = yield* cli("--help")
    expect([whole.code, whole.err]).toEqual([0, ""])
    expect(whole.out).toStartWith("DESCRIPTION\n  ultrafuzz ")
    expect(whole.out).toContain("\nSUBCOMMANDS\n  init        Create the configuration file and install the bundled profiles.\n")
    expect(yield* cli()).toEqual(whole)
    expect(yield* cli("-h")).toEqual(whole)
    const one = yield* cli("status", "--help")
    expect(one.out).toContain("\nUSAGE\n  ultrafuzz status [flags] <id>\n")
    expect(one.out).not.toContain("SUBCOMMANDS")
    const asJson = yield* cli("collect", "--help", "--json")
    expect(asJson.out.trimEnd().split("\n")).toHaveLength(1)
    const inText = (yield* cli("collect", "--help")).out
    expect(JSON.parse(asJson.out)).toEqual({ schema: "ultrafuzz.help.v2", help: inText.trimEnd() })
    expect(inText).not.toContain("\u001b[")
  }))

live("the version wins over help, and each of them wins over a wrong argument", () =>
  Effect.gen(function*() {
    const version = yield* cli("--version")
    expect(version).toEqual({ code: 0, out: expect.stringMatching(/^\d+\.\d+\.\d+-experimental\n$/), err: "" })
    expect(yield* cli("--version", "--help")).toEqual(version)
    expect(yield* cli("--help", "--version")).toEqual(version)
    expect(yield* cli("list", "--bogus", "--version")).toEqual(version)
    expect(yield* cli("frobnicate", "--version")).toEqual(version)
    expect((yield* cli("list", "--bogus", "--help")).out).toContain("\nUSAGE\n  ultrafuzz list [flags]\n")
    expect(JSON.parse((yield* cli("--version", "--json")).out)).toEqual({ schema: "ultrafuzz.version.v2", version: version.out.trim() })
  }))

live("a wrong argument is one line without the help: on standard error, or as JSON on standard output when the raw arguments have --json", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    for (const [sentence, ...args] of [
      ["Unrecognized flag: --bogus in command ultrafuzz list", "list", "--bogus"],
      ["Unrecognized flag: --bogus in command ultrafuzz", "--bogus"],
      ["Unrecognized flag: --force in command ultrafuzz", "--force"],
      ["Unrecognized flag: -x in command ultrafuzz", "-x"],
      ["Missing value for flag --home. Expected: <directory>", "list", "--home"],
      ["Missing value for flag --label. Expected: <name>", "launch", "example", "--label"],
      ["Missing required argument: id", "collect", "--force"],
      [`Unexpected positional argument: "b"`, "status", "a", "b"],
      [`Unknown subcommand "" for "ultrafuzz"`, ""],
      [`Invalid value for flag --once: "maybe". Expected "true" | "yes" | "on" | "1" | "y" | "false" | "no" | "off" | "0" | "n"`, "watch", "--once=maybe"]
    ] as const) {
      expect([args.join(" "), yield* cli(...args)]).toEqual([args.join(" "), refusal(sentence)])
      expect([args.join(" "), yield* cli(...args, "--json")]).toEqual([args.join(" "), refusalAsJson(sentence)])
    }
    expect(yield* cli("list", "--home", "--json")).toEqual(refusalAsJson("Missing value for flag --home. Expected: <directory>"))
    expect(yield* cli("status", "a", "b", "--once", "--home", home)).toEqual(refusal("Unrecognized flag: --once in command ultrafuzz status"))
  }))

live("viewer is not a command: it is refused as an unknown command, with or without a port, and the help does not name it", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const unknown = `Unknown subcommand "viewer" for "ultrafuzz"`
    expect(yield* cli("viewer", "--home", home)).toEqual(refusal(unknown))
    expect(yield* cli("viewer", "--port", "3000", "--home", home)).toEqual(refusal(unknown))
    expect(yield* cli("viewer", "--json", "--home", home)).toEqual(refusalAsJson(unknown))
    expect((yield* cli("--help")).out).not.toContain("viewer")
  }))

live("after the arguments are parsed, the --json flag decides and not the raw arguments", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli("watch", "--home", home, "--", "--json")).toEqual(refusal("Invalid run ID: --json"))
    expect(yield* cli("watch", "-5", "--home", home)).toEqual(refusal("Invalid run ID: -5"))
    expect(yield* cli("status", "x", "--json=false", "--home", home)).toEqual(refusal("Invalid run ID: x"))
    expect(yield* cli("status", "x", "--json=true", "--home", home)).toEqual(refusalAsJson("Invalid run ID: x"))
  }))

live("an argument error is JSON also when the only --json of the raw arguments comes after --", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    for (const command of ["init", "list", "profiles"]) {
      expect([command, yield* cli(command, "--home", home, "--", "--json")]).toEqual([command, refusalAsJson(`Unexpected positional argument: "--json"`)])
    }
    expect(yield* cli("status", "a", "--home", home, "--", "--json")).toEqual(refusalAsJson(`Unexpected positional argument: "--json"`))
    expect(JSON.parse((yield* cli("--version", "--", "--json")).out)).toEqual({ schema: "ultrafuzz.version.v2", version: expect.any(String) })
  }))

live("a command name that comes after -- is a positional argument and is refused, and a -- after the command name is accepted", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    expect(yield* cli("--home", home, "--", "list")).toEqual(refusal(`Unexpected positional argument: "list"`))
    expect(yield* cli(`--home=${home}`, "--", "profiles")).toEqual(refusal(`Unexpected positional argument: "profiles"`))
    expect(yield* cli("--json", "--home", home, "--", "list")).toEqual(refusalAsJson(`Unexpected positional argument: "list"`))
    expect(yield* cli("--home", home, "--", "status", "20261103-120000-aabbccdd")).toEqual(refusal(`Unexpected positional arguments: "status", "20261103-120000-aabbccdd"`))
    expect(yield* cli("--home", home, "list", "--")).toEqual(NO_RUNS)
    expect(yield* cli("--home", home, "status", "--", "20261103-120000-aabbccdd")).toEqual(refusal(`Run 20261103-120000-aabbccdd was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`))
  }))

live("an empty argument is an argument: a command without arguments refuses it, and it is not a missing run ID", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    for (const command of ["init", "list", "profiles"]) {
      expect([command, yield* cli(command, "", "--home", home)]).toEqual([command, refusal(`Unexpected positional argument: ""`)])
    }
    for (const command of ["status", "wait", "collect", "publish", "cancel"]) {
      expect([command, yield* cli(command, "", "--home", home)]).toEqual([command, refusal("Invalid run ID: ")])
    }
  }))

live("--interval and --timeout take decimal digits only", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    for (const written of ["0x10", "1e1", " 60 ", "+60", "60.0", "60.", "0b111100", "0", "-5", "1.5", "soon", ""]) {
      expect([written, yield* cli("watch", `--interval=${written}`, "--home", home)]).toEqual([written, refusal("--interval must be a positive integer.")])
      expect([written, yield* cli("launch", "example", "--label", "one", `--timeout=${written}`, "--home", home)]).toEqual([
        written,
        refusal("--timeout must be a positive integer.")
      ])
    }
    expect(yield* cli("watch", "--interval", "007", "--once", "--home", home)).toEqual({ code: 0, out: "No runs to watch.\n", err: "" })
    expect(yield* cli("watch", "--interval", "99999999999999999999", "--home", home)).toEqual(refusal("--interval must be between 5 and 86400 seconds."))
  }))

live("each rule of a launch input has its sentence", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* workspace
    yield* fs.writeFileString(join(home, "numbers.json"), "[5]\n")
    yield* fs.writeFileString(join(home, "cut.json"), "[")
    const launch = (...args: ReadonlyArray<string>) => cli("launch", "example", "--label", "one", ...args, "--home", home)
    for (const [input, sentence] of [
      ["notes", "An input must be name=path or a JSON object."],
      ["=notes.md", "An input must be name=path or a JSON object."],
      [`{"name":"notes","path":"a.md","mode":"copy"}`, "Unknown input field; use name, path, repository and revision."],
      [`{"path":"a.md"}`, "Input name must be a simple name without slashes."],
      ["no/tes=a.md", "Input name must be a simple name without slashes."],
      [`{"name":"notes"}`, "Input notes needs exactly one of path or repository."],
      [`{"name":"notes","path":"a.md","repository":"owner/name"}`, "Input notes needs exactly one of path or repository."],
      [`{"name":"notes","path":" "}`, "File input notes needs a non-empty path and no revision."],
      [`{"name":"notes","path":"a.md","revision":"main"}`, "File input notes needs a non-empty path and no revision."],
      [`{"name":"notes","repository":5}`, "Repository input notes needs a repository and an optional revision."],
      [`{"name":"notes","repository":"owner/name","revision":" "}`, "Repository input notes needs a repository and an optional revision."],
      [`{"name":"notes"`, "JSON Parse error: Expected '}'"]
    ] as const) expect([input, yield* launch("--input", input)]).toEqual([input, refusal(sentence)])
    expect(yield* launch("--inputs", join(home, "numbers.json"))).toEqual(refusal("An input must be an object."))
    expect(yield* launch("--inputs", join(home, "cut.json"))).toEqual(refusal("JSON Parse error: Unexpected EOF"))
    expect(yield* launch("--inputs", join(home, "absent.json"))).toEqual(
      refusal(`ENOENT: no such file or directory, open '${join(home, "absent.json")}'`)
    )
    expect(yield* launch("--harness", "")).toEqual(refusal("--harness must be one of claude-code, opencode, codex."))
  }))

live("each command refuses an argument that it does not take, and a run ID of another form, in text and as JSON", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const id = "20261103-120000-aabbccdd"
    for (const [sentence, ...args] of [
      [`Unexpected positional argument: "extra"`, "init", "extra"],
      [`Unexpected positional argument: "extra"`, "list", "extra"],
      [`Unexpected positional argument: "extra"`, "profiles", "extra"],
      [`Unexpected positional argument: "extra"`, "status", id, "extra"],
      ["Invalid run ID: not-a-run-id", "recover", "not-a-run-id"],
      ["Invalid run ID: not-a-run-id", "status", "not-a-run-id"],
      ["Missing required argument: id", "status"],
      ["Unrecognized flag: --port in command ultrafuzz list", "list", "--port", "3000"],
      [`Unknown subcommand "frobnicate" for "ultrafuzz"`, "frobnicate"]
    ] as const) {
      expect([args.join(" "), yield* cli(...args, "--home", home)]).toEqual([args.join(" "), refusal(sentence)])
      expect([args.join(" "), yield* cli(...args, "--json", "--home", home)]).toEqual([args.join(" "), refusalAsJson(sentence)])
    }
  }))

live("every flag in the help of launch is accepted by launch", () =>
  Effect.gen(function*() {
    const home = yield* workspace
    const flags = yield* flagsOfCommand("launch")
    expect(flags.length).toBeGreaterThan(10)
    for (const { name, takesValue } of flags) {
      const result = yield* cli("launch", "example", "--label", "one", name, ...(takesValue ? ["x"] : []), "--home", home)
      expect(result.err.includes("Unrecognized flag") ? name : "").toBe("")
    }
  }))

const ROOT = resolve(import.meta.dir, "..")

const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }))

live("the version is an experimental semver that matches package.json, and the help names it", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const version = (yield* cli("--version")).out.trim()
    expect(version).toBe(Schema.decodeUnknownSync(Manifest)(yield* fs.readFileString(join(ROOT, "package.json"))).version)
    expect(version).toMatch(/^\d+\.\d+\.\d+-experimental$/)
    const help = (yield* cli("--help")).out
    expect(help).toContain(`ultrafuzz ${version}`)
    expect(help).toContain("Experimental release")
  }))

live("docs/cli.md has a table row for every command and, for every flag of the command tree, its own table row or a place in the list of global options", () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const reference = yield* fs.readFileString(join(ROOT, "docs/cli.md"))
    const commands = yield* commandsOfTheTree
    expect(commands).toEqual(["init", "launch", "list", "status", "wait", "watch", "collect", "publish", "cancel", "recover", "cleanup", "profiles"])
    for (const command of commands) expect(reference).toContain(`| \`${command}`)
    const ofCommands = yield* Effect.forEach(commands, flagsOfCommand, { concurrency: 1 })
    const flags = new Set([...(yield* globalFlagsOfTheTree), ...ofCommands.flat()].map((flag) => flag.name))
    expect(flags.size).toBeGreaterThan(15)
    for (const flag of flags) expect(new RegExp(`(\\| |^Global options:.*)\`${flag}(?![a-z-])`, "m").test(reference) ? "" : flag).toBe("")
  }))
