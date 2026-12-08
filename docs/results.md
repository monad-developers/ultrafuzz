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

`run.yml` records the source and the cloned commit, the profile digest, the harness, its version, the model and the effort, the times, the continuation, the outcome and the omissions. It also holds the prompt of the run in the key `prompt`: the text of `prompt.txt` after redaction, character for character, with its line ends, its blank lines and its last newlines. When redaction changed the prompt, `prompt_redactions` counts the replacements, and the text is then not the text that the harness got. The count holds the replacements that the worker made in `prompt.txt` before the collection and those that the collection made on this machine. A package without `prompt.txt` has neither key. The continuation message is not part of `prompt`; it is the file `raw/continuation.txt`. The harness block of `run.yml` also has `provider` (`openrouter`, `openai` or `anthropic`) and `auth` (`api-key` or `subscription`), the model route of the run. A run of an earlier commit of this release has neither key: it ran through OpenRouter with an API key. `status` prints the two values in its text as the line `Model route: <provider>, <auth mode>`.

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

## The usage of a run

`usage.yml` records the token counts and the cost of the run that were available. The same object is `usage` in `runs/<run-id>/run.json` and in the `run` object of the JSON output. It has the same eight keys, in this order, for every harness and every model route:

| Key | Meaning |
|---|---|
| `input_tokens` | All input tokens of the run: the sum of the three parts below. |
| `uncached_input_tokens` | The input tokens that were not read from a cache and not written to one. |
| `cached_input_tokens` | The input tokens that were read from a cache. |
| `cache_write_input_tokens` | The input tokens that were written to a cache. |
| `output_tokens` | All output tokens of the run. The reasoning tokens are a part of them. |
| `reasoning_output_tokens` | The output tokens that were reasoning. |
| `cost_usd` | The cost of the run in US dollars, by the rule of its route. |
| `cost_provenance` | One sentence that says whose figure the cost is, or why there is none. |

- A count is a number, or `null` when the harness did not report it. `null` is not zero.
- A count is the sum over every session of the run, the lead session and the sessions of its subagents. Each response, each step and each session counts once. When one of them does not report a count, the sum of that key is `null`.
- The three parts of the input are known only as far as the harness reports them. A step of OpenCode or a result of Claude Code without cache counts has `input_tokens` equal to `uncached_input_tokens`, and the two cache keys are `null`. A response of Codex without `cache_write_input_tokens` has its cache writes inside `uncached_input_tokens`, and one without `cached_input_tokens` has `uncached_input_tokens` as `null`, because Codex reports only the sum.
- A run of an earlier commit of this release has only `input_tokens`, `output_tokens`, `cost_usd` and `cost_provenance`. For a Claude Code run of such a commit, `input_tokens` was the part that was not cached alone. It is now the sum, as it always was for OpenCode and for Codex.

`status`, `wait`, `collect`, `publish` and `cancel` print the usage in two lines, `Tokens:` with the cached share and `Cost:` with a mark that says whose estimate it is ([Command line](cli.md#output-and-exit-codes)).

Each harness reports its tokens in its own form. This table says where each count comes from:

| Key | OpenCode | Claude Code | Codex |
|---|---|---|---|
| Read from | The finished steps of every session in the session database. | The last result line of each session, which is cumulative: `modelUsage`, summed over the models. | The `token_usage_record` lines of the session files, one for each response ID. |
| `uncached_input_tokens` | `tokens.input` | `inputTokens` | `input_tokens` less the two cache counts |
| `cached_input_tokens` | `tokens.cache.read` | `cacheReadInputTokens` | `cached_input_tokens` |
| `cache_write_input_tokens` | `tokens.cache.write` | `cacheCreationInputTokens` | `cache_write_input_tokens` |
| `input_tokens` | The sum of the three parts. | The sum of the three parts. | `input_tokens`: Codex reports the sum. |
| `output_tokens` | `tokens.output` plus `tokens.reasoning`: OpenCode reports the two apart. | `outputTokens`, which holds the reasoning tokens. | `output_tokens`, which holds the reasoning tokens. |
| `reasoning_output_tokens` | `tokens.reasoning` | `thinkingTokens` | `reasoning_output_tokens` |

When the first source is not there, the worker reads a smaller one. For OpenCode and for Codex, `cost_provenance` then names the smaller source:

- OpenCode without a session database: the `step_finish` events that the lead session printed, each step once. The subagents are then absent.
- Claude Code with a result line that has no `modelUsage`: the `usage` object of that line, which holds the lead session alone (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` and `output_tokens_details.thinking_tokens`).
- Codex with a session file that has no `token_usage_record` line: the last running total of that file (`total_token_usage`). The running totals are cumulative, so only the last one counts, and a file with token records is never counted by its totals. A session file with neither adds nothing.
- Codex without a token count in any session file: the `turn.completed` events that the lead session printed. The subagents are then absent.

### The cost of a run

One rule gives the cost of a run on every route:

1. When the harness reports a cost for the run, `cost_usd` is that figure, and `cost_provenance` says whose figure it is.
2. When the harness reports tokens and no cost, `cost_usd` is an estimate from the list prices in the price table of ultrafuzz, and `cost_provenance` says that it is an estimate, from which date the prices are, and that it is not the charge.
3. On a subscription route no figure is a charge, and `cost_provenance` says so first.

No figure is an invoice. The charge of a run is on the usage page of the account at the provider. `cost_usd` is `null` when there is no figure, and it is never written as zero in place of an unknown value.

| Route | `cost_usd` | `cost_provenance` |
|---|---|---|
| OpenCode on OpenRouter | The costs of the finished steps that OpenCode recorded in its database, summed over every session. It is the figure of OpenCode. | `OpenCode native completed step-finish.cost across all sessions; estimate, unfinished steps may be absent` |
| Claude Code on the Anthropic API | The total cost that Claude Code reports, the last cumulative figure of each session. It is the estimate of Claude Code itself. | `Claude Code latest cumulative result.total_cost_usd per session; estimate` |
| Claude Code on a Claude subscription | The same figure. It is not a charge. | `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code latest cumulative result.total_cost_usd per session; estimate` |
| Codex on the OpenAI API | An estimate from the price table, because Codex reports tokens and no cost. | `Estimate from list prices of 2026-12-07 (https://developers.openai.com/api/docs/pricing), not the charge; Codex native response tokens at the prices of gpt-5.6-luna, cache writes at the lowest listed cache-write price` |
| Codex on a ChatGPT subscription | `null`. | `ChatGPT subscription; no charge per token; token counts from the native rollouts.` |

More sentences, each for one case:

- `unavailable`: the run ended before the harness reported any usage. Every count and the cost are `null`.
- `unknown`: the record of a run that has not ended.
- `OpenCode completed lead step_finish.cost; estimate, subagents may be absent`: an OpenCode run without a session database. The cost is the sum of the steps that the lead session printed.
- `Token-price estimate at API list prices; the run used a Claude subscription and was not charged per token. Claude Code reported a cost of zero, which is recorded as unknown`: Claude Code on a subscription reported a cost of zero. `cost_usd` is `null`, because zero would read as a charge of nothing.
- `Estimate from list prices of <date> (<address>), not the charge; Codex native response tokens at the prices of <model>, cache writes at the input price`: the estimate of a Codex run whose model has no price for a cache write in the table, or whose session files do not report the cache writes.
- `Estimate from list prices of <date> (<address>), not the charge; Codex native response tokens at the prices of <model>, cache writes at the lowest listed cache-write price where a response reports them and at the input price where it does not`: the estimate of a Codex run in which some responses report their cache writes and others do not, for a model that has a price for a cache write.
- `Estimate from list prices of <date> (<address>), not the charge; Codex completed lead turns at the prices of <model>, cache writes at <price>; subagents may be absent`: the estimate of a Codex run without a token count in its session files. It covers the lead session alone.
- `Codex native response tokens; no cost estimate: the price table has no price for the model ID <model>`: the model of the run is not in the price table. The token counts are recorded, and `cost_usd` is `null`.
- `Codex native response tokens; no cost estimate: a token count is missing`: the model has a price, and Codex did not report the cached tokens or the output tokens, so a part of the tokens has no known price.
- `Codex completed lead turns; subagents may be absent; no cost estimate: ...`: the two sentences above for a run without a token count in its session files.
- `ChatGPT subscription; no charge per token; token counts from the completed lead turns; subagents may be absent.`: a Codex run on a ChatGPT subscription without a token count in its session files.

Notes on the subscription routes:

- Claude Code on a Claude subscription: Claude Code computes the figure on the client from the token prices of the API. The run was not charged per token. A run that ended before a result line has no figure: `cost_usd` is `null` and `cost_provenance` is `unavailable`, as for a run with an API key.
- Codex on a ChatGPT subscription: the run was not charged per token, and ultrafuzz writes no estimate for it, also when the price table has the model. How much of the allowance of the plan a run used is not recorded.

### The estimate from list prices

The estimate of a Codex run with an API key is this sum, divided by one million and rounded to a millionth of a dollar:

```text
uncached_input_tokens    × input price
cached_input_tokens      × cached input price
cache_write_input_tokens × cache-write price
output_tokens            × output price
```

The prices are US dollars for one million tokens, from the price table. For example, a run on `gpt-5.6-luna` with 400,000 input tokens that were not cached, 4,000,000 cached input tokens, 1,600,000 cache-write tokens and 300,000 output tokens has the estimate 0.4 × 0.20 + 4 × 0.02 + 1.6 × 0.25 + 0.3 × 1.20 = 0.92 dollars.

When some responses of a run report their cache writes and others do not, `cache_write_input_tokens` is `null`, and the estimate does not lose the writes that were reported. It has them at the cache-write price. The cache writes of the other responses are inside `uncached_input_tokens`, at the input price. For example, a run on `gpt-5.6-luna` with two responses of 1,000,000 input tokens and 50,000 output tokens each, one with 900,000 cache-write tokens and no cached tokens, and one with 600,000 cached tokens and no count of its cache writes, has the estimate 0.5 × 0.20 + 0.6 × 0.02 + 0.9 × 0.25 + 0.1 × 1.20 = 0.457 dollars.

The estimate is not the charge, for these reasons:

- The prices are the list prices of the standard tier for a request of up to 272,000 input tokens, as they were on the date in the sentence. Another tier, a longer request, a discount and a later price change are not known to ultrafuzz.
- The estimate is a low value for the cache writes. The price page lists two prices for a cache write, one for a cache that is kept 30 minutes and one for 12 hours, and does not say which one a request pays. The table holds the lower one. A model without a cache-write price in the table has its cache writes at the input price. For the one model whose cache-write prices were read, the input price is below both of them.
- Only tokens are counted. A tool of the provider that has a price of its own is not in the estimate.
- The reasoning tokens are a part of the output tokens and are priced as output.

### The price table

The price table is the file `src/list-prices.ts`. It is code: a run reads no price from the configuration, from a profile, from an environment variable or from the network, and the worker bundle holds the table of its build. Each entry has the model ID, the prices for input, cached input, a cache write (when one was read) and output, the address of the page that was read, and the date of the reading.

| Model ID | Input | Cached input | Cache write | Output | Read on |
|---|---|---|---|---|---|
| `gpt-5.6-luna` | 0.20 | 0.02 | 0.25 | 1.20 | 2026-12-07 |
| `gpt-6-luna` | 0.10 | 0.01 | none | 0.50 | 2026-12-07 |
| `gpt-5.6-terra` | 2.00 | 0.20 | none | 12.00 | 2026-12-07 |
| `gpt-5.6-sol` | 5.00 | 0.50 | none | 30.00 | 2026-12-07 |

All four were read from `https://developers.openai.com/api/docs/pricing`, standard tier, requests of up to 272,000 input tokens. The cache-write price of `gpt-5.6-luna` is the price for 30 minutes; the page lists 0.50 for 12 hours.

- A model has a price only under its exact ID, as `harness.model` of the record has it. A model that is not in the table gets no estimate.
- To add a model or to change a price, edit the entry in `src/list-prices.ts` with the address of the page and the date on which you read it, change the table above, and adapt the tests that pin the prices in `tests/harness-adapters.test.ts`. When the page lists more than one cache-write price, write the lowest. Leave `cacheWrite` out when the page has none.
- A changed price is used by runs that a later build launches. The record of an earlier run keeps its estimate, and its sentence names the date of the prices that made it.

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
