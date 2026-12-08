# Command line

This page gives the rules of the command line that no name in the code states. [Command line](../cli.md) is the page for users.

## One tree, one module for each command

`src/command-line.ts` holds the command tree of `effect/cli` and the function that runs it on an argument list. Each command is one module under `src/commands/`. A module declares the arguments and options of its command with their help text, and its handler.

A command provides its own services. `init` and `profiles` get the workspace services. `cleanup` gets the retention service on top of them, and not the engine. The other commands get the engine on top of them, and the layer of the engine holds the retention service for the cleanup pass of `watch`. The engine and the retention service read the configuration when they are built. So `init` works in a directory without a configuration, and for the other commands an invalid configuration is reported before the checks of the handler. A wrong argument that the parser finds is reported before both.

The executors, the publisher, the source staging, the output package and the file system are not provided by the tree. `src/application.ts` has those of this machine, and `src/cli.ts` gives them to the tree. The tests provide fakes.

## Options

`--home` and `--json` are global settings of the tree, so they are accepted before and after the command.

Of the built-in options of `effect/cli`, only `--completions` is switched on. `--help` and `--version` are options of the tree that call the built-in actions. The built-in ones would also accept `--no-help`, `--no-version` and `-v`.

Each switch is declared with an optional value. Without that, a switch takes a following `true` or `false` as its value, and `watch --once false` would watch every run. With it, a value is only taken from the form `--once=false`.

Each option that takes one value is declared as repeatable and keeps its last value. A wrapper script can thus put a default before the arguments of its caller.

The parser gives text. The handler decodes it with the Schemas of `src/commands/arguments.ts`, and each refusal is the sentence of that rule. A number is decimal digits only.

## Output

`emit` in `src/output.ts` prints every result: the text for a person, or one JSON line whose first field is the schema of the command. `failuresAsOutput` is the one place that turns a failure or a defect into a line: `Error: <text>` on standard error, or one line with the schema `ultrafuzz.error.v2` on standard output. Then the exit code is 1.

The format is guessed from the raw arguments before they are parsed, because the parser itself can fail. When the arguments are parsed, the value of `--json` replaces the guess. The two differ for `watch -- --json`, where `--json` is a run ID. The guess reads all raw arguments, also those after `--`: `list -- --json` is refused as JSON.

`effect/cli` prints the help of a command with each wrong argument. The presenter of the tree prints nothing for that event, so a wrong argument is one line. With `--json`, nothing but JSON lines reaches standard output. The only exception is the script of `--completions`.

The help has no colors, also on a terminal. So the text of `--help` and the `help` field of `--help --json` are the same.

## Exit codes and signals

A handler ends with the failure `ProcessExit` to ask for an exit code after its output: `wait`, `collect` and `publish` for a failed collection or publication, `watch` for a watch failure or for a signal that stopped it before every run was settled, and `cleanup` for a run whose removal failed or for a timer that could not be installed or removed.

`watch` claims the stop request of the entry runner. A signal then is a value: `watch` completes the run in work and prints the summary. Every other command is interrupted by a signal and ends with code 130 or 143. A collection in work and the last steps of a launch are not interrupted.

The entry runner ends the process after each command: it closes both output streams, waits until each is written or has failed, and then exits. A request to the executor that got no answer can therefore not keep a command alive. When a write of standard output failed, for example on a full disk or into a pipe whose reader is gone, a command that would end with code 0 ends with code 1. The runner prints no line about it. Bun 1.4.4 reports a failed write one turn of the event loop after the stream has ended, so the runner waits that one turn before it exits; `tests/runtime.test.ts` pins the result.

## The build

`scripts/build.ts` builds the command line with its lazily loaded modules as files of their own. The Docker and the Modal adapter are such modules. A command that uses no executor then does not read the code of the adapters, and it starts sooner. The split is not needed to start without the `modal` package: the Modal adapter loads the SDK with `import("modal")` when a Modal command runs, so a build as one file starts without the package too. A step of the Check workflow proves that the built command line starts in a folder without the package. The worker is built as one file, because the executors copy that one file into the store of a run.
