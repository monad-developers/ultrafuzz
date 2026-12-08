# Quick start with Docker

This page takes you from a checkout to the first report on the Docker executor.

Docker is the default executor. You need no cloud account and no GitHub setup for a public target.

You need:

- A Linux x86-64 machine with Docker Engine. Your user must be able to run `docker`. The worker image builds for amd64 only.
- [Bun](https://bun.sh) 1.3 or later, and Git. Install Git LFS if the target uses it.
- An API key in an environment variable. The harness selects the provider: `opencode` runs OpenRouter models, `codex` runs OpenAI models and `claude-code` runs Anthropic models. This page uses `opencode` with an OpenRouter key, which is what the template selects. [Codex and Claude Code](#codex-and-claude-code) shows the other two.
- At least the CPUs and memory that the `[docker]` table asks for. The template asks for 8 CPUs and 65536 MiB, the resources of the `v2/pareto` runs with OpenCode that ended with a report. A launch fails when the Docker host has less: lower `cpu` and `memory_mib` in the `[docker]` table for a smaller machine.

Build and initialize:

```sh
bun install
bun run build
bun dist/cli.js init
```

`init` writes `~/.ultrafuzz/ultrafuzz.toml` and copies the profiles to `~/.ultrafuzz/prompts/`. It does not overwrite files that exist. Edit the configuration file. Set `model` in that file to an OpenRouter model ID (`vendor/model`) and add one repository with the alias `example`. The template selects the profile `v2/pareto`: [Profiles and inputs](profiles.md) lists the others. [Configuration](config.md) shows a complete Docker-only file.

Launch a run, wait for it, and read the report:

```sh
export OPENROUTER_API_KEY=... # your key
bun dist/cli.js launch example --label first-run
bun dist/cli.js wait RUN_ID
```

The first `launch` at a terminal asks one question before it records the run: whether the stores of old runs may be removed automatically. `y` or `yes` turns automatic cleanup on, and every other answer leaves it off. No later launch asks again. See [Automatic cleanup](executors.md#automatic-cleanup).

`launch` prints the run ID, for example `20261103-120000-a1b2c3d4`. The first launch builds the worker image, and that takes a long time. `launch` returns when the container has started. The run then continues without the command line.

`wait` returns when the run has ended and its results are on your machine. It prints the path of the report:

```text
~/.ultrafuzz/runs/<run-id>/artifacts/raw/report.md
```

`status`, `collect` and `list` print the same path. If the run wrote no report, `status`, `wait` and `collect` say so and print the path of the collected evidence instead.

## Codex and Claude Code

Codex runs on the OpenAI API with an OpenAI API key, and Claude Code runs on the Anthropic API with an Anthropic API key. The template has a table for each key: `[openai]` names `OPENAI_API_KEY` and `[anthropic]` names `ANTHROPIC_API_KEY`. Give the model ID as the API of the provider lists it. An OpenRouter ID (`vendor/model`) is refused for these two harnesses.

```sh
export OPENAI_API_KEY=... # your key
bun dist/cli.js launch example --label first-codex-run \
  --harness codex --model <OpenAI model ID> --effort high
```

```sh
export ANTHROPIC_API_KEY=... # your key
bun dist/cli.js launch example --label first-claude-run \
  --harness claude-code --model claude-sonnet-5-5 --effort high
```

A launch reads only the key of its harness, so the first command needs no OpenRouter key and no Anthropic key. `harness`, `model` and `effort` under `[defaults]` select the same for every launch. Claude Code can also run on a Claude subscription, with a token from `claude setup-token` and `--auth subscription`, and Codex on a ChatGPT subscription, with the login file of the Codex CLI and `--auth subscription`: see [Model routes](config.md#model-routes) and read the risk of the ChatGPT route in [Security](security.md#chatgpt-login-file) first. No real run has used one of these two subscription routes: see the [evidence matrix](status.md#evidence-matrix). [Configuration](config.md#model-routes) lists the routes and the sentences of a refused launch.
