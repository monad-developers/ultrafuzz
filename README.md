# Ultrafuzz v0.2 (experimental)

<img src="docs/assets/ultrafuzz-logo.svg" alt="Ultrafuzz logo" width="96" height="96" />

Ultrafuzz v0.2 is a command-line runner for prompt-driven security audits on Docker or Modal.

Ultrafuzz starts one security audit from one prompt and brings the agent's `report.md` back to your machine. A profile supplies the prompt and its skills. The agent harness (Claude Code, OpenCode or Codex) controls the audit and any subagents. The runner does the rest: launch, timeouts, one continuation when the report is missing, collection, and optional publication to GitHub.

> **Experimental release (`0.2.0-experimental`)**
>
> This release has no compatibility with v0.1. Real runs have completed only with OpenCode on Modal. No test calls a model. Expect failures, and expect the interface to change. See [Status](docs/status.md).

> **Security note**
>
> The worker runs the agent with one credential: the OpenRouter, OpenAI or Anthropic API key of the harness of the run, or the token of a Claude subscription, or a copy of the ChatGPT login of the Codex CLI. Its network is not restricted. On Docker, anyone who can use Docker on the machine can read the credential until you remove the container. Ultrafuzz enforces timeouts. It does not enforce a spending limit, so use a key that has a spending limit at the provider. A profile is trusted: read it before you install it. See [Security](docs/security.md).

## Getting started

You need a Linux x86-64 machine with Docker Engine, [Bun](https://bun.sh) 1.3 or later, Git, and an API key. The harness selects the provider: OpenCode runs OpenRouter models, Codex runs OpenAI models and Claude Code runs Anthropic models. The steps below use OpenCode with an OpenRouter key.

```sh
bun install
bun run build
bun dist/cli.js init
```

`init` writes `~/.ultrafuzz/ultrafuzz.toml`. Set `model` in that file to an OpenRouter model ID and add one repository with the alias `example`. The file selects the profile `v2/pareto` and asks for 8 CPUs and 65536 MiB of memory: lower the two values for a smaller machine. [Configuration](docs/config.md) shows a complete file.

```sh
export OPENROUTER_API_KEY=... # your key
bun dist/cli.js launch example --label first-run
bun dist/cli.js wait RUN_ID
```

`launch` prints the run ID. The first `launch` at a terminal asks one time whether the stores of old runs may be removed automatically ([Automatic cleanup](docs/executors.md#automatic-cleanup)). `wait` returns when the run has ended, and it prints the path of `report.md`. [Quick start with Docker](docs/quick-start.md) describes each step, and how to run Codex with an OpenAI key and Claude Code with an Anthropic key.

## Documentation

- [Start here](docs/index.md)
- [Quick start with Docker](docs/quick-start.md)
- [Example launches](docs/examples.md)
- [Configuration](docs/config.md)
- [Profiles and inputs](docs/profiles.md)
- [Executors](docs/executors.md)
- [Tools in the worker image](docs/worker-image.md)
- [Command line](docs/cli.md)
- [Watch many runs](docs/watch.md)
- [Completion and timeouts](docs/completion.md)
- [Result package](docs/results.md)
- [Optional GitHub publication](docs/publication.md)
- [Security](docs/security.md)
- [Status](docs/status.md)
- [Development and tests](docs/development.md)

## License

Ultrafuzz is licensed under the [MIT License](LICENSE.md).
Copyright (c) 2026 Monad Foundation.
