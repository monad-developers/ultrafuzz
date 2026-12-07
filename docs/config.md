# Configuration

This page describes the configuration file `ultrafuzz.toml` and the workspace directory that holds it. `init` writes this file from a template.

## The configuration file

A Docker-only configuration looks like this:

```toml
[defaults]
executor = "docker"
harness = "opencode"
model = "vendor/model-id" # The model ID in the form of the provider of the harness. See "Model routes".
audit_profile = "v2/pareto" # The default profile.
# effort = "high"
# auth = "api-key" # The default.

[docker]
cpu = 8
memory_mib = 65536
timeout_seconds = 21600 # 3600 to 86400.
# image = "your-image:tag" # Optional. Without it, the package Dockerfile is built.

[openrouter]
key_env = "OPENROUTER_API_KEY"

[repositories.example]
url = "owner/source-repository"
# scope = "src/"
# revision = "a commit, tag or branch" # Optional. The default branch is used without it.
```

The template also has a `[modal]` table. You can leave it or delete it. Only the table of the selected executor must be present. Without `executor`, Docker is used. If only a `[modal]` table is present, Modal is used. The template names `v2/pareto` as `audit_profile`, and without that key the profile is `v2/pareto` too.

The resources of the template are those of the completed `v2/pareto` runs: 8 CPUs and 65,536 MiB of memory in both tables, and in the `[modal]` table a limit of 86,100 seconds, the longest run on Modal. The `[docker]` table has a limit of 21,600 seconds. The Docker host must have the CPUs and the memory of the `[docker]` table, or the launch fails: lower `cpu` and `memory_mib` for a smaller machine or a smaller profile.

Other pages describe these parts of the file:

- The harness, the provider tables and the model ID: [Model routes](#model-routes), below.
- The `[modal]` table: [Modal](executors.md#modal).
- The resources that the `v2/pareto` workflow requests, and its settings for each harness: [Pareto v2](profiles.md#pareto-v2-work-in-progress).
- Three `[repositories.<alias>]` entries with `revision`: [Example launches](examples.md).
- `results_repository`: [Optional GitHub publication](publication.md). It must not be the repository of any `url` in the file; such a file is refused.

## The retention period

```toml
[retention]
days = 7
```

`days` is the retention period: `cleanup` removes the store of a run at the executor when the run ended at least this many days ago ([Cleanup](executors.md#cleanup)). The table is optional, and without it the period is 7 days. The value is a number above zero, and it can be a part of a day: `0.5` is 12 hours. The period is read from the file at each `cleanup` and at the start of each `watch`, so a change also holds for the runs that exist. The table has no other key.

## Model routes

The harness selects the provider of the model. Each provider has one harness, and no key of the file names a provider. A route is a harness with its provider and an auth mode:

| Harness | Provider | Auth mode | Key in the file | Variable in the worker |
| --- | --- | --- | --- | --- |
| `opencode` | OpenRouter | `api-key` | `openrouter.key_env` | `OPENROUTER_API_KEY` |
| `codex` | OpenAI API | `api-key` | `openai.key_env` | `CODEX_API_KEY` |
| `claude-code` | Anthropic API | `api-key` | `anthropic.key_env` | `ANTHROPIC_API_KEY` |
| `claude-code` | Claude subscription | `subscription` | `anthropic.token_env` | `CLAUDE_CODE_OAUTH_TOKEN` |
| `codex` | ChatGPT subscription | `subscription` | `openai.auth_file` | `ULTRAFUZZ_CODEX_AUTH_JSON` |

Codex and Claude Code do not run through OpenRouter. A file or a command line that pairs `codex` or `claude-code` with an OpenRouter model ID is refused at launch. Either set `harness = "opencode"` and keep the model and the key, or give the model ID as the OpenAI API or the Anthropic API names it and add the `[openai]` or the `[anthropic]` table.

**Provider tables.** `[openrouter]`, `[openai]` and `[anthropic]` are optional. Each has the key `key_env`, the name of the environment variable on the host that holds the API key of that provider. `[anthropic]` also takes `token_env`, the name of the variable that holds the token of a Claude subscription, and it needs at least one of the two keys. `[openai]` also takes `auth_file`, the path of the login file of the Codex CLI for a ChatGPT subscription, and it needs at least one of its two keys. No other table takes `token_env` or `auth_file`. The file holds the name of a variable or the path of a file and never the key, the token or the content of the login: a `key_env` or `token_env` that is not a variable name is refused, and so is an `auth_file` that is not an absolute path or a path that starts with `~/`. The template of `init` has the three tables with `OPENROUTER_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`, and `token_env` and `auth_file` as lines that are switched off.

```toml
[openrouter]
key_env = "OPENROUTER_API_KEY" # Used by the harness "opencode".

[openai]
key_env = "OPENAI_API_KEY" # Used by the harness "codex".
# auth_file = "~/.codex/auth.json" # For the auth mode "subscription".

[anthropic]
key_env = "ANTHROPIC_API_KEY" # Used by the harness "claude-code".
# token_env = "CLAUDE_CODE_OAUTH_TOKEN" # For the auth mode "subscription".
```

A launch reads only the variable of its route, and only that credential reaches the worker, under the variable name of the last column. So a launch with `codex` needs the `[openai]` table and not the other two, and a launch of `claude-code` with a subscription reads `token_env` and not `key_env`. `--key-env <name>` at launch names the variable for that run and is used instead of the key of the table, so a launch with `--key-env` needs no provider table. With the auth mode `subscription` of `claude-code` the variable that `--key-env` names holds the token. The ChatGPT subscription of `codex` is read from a file and from no variable, so `--key-env` is refused for it.

**Model ID.** `model` and `--model` take the ID in the form of the provider of the harness. The text is recorded as it was written. The check looks at the form only, and no model catalog is asked.

- `opencode`: an OpenRouter ID, `vendor/model`. The prefix `openrouter/` before it is allowed and does not count as the vendor. So a model of the vendor `openrouter` is written with the prefix twice, for example `openrouter/openrouter/auto`.
- `codex`: the ID as the OpenAI API names the model. It has no `/`. A run with an API key gets a cost estimate when the price table of ultrafuzz has this exact ID ([Result package](results.md#the-price-table)).
- `claude-code`: the ID as the Anthropic API names the model, for example `claude-sonnet-5-5`, or an alias of Claude Code. It has no `/`.

**Auth mode.** `auth` under `[defaults]`, or `--auth` at launch, is `api-key` or `subscription`. Without it the mode is `api-key`. `claude-code` and `codex` offer both modes. `opencode` offers `api-key` only, so `subscription` is refused at launch for it.

**Claude subscription.** Claude Code can run on a Claude subscription in place of an API key. Ultrafuzz has no login for it: it takes a token that exists and gives it to the run.

1. Run `claude setup-token` on a machine with a browser. The command needs a paid Claude plan. It prints a token and stores it nowhere.
2. Put the token into an environment variable of the host, for example `CLAUDE_CODE_OAUTH_TOKEN`.
3. Name that variable as `token_env` in the `[anthropic]` table, or with `--key-env` at launch.
4. Launch with `--harness claude-code --auth subscription`, or set `harness = "claude-code"` and `auth = "subscription"` under `[defaults]`.

The token is long-lived: Anthropic documents a life of one year. Ultrafuzz does not make, renew or refresh it, and a run does not get a new one when it ends early or is refused. When the token has ended or was revoked, the run fails in Claude Code and its evidence is collected: make a new token and launch a new run. Ultrafuzz never reads `~/.claude/.credentials.json`, the file of an interactive login, and gives the worker no such file. The run gets the token as `CLAUDE_CODE_OAUTH_TOKEN` and gets no `ANTHROPIC_API_KEY`, also when `key_env` is set, because Claude Code would use the API key first. The bare mode of Claude Code (`--bare`) does not read `CLAUDE_CODE_OAUTH_TOKEN`; the worker starts Claude Code without that mode. The usage of such a run has the token counts of every route, and its cost is an estimate and no charge: see [Result package](results.md#the-cost-of-a-run).

**ChatGPT subscription.** Codex can run on a ChatGPT subscription in place of an API key. Ultrafuzz has no login for it: it takes the login that the Codex CLI keeps on this machine and gives a copy of it to the run.

1. Run `codex login` on this machine and sign in with ChatGPT. Codex must keep the login in a file, `auth.json` in its home, which is `~/.codex/auth.json` unless `CODEX_HOME` is set. It does so when `cli_auth_credentials_store` in the configuration of Codex is `file`. A login that Codex keeps in the credential store of the operating system has no such file and cannot be used.
2. Name the file as `auth_file` in the `[openai]` table.
3. Launch with `--harness codex --auth subscription`, or set `harness = "codex"` and `auth = "subscription"` under `[defaults]`.

A launch reads the file and never writes it. It refuses a file that is absent, the login of an API key, a file that is no ChatGPT login (`auth_mode` is `chatgpt`, `tokens.refresh_token` is present and `last_refresh` is a date), a file above 64 KiB, and a login whose `last_refresh` is more than 6 days old. The limit of 6 days is there because of the refresh token of the login, which can be used one time. The Codex documentation says that Codex refreshes a login whose last refresh is about 8 days old, or that the service refused, and writes the new tokens into its file. A run that refreshes its copy makes the tokens of this machine and of every other run with a copy invalid: the next Codex command on this machine then asks for a new login. A run lasts 24 hours at most, so a copy that is at most 6 days old at launch stays below that age. Ultrafuzz does not log in, does not refresh the login and does not give a run a new one: when Codex in the run cannot sign in, the run fails in Codex and its evidence is collected, and you run `codex login` and launch a new run. `codex login` always makes a new login. Another Codex command renews the file only when Codex itself counts the login as due, so after the refusal for age `codex login` is the sure way. Read [Security](security.md#chatgpt-login-file) before you use this route, and do not launch two runs on one login unless you accept that risk.

In the worker the text of the file is `auth.json` in the home of Codex, readable by the harness user alone. The run gets no `CODEX_API_KEY`, also when `key_env` is set, and its Codex configuration has `forced_login_method = "chatgpt"`, so Codex uses the login and no key. The worker removes the file when the harness has ended. The usage of such a run has the token counts of every route and no cost, because a subscription is not charged per token: see [Result package](results.md#the-cost-of-a-run).

**Effort.** `effort` and `--effort` are given to the harness as written. Codex gets the value as `model_reasoning_effort` in its configuration, and Claude Code gets it as its `--effort` argument.

**Refusals.** A launch checks the route before it records a run and before it asks the executor for anything. It never changes the harness, the model or the auth mode by itself. These are the sentences, with `codex` as the example:

| Fault | Sentence |
| --- | --- |
| The harness does not offer the auth mode. | `The harness opencode does not offer the auth mode subscription. It offers: api-key.` |
| The provider table is absent and `--key-env` is not given. | `Credential source openai.key_env is not configured. Add an [openai] table with key_env to ultrafuzz.toml, or pass --key-env at launch.` |
| The variable is unset or empty. | `Set OPENAI_API_KEY to an OpenAI API key.` |
| `claude-code` with `subscription`, without `token_env` and without `--key-env`. | `Credential source anthropic.token_env is not configured. Add an [anthropic] table with token_env to ultrafuzz.toml, or pass --key-env at launch.` |
| `claude-code` with `subscription`, and the token variable is unset or empty. | `Set CLAUDE_CODE_OAUTH_TOKEN to a token from claude setup-token.` |
| `codex` with `subscription`, without `auth_file`. | `Credential source openai.auth_file is not configured. Add an [openai] table with auth_file to ultrafuzz.toml.` |
| `codex` with `subscription` and `--key-env`. | `--key-env names an environment variable, and a ChatGPT subscription is read from a file. Set auth_file under [openai] in ultrafuzz.toml and launch without --key-env.` |
| `codex` with `subscription`, and there is no file at the path. | `No Codex login at /home/you/.codex/auth.json. Run codex login on this machine first.` |
| `codex` with `subscription`, and the path is a directory or another thing that is no file. | `The path /home/you/.codex/auth.json is not a file, so it is not read as a Codex login. Set auth_file under [openai] in ultrafuzz.toml to the auth.json of the Codex CLI.` |
| `codex` with `subscription`, and the system refuses the read of the file, here for a missing permission. | `The Codex login at /home/you/.codex/auth.json could not be read: EACCES: permission denied, open '/home/you/.codex/auth.json'. Set auth_file under [openai] in ultrafuzz.toml to a file that this user can read.` |
| `codex` with `subscription`, and the file is the login of an API key. | `The Codex login at /home/you/.codex/auth.json is an API-key login, and the auth mode subscription needs a ChatGPT login. Run codex login on this machine first, or launch with --auth api-key.` |
| `codex` with `subscription`, and the file is no ChatGPT login. | `The file /home/you/.codex/auth.json is not a ChatGPT login of the Codex CLI. Run codex login on this machine first.` |
| `codex` with `subscription`, and the file is above 64 KiB. | `The file /home/you/.codex/auth.json is larger than 64 KiB, so it is not handed to a run as a Codex login.` |
| `codex` with `subscription`, and the last refresh is more than 6 days old. | `The ChatGPT login at /home/you/.codex/auth.json was last refreshed at 2026-11-23T10:15:30.123Z, more than 6 days ago. Run codex login or any Codex command on this machine first: a run that has to refresh the login ends the login of this machine.` |
| `codex` or `claude-code` with an ID that has a `/`. | `Model openai/example is an OpenRouter model ID. OpenRouter models run with the harness opencode. The harness codex runs OpenAI models: give the model ID as the OpenAI API names it.` |
| `opencode` with an ID that is not a vendor, a `/` and a model, after an optional prefix `openrouter/`: `example`, `vendor/` or `openrouter/example`. | `Model example is not an OpenRouter model ID: OpenRouter IDs have the form vendor/model. OpenAI models run with the harness codex, and Anthropic models run with the harness claude-code.` |
| `opencode` with an ID that has only the prefix `openrouter/` before its model: `openrouter/auto`. | The sentence above, and then: `The prefix openrouter/ is not counted as the vendor: a model of the vendor openrouter is written openrouter/openrouter/auto.` |

## The workspace

`--home <directory>` or the `ULTRAFUZZ_HOME` variable selects another workspace. The default layout is:

```text
~/.ultrafuzz/
  ultrafuzz.toml
  automatic-cleanup.json      the answer about automatic cleanup, when one was given
  prompts/v2/<profile>/
  runs/<run-id>/run.json      the run record
  runs/<run-id>/staging/      what was sent to the worker
  runs/<run-id>/collected/    the raw download
  runs/<run-id>/artifacts/    the result package, with raw/report.md
```
