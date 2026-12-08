# Status

This page lists the real runs of this release, what the tests cover, what is not proven, and what the [specification](https://github.com/monad-developers/ultrafuzz/issues/1342) describes but this release does not have.

> **Version `0.2.0`.** The [evidence matrix](#evidence-matrix) lists the real runs, and [Not proven](#not-proven) lists what no real run and no test has shown. No test calls a model. The offline tests use fakes, and the two live tests (one on a real Docker Engine, one on a real Modal account) use a stub harness. The interface can still change before version 1.0.

## Evidence matrix

`bun run evidence:page` writes this section from `evidence/real-runs.json`. Do not edit it by hand: `bun run check` fails when the section and the file differ. [Development and tests](development.md#the-evidence-matrix) says how to add a run.

A real run is a run with a real model on a real executor. The file holds 24 real runs, from 2026-11-26 to 2026-12-07. Each is a run on one of the [example targets](examples.md). 23 of 24 ended with a report: the record has the status `succeeded`. No record names the commit of its build.

Real runs with a report for each executor: `docker` 0, `modal` 23. For each harness and auth mode: `claude-code` with `api-key` 9, `claude-code` with `subscription` 0, `opencode` with `api-key` 5, `codex` with `api-key` 9, `codex` with `subscription` 0.

The table has one row for each combination of executor, harness, auth mode and profile that a launch accepts. The column "Evidence" holds one of four levels:

- **Real run**: a real run of this combination ended with a report.
- **Other profile**: no real run of this combination ended with a report. A real run with the same executor, harness and auth mode did, with another profile.
- **Other executor**: no real run with this harness and this auth mode ended with a report on this executor. One did on another executor.
- **None**: no real run with this harness and this auth mode ended with a report.

The table counts real runs only. It does not say what a test covers: see [What the tests cover](#what-the-tests-cover).

| Executor | Harness | Provider | Auth mode | Profile | Real runs with a report | Targets | Last real run | Evidence |
|---|---|---|---|---|---|---|---|---|
| `docker` | `claude-code` | `anthropic` | `api-key` | `v2/pareto` | 0 | none | none | Other executor |
| `docker` | `claude-code` | `anthropic` | `api-key` | `v2/property-specification-collaborative` | 0 | none | none | Other executor |
| `docker` | `claude-code` | `anthropic` | `api-key` | `v2/stateful-fuzzing` | 0 | none | none | Other executor |
| `docker` | `claude-code` | `anthropic` | `subscription` | `v2/pareto` | 0 | none | none | None |
| `docker` | `claude-code` | `anthropic` | `subscription` | `v2/property-specification-collaborative` | 0 | none | none | None |
| `docker` | `claude-code` | `anthropic` | `subscription` | `v2/stateful-fuzzing` | 0 | none | none | None |
| `docker` | `opencode` | `openrouter` | `api-key` | `v2/pareto` | 0 | none | none | Other executor |
| `docker` | `opencode` | `openrouter` | `api-key` | `v2/property-specification-collaborative` | 0 | none | none | Other executor |
| `docker` | `opencode` | `openrouter` | `api-key` | `v2/stateful-fuzzing` | 0 | none | none | Other executor |
| `docker` | `codex` | `openai` | `api-key` | `v2/pareto` | 0 | none | none | Other executor |
| `docker` | `codex` | `openai` | `api-key` | `v2/property-specification-collaborative` | 0 | none | none | Other executor |
| `docker` | `codex` | `openai` | `api-key` | `v2/stateful-fuzzing` | 0 | none | none | Other executor |
| `docker` | `codex` | `openai` | `subscription` | `v2/pareto` | 0 | none | none | None |
| `docker` | `codex` | `openai` | `subscription` | `v2/property-specification-collaborative` | 0 | none | none | None |
| `docker` | `codex` | `openai` | `subscription` | `v2/stateful-fuzzing` | 0 | none | none | None |
| `modal` | `claude-code` | `anthropic` | `api-key` | `v2/pareto` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `claude-code` | `anthropic` | `api-key` | `v2/property-specification-collaborative` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `claude-code` | `anthropic` | `api-key` | `v2/stateful-fuzzing` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `claude-code` | `anthropic` | `subscription` | `v2/pareto` | 0 | none | none | None |
| `modal` | `claude-code` | `anthropic` | `subscription` | `v2/property-specification-collaborative` | 0 | none | none | None |
| `modal` | `claude-code` | `anthropic` | `subscription` | `v2/stateful-fuzzing` | 0 | none | none | None |
| `modal` | `opencode` | `openrouter` | `api-key` | `v2/pareto` | 3, and 1 without a report | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-11-26 | Real run |
| `modal` | `opencode` | `openrouter` | `api-key` | `v2/property-specification-collaborative` | 1 | `very-liquid-vaults` | 2026-11-27 | Real run |
| `modal` | `opencode` | `openrouter` | `api-key` | `v2/stateful-fuzzing` | 1 | `very-liquid-vaults` | 2026-11-27 | Real run |
| `modal` | `codex` | `openai` | `api-key` | `v2/pareto` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `codex` | `openai` | `api-key` | `v2/property-specification-collaborative` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `codex` | `openai` | `api-key` | `v2/stateful-fuzzing` | 3 | `stableswap-ng`, `venus`, `very-liquid-vaults` | 2026-12-07 | Real run |
| `modal` | `codex` | `openai` | `subscription` | `v2/pareto` | 0 | none | none | None |
| `modal` | `codex` | `openai` | `subscription` | `v2/property-specification-collaborative` | 0 | none | none | None |
| `modal` | `codex` | `openai` | `subscription` | `v2/stateful-fuzzing` | 0 | none | none | None |

## What the tests cover

These parts are in the code, with tests that call no model:

- The command line, the configuration file, the run registry and its locks.
- The Docker executor. Its unit tests use a fake `docker` command. One integration test uses a real Docker Engine and a fake harness; it runs in CI, not in `bun run check`.
- The Modal executor. Its unit tests use a fake client, and the real Modal client library with a stubbed connection. One live test uses a real Modal account and a stub harness. It has passed there, but not with the cases that later changes added: see [Not proven](#not-proven). It needs Modal credentials, so it runs by hand: not in CI and not in `bun run check`.
- The worker: prompt delivery, deadlines, one continuation, export. Its tests use fake harness commands.
- The five model routes: OpenCode with an OpenRouter key, Codex with an OpenAI API key or with the login file of a ChatGPT subscription, and Claude Code with an Anthropic API key or with the token of a Claude subscription. The tests check the refusals of a launch, that the Docker create line names the one variable of the route, that the Modal secret has that one entry, the configuration and the environment that the worker makes for each harness, and that a stand-in harness command sees its one credential. For the ChatGPT route they also check, with made-up login files, the refusal of a login that is absent, of an API key or older than 6 days, that the worker writes the file after the copy of the profile and removes it before the completion record, that a path there that is no regular file does not hold up the worker, and that the token values are replaced, also those that a stand-in command wrote into the file. The two live tests have a case for Codex with an API key, for Codex with a login file, for Claude Code with an API key and for Claude Code with a subscription token, with such stand-in commands. These four cases have not been run on a Docker Engine or on a Modal account.
- Local collection, redaction and the result package.
- The `cleanup` command and the retention period. Its tests use fake executors, the fake `docker` command and the fake Modal client.
- Automatic cleanup: the question of the first `launch`, `cleanup --timer`, the two systemd units and the cleanup pass of `watch`. Its tests use a scripted terminal, a temporary unit directory and a stand-in that records the `systemctl` calls and starts nothing. No test installs or starts a timer.
- GitHub publication. Its tests use a local Git remote and a fake `gh` command.
- Three profiles, each for the three harnesses. The tests check that they load and stage, and that the harness settings of `v2/pareto` are written for Codex and for Claude Code beside the generated ones. They do not run them.

## Not proven

This list holds each thing that no real run and no test has shown. The [evidence matrix](#evidence-matrix) counts the real runs.

- No real run has completed on the Docker executor. The `docker` job of the Check workflow runs the Docker integration test, with a fake harness, for each pull request and for no push. Treat the Docker executor as untested for a change until that job passes for the pull request of the change.
- No real run has used the build of this commit. Each real run of the matrix used a build of an earlier commit of this release. The record of each of them is from before the run record named its build ([Run record](internals/run-record.md#the-build-of-ultrafuzz)), so no real run is tied to a commit.
- A real run that the matrix counts as a run with a report shows that the harness ended and left a report that is not empty. The matrix says nothing about the content of the report or about how the session worked. For `v2/pareto` it does not show: that Codex offers its agent tools in `codex exec` and accepts the agent settings of the profile, that a Claude Code lead session waits for 20 foreground subagents, and that a coordinating session follows the delegation reference of the skill. See [Pareto v2](profiles.md#pareto-v2).
- No real run has used the Claude subscription route: no run has used a token of `claude setup-token`, and no test calls Anthropic. Not shown by a run: that the pinned Claude Code signs in with `CLAUDE_CODE_OAUTH_TOKEN` in the new home that the worker makes, that the continuation works with the same token, whether Claude Code reports a cost for such a session, and what it prints for a token that has ended.
- No real run has used the ChatGPT subscription route: no run has used a real login of the Codex CLI, and no test reads one or calls OpenAI. Not shown by a run: that the pinned Codex accepts a copy of `auth.json` in the new home that the worker makes, under `forced_login_method = "chatgpt"`; that a run of up to 24 hours on a login of at most 6 days does not refresh the tokens; that the login on the host still works after the run; that the continuation (`codex exec resume`) works with the same file; what Codex prints for a login that has ended; and that a Modal secret takes a login file of the real size. The risk of the route is in [Security](security.md#chatgpt-login-file).
- The real runs of Codex on the OpenAI API and of Claude Code on the Anthropic API show that Codex signs in with the key in `CODEX_API_KEY` and Claude Code with the key in `ANTHROPIC_API_KEY`, under the configuration that the worker of those runs wrote. No test calls either API. Not shown by a run: that the continuation (`codex exec resume`, `claude --resume`) works with the same key, and what each harness prints for a wrong key.
- The cost estimate of a Codex run was not compared with a charge of OpenAI. Not shown: which of the two listed cache-write prices a request pays, so the estimate is a low value for the cache writes; that the list prices in the table are the prices of an account with a discount or another tier; and that the cost that OpenCode records for a step is the amount that OpenRouter charges. The token split of each harness is tested with made-up output in the form that each real command prints.
- The matrix does not show which fuzzer a run used, because the data file does not hold the tools of a run. The Recon fuzzer ran in the three `v2/stateful-fuzzing` runs with Claude Code of 2026-12-07, on the Debian 13 worker image: their reports name `recon fuzz`. Nothing here says which fuzzer another real run used. The build of the worker image and the Worker image workflow start `recon` and `recon-generate` with `--help`, and the workflow fuzzes a small generated Chimera project with `recon`. See [Tools in the worker image](worker-image.md).
- No real run has reached its time limit. The collection of such a run is not tested.
- No publication to a real GitHub repository.
- The removal of the store of a run, and the `cleanup` pass that asks for it, have run only against the fakes. Each of the two live tests has a case for the removal and a case for the pass.
- The live test on Modal has passed on a real Modal account with a stub harness. It has not been run there with the cases that later changes added, among them the four route cases of the list above, the case for the removal of a store and the case for the `cleanup` pass.
- No timer of automatic cleanup has been installed on a real systemd. The text of the two units and the `systemctl --user` calls are tested, but no systemd has read the units, and no timer has fired.

## Codex and Claude Code do not run through OpenRouter

Each provider has one harness: OpenCode runs OpenRouter models, Codex runs OpenAI models with an OpenAI API key, and Claude Code runs Anthropic models with an Anthropic API key. Earlier commits of this release ran all three harnesses through OpenRouter. A configuration or a command line that pairs `codex` or `claude-code` with an OpenRouter model ID (`vendor/model`) is now refused at launch, with a sentence that names the harness of each provider. Write one of these instead:

- `harness = "opencode"`, with the model and the `[openrouter]` table as they are.
- `harness = "codex"`, the model ID as the OpenAI API names it, and an `[openai]` table with `key_env`, or with `auth_file` and `auth = "subscription"` for a ChatGPT subscription.
- `harness = "claude-code"`, the model ID as the Anthropic API names it, and an `[anthropic]` table with `key_env`, or with `token_env` and `auth = "subscription"` for a Claude subscription.

A file without an `[openrouter]` table loads. A launch needs only the table of the provider of its harness. A Codex run with an API key records its tokens and a cost estimate from list prices, for a model that the price table holds: see [Result package](results.md#the-cost-of-a-run). [Model routes](config.md#model-routes) has the details.

## Not included in this release

The specification describes these items. This release does not have them:

- Installable plugin packages and the plugin commands. The executors and the publisher are part of this package.
- Launch retry with a request ID.
- The `config`, `show` and `logs` commands.
- The extra outcome states. A run has `state`, `status` and `end` only.
