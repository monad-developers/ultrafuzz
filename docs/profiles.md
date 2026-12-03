# Profiles and inputs

This page lists the three bundled profiles and describes their inputs and their files.

| Profile | What it does | Harnesses | Inputs |
| --- | --- | --- | --- |
| `v2/pareto` | Pareto v2 security review: many independent hunters, merges, verification and appeals. Work in progress. | `opencode` | The source. Optional `threat-model` input. |
| `v2/property-specification-collaborative` | Eight lenses each write a property catalog and share one log file. A fan-in merges the catalogs into `report.md` with stable IDs (`P-001`, ...). Work in progress. | `claude-code`, `opencode`, `codex` | The source. Optional offline copies of the pinned references. |
| `v2/stateful-fuzzing` | Implements the supplied properties and runs a bounded stateful fuzzing campaign. | `claude-code`, `opencode`, `codex` | The source and a properties report (`--properties`, required). |

Each profile has completed a live run on this runner, on Modal with OpenCode: `v2/pareto` three, and the other two profiles one each. In that test the stateful-fuzzing run used the report of the property-specification run as its input. The only deliverable of each profile is `report.md`. A launch with a harness that the profile does not list fails before execution.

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

**A profile is trusted.** The runner generates the harness configuration: the model, the OpenRouter route and the permissions. A profile's `config/` file is merged over it and can replace any of these values. A changed route can send the OpenRouter key to another endpoint. Only the `*.env.json` files are restricted: they cannot set credentials or configuration paths. Read a profile before you install it, as you read code before you run it.

The run records the package version, the profile name and a digest of the installed profile files. The host makes the digest at launch, and it is the same for every harness and model. Python bytecode (`__pycache__`, `*.pyc`) and `.DS_Store` files in a profile directory are not part of the profile: they are not installed, not hashed and not sent to the worker. Every other profile file must be UTF-8 text. A launch fails and names the file if one is not. Agent customization files in the audited repository, such as `CLAUDE.md` and `AGENTS.md`, are not loaded.

`init` does not overwrite installed profiles. If `~/.ultrafuzz/prompts` holds profiles from an earlier checkout, delete that directory and run `init` again.

## Pareto v2 (work in progress)

`v2/pareto` is set up for OpenCode only, with the model `deepseek/deepseek-v4.1-flash-1017`. **Three live runs of this profile have completed on this runner, on Modal with `cpu = 8`: one on a Foundry project, one on a Hardhat project and one on a Vyper project. Expect failures.**

The profile contains the Pareto v2 workflow from [Can open-weight models achieve frontier security performance?](https://www.monad.xyz/blog/can-open-weight-models-achieve-frontier-security-performance):

- `prompt.mdx`: the initial prompt for the coordinating session.
- `skills/pareto-security-review/prompts/`: the six role prompts (coordinator, hunter, batch merger, final merger, verifier and appeal).
- `skills/pareto-security-review/scripts/`: `render.py` prepares the run and renders the hunt, verify and appeal tasks. `pareto_tools.py` checks merge coverage, splits candidates into shards and assembles the report. The scripts use only the Python 3.11 standard library and do not call a model.
- `skills/pareto-security-review/config.toml`: the defaults. They are 86 hunters, 20 shards with two verifiers each, and six appeal reviewers.
- `config/opencode.env.json`: the 131,072-token output limit that the workflow requests.

The workflow requests 16 CPUs, 64 GiB of memory and a 24-hour limit, with maximum reasoning effort. The runner defaults are much smaller, and a profile cannot change them. Set them in `~/.ultrafuzz/ultrafuzz.toml` before you launch, in the table of the executor that you use. The Docker host must have that many CPUs and that much memory. On Modal the longest run is 86,100 seconds, which is five minutes less than 24 hours.

```toml
[defaults]
harness = "opencode"
model = "deepseek/deepseek-v4.1-flash-1017"
effort = "max"

[docker]
cpu = 16
memory_mib = 65536
timeout_seconds = 86400

[modal]
app = "ultrafuzz"
cpu = 16 # Modal bills this as physical cores. Only cpu = 8 has been run so far.
memory_mib = 65536
timeout_seconds = 86100 # The longest run on Modal. A larger value is lowered to this.
```

```sh
bun dist/cli.js launch example --label pareto-v2 \
  --profile v2/pareto --input threat-model=./threat-model.md
```

The `threat-model` input is optional. Without it, the coordinating session writes a threat model from the project's documentation and says so in the report.
