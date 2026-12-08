# Ultrafuzz

<img src="docs/assets/ultrafuzz-logo.svg" alt="Ultrafuzz logo" width="96" height="96" />

Ultrafuzz v0.2 is a command-line runner for prompt-driven security audits on Docker or Modal.

Ultrafuzz starts one security audit from one prompt and brings the agent's `report.md` back to your machine. A profile supplies the prompt and its skills. The agent harness (Claude Code, OpenCode or Codex) controls the audit and any subagents. The runner does the rest: launch, timeouts, one continuation when the report is missing, collection, and optional publication to GitHub.

> **Status of version `0.2.0`**
>
> This release has no compatibility with v0.1. Real runs have ended with a report on Modal, with OpenCode, Codex and Claude Code, each with an API key: the [evidence matrix](docs/status.md#evidence-matrix) lists the real runs for each executor, harness, auth mode and profile. No real run has completed on Docker, which the steps below use, and no real run has used a subscription route. No test calls a model. The interface can still change before version 1.0. See [Status](docs/status.md).

> **Security note**
>
> The worker runs the agent with one credential: the OpenRouter, OpenAI or Anthropic API key of the harness of the run, or the token of a Claude subscription, or a copy of the ChatGPT login of the Codex CLI. Its network is not restricted. On Docker, anyone who can use Docker on the machine can read the credential until you remove the container. Ultrafuzz enforces timeouts. It does not enforce a spending limit, so use a key that has a spending limit at the provider. A profile is trusted: read it before you install it. See [Security](docs/security.md).

## Results

The two charts show the results of Benchmark A in the post [Can open-weight models achieve frontier security performance?](https://monad.xyz/blog/can-open-weight-models-achieve-frontier-security-performance) of 25 November 2026. The row "Ultrafuzz v0.2" is the Pareto workflow with DeepSeek V4.1 Flash 1017, as the mean of three runs. Its severity-weighted coverage is 85.5% for a recorded model spend of USD 39.20. Mythos 5.2 has 84.9% for USD 582.96. The post states that this small coverage difference does not establish a reliable performance advantage. The precision of the workflow is 26.4%, and that of Mythos 5.2 is 49.3%. The profile `v2/pareto` of this release holds Pareto v2, a later version of the workflow. The post tests Pareto v2 on Benchmark A only with a replay of its post-review instructions on saved hunter reports.

![Bar chart of precision, relative recall, F1-score and severity-weighted coverage for 23 model configurations on Benchmark A. Ultrafuzz v0.2 with DeepSeek V4.1 Flash 1017: precision 26.4%, relative recall 73.5%, F1-score 38.8%, weighted coverage 85.5%. Mythos 5.2: 49.3%, 71.3%, 58.3%, 84.9%. Mythos 5.1: 71.6%, 60.2%, 65.4%, 67.3%.](docs/assets/benchmark-a-detection-metrics.svg)

![Scatter chart of recorded model spend per audit and severity-weighted coverage for 23 model configurations on Benchmark A. Ultrafuzz v0.2 with DeepSeek V4.1 Flash 1017: 85.5% for USD 39.20. Mythos 5.2: 84.9% for USD 582.96. Mythos 5.1: 67.3% for USD 883.19. GPT-6.2 Astra: 77.1% for USD 23.68.](docs/assets/benchmark-a-spend-and-coverage.svg)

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
