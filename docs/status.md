# Status

This page lists what this release tests, what is not done, and what the [specification](https://github.com/monad-developers/ultrafuzz/issues/1342) describes but this release does not have.

> **Experimental release (`0.2.0-experimental`).** Five real runs have completed on this runner, all with OpenCode on the Modal executor: three of the profile `v2/pareto` (a Foundry project, a Hardhat project and a Vyper project), and one each of `v2/property-specification-collaborative` and `v2/stateful-fuzzing` (the Foundry project). No real run of any profile has completed on Docker, or with Claude Code or Codex. This includes `v2/pareto`, which is set up for the three harnesses: no real run of it has completed on Codex or on Claude Code. No test calls a model. The offline tests use fakes, and the two live tests (one on a real Docker Engine, one on a real Modal account) use a stub harness. Expect failures, and expect the interface to change.

In the code, with tests that call no model:

- The command line, the configuration file, the run registry and its locks.
- The Docker executor. Its unit tests use a fake `docker` command. One integration test uses a real Docker Engine and a fake harness; it runs in CI, not in `bun run check`.
- The Modal executor. Its unit tests use a fake client, and the real Modal client library with a stubbed connection. One live test uses a real Modal account and a stub harness. It passes there. It needs Modal credentials, so it runs by hand: not in CI and not in `bun run check`.
- The worker: prompt delivery, deadlines, one continuation, export. Its tests use fake harness commands.
- Local collection, redaction and the result package.
- The `cleanup` command and the retention period. Its tests use fake executors, the fake `docker` command and the fake Modal client.
- Automatic cleanup: the question of the first `launch`, `cleanup --timer`, the two systemd units and the cleanup pass of `watch`. Its tests use a scripted terminal, a temporary unit directory and a stand-in that records the `systemctl` calls and starts nothing. No test installs or starts a timer.
- GitHub publication. Its tests use a local Git remote and a fake `gh` command.
- Three profiles, each for the three harnesses. The tests check that they load and stage, and that the harness settings of `v2/pareto` are written for Codex and for Claude Code beside the generated ones. They do not run them.

Not done:

- Real runs have completed only with OpenCode on Modal: three of `v2/pareto`, one of `v2/property-specification-collaborative` and one of `v2/stateful-fuzzing`. No real run has completed on Docker, or with Claude Code or Codex.
- No real run of `v2/pareto` has completed on Codex or on Claude Code. Not shown by a run: that Codex offers its agent tools in `codex exec` and accepts the agent settings of the profile, that a Claude Code lead session waits for 20 foreground subagents, and that a coordinating session follows the delegation reference of the skill. See [Pareto v2](profiles.md#pareto-v2-work-in-progress).
- No real run has used the Recon fuzzer. The build of the worker image and the Worker image workflow start `recon` and `recon-generate` with `--help`. The base of the image moved to Debian 13 for this, and no build on the new base is recorded here yet. The workflow step that fuzzes a small project fails until its three commit values are set. See [Tools in the worker image](worker-image.md).
- No real run has reached its time limit. The collection of such a run is not tested.
- No publication to a real GitHub repository.
- The removal of the store of a run, and the `cleanup` pass that asks for it, have run only against the fakes. Each of the two live tests has a case for the removal and a case for the pass.
- No timer of automatic cleanup has been installed on a real systemd. The text of the two units and the `systemctl --user` calls are tested, but no systemd has read the units, and no timer has fired.
- Treat the Docker executor as untested on a commit until the `docker` job of the Check workflow passes for that commit.

## Not included in the experimental release

The specification describes these items. This release does not have them:

- Installable plugin packages and the plugin commands. The executors and the publisher are part of this package.
- Direct OpenAI and Anthropic API routes. All harnesses use OpenRouter.
- ChatGPT and Claude subscription routes.
- Launch retry with a request ID.
- The `config`, `show` and `logs` commands.
- The extra outcome states. A run has `state`, `status` and `end` only.
