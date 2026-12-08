# Profiles and inputs

This page lists the three bundled profiles and describes their inputs and their files.

| Profile | What it does | Harnesses | Inputs |
| --- | --- | --- | --- |
| `v2/pareto` | Pareto v2 security review: many independent hunters, merges, verification and appeals. Work in progress. | `opencode`, `codex`, `claude-code` | The source. Optional `threat-model` input. |
| `v2/property-specification-collaborative` | Eight lenses each write a property catalog and share one log file. A fan-in merges the catalogs into `report.md` with stable IDs (`P-001`, ...). Work in progress. | `claude-code`, `opencode`, `codex` | The source. Optional offline copies of the pinned references. |
| `v2/stateful-fuzzing` | Implements the supplied properties and runs a bounded stateful fuzzing campaign. | `claude-code`, `opencode`, `codex` | The source and a properties report (`--properties`, required). |

The [evidence matrix](status.md#evidence-matrix) lists the real runs of each profile with each harness. Each real `v2/stateful-fuzzing` run there took its properties from the real `v2/property-specification-collaborative` run with the same harness on the same target. The only deliverable of each profile is `report.md`. A launch with a harness that the profile does not list fails before execution.

**Property specification.** Each lens studies one or two external references, pinned by repository and commit. The profile does not contain their text. A lens downloads them during the run. To supply one offline, pass a snapshot of its repository as an input with the reference ID as its name, for example `--input reference-properties-crytic=./crytic-properties`. The IDs are in `skills/property-specification-collaborative/references.md` in the profile. When the harness can start subagents, the lenses run as subagents in two groups of four. Otherwise they run one after another in the same session. For Claude Code the profile sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` to `1` in `config/claude-code.env.json`, so that the lens subagents run in the foreground and the lead session does not end before the lenses finish.

**Stateful fuzzing.** `--properties` takes a file or the ID of a collected run. The report is copied into the new run as an input named `properties`, and the runner records its hash and its source run. The runner never starts property specification by itself. The prompt receives a suggested fuzzing budget of `min(4 hours, initial harness time / 3)`. This is guidance for the agent, not a limit that the runner enforces.

```sh
bun dist/cli.js launch example --label fuzz-baseline \
  --profile v2/stateful-fuzzing --properties PREVIOUS_RUN_ID

bun dist/cli.js launch example --label fuzz-custom \
  --profile v2/stateful-fuzzing --properties ./properties.md \
  --input reference=./supporting-notes
```

**Inputs.** `--input name=path` adds a local file or directory. A JSON object adds a repository snapshot: `--input '{"name":"reference","repository":"https://github.com/org/repo","revision":"main"}'`. The harness sees each input read-only at `/run-data/reference/<name>`.

**Profile files.** A profile directory holds `profile.json`, `prompt.mdx`, `skills/` and optional harness configuration under `config/`. `config/claude-code.json`, `config/opencode.json` and `config/codex.toml` are merged over the configuration that the runner generates. `config/opencode.env.json` and `config/claude-code.env.json` hold harness flags as strings. Extra harness files go in `files/<harness>/`. The prompt is sent as text. It is not executed.

**A profile is trusted.** The runner generates the harness configuration: the model, the provider settings of the route and the permissions. A profile's `config/` file is merged over it and can replace any of these values. The worker does not refuse a fragment that names another provider or endpoint, so a changed route can send the key of the run to another endpoint. No bundled profile does this. Only the `*.env.json` files are restricted: they cannot set credentials or configuration paths. Read a profile before you install it, as you read code before you run it.

The run records the package version, the profile name and a digest of the installed profile files. The host makes the digest at launch, and it is the same for every harness and model. Python bytecode (`__pycache__`, `*.pyc`) and `.DS_Store` files in a profile directory are not part of the profile: they are not installed, not hashed and not sent to the worker. Every other profile file must be UTF-8 text. A launch fails and names the file if one is not. Agent customization files in the audited repository, such as `CLAUDE.md` and `AGENTS.md`, are not loaded.

`init` does not overwrite installed profiles. If `~/.ultrafuzz/prompts` holds profiles from an earlier checkout, delete that directory and run `init` again.

**A workspace with an older copy of `v2/pareto`.** `init` installs only the files that are missing. It adds the new files of the profile to an older copy, and it keeps the older `profile.json`, `prompt.mdx` and `SKILL.md`. The result is a mix of two versions: it still lists OpenCode only, so a launch with Codex or Claude Code is refused, and its digest is the digest of neither version. To get the new profile, remove `<home>/prompts/v2/pareto` and run `init` again. `<home>` is `~/.ultrafuzz` unless you selected another workspace. Copy your own edits of the profile to another place first, because the removal deletes them.

## Pareto v2 (work in progress)

`v2/pareto` is the default profile, and the template that `init` writes names it. It is set up for OpenCode, Codex and Claude Code. **The [evidence matrix](status.md#evidence-matrix) lists the real runs of this profile with each harness. The matrix counts the real runs that ended with a report. It does not show how the coordinating session delegated: see [Not proven](status.md#not-proven). The three runs with OpenCode that ended with a report used the model `deepseek/deepseek-v4.1-flash-1017`, on Modal with `cpu = 8`. For Codex and Claude Code the tests check only that the profile loads and that its configuration is written. Expect failures.**

The profile contains the Pareto v2 workflow from [Can open-weight models achieve frontier security performance?](https://www.monad.xyz/blog/can-open-weight-models-achieve-frontier-security-performance):

- `prompt.mdx`: the initial prompt for the coordinating session.
- `skills/pareto-security-review/prompts/`: the six role prompts (coordinator, hunter, batch merger, final merger, verifier and appeal).
- `skills/pareto-security-review/scripts/`: `render.py` prepares the run and renders the hunt, verify and appeal tasks. `pareto_tools.py` checks merge coverage, splits candidates into shards and assembles the report. The scripts use only the Python 3.11 standard library and do not call a model.
- `skills/pareto-security-review/config.toml`: the defaults. They are 86 hunters, 20 shards with two verifiers each, and six appeal reviewers, with at most 20 tasks at once.
- `skills/pareto-security-review/references/delegation.md`: how the coordinating session starts, waits for and closes a subagent on each harness.
- `config/`: one set of harness settings for each harness, described below.

The [Results](../README.md#results) section of the README shows two charts from that post. The charts show the Pareto workflow on Benchmark A of the post. That workflow is the version before Pareto v2.

The prompts, the scripts and the workflow values are the same for the three harnesses, so the digest of the profile is the same too. Only the way to start a subagent differs. The run context in the prompt names the harness, the model and the effort of the run. The coordinating session writes them into the review configuration and follows the section of `delegation.md` for its harness:

| Harness | How a task is started | What the profile sets in `config/` |
| --- | --- | --- |
| `opencode` | One call of the `task` tool for each task, with the `general` subagent. The call returns when the subagent has finished. | `opencode.env.json`: the 131,072-token output limit that the workflow requests. |
| `codex` | `spawn_agent`, then `wait_agent`, then `close_agent` for each finished agent, so that its thread is free for the next task. | `codex.toml`: the `multi_agent` feature, 20 agent threads (`agents.max_threads`) and one level of agents (`agents.max_depth`). |
| `claude-code` | One call of the `Agent` tool for each task, with the `general-purpose` subagent, in the foreground and never as a fork of the coordinating session. | `claude-code.env.json`: no background tasks, one level of subagents, at most 20 subagents at once and no forked subagents. `claude-code.json`: a default limit of 30 minutes and a longest limit of 2 hours for one Bash command, because a build of a large project can take more than the 10 minutes that the harness allows by default, and background commands are off. |

The runner does not check how the coordinating session delegates. The settings above are limits of the harness, and the rest is prompt text.

Select the harness and its model under `[defaults]`, or with `--harness`, `--model` and `--effort` at launch. The harness selects the provider, and the model ID has the form of that provider ([Model routes](config.md#model-routes)):

```toml
[defaults]
harness = "opencode"
model = "deepseek/deepseek-v4.1-flash-1017"
effort = "max"
```

```toml
[defaults]
harness = "codex"
model = "<OpenAI model ID>" # As the OpenAI API names it.
effort = "high"
```

```toml
[defaults]
harness = "claude-code"
model = "claude-sonnet-5-5" # As the Anthropic API names it.
effort = "high"
```

The workflow asks for maximum reasoning effort. `max` is the value that the OpenCode runs used. Whether Codex and Claude Code accept `max` for a model is not tested, so the two examples use `high`.

A run on Codex with an API key records its tokens and a cost estimate from list prices, whatever the profile, when the price table has its model: see [Result package](results.md#the-cost-of-a-run).

The workflow requests 16 CPUs, 64 GiB of memory and a 24-hour limit. A profile cannot change the resources of a run: they come from the table of the executor in `~/.ultrafuzz/ultrafuzz.toml`. The template that `init` writes has the resources of the three `v2/pareto` runs with OpenCode that ended with a report, 8 CPUs and 65,536 MiB, in both tables. The Docker host must have that many CPUs and that much memory, or the launch fails: lower the two values in the `[docker]` table for a smaller machine. On Modal the longest run is 86,100 seconds, which is five minutes less than 24 hours, and the template sets it. The `[docker]` table of the template keeps a limit of 21,600 seconds (6 hours). Raise it for a full review:

```toml
[docker]
cpu = 8
memory_mib = 65536
timeout_seconds = 86400

[modal]
app = "ultrafuzz"
cpu = 8 # Modal bills this as physical cores. The Pareto runs with OpenCode that ended with a report used 8.
memory_mib = 65536
timeout_seconds = 86100 # The longest run on Modal. A larger value is lowered to this.
```

```sh
bun dist/cli.js launch example --label pareto-v2 \
  --profile v2/pareto --input threat-model=./threat-model.md
```

The `threat-model` input is optional. Without it, the coordinating session writes a threat model from the project's documentation and says so in the report.
