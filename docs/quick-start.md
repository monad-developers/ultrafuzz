# Quick start with Docker

This page takes you from a checkout to the first report on the Docker executor.

Docker is the default executor. You need no cloud account and no GitHub setup for a public target.

You need:

- A Linux x86-64 machine with Docker Engine. Your user must be able to run `docker`. The worker image builds for amd64 only.
- [Bun](https://bun.sh) 1.3 or later, and Git. Install Git LFS if the target uses it.
- An OpenRouter API key in an environment variable. All three harnesses use OpenRouter.
- At least the CPUs and memory that the `[docker]` table asks for. The template asks for 8 CPUs and 65536 MiB, the resources of the completed `v2/pareto` runs. A launch fails when the Docker host has less: lower `cpu` and `memory_mib` in the `[docker]` table for a smaller machine.

Build and initialize:

```sh
bun install
bun run build
bun dist/cli.js init
```

`init` writes `~/.ultrafuzz/ultrafuzz.toml` and copies the profiles to `~/.ultrafuzz/prompts/`. It does not overwrite files that exist. Edit the configuration file. Set `model` in that file and add one repository with the alias `example`. The template selects the profile `v2/pareto`: [Profiles and inputs](profiles.md) lists the others. [Configuration](config.md) shows a complete Docker-only file.

Launch a run, wait for it, and read the report:

```sh
export OPENROUTER_API_KEY=... # your key
bun dist/cli.js launch example --label first-run
bun dist/cli.js wait RUN_ID
```

`launch` prints the run ID, for example `20261103-120000-a1b2c3d4`. The first launch builds the worker image, and that takes a long time. `launch` returns when the container has started. The run then continues without the command line.

`wait` returns when the run has ended and its results are on your machine. It prints the path of the report:

```text
~/.ultrafuzz/runs/<run-id>/artifacts/raw/report.md
```

`status`, `collect` and `list` print the same path. If the run wrote no report, `status`, `wait` and `collect` say so and print the path of the collected evidence instead.
