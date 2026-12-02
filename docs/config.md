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

Codex and Claude Code do not run through OpenRouter. A file or a command line that pairs `codex` or `claude-code` with an OpenRouter model ID is refused at launch. Either set `harness = "opencode"` and keep the model and the key, or give the model ID as the OpenAI API or the Anthropic API names it and add the `[openai]` or the `[anthropic]` table.

**Provider tables.** `[openrouter]`, `[openai]` and `[anthropic]` are optional. Each has one key, `key_env`, the name of the environment variable on the host that holds the API key of that provider. The file holds the name and never the key: a value that is not a variable name is refused. The template of `init` has the three tables with `OPENROUTER_API_KEY`, `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`.

```toml
[openrouter]
key_env = "OPENROUTER_API_KEY" # Used by the harness "opencode".

[openai]
key_env = "OPENAI_API_KEY" # Used by the harness "codex".

[anthropic]
key_env = "ANTHROPIC_API_KEY" # Used by the harness "claude-code".
```

A launch reads only the variable of the route of its harness, and only that key reaches the worker, under the variable name of the last column. So a launch with `codex` needs the `[openai]` table and not the other two. `--key-env <name>` at launch names the variable for that run and is used instead of the table, so a launch with `--key-env` needs no provider table.

**Model ID.** `model` and `--model` take the ID in the form of the provider of the harness. The text is recorded as it was written. The check looks at the form only, and no model catalog is asked.

- `opencode`: an OpenRouter ID, `vendor/model`. The prefix `openrouter/` before it is allowed and does not count as the vendor. So a model of the vendor `openrouter` is written with the prefix twice, for example `openrouter/openrouter/auto`.
- `codex`: the ID as the OpenAI API names the model. It has no `/`.
- `claude-code`: the ID as the Anthropic API names the model, for example `claude-sonnet-5-5`, or an alias of Claude Code. It has no `/`.

**Auth mode.** `auth` under `[defaults]`, or `--auth` at launch, is `api-key` or `subscription`. Without it the mode is `api-key`. Each harness offers `api-key` only, so `subscription` is refused at launch.

**Effort.** `effort` and `--effort` are given to the harness as written. Codex gets the value as `model_reasoning_effort` in its configuration, and Claude Code gets it as its `--effort` argument.

**Refusals.** A launch checks the route before it records a run and before it asks the executor for anything. It never changes the harness, the model or the auth mode by itself. These are the sentences, with `codex` as the example:

| Fault | Sentence |
| --- | --- |
| The harness does not offer the auth mode. | `The harness codex does not offer the auth mode subscription. It offers: api-key.` |
| The provider table is absent and `--key-env` is not given. | `Credential source openai.key_env is not configured. Add an [openai] table with key_env to ultrafuzz.toml, or pass --key-env at launch.` |
| The variable is unset or empty. | `Set OPENAI_API_KEY to an OpenAI API key.` |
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
