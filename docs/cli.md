# Command line

This page lists every command and option of the Ultrafuzz command line. It also describes what the commands do when a launch, a collection or a cancel fails.

## Commands

Run `bun dist/cli.js --help` for the same list. Run `bun dist/cli.js <command> --help` for the arguments and options of one command.

| Command | Purpose |
| --- | --- |
| `init` | Create the configuration file and install the bundled profiles. |
| `launch <repository-alias>` | Start a detached run. `--label` is required. |
| `list` | List local runs. |
| `status <id>` | Refresh a run. Collect its report if it ended. |
| `wait <id>` | Wait until a run ends and its report is collected. A failed status request does not end it: it prints one line, continues, and stops only after 10 minutes of failures. A request that fails because another command works on the run (its lock is busy) is not such a failure: `wait` prints one line each 10 minutes and stops only after 2 hours. |
| `watch [id...]` | Collect many runs as they end, then print a summary. See [Watch many runs](watch.md). |
| `collect <id>` | Collect the local report. Retry publication if it is enabled. |
| `cancel <id>` | Request a stop, with time to export artifacts. |
| `recover [id]` | Rebuild local records from the executor's retained storage. |
| `profiles` | List profiles and their supported harnesses. |

`list` prints every run of the workspace, whatever its repository, one line for each run, the newest first. A line holds the run ID, the label, the repository as the run record has it, and the state. Then comes the path of the local report, or the reason why there is none (`collection failed` or `no report`); a run that is not collected yet has nothing there. The pull request comes last, if there is one. With `--json`, the field `runs` holds the run records. The lines of `recover` have the same parts without the repository.

## Options

Global options: `--home <directory>`, `--json`, `--help` (or `-h`), `--version`, `--completions <shell>`. They are accepted before or after the command.

| Command | Option | Meaning |
| --- | --- | --- |
| `launch` | `--repository <alias>` | Alternative to the positional alias. Both can be given when they name the same repository. Two different names are refused with `Specify the repository once.` |
| `launch` | `--label <name>` | Groups repeated configurations. Letters, digits, dots, underscores and hyphens. |
| `launch` | `--profile <name>` | Profile name. The default is `audit_profile` in the configuration, or `v2/pareto` without it. |
| `launch` | `--executor <name>` | `docker` or `modal`. The default is `executor` in the configuration. |
| `launch` | `--revision <ref>` | Commit, tag or branch to audit. The default is `revision` of the repository in the configuration, or the default branch. |
| `launch` | `--publish` | Also open a pull request in the results repository. |
| `launch` | `--harness <name>` | `claude-code`, `opencode` or `codex`. |
| `launch` | `--model <provider/model>` | OpenRouter model ID. |
| `launch` | `--effort <value>` | Reasoning effort of the harness. |
| `launch` | `--properties <file\|run-id>` | A property-specification report, as a file or a collected run. |
| `launch` | `--key-env <name>` | Environment variable that holds the key for this run. |
| `launch` | `--timeout <seconds>` | Timeout for this run, 3600 to 86400. A run on Modal gets 86100 at most. |
| `launch` | `--input <name=path\|JSON>` | A named file, directory or repository input. Repeatable. |
| `launch` | `--inputs <file.json>` | A JSON array of input records. |
| `watch` | `--label <name>` | Watch the runs with this label. Not together with run IDs. |
| `watch` | `--interval <seconds>` | The pause between two cycles, from 5 to 86400. The default is 60. |
| `watch` | `--once` | Do one cycle, print the summary and exit. |
| `collect` | `--force` | Download and package again. If this fails for a run that is already collected, the command fails, and the earlier package and the record stay as they are. |
| `recover` | `--executor <name>` | The executor whose storage is read. |

A switch (`--json`, `--publish`, `--force`, `--once`) takes no value. The form `--once=false` is accepted and switches it off. An option that is given again takes its last value; only `--input` collects every value. `--timeout` and `--interval` take decimal digits only: `0x50`, `1e4` and `+5` are refused.

`--completions <shell>` prints a completion script for `bash`, `zsh`, `fish`, `powershell`, `sh` or `pwsh`. The first lines of the script say how to install it. The script completes the command name `ultrafuzz` only, and its install line starts with that name. It does nothing for `bun dist/cli.js`. To get the name, run `bun link` in the checkout after the build: it links `dist/cli.js` as `ultrafuzz` into the `bin` directory of Bun (`~/.bun/bin`), which must be on `PATH`. The script is printed as it is, also with `--json`.

## Argument errors

The command line refuses these before a command starts: an unknown command, an unknown option, an option of another command, an option without its value, a missing run ID and an extra positional argument. It prints one line, `Error: <text>`, on standard error, and the exit code is 1. The text names the argument, for example `Unrecognized flag: --force in command ultrafuzz watch`, `Missing required argument: id` or `Unknown subcommand "frobnicate" for "ultrafuzz"`. For an option that is close to a known one, the text continues with a suggestion on the next lines. No help text is printed with the error. With `--json` anywhere in the arguments, the error is one line with the schema `ultrafuzz.error.v2` on standard output, and standard error stays empty. This also holds for a `--json` after `--`. The command name comes before `--`: each argument after `--` is a positional argument of the command, so `ultrafuzz --home <dir> -- list` is refused with `Unexpected positional argument: "list"`, and `ultrafuzz --home <dir> status -- <id>` works. An empty argument (`''`) is an argument: `list ''` is refused as an extra positional argument.

`--help` and `--version` are answered first: a command line that has one of them prints the help or the version and exits with code 0, also when another argument is wrong.

## Output and exit codes

With `--json`, each command prints one JSON object with a `schema` field. `watch` prints one such line for each change and one at the end. `wait`, `collect` and `watch` exit with code 1 when collection failed, or when a requested publication failed. A failed audit is not a failed command. `watch` has more exit codes: see [Watch many runs](watch.md). Each command ends its process when it has printed its result, also when a request to the executor got no answer and is still open. A command whose result could not be written to standard output, for example because the disk is full, exits with code 1. `SIGINT` or `SIGTERM` interrupts a command other than `watch`: the exit code is 130 or 143. A collection that is in work is completed first. If its download or its publication then fails, that failure is not written to the record: the run stays as it was before the command, and the next `status`, `wait`, `collect` or `watch` tries again. In a terminal, Ctrl-C also reaches the `docker`, `git` or `gh` client that the command started, so the step in work ends at once and the record keeps its state. A launch that has asked the executor to create the container or the sandbox is completed first too, so its record has the ID of what runs; the command then prints no result line.

`status`, `wait` and `watch` collect a run that has ended. A failed collection or publication is tried again on the next `status`, `wait` or `collect`, and in a later cycle of `watch`. Plain `collect` does nothing when the run is already collected and, if publication is on, published.

## Failed launches and lost runs

A launch can fail before the run reaches the executor, for example when Docker is not installed or the clone fails. A launch can also fail at the executor, for example when Docker cannot start the container or Modal refuses the sandbox. The executor then removes what it created. In both cases the run is recorded as failed at once. It has nothing to collect, and `status` prints the cause. If the executor cannot confirm that nothing is left, the run stays in the state `launching`: the error text says `Use status to reconcile a possibly accepted launch`, and `status` records such a run as lost after 30 minutes. If a launch is killed while it prepares the run, the record stays in the state `prepared`. Use `cancel` and then `status` to end it.

A run can end without the completion record of its worker, for example when the executor stopped the worker or did not know the run for 30 minutes. `status` on such a run asks the executor again. If the record is there then, the run is collected again. If the executor has the run alive, the run is active again. If the run was recorded as lost and the executor now gives the exit code of its worker, the run is recorded as ended with an error and with that code, and its outputs are collected. `watch` does this only while the run is not settled.

A run can be recorded as lost although the executor has no store for it. The collection of such a run fails each time with the text `was not found`, and each `watch` without IDs tries it again and exits with code 1. There are two causes. The first is a launch that was killed after the record got the state `launching` and before the executor created the store: `status` records such a run as lost after 30 minutes. The second is a failed launch from an earlier commit of this release, after which the executor removed the store. No command repairs such a record. Make sure that the credentials and the environment of the command are those of the launch. Then delete the directory `~/.ultrafuzz/runs/<run-id>/`.

A command with a run ID that the workspace does not have fails with the text `Run <id> was not found`. It creates nothing.

## Cancel

After `cancel`, the lines of `cancel`, `status`, `list` and the summary of `watch` show `running (stop requested)` for the run, or `prepared (stop requested)`, until the run has ended. With `--json` the request is the value `cancelled` in `end`.

`cancel` fails when the executor does not know a run that is recorded as running, and it changes nothing then: nothing was stopped. This happens with other credentials, another Modal environment or another Docker host. It also happens when the container of a running run was removed by hand. Such a run ends as lost after 30 minutes.
