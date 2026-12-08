# Result package

Collection downloads the worker's outputs to `runs/<run-id>/collected/` and writes the result package to `runs/<run-id>/artifacts/`. On Modal the outputs travel as one tar archive in parts of 4,000 MiB, because Modal copies at most 5 GiB in one file (measured); the archive is a temporary file beside `collected/`, so collection needs about twice the size of the outputs on disk. A collection on Modal has time limits: 2 hours to pack the outputs, and about 6 hours from its start to the end of the copy. A collection that passes a limit fails with a text that names the run and the Volume, and the outputs stay in the Volume. No collection of this size has been run.

A collection that cannot end in its limits also holds other work. One attempt can take about 6 hours. `watch` works on one run at a time, so during an attempt it does not refresh or collect another run. In that time it writes one line to standard error each ten minutes. `watch` makes 5 attempts for a run, and it works on the other runs between two attempts. Thus one such run can hold the other runs of a `watch` for about 30 hours in total before `watch` gives it up. To collect the other runs in that time, start a second `watch` with their IDs, or use `status <id>` for each of them.

The package has these files:

```text
run.yml
usage.yml
prompt.txt
raw/report.md
raw/transcript.jsonl
raw/sessions/
raw/profile/
raw/agents/       when the run wrote them
raw/workspace/    when the run wrote them
```

`run.yml` records the source and the cloned commit, the profile digest, the harness, its version, the model and the effort, the times, the continuation, the outcome and the omissions. It also holds the prompt of the run in the key `prompt`: the text of `prompt.txt` after redaction, character for character, with its line ends, its blank lines and its last newlines. When redaction changed the prompt, `prompt_redactions` counts the replacements, and the text is then not the text that the harness got. The count holds the replacements that the worker made in `prompt.txt` before the collection and those that the collection made on this machine. A package without `prompt.txt` has neither key. The continuation message is not part of `prompt`; it is the file `raw/continuation.txt`. The harness block of `run.yml` also has `provider` (`openrouter`, `openai` or `anthropic`) and `auth` (`api-key` or `subscription`), the model route of the run. A run of an earlier commit of this release has neither key: it ran through OpenRouter with an API key. `status` prints the two values in its text as the line `Model route: <provider>, <auth mode>`. For a run on a subscription that has a cost estimate, `status` prints one more line: `Cost: ≈ $1.23 (subscription estimate)`. A run of Codex on a ChatGPT subscription has no estimate and so no such line: its line is `Model route: openai, subscription`.

`run.yml` also says which build of ultrafuzz made the run, in the key `ultrafuzz_build` after `executor`:

```yaml
ultrafuzz_build:
  command_line:
    kind: bundle
    commit: COMMIT_OF_THE_COMMAND_LINE
    tree: clean
  worker_sha256: SHA256_OF_THE_UPLOADED_WORKER_BUNDLE
  worker:
    kind: bundle
    commit: COMMIT_OF_THE_WORKER
    tree: clean
```

- `command_line` is the build of the command line that launched the run, and `worker` is the build of the worker that ran in the sandbox, as the worker itself reported it. Each is one of three cases. `kind: bundle` with a `commit` is a bundle of `bun run build` from the Git tree at that commit; `tree` is `clean`, or `modified` when the tree had uncommitted changes. `kind: bundle` with `commit: null` is a bundle whose build found no Git commit. `kind: source` is a program that ran from the source files, without a build.
- `worker_sha256` is the SHA-256 of the worker bundle that the launch uploaded. `sha256sum dist/worker.js` gives the same value for the build that was in `dist/` at the launch.
- `command_line` and `worker` are the same when one build made both. They differ, for example, when the command line ran from the source files and `dist/worker.js` is of an earlier build.
- A package of a run that was launched before this key existed does not have it. A run whose worker did not report its build has no `worker`.

The same object is in `runs/<run-id>/run.json` and in the `run` object of the JSON output, and `status` prints it as one line ([Command line](cli.md)).

`usage.yml` records the token counts and the cost estimate that were available, with the source of the estimate in `cost_provenance`. The source depends on the harness:

- OpenCode: the costs of the finished steps that OpenCode itself recorded, summed over all sessions. This is an estimate.
- Claude Code: the total cost that Claude Code reports, the last cumulative figure of each session. It is marked as an estimate.
- Claude Code on a Claude subscription: the same figure, which Claude Code computes on the client from the token prices of the API. It is an estimate and no charge: the run was not charged per token, and the figure is no invoice. When Claude Code printed a result line, `cost_provenance` starts with `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token.` A run that ended before a result line has no figure: `cost_usd` is `null` and `cost_provenance` is `unavailable`, as for a run with an API key. The figure is never written as zero: when Claude Code reports no cost, or a cost of zero, `cost_usd` is `null`.
- Codex: the token counts of the native session files, and no cost. `cost_usd` is `null`, and `cost_provenance` is `Codex native response tokens; no price catalog for the direct OpenAI route, see the OpenAI usage page for the charge`. Ultrafuzz has no price list for the OpenAI API, so the charge of such a run is on the usage page of the OpenAI account. A Codex run without token records in its session files gets the token counts of the completed turns of the lead session, also without a cost.
- Codex on a ChatGPT subscription: the same token counts, and no cost. The run was not charged per token, and Ultrafuzz writes no estimate for it. `cost_usd` is `null` and never zero, and `cost_provenance` is `ChatGPT subscription; no charge per token; token counts from the native rollouts.` For a run without token records in its session files it is `ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent.` How much of the allowance of the plan a run used is not recorded.

The worker makes no network request of its own to price a run, and the package has no price file.

The package holds text files only. It has no size rule: a file keeps its name and its content, nothing is compressed, and no file is left out or cut to make the package smaller. One bound is technical: the collecting machine redacts each file as one text in memory, and a text of 2 GiB or more cannot be held. A file of that size, or a `.gz` file that unpacks to that size, is left out and listed like the other omissions, and the report and the other files are still packaged. The collecting machine needs free memory of several times the size of the largest text file. Fuzzing corpus, build and cache directories and package environments (for example `out`, `cache`, `.venv`) are always left out: each is one entry with a file count. Omissions are recorded in the run record. The worker cuts a very long list of its own omissions, with a count of the rest; the collecting machine does not cut the list. If the report, the prompt, a transcript, or session or profile evidence cannot be packaged, for example because it is not UTF-8 text, collection fails. The original outputs stay in the run's volume. A file with the name of a credential store is the exception: it is left out and listed wherever it lies, also among the session and the profile evidence, and the collection does not fail ([Security](security.md#claude-subscription-token)).

The rule for build and cache directories and package environments holds for the workspace export only. A directory with such a name that the agent made in the output directory itself is packaged like other output. A fuzzing corpus is left out in both places; in the output directory it gives one entry for each file.

On Modal, an output file whose name has a backslash or a control character is left out, and the run record lists it. On Docker such a file is collected with its name.

No link is made on your machine. A symbolic link and a special file in the outputs are left out, and the run record lists them. A file with two names (a hard link) is collected as two files; on Docker the second name is left out when its file is not in the outputs. On Docker the copies for such second names have a size limit: together they get at most as many bytes as the archive of the outputs has. A name whose copy does not fit is left out, and the run record lists it. On Modal each name is a full file in the archive, so there is no such limit. If `raw/report.md` itself is left out, the run is collected as a run without a report. If `raw/transcript.jsonl` is left out, collection fails.

If one file of the workspace cannot be copied, the worker copies the others and the run record says that the export is incomplete.

Redaction replaces the known secret values and some credential patterns that it can identify, such as valid BIP39 mnemonics, labelled private keys and JWTs. The patterns include the forms of an OpenRouter key, an Anthropic credential (`sk-ant-...`) and an OpenAI key (`sk-proj-...`, `sk-svcacct-...`, `sk-admin-...`, and `sk-` with 40 or more characters after it). The known secret values are the key of the run and, on the host, the value of each environment variable with `TOKEN`, `KEY`, `PASSWORD` or `SECRET` in its name, and of each variable that a `key_env` or the `token_env` of the configuration names. For a run on a ChatGPT subscription the known values are the text of the login file and each string at any depth of its `tokens` object, also the values that Codex wrote into the file during the run, and on the host the values of the `tokens` object of the file that `auth_file` names. A value of fewer than 8 characters is not used: such a value, for example `1` or `false`, is an ordinary word, and its replacement would change the report. So a host secret that is shorter than 8 characters is not replaced. Common development mnemonics and the default Anvil keys are kept. This is not a general protection against data leaks.

## The outcome of a cleanup

`cleanup` removes the store of an old run at the executor ([Cleanup](executors.md#cleanup)). It never changes the package: the files under `runs/<run-id>/artifacts/` and `runs/<run-id>/collected/` stay as they are, and so do published results. A run that was not collected when its store was removed has no package and no report, and none can be made.

The record `runs/<run-id>/run.json` gets the block `cleanup` when a removal was done or failed:

```json
"cleanup": {
  "state": "deleted",
  "attempted_at": "2026-12-10T12:00:00.000Z",
  "deleted_at": "2026-12-10T12:00:00.000Z",
  "retention_days": 7,
  "resources": [
    { "kind": "docker-container", "name": "ultrafuzz-RUN_ID", "id": "CONTAINER_ID", "outcome": "deleted" },
    { "kind": "docker-volume", "name": "ultrafuzz-RUN_ID", "id": "ultrafuzz-RUN_ID@2026-12-01T08:00:00Z", "outcome": "deleted" }
  ]
}
```

- `state` is `deleted` when the store is gone, and `failed` when the last attempt did not remove it. A failed block also has `error`, and `deleted_at` is `null`. The next `cleanup` tries such a run again and writes a new block.
- `retention_days` is the period that the pass used.
- `resources` lists what the executor answered for each resource: `deleted`, `absent` or `retained` with its `error`. A Docker run has its container and its volume, a Modal run its Volume. The `id` of a Docker volume is its name and its creation time, because Docker gives a volume no ID.
- A run that `cleanup` kept, and a run whose store was already absent, get no block.

The block is in the local record only. `run.yml` of a package never has it, also when the package is made after an attempt that failed, so the sentence of a failure on your machine does not reach published results.
