# Worker

The worker is the program that runs inside the sandbox of a run. `scripts/build.ts` bundles `src/worker.ts`, with every package it needs, into the one file `dist/worker.js`, and the executors start it as `bun worker.js --root <run store>`. This page states the facts that the worker rests on. [Redaction](redaction.md) describes how secrets are removed, and [Run record](run-record.md) describes the record.

## Modules

- `src/worker.ts` holds the program `runWorker` and the entry. The entry runs only when the file is the main module.
- `src/harness-adapters.ts` holds one value for each harness, and the pure functions for session IDs and usage.
- `src/harnesses.ts` prepares the home of the harness, runs the short commands and exports the sessions.
- `src/source-archive.ts` unpacks the source archive.
- `src/routes.ts` holds the table of the model routes ([Model routes](model-routes.md)).
- `src/redaction.ts` holds the redaction functions. It imports nothing that only the host has, so the bundle stays small.

## Start and end of the process

- The entry reads `--root` from the arguments. Without the flag, or without a value after it, the root is `/run-data`.
- The first write is `worker.pid` in the root, with the process ID. Then the worker reads `job.json`.
- A worker that completes prints one line to standard output, `{"id":"<run ID>","status":"<status>"}`, and exits with code 0. The exit is explicit, so no work that was left behind keeps the process alive.
- A worker that cannot write `worker.pid`, cannot read `job.json`, fails in a heartbeat write, or fails in one of its last writes prints the sentence of the failure to standard error and exits with code 1. It writes no `complete.json`. The hosts tell a run that ended in this way by the missing file.
- Every other failure is recorded: the worker writes `complete.json` with the sentence in `error` and exits with code 0.

## The check of the job

- The worker parses `job.json` and works on the parsed object. It writes that object back, so a key that the worker does not know stays, and every key keeps its place. A key that the worker adds, such as `redactions` or `error`, comes after the keys that were there.
- The worker checks only what it needs to write a completion record: `output_dir` is a string, `record.harness.name` is one of the harness names, and `record.omitted` is a list. A job that fails this check ends the worker with `Invalid worker job: <path>` and exit code 1.
- A value that is wrong in another place is found where it is used, and the failure is recorded. For example, a job without `executor.timeout_seconds` gives a record with the error `Configured timeout must be positive`.
- The record is redacted as text: the worker serializes it, replaces the secrets in the text and parses the result. A pattern such as a labelled private key can then match across a key and its value.

## Stop requests

- A stop request is a value that is set once and never cleared. It does not interrupt the worker. After it, the worker still exports, redacts, writes its record and synchronizes the store.
- Three things set it: the signal SIGTERM or SIGINT, the file `cancelled` in the root when the worker starts, and the same file when the heartbeat or a step of the export looks for it. A host writes the file because a signal can miss a worker that is not process 1.
- The entry runner of `src/runtime.ts` receives the signals and gives the first one to the worker. A second signal does nothing.
- A stop request sends SIGTERM to the process group of a harness call that runs. The watch of the call sends SIGTERM once more within 200 milliseconds, so a harness can see the signal two times.
- The worker ends itself with exit code 1 when the grace period after the first stop request is over. The grace period is five minutes, the same as the time that both executors give. The worker logs that it does so. The limit holds without a client and without a watchdog in the runtime, with one exception: the exit follows the log line, so a log line that waits holds the exit too ("The record on disk" says when a log line waits).
- The run ends as `cancelled` when a stop request arrived at any time before the last writes, also when the harness had already exited with code 0.

## Time plan

- All cutoffs come from the one absolute time `deadline_at`. With a configured timeout of 60 minutes or more, the first harness call ends 30 minutes before the deadline and the continuation ends 10 minutes before it. A shorter run scales both distances by its length divided by 60 minutes.
- The optional work after the harness (the export of the sessions and of the workspace) ends at the deadline, or at half of the grace period after a stop request, whichever is first. The limit is read again at each step, because a stop request can arrive during the export.
- The export of the sessions has at most 8 minutes, and 4 minutes after a stop request. One `opencode export` call has at most 30 seconds.
- The redaction pass may start until one tenth of the grace period after the export limit, and it looks at the clock before each file. The worker stops waiting for it at that time. It does not stop a pass that is busy with one file; the explicit exit ends it.
- After a stop request the sums are: export until 150 seconds, redaction until 180 seconds, two syncs until 220 seconds, the record, and two more syncs until 260 seconds. The grace period is 300 seconds. No code checks this sum.
- What was skipped is listed in `omitted` and stays in the run store. Without the completion record the host would lose the usage and the session data of the run.

## A harness call

- Both logs, `transcript.jsonl` and `stderr.log`, are opened before the harness starts, for appending, and a link at the path is refused. The worker can be root while the harness user owns the directory. The harness can therefore not point a write of the worker at another file. A link at one of the paths makes the next call fail with the `ELOOP` sentence of the system.
- The harness starts in its own process group, with the prompt on its standard input, and with user and group 10001 when the worker is root.
- Output reaches the log in the order of arrival. The last characters, one fewer than the length of the key, wait for the next chunk, so a key that arrives in two parts is still replaced. The first half of a character outside the Basic Multilingual Plane waits for its second half.
- Each line of standard output that is a JSON object is an event. The worker takes the session ID from the first event that has a valid one and keeps the events that carry usage. Every byte is in the transcript, also a line that is no JSON.
- Every 200 milliseconds the worker looks at the stop request and at the cutoff. The first time one of them holds, it sends SIGTERM to the group, and from five seconds later it sends SIGKILL.
- When the first process of the harness exits, the worker sends SIGTERM to the group and SIGKILL one second later. A background process could otherwise hold the output open.
- The call ends when the output is closed, not when the process exits, so the last bytes are in the logs. A process that left the group and holds the output open is waited for.
- A call is not started when its cutoff is over or a stop request is there.
- For each call the worker keeps the last line with text of standard error and of standard output, as the harness wrote them. Of one line it keeps the first 16,384 characters, and it knows whether the line was longer. The line of standard error wins, and the line of standard output is used when standard error had no line with text.
- A run without a report and without another failure gets the error `report.md is missing or empty`. When the last call has an exit code other than 0, the worker appends `. Harness exited with code <n>`, and `: <line>` when that call has a kept line. The line is redacted first and then cut to 500 characters, and never in the middle of a character. A line that was longer than the kept characters can end inside a secret, which redaction then does not find. So such a line is not appended at all: the sentence then ends after the exit code. An exit code of 0, a call without an exit code (a harness that a signal ended) and a call that was not started leave the sentence as it is. A harness that handles the signal and exits with its own code gets that code appended. A continuation that a stop request kept from starting is the last call, so the exit code of the first call is not appended then. The worker compares no text of a provider.
- The worker sends at most one continuation. It does so when no report exists, a session ID is known, no stop request is there and at least five minutes remain before the cutoff of the continuation.
- When no report exists after the first call and one of the other three conditions fails, the worker writes the condition into `continuation_skipped`. It looks at them in a fixed order: a stop request gives `cancelled`, then a missing session ID gives `no-session`, then too little time gives `insufficient-time`. A run that failed before the first call was made gets no such field: its `error` says what happened.

## Short commands

- The version check, each `opencode export` and each `sync` run through `Subprocess.spawn` with a time limit. At the limit the worker sends SIGKILL to the group. The result is there when the output is closed.
- The output is decoded as one stream, so a character that arrives in two parts is one character. A byte order mark at the start is kept: an exported session is written as the harness printed it.
- The result of a short command is one of two values: the command closed, with its ending and its two outputs, or it did not run, with the sentence of the system. A command that cannot start, or whose output cannot be read, did not run. The worker never fails because of it: the version check reports `Harness unavailable: <text>`, an export is listed in `omitted`, and a sync is logged.
- A sync that ends without exit code 0 and without error output is logged as `time limit reached`, also when another signal ended it.
- A harness command runs as the harness user, also `--version`: as root it would leave files in the harness home that the harness cannot open.

## The record on disk

- `run.json` and `complete.json` are written as `JSON.stringify(value, null, 2)` and one newline, to a temporary file with mode 0600 and a name of its own, `<file>.<process ID>.<number>.tmp`, and then renamed. One semaphore lets one write run at a time, and a write with its rename cannot be interrupted. A write or a rename that fails removes its temporary file, and that removal is given up after 10 seconds.
- The heartbeat writes `run.json` every 10 seconds with a new `last_observed_at`. It ends before the export starts, and the worker waits for a write that is in flight. Nothing but the last steps then writes a record.
- A heartbeat write that fails ends the worker. The worker stops the harness, exports nothing, writes no `complete.json`, prints the sentence of the system and exits with code 1. A run whose store takes no more writes therefore ends within one heartbeat interval. It does not go on until its deadline with a `run.json` that is no longer true.
- The last steps are in this order: redact the record text, shorten a record above 1 MiB, write `usage.yml` and `run.yml`, write `run.json`, run `sync -f <root>` and `sync <root>`, write `complete.json`, and run both sync commands again. `sync -f` flushes the file system of a Docker volume, and `sync <mount point>` is the commit of a Modal version 2 Volume. The completion record is visible only after the store was synchronized.
- A sync that fails or reaches its 20 seconds is logged and nothing more. A busy disk must not cost the completion record.
- The record that `runWorker` returns is the object that `complete.json` was written from.
- A reader refuses a record above 16 MiB. The worker cuts a long error text to 4000 characters, and then halves the list of omitted paths until the record is below 1 MiB. The last entry counts the paths that are not listed.
- A log line that fails never stops the worker: a failed open, write or close of `worker.log` is ignored. `worker.log` is opened for each line, with a link at the path refused, and exists only when something was logged.
- A log line can wait without end. The three logs (`worker.log`, `transcript.jsonl`, `stderr.log`) are opened for appending without `O_NONBLOCK`, and the type of the file is not checked. The harness owns `outputs/raw`, so it can put a named pipe at one of these paths, and the open of a named pipe without a reader does not return. The worker then waits in its next log line, writes no `complete.json`, and does not end itself after the grace period, until the platform ends the sandbox at its time limit. A named pipe at the session database of OpenCode makes the session export wait in the same way. This is a known defect that is kept from the code before the Effect migration.

## Limits and environment

- `WorkerLimits` is a `Context.Reference` with the stop grace (5 minutes), the time for each sync command (20 seconds), the interval at which the workspace export looks for the marker of a stop request (200 milliseconds), the interval of the heartbeat (10 seconds), and the function that ends the process after the grace period. Tests replace it.
- `WorkerEnvironment` is a `Context.Reference` whose default is the environment of the process. The worker reads two variables from it: `PATH`, and the variable of the model route of the run. The route is the row of `src/routes.ts` for `harness.name` and `harness.auth` of the record in the job, and a record without `auth` means `api-key`. So the variable is `OPENROUTER_API_KEY` for OpenCode, `CODEX_API_KEY` for Codex and `ANTHROPIC_API_KEY` for Claude Code, and `CLAUDE_CODE_OAUTH_TOKEN` for Claude Code when `harness.auth` is `subscription`.
- A run whose variable is unset or empty ends as failed before the harness starts, with the error `<variable> is required`, for example `CODEX_API_KEY is required`. A record whose harness and auth mode have no row ends in the same way with the sentence of the route table.
- The worker holds one secret value for a run, the value of that variable. It is the exact secret of every redaction in the worker.

## The harness home

- Each harness is one value: its executable, its native home below `state/home`, its config file and format, its base configuration, its environment, its arguments, where an event carries the session ID, how usage is summed, and how sessions are exported. `adapterOf` is exhaustive over the harness names.
- The harness gets a new environment. It holds `HOME`, the `PATH` of the worker, a few fixed variables, the credential under the variable of the route, and what the harness needs to find its configuration. No variable of the worker is inherited, so no credential of the host, of Modal or of GitHub reaches the harness. The credential has one name there: a Codex run has no `OPENROUTER_API_KEY` and no `ANTHROPIC_API_KEY`, and the same holds for the other two harnesses.
- OpenCode uses its OpenRouter provider. The generated `opencode.json` has the model as `openrouter/<model>` and the key as the reference `{env:OPENROUTER_API_KEY}`, so the file holds no key.
- Codex uses its built-in OpenAI provider. The generated `config.toml` has no `model_provider` and no `model_providers` table. It has `cli_auth_credentials_store = "file"`, and `shell_environment_policy.exclude` lists `CODEX_API_KEY`, which is the setting of Codex that keeps a variable out of the shell commands of the agent. The effort of the run is `model_reasoning_effort`. Codex reads the key from `CODEX_API_KEY` in its environment, and the worker writes no `auth.json`. `forced_login_method` is not set.
- Claude Code uses the Anthropic API. Its environment has the key as `ANTHROPIC_API_KEY`, and it has no `ANTHROPIC_BASE_URL` and no `ANTHROPIC_AUTH_TOKEN`: a bearer token ranks above the key in Claude Code, so it must be absent. The three `ANTHROPIC_DEFAULT_*_MODEL` variables hold the model of the run, and the effort is the `--effort` argument.
- Claude Code on a Claude subscription has the same environment with one difference: the credential is the token, as `CLAUDE_CODE_OAUTH_TOKEN`, and `ANTHROPIC_API_KEY` is absent with the other two. The adapter adds no variable for the route: the environment starts empty and gets the one variable of the row, so the API key and the bearer token, which both rank above the token in Claude Code, cannot be there. The arguments are the same and have no `--bare`, the mode in which Claude Code does not read the token. The worker writes no credential file into the native home.
- That the two harnesses sign in with these settings follows from their documentation and from the names in the pinned binaries. No run has shown it.
- A profile fragment is merged over the base configuration, key by key. A list in the fragment replaces the generated list. The worker does not refuse a fragment that changes the provider: `config/codex.toml` can set `model_provider`, the `env` key of `config/claude-code.json` can set `ANTHROPIC_BASE_URL`, and `config/opencode.json` can set `provider`. No bundled profile does. The keys `__proto__`, `constructor` and `prototype` are ignored at every depth that the base configuration has.
- A profile can add environment variables for OpenCode with the prefix `OPENCODE_` and for Claude Code with `CLAUDE_CODE_`. A name with `AUTH`, `API_KEY` or `SERVER_PASSWORD`, a name that the worker sets for OpenCode, and a value that is no string are refused. Codex takes none. A variable with another name goes into the `env` key of `config/claude-code.json`, which is merged into the settings of Claude Code: the bundled Pareto profile sets the two Bash time limits in this way.
- Before the harness starts, the worker removes the files and directories that a harness would load by itself from the source: `.claude`, `.codex`, `.opencode`, `.agents`, `CLAUDE.md`, `AGENTS.md`, `AGENTS.override.md`, `opencode.json`, `opencode.jsonc` and `.mcp.json`, at any depth outside `.git` and `node_modules`. It removes them from the unpacked copy only.
- As root, the worker gives the workspace, the harness home and the output directory to the harness user. The reference directory becomes read-only for it. Links are left alone.

## The OpenCode task guard

- `plugins/ultrafuzz-task-guard.js` is one plain JavaScript file without imports. It is copied into the image and into each run, and the worker writes its text into the native home of OpenCode. `plugins/` holds this file and no other, because the whole directory is copied into the image and into each run. A test pins this.
- The worker registers the copy in the `plugin` list of the generated configuration, after the plugins of the profile. The copy is not in the `plugins` directory that OpenCode scans, so it is loaded once.
- The file has one export. OpenCode registers every exported function, so a second export would run the guard twice.
- The guard calls the client with `path` and `body` arguments, which is the form of the OpenCode 1.19 client.
- The guard sends a continuation to the session of the subagent, with the agent, the model and the variant of the last user message of that session. Without an agent or a model there, it uses the agent of the task call and the model of the task result.
- The guard is a workaround for subagent results that are empty or cut at the output limit. It can go when the two upstream issues that [Completion and timeouts](../completion.md) links are fixed and the shipped profile was run with the fix. The file starts with a comment that names the workaround, the condition to retire it and the two issue links. The file travels alone into each run store and each result package, where this page is not at hand.
- The worker finds the file at `plugins/` beside the bundle, and from the source tree at `plugins/` above `src/`. A bundle without the file fails an OpenCode run before the harness starts.

## Sessions and usage

- Claude Code and Codex keep session files in their native home. The worker copies them to `raw/sessions`. The redaction pass redacts them with the other outputs.
- OpenCode keeps a database. The worker writes a snapshot of it to `state/opencode.snapshot.sqlite` and exports every session with `opencode export <id>`. All sessions of the private home belong to the run, so this includes the subagents. An exported session is redacted before it is written. The database lies in the run store, below the home of the harness. The worker opens it read-only, and `opencode export` then opens it again as the harness user. Both integration tests put a database in WAL mode in that place and check the two reads. That WAL is the journal mode of the real command is stated by the test fixtures and is not verified here.
- Usage comes from the events of the lead session. For OpenCode the finished steps in the database replace it, and for Codex the token records of the native rollouts do.
- A Codex run has token counts and no cost. The worker sums the `token_usage_record` lines of the copied session files, one for each response ID. `cost_usd` is `null` and the provenance is `Codex native response tokens; no price catalog for the direct OpenAI route, see the OpenAI usage page for the charge`. Without such a line the usage is that of the completed turns of the lead session, with the provenance `Codex completed lead turns; cost unavailable without catalog pricing; subagents may be absent`.
- The worker makes no network request of its own. It asks no price catalog and writes no price file. The cost of a Claude Code run is the `total_cost_usd` that the harness reports, and the cost of an OpenCode run is the sum of the step costs in its database.
- The usage functions get the auth mode of the record. For a Claude Code run with `subscription` whose events have a result line, the figure of the harness stays in `cost_usd`, and the provenance is `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token.` followed by the provenance of a run with an API key. The figure is an estimate that Claude Code computes on the client, and no charge. Without a result line there is no figure, and the auth mode changes nothing: `cost_usd` is `null` and the provenance is `unavailable`. A total of zero on this route is recorded as `null`, with `Claude Code reported a cost of zero, which is recorded as unknown` after the first sentence: zero would read as a charge of nothing, and an unknown value is `null`. `Usage` has no field for the auth mode: the record has it in `harness.auth`.

## Workspace export

- The worker hashes every file of the unpacked source before the harness starts. After the run it copies each file that is new or changed to `raw/workspace`.
- A file below a directory with the name of a cache, a corpus, a build output or a package environment is not copied. The record names each such directory once, with a file count. When more than one directory on the path of a file has such a name, the record names the outermost one. A directory in which no file is new or changed gets no entry.
- An entry that cannot be read or copied is counted, and the export goes on. The record has one entry for all of them, and the log has the first error.
