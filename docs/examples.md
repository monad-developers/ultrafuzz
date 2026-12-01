# Example launches

These are three small public repositories: one Foundry project, one Hardhat project and one Vyper project. The commands below are correct for the code. Three `v2/pareto` runs have completed on these repositories (see [Pareto v2](profiles.md#pareto-v2-work-in-progress)). One `v2/property-specification-collaborative` run and one `v2/stateful-fuzzing` run have completed on the Foundry project. All five runs were on Modal with OpenCode. No property-specification or stateful-fuzzing run has completed on the Hardhat or the Vyper project. No run has completed on Docker, which the commands below use by default, or with Claude Code or Codex.

Each entry pins the commit to audit with `revision`. Without `revision`, the runner clones the default branch. The run record shows the commit in both cases. Add the three repositories to `~/.ultrafuzz/ultrafuzz.toml`:

```toml
[repositories.very-liquid-vaults] # Foundry
url = "rheo-xyz/very-liquid-vaults"
revision = "e50384709a696c86ab0440bbbc3dd14a5f4ff6ec"

[repositories.venus] # Hardhat
url = "code-423n4/2023-05-venus"
revision = "9853f6f4fe906b635e214b22de9f627c6a17ba5b"

[repositories.stableswap-ng] # Vyper
url = "curvefi/stableswap-ng"
revision = "8c78731ed43c22e6bcdcb5d39b0a7d02f8cb0386"
```

Launch a property specification on each target. Set `model` in the configuration first, or add `--model`.

```sh
bun dist/cli.js launch very-liquid-vaults --label properties --profile v2/property-specification-collaborative
bun dist/cli.js launch venus --label properties --profile v2/property-specification-collaborative
bun dist/cli.js launch stableswap-ng --label properties --profile v2/property-specification-collaborative
bun dist/cli.js list
bun dist/cli.js wait RUN_ID
```

Then use the report of a finished run as the input of a fuzzing run:

```sh
bun dist/cli.js launch very-liquid-vaults --label fuzz \
  --profile v2/stateful-fuzzing --properties RUN_ID
```

Each run uses the CPUs and memory of the `[docker]` table at the same time as the others. On a small machine, launch one run and wait for it before you launch the next.

`--revision <ref>` on `launch` overrides the configured revision for one run. A run with a revision gets the tree of that commit and the submodules of that commit only. In both cases some names are left out of the tree: see [Credentials and limits](security.md#credentials-and-limits). The image has two Vyper compilers, but Slither supports Vyper only in part, so expect a weaker result on the Vyper target. See [Tools in the worker image](worker-image.md).
