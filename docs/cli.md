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
| `publish <id>` | Publish a run that has ended, also one that was launched without `--publish`. The run is collected first if it has no local package. No audit runs. See [Optional GitHub publication](publication.md). |
| `cancel <id>` | Request a stop, with time to export artifacts. |
| `recover [id]` | Rebuild local records from the retained storage of the configured executors. See [Recover](#recover). |
| `cleanup` | Remove the stores of old runs at the executor. The local report stays. See [Cleanup](executors.md#cleanup). |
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
| `launch` | `--harness <name>` | `claude-code`, `opencode` or `codex`. The harness selects the provider: `opencode` runs OpenRouter models, `codex` runs OpenAI models and `claude-code` runs Anthropic models. |
| `launch` | `--auth <mode>` | `api-key` or `subscription`. The default is `auth` in the configuration, or `api-key` without it. A mode that the harness does not offer is refused. No harness offers `subscription`. |
| `launch` | `--model <id>` | Model ID in the form of the provider of the harness: `vendor/model` for OpenRouter, and the name that the OpenAI API or the Anthropic API gives the model. An ID of the wrong form is refused. |
| `launch` | `--effort <value>` | Reasoning effort of the harness. |
| `launch` | `--properties <file\|run-id>` | A property-specification report, as a file or a collected run. |
| `launch` | `--key-env <name>` | Environment variable that holds the key for this run. It is the key of the provider of the harness, and it is used instead of `key_env` of the provider table in the configuration. |
| `launch` | `--timeout <seconds>` | Timeout for this run, 3600 to 86400. A run on Modal gets 86100 at most. |
| `launch` | `--input <name=path\|JSON>` | A named file, directory or repository input. Repeatable. |
| `launch` | `--inputs <file.json>` | A JSON array of input records. |
| `watch` | `--label <name>` | Watch the runs with this label. Not together with run IDs. |
| `watch` | `--interval <seconds>` | The pause between two cycles, from 5 to 86400. The default is 60. |
| `watch` | `--once` | Do one cycle, print the summary and exit. |
| `collect` | `--force` | Download and package again. If this fails for a run that is already collected, the command fails, and the earlier package and the record stay as they are. |
| `recover` | `--executor <name>` | Read the storage of this executor only. Without it, every configured executor is read, or for one run ID the executor of the configuration. |
| `cleanup` | `--dry-run` | Show what would be removed. Nothing is removed, and no record is written. |
| `cleanup` | `--executor <name>` | Work only on the runs of this executor, `docker` or `modal`. Without it, `cleanup` works on every run of the workspace, each on the executor in its record. |
| `cleanup` | `--timer <install\|remove>` | Turn automatic cleanup on or off, and remember it in the workspace. `install` adds a systemd timer of this user that runs `cleanup` every hour. `remove` takes it away. No cleanup pass runs. Not together with `--dry-run` or `--executor`. |

A switch (`--json`, `--publish`, `--force`, `--once`, `--dry-run`) takes no value. The form `--once=false` is accepted and switches it off. An option that is given again takes its last value; only `--input` collects every value. `--timeout` and `--interval` take decimal digits only: `0x50`, `1e4` and `+5` are refused.

`--harness`, `--auth`, `--model` and `--key-env` select the model route of a run. A launch whose route cannot work is refused before a run is recorded: [Model routes](config.md#model-routes) lists the routes and the sentences.

`--completions <shell>` prints a completion script for `bash`, `zsh`, `fish`, `powershell`, `sh` or `pwsh`. The first lines of the script say how to install it. The script completes the command name `ultrafuzz` only, and its install line starts with that name. It does nothing for `bun dist/cli.js`. To get the name, run `bun link` in the checkout after the build: it links `dist/cli.js` as `ultrafuzz` into the `bin` directory of Bun (`~/.bun/bin`), which must be on `PATH`. The script is printed as it is, also with `--json`.

## Argument errors

The command line refuses these before a command starts: an unknown command, an unknown option, an option of another command, an option without its value, a missing run ID and an extra positional argument. It prints one line, `Error: <text>`, on standard error, and the exit code is 1. The text names the argument, for example `Unrecognized flag: --force in command ultrafuzz watch`, `Missing required argument: id` or `Unknown subcommand "frobnicate" for "ultrafuzz"`. For an option that is close to a known one, the text continues with a suggestion on the next lines. No help text is printed with the error. With `--json` anywhere in the arguments, the error is one line with the schema `ultrafuzz.error.v2` on standard output, and standard error stays empty. This also holds for a `--json` after `--`. The command name comes before `--`: each argument after `--` is a positional argument of the command, so `ultrafuzz --home <dir> -- list` is refused with `Unexpected positional argument: "list"`, and `ultrafuzz --home <dir> status -- <id>` works. An empty argument (`''`) is an argument: `list ''` is refused as an extra positional argument.

`--help` and `--version` are answered first: a command line that has one of them prints the help or the version and exits with code 0, also when another argument is wrong.

## Output and exit codes

With `--json`, each command prints one JSON object with a `schema` field. `watch` prints one such line for each change and one at the end. `wait`, `collect`, `publish` and `watch` exit with code 1 when collection failed, or when a requested publication failed. A failed audit is not a failed command. `watch` has more exit codes: see [Watch many runs](watch.md). Each command ends its process when it has printed its result, also when a request to the executor got no answer and is still open. A command whose result could not be written to standard output, for example because the disk is full, exits with code 1. `SIGINT` or `SIGTERM` interrupts a command other than `watch`: the exit code is 130 or 143. A collection that is in work is completed first. If its download or its publication then fails, that failure is not written to the record: the run stays as it was before the command, and the next `status`, `wait`, `collect` or `watch` tries again. `publish` writes that publication is on before it collects or publishes, so a run that an interrupted `publish` leaves has publication pending. In a terminal, Ctrl-C also reaches the `docker`, `git` or `gh` client that the command started, so the step in work ends at once and the record keeps its state. A launch that has asked the executor to create the container or the sandbox is completed first too, so its record has the ID of what runs; the command then prints no result line.

`cleanup` prints one line for each run that ended longer ago than the retention period, and then one line with the counts. The line of a run has its ID, its label and one of five outcomes: `would delete` (in a dry run), `deleted`, `absent` (the executor has no store of the run), `kept` with the reason, or `failed` with the error. A run that was not collected has the mark `NOT COLLECTED` on its line, because its report is lost with the store. With `--json` the command prints one line with the schema `ultrafuzz.cleanup.v2`. Its fields are `dry_run`, `executor` (the name that `--executor` gave, or `null`), `retention_days`, `cutoff` (a run that ended at or before this time is old enough; it is never earlier than the start of 1970), the list `selected` and the count `not_old_enough` of ended runs that are younger. Each item of `selected` has `id`, `label`, `executor`, `finished_at`, `age_days`, `collection`, `publication`, `report_lost`, `store` (the kind, the name and the identity of the store that the executor has, or `null` when the executor was not asked or has none), `outcome` (`would-delete`, `deleted`, `absent`, `kept` or `failed`) and `resources`. A kept run also has `reason`, and a failed one has `error`. `cleanup` exits with code 1 when the outcome of at least one run is `failed`, also in a dry run, where it means that the executor could not be asked. `absent` and `kept` do not change the exit code. No line of another command gets a new field: the outcome of a cleanup is the block `cleanup` in the run record, which `status`, `wait`, `collect` and `cancel` print inside `run`. `watch` has two more kinds of line, for a store that its cleanup pass removed and for a removal that failed ([Cleanup pass](watch.md#cleanup-pass)).

`cleanup --timer install` and `cleanup --timer remove` ask nothing, so they also work without a terminal. Each prints one line that says whether automatic cleanup is on or off. With `--json` the line has the schema `ultrafuzz.cleanup.v2` and one field, `automatic`, with `decision` (`accepted` or `declined`), `decided_at`, `timer` (the kind `systemd-user`, the name of the timer unit and `installed_at`, or `null` when no timer is installed) and, after a failure, `error`. The decision is written to `automatic-cleanup.json` in the workspace. `install` on a host where the timer cannot be installed, for example a host without a systemd user session, still writes `accepted`, with `timer` as `null` and the error, and exits with code 1: only `watch` then runs the cleanup pass. `remove` that cannot remove the timer still writes `declined`, with the error, and exits with code 1. Its line then names the timer unit and the command that disables it, `systemctl --user disable --now` with that name.

The first `launch` at a terminal asks one time whether automatic cleanup is wanted, after the launch was checked and before the run is recorded. An answer other than `y` or `yes` is a no. A no also removes a timer that an earlier `cleanup --timer install` left for the workspace. The answer is written to the same file, and no later launch asks. A launch without a terminal on stdin and on stderr, with `--json`, or with the variable `CI` set asks nothing and writes nothing. While the workspace has no `accepted` decision, each launch that passed its checks prints one line on stderr, also when the launch then fails at the executor: `Automatic cleanup is off: the stores of runs stay at the executor until ultrafuzz cleanup is run. Turn it on with ultrafuzz cleanup --timer install.` The result of `launch` on stdout is the same in every case.

The text of `status` has one line that the other commands do not print: `Model route: <provider>, <auth mode>`, for example `Model route: openai, api-key`. It is the second line, after the summary line. A run whose record does not hold both values, such as a run of an earlier commit of this release, has no such line. With `--json` the two values are `harness.provider` and `harness.auth` of the `run` object of every command that prints a run.

`status`, `wait` and `watch` collect a run that has ended. A failed collection or publication is tried again on the next `status`, `wait` or `collect`, and in a later cycle of `watch`. Plain `collect` does nothing when the run is already collected and, if publication is on, published. `publish` turns publication on for the run and runs the publication also when the run is already published.

## Failed launches and lost runs

A launch can fail before the run reaches the executor, for example when Docker is not installed or the clone fails. A launch can also fail at the executor, for example when Docker cannot start the container or Modal refuses the sandbox. The executor then removes what it created. In both cases the run is recorded as failed at once. It has nothing to collect, and `status` prints the cause. If the executor cannot confirm that nothing is left, the run stays in the state `launching`: the error text says `Use status to reconcile a possibly accepted launch`, and `status` records such a run as lost after 30 minutes. If a launch is killed while it prepares the run, the record stays in the state `prepared` at first. Two hours after the run was created, the next `status`, `wait` or `watch` records it as failed, with the error `The launch command ended before the run reached the executor.` and with nothing to collect, so `wait` and `watch` end. `wait` exits with code 0 then, because no collection and no publication failed. To end such a run earlier, use `cancel` and then `status`. A launch that still prepares a run after two hours, for example during a very long image build, loses the run in the same way when another command checks it: the launch then starts nothing on the executor and prints the run as failed.

A run can end without the completion record of its worker, for example when the executor stopped the worker or did not know the run for 30 minutes. `status` on such a run asks the executor again. If the record is there then, the run is collected again. If the executor has the run alive, the run is active again. If the run was recorded as lost and the executor now gives the exit code of its worker, the run is recorded as ended with an error and with that code, and its outputs are collected. `watch` does this only while the run is not settled.

A run can be recorded as lost although the executor has no store for it. The collection of such a run fails each time with the text `was not found`, and each `watch` without IDs tries it again and exits with code 1. There are two causes. The first is a launch that was killed after the record got the state `launching` and before the executor created the store: `status` records such a run as lost after 30 minutes. The second is a failed launch from an earlier commit of this release, after which the executor removed the store. No command repairs such a record. Make sure that the credentials and the environment of the command are those of the launch. Then delete the directory `~/.ultrafuzz/runs/<run-id>/`.

A run whose store `cleanup` removed cannot be collected again. If it was collected before, nothing changes: the package and the report stay on this machine, and an open publication is still made from the package. `collect --force` on such a run fails with the text `the store was removed by cleanup at <time>`, and the package and the record stay. If it was not collected, the first `status`, `wait` or `collect` records one failed collection with the text `The store of this run was removed by cleanup at <time>. Nothing can be collected.` and asks the executor for nothing. `status` exits with code 0, and `wait` and `collect` exit with code 1, as for every failed collection. The state, the status and the end of the run stay as they were. Such a run is settled: a `watch` without IDs does not take it, and nothing tries it again. `recover <id>` finds nothing for it. The detail lines of the run end with `Store removed by cleanup: <time>`, or with `Cleanup failed: <error>` after a removal that failed.

A command with a run ID that the workspace does not have fails with the text `Run <id> was not found`. It creates nothing.

## Recover

`recover` reads the run records that the executors keep in their stores and writes a local record for each run that has none. It starts nothing, and it never changes a local record that exists.

- Without `--executor` and without a run ID, it reads every executor that has a table in `ultrafuzz.toml`, first `docker` and then `modal`. With `--executor`, it reads only that executor. With a run ID and without `--executor`, it reads the executor that `executor` under `[defaults]` names.
- A recovery failure is one store, or one whole executor, that gave no run. The kinds are: a record that cannot be used, a store without `run.json` and `complete.json`, a record that names another run, executor or volume than its store, a store that could not be read, a local record that cannot be read, and, when two executors are read, an executor that could not be asked at all. Each failure is one line on standard error, and the other stores and the other executor are still read. The line of an executor is `The <name> executor could not be read: <reason>`. A local record that cannot be read is left as it is.
- A conflict is a local record that differs from the record in the store in a field that only the launch writes: `executor.name`, `executor.volume_name`, `label`, `source.repository`, `source.commit`, `profile.sha256` or `created_at`. The local record stays as it is, the run is listed with its local record, and one line on standard error names the run and the fields.
- Failures and conflicts do not change the exit code: it is 0, as long as one executor could be asked. Standard output lists the runs as `list` does, or prints `No recoverable runs found.`
- With `--json`, the line has `runs`, then `failures`, then `conflicts`. The two lists are always there and are empty when there is nothing to report. A failure is `{"executor": "docker", "store": "ultrafuzz-<run-id>", "reason": "..."}`. `store` is the name of the Docker volume or of the Modal Volume, the run ID for a local record that cannot be read, and `null` when the whole executor failed. A conflict is `{"id": "<run-id>", "fields": ["source.commit"]}`.
- The command fails, with exit code 1, when no executor could be asked. It prints the reason as `Error: <reason>`, or as the `ultrafuzz.error.v2` line with `--json`, and writes no record. This is the case when only one executor is read and it cannot be asked: `--executor` or a run ID is given, or `ultrafuzz.toml` has a table for one executor only. It is also the case when two executors are read and neither can be asked: each has its line on standard error, and the reason of the command is that of `docker`. With a run ID it also fails when the record in the store of that run cannot be used, when that store could not be read, or when the local record of that run cannot be read.

## Cancel

After `cancel`, the lines of `cancel`, `status`, `list` and the summary of `watch` show `running (stop requested)` for the run, or `prepared (stop requested)`, until the run has ended. With `--json` the request is the value `cancelled` in `end`.

`cancel` fails when the executor does not know a run that is recorded as running, and it changes nothing then: nothing was stopped. This happens with other credentials, another Modal environment or another Docker host. It also happens when the container of a running run was removed by hand. Such a run ends as lost after 30 minutes.
