# Configuration

This page describes the configuration file `ultrafuzz.toml` and the workspace directory that holds it. `init` writes this file from a template.

## The configuration file

A Docker-only configuration looks like this:

```toml
[defaults]
executor = "docker"
harness = "opencode"
model = "provider/model-id" # An OpenRouter model ID that your harness supports.
audit_profile = "v2/property-specification-collaborative"
# effort = "high"

[docker]
cpu = 4
memory_mib = 8192
timeout_seconds = 21600 # 3600 to 86400.
# image = "your-image:tag" # Optional. Without it, the package Dockerfile is built.

[openrouter]
key_env = "OPENROUTER_API_KEY"

[repositories.example]
url = "owner/source-repository"
# scope = "src/"
# revision = "a commit, tag or branch" # Optional. The default branch is used without it.
```

The template also has a `[modal]` table. You can leave it or delete it. Only the table of the selected executor must be present. Without `executor`, Docker is used. If only a `[modal]` table is present, Modal is used. Without `audit_profile`, the profile is `v2/pareto`.

Other pages describe these parts of the file:

- The `[modal]` table: [Modal](executors.md#modal).
- The resources that the `v2/pareto` workflow requests: [Pareto v2](profiles.md#pareto-v2-work-in-progress).
- Three `[repositories.<alias>]` entries with `revision`: [Example launches](examples.md).
- `results_repository`: [Optional GitHub publication](publication.md). It must not be the repository of any `url` in the file; such a file is refused.

## The retention period

```toml
[retention]
days = 7
```

`days` is the retention period: `cleanup` removes the store of a run at the executor when the run ended at least this many days ago ([Cleanup](executors.md#cleanup)). The table is optional, and without it the period is 7 days. The value is a number above zero, and it can be a part of a day: `0.5` is 12 hours. The period is read from the file at each `cleanup` and at the start of each `watch`, so a change also holds for the runs that exist. The table has no other key.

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
