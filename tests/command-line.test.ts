import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commandLineOutcome, type Outcome } from "./support/command-line"
import type { ExecutorSource } from "./support/platform-fakes"
import { initWorkspace } from "./support/workspace"

const directories: Array<string> = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const CONFIG = `[defaults]
harness = "opencode"
model = "example/model"
audit_profile = "v2/pareto"
[openrouter]
key_env = "ULTRAFUZZ_COMMAND_LINE_TEST_KEY"
[docker]
cpu = 1
memory_mib = 1024
timeout_seconds = 3600
[repositories.example]
url = "https://github.com/example/source"
`

const workspace = async (): Promise<string> => {
  const home = await mkdtemp(join(tmpdir(), "ultrafuzz-command-line-"))
  directories.push(home)
  await initWorkspace(home)
  await writeFile(join(home, "ultrafuzz.toml"), CONFIG)
  return home
}

const noExecutor: ExecutorSource = () => Promise.reject(new Error("No test of the grammar reaches an executor."))

const cli = (...args: ReadonlyArray<string>): Promise<Outcome> => commandLineOutcome(args, { executors: noExecutor })

const refusal = (sentence: string): Outcome => ({ code: 1, out: "", err: `Error: ${sentence}\n` })

const refusalAsJson = (sentence: string): Outcome => ({ code: 1, out: `${JSON.stringify({ schema: "ultrafuzz.error.v2", error: sentence })}\n`, err: "" })

const NO_RUNS: Outcome = { code: 0, out: "No runs yet.\n", err: "" }
const NO_RUNS_AS_JSON: Outcome = { code: 0, out: `{"schema":"ultrafuzz.list.v2","runs":[]}\n`, err: "" }

test("--home and --json are accepted before and after the command", async () => {
  const home = await workspace()
  expect(await cli("--home", home, "--json", "list")).toEqual(NO_RUNS_AS_JSON)
  expect(await cli("list", "--json", "--home", home)).toEqual(NO_RUNS_AS_JSON)
  expect(await cli("--json", "list", `--home=${home}`)).toEqual(NO_RUNS_AS_JSON)
  expect(await cli("--home", home, "list")).toEqual(NO_RUNS)
})

test("an option that is given again takes its last value", async () => {
  const home = await workspace()
  expect(await cli("list", "--home", join(home, "absent"), "--home", home)).toEqual(NO_RUNS)
  expect(await cli("list", "--json", "--json", "--home", home)).toEqual(NO_RUNS_AS_JSON)
  expect(await cli("list", "--json", "--json=false", "--home", home)).toEqual(NO_RUNS)
  expect(await cli("watch", "--interval", "4", "--interval", "5", "--once", "--home", home)).toEqual({ code: 0, out: "No runs to watch.\n", err: "" })
})

test("a switch does not take the next argument as its value, and it has no negated form", async () => {
  const home = await workspace()
  expect(await cli("watch", "--once", "false", "--home", home)).toEqual(refusal("Invalid run ID: false"))
  expect(await cli("list", "--json", "true", "--home", home)).toEqual(refusalAsJson(`Unexpected positional argument: "true"`))
  for (const [negated, command] of [["--no-once", "watch"], ["--no-force", "collect"], ["--no-publish", "launch"]] as const) {
    expect(await cli(command, negated, "--home", home)).toEqual(refusal(`Unrecognized flag: ${negated} in command ultrafuzz ${command}`))
  }
  expect(await cli("--no-json", "list", "--home", home)).toEqual(refusal("Unrecognized flag: --no-json in command ultrafuzz"))
  expect(await cli("--no-help")).toEqual(refusal("Unrecognized flag: --no-help in command ultrafuzz"))
  expect(await cli("--no-version")).toEqual(refusal("Unrecognized flag: --no-version in command ultrafuzz"))
})

test("the only built-in options are help, version and shell completions", async () => {
  for (const args of [["--wizard"], ["--log-level", "debug", "list"], ["-v"]]) {
    expect((await cli(...args)).err).toStartWith(`Error: Unrecognized flag: ${args[0]} in command ultrafuzz`)
  }
  const script = await cli("--completions", "bash")
  expect([script.code, script.err]).toEqual([0, ""])
  expect(script.out).toStartWith("###-begin-ultrafuzz-completions-###\n")
  expect(script.out).toContain("--interval")
  expect(await cli("--completions", "tcsh")).toEqual(
    refusal(`Invalid value for flag --completions: "tcsh". Expected: "bash" | "zsh" | "fish" | "powershell" | "sh" | "pwsh"`)
  )
})

test("help is answered for the command line and for each command, and with --json it is one line", async () => {
  const whole = await cli("--help")
  expect([whole.code, whole.err]).toEqual([0, ""])
  expect(whole.out).toStartWith("DESCRIPTION\n  ultrafuzz ")
  expect(whole.out).toContain("\nSUBCOMMANDS\n  init        Create the configuration file and install the bundled profiles.\n")
  expect(await cli()).toEqual(whole)
  expect(await cli("-h")).toEqual(whole)
  const one = await cli("status", "--help")
  expect(one.out).toContain("\nUSAGE\n  ultrafuzz status [flags] <id>\n")
  expect(one.out).not.toContain("SUBCOMMANDS")
  const asJson = await cli("collect", "--help", "--json")
  expect(asJson.out.trimEnd().split("\n")).toHaveLength(1)
  const inText = (await cli("collect", "--help")).out
  expect(JSON.parse(asJson.out)).toEqual({ schema: "ultrafuzz.help.v2", help: inText.trimEnd() })
  expect(inText).not.toContain("\u001b[")
})

test("the version wins over help, and each of them wins over a wrong argument", async () => {
  const version = await cli("--version")
  expect(version).toEqual({ code: 0, out: expect.stringMatching(/^\d+\.\d+\.\d+-experimental\n$/), err: "" })
  expect(await cli("--version", "--help")).toEqual(version)
  expect(await cli("--help", "--version")).toEqual(version)
  expect(await cli("list", "--bogus", "--version")).toEqual(version)
  expect(await cli("frobnicate", "--version")).toEqual(version)
  expect((await cli("list", "--bogus", "--help")).out).toContain("\nUSAGE\n  ultrafuzz list [flags]\n")
  expect(JSON.parse((await cli("--version", "--json")).out)).toEqual({ schema: "ultrafuzz.version.v2", version: version.out.trim() })
})

test("a wrong argument is one line without the help: on standard error, or as JSON on standard output when the raw arguments have --json", async () => {
  const home = await workspace()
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
    expect([args.join(" "), await cli(...args)]).toEqual([args.join(" "), refusal(sentence)])
    expect([args.join(" "), await cli(...args, "--json")]).toEqual([args.join(" "), refusalAsJson(sentence)])
  }
  expect(await cli("list", "--home", "--json")).toEqual(refusalAsJson("Missing value for flag --home. Expected: <directory>"))
  expect(await cli("status", "a", "b", "--once", "--home", home)).toEqual(refusal("Unrecognized flag: --once in command ultrafuzz status"))
})

test("viewer is not a command: it is refused as an unknown command, with or without a port, and the help does not name it", async () => {
  const home = await workspace()
  const unknown = `Unknown subcommand "viewer" for "ultrafuzz"`
  expect(await cli("viewer", "--home", home)).toEqual(refusal(unknown))
  expect(await cli("viewer", "--port", "3000", "--home", home)).toEqual(refusal(unknown))
  expect(await cli("viewer", "--json", "--home", home)).toEqual(refusalAsJson(unknown))
  expect((await cli("--help")).out).not.toContain("viewer")
})

test("after the arguments are parsed, the --json flag decides and not the raw arguments", async () => {
  const home = await workspace()
  expect(await cli("watch", "--home", home, "--", "--json")).toEqual(refusal("Invalid run ID: --json"))
  expect(await cli("watch", "-5", "--home", home)).toEqual(refusal("Invalid run ID: -5"))
  expect(await cli("status", "x", "--json=false", "--home", home)).toEqual(refusal("Invalid run ID: x"))
  expect(await cli("status", "x", "--json=true", "--home", home)).toEqual(refusalAsJson("Invalid run ID: x"))
})

test("an argument error is JSON also when the only --json of the raw arguments comes after --", async () => {
  const home = await workspace()
  for (const command of ["init", "list", "profiles"]) {
    expect([command, await cli(command, "--home", home, "--", "--json")]).toEqual([command, refusalAsJson(`Unexpected positional argument: "--json"`)])
  }
  expect(await cli("status", "a", "--home", home, "--", "--json")).toEqual(refusalAsJson(`Unexpected positional argument: "--json"`))
  expect(JSON.parse((await cli("--version", "--", "--json")).out)).toEqual({ schema: "ultrafuzz.version.v2", version: expect.any(String) })
})

test("a command name that comes after -- is a positional argument and is refused, and a -- after the command name is accepted", async () => {
  const home = await workspace()
  expect(await cli("--home", home, "--", "list")).toEqual(refusal(`Unexpected positional argument: "list"`))
  expect(await cli(`--home=${home}`, "--", "profiles")).toEqual(refusal(`Unexpected positional argument: "profiles"`))
  expect(await cli("--json", "--home", home, "--", "list")).toEqual(refusalAsJson(`Unexpected positional argument: "list"`))
  expect(await cli("--home", home, "--", "status", "20261103-120000-aabbccdd")).toEqual(refusal(`Unexpected positional arguments: "status", "20261103-120000-aabbccdd"`))
  expect(await cli("--home", home, "list", "--")).toEqual(NO_RUNS)
  expect(await cli("--home", home, "status", "--", "20261103-120000-aabbccdd")).toEqual(refusal(`Run 20261103-120000-aabbccdd was not found in ${join(home, "runs")}. Use ultrafuzz list to see the runs of this workspace.`))
})

test("an empty argument is an argument: a command without arguments refuses it, and it is not a missing run ID", async () => {
  const home = await workspace()
  for (const command of ["init", "list", "profiles"]) {
    expect([command, await cli(command, "", "--home", home)]).toEqual([command, refusal(`Unexpected positional argument: ""`)])
  }
  for (const command of ["status", "wait", "collect", "cancel"]) {
    expect([command, await cli(command, "", "--home", home)]).toEqual([command, refusal("Invalid run ID: ")])
  }
})

test("--interval and --timeout take decimal digits only", async () => {
  const home = await workspace()
  for (const written of ["0x10", "1e1", " 60 ", "+60", "60.0", "60.", "0b111100", "0", "-5", "1.5", "soon", ""]) {
    expect([written, await cli("watch", `--interval=${written}`, "--home", home)]).toEqual([written, refusal("--interval must be a positive integer.")])
    expect([written, await cli("launch", "example", "--label", "one", `--timeout=${written}`, "--home", home)]).toEqual([
      written,
      refusal("--timeout must be a positive integer.")
    ])
  }
  expect(await cli("watch", "--interval", "007", "--once", "--home", home)).toEqual({ code: 0, out: "No runs to watch.\n", err: "" })
  expect(await cli("watch", "--interval", "99999999999999999999", "--home", home)).toEqual(refusal("--interval must be between 5 and 86400 seconds."))
})

test("each rule of a launch input has its sentence", async () => {
  const home = await workspace()
  await writeFile(join(home, "numbers.json"), "[5]\n")
  await writeFile(join(home, "cut.json"), "[")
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
  ] as const) expect([input, await launch("--input", input)]).toEqual([input, refusal(sentence)])
  expect(await launch("--inputs", join(home, "numbers.json"))).toEqual(refusal("An input must be an object."))
  expect(await launch("--inputs", join(home, "cut.json"))).toEqual(refusal("JSON Parse error: Unexpected EOF"))
  expect(await launch("--inputs", join(home, "absent.json"))).toEqual(
    refusal(`ENOENT: no such file or directory, open '${join(home, "absent.json")}'`)
  )
  expect(await launch("--harness", "")).toEqual(refusal("--harness must be one of claude-code, opencode, codex."))
})
