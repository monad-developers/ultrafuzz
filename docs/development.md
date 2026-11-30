# Development and tests

This page describes the checks, the two live tests and the CI workflows.

```sh
bun run check
```

`check` runs six steps in this order and stops at the first one that fails. It needs Bun, Git and Python 3.11 or later. It needs no Docker, no Modal account and no key. Every step runs under Bun, so the host needs no Node.

| Step | Command | What it checks |
|---|---|---|
| Types | `bun run typecheck` | The TypeScript compiler with the strict flags of `tsconfig.json`, over `src`, `scripts` and `tests`. |
| Lint | `bun run lint` | Five rules that a file cannot switch off: no comments, no type assertion except `as const`, no non-null assertion, no `any`, and no global `console` in `src`. |
| Effect diagnostics | `bun run lint:effect` | The diagnostics of the Effect language service over the whole project. Errors and warnings fail the step. The step also fails when the language service did not check every file. |
| Unit tests | `bun test` | The tests in `tests/`. Some start real child processes: `sh`, `ps`, `id` and other standard tools, and Bun itself. |
| Pareto tests | `bun run test:pareto` | The Python tests of the Pareto tools. |
| Build | `bun run build` | The two bundles in `dist/`. |

You can run each step alone. `bun scripts/lint.ts <path>...` checks the files and directories that you name. In a directory it checks every TypeScript and JavaScript file.

The source is being moved to Effect, and two lists in `package.json` describe how far the move is. When the move is complete, `lintPaths` names the whole tree and the baseline is empty. [Platform modules](internals/platform-modules.md) describes the modules that the moved code builds on. [Run record](internals/run-record.md) states what the fields of a run record mean and how a record is checked. [Run registry](internals/run-registry.md) describes the directory of the runs, its writes and its two locks. [Profile catalog](internals/profiles.md) describes profile names, the digest and the prompt, and [Workspace and configuration](internals/configuration.md) describes init and the loading of the configuration file. [Run lifecycle](internals/run-lifecycle.md) states how a run moves between its states, who may write which field of its record, and the rules of collection, publication, lost runs, `wait` and `watch`.

- `lintPaths` names the files and directories that `bun run lint` checks. A file that is new or was moved to Effect is on the list. The old files are not on it yet: they still have comments and type assertions.
- `effectDiagnosticsBaseline` names the diagnostics of the Effect language service that are accepted for now. Each entry accepts one diagnostic of one rule in one file. An entry whose diagnostic is gone fails the step, so the list can only shrink.

The one comment that the lint allows is `// @ts-expect-error: <reason>` in `tests/`. To change how strict an Effect diagnostic is, change its severity in the `plugins` block of `tsconfig.json`.

Two live tests are not part of `check`. **They create and delete real resources.** Each one cleans up only what it launched.

The Docker integration test needs a real Docker Engine. It builds a small test image with a fake harness, clones one public repository, calls no model and uses no secret. It removes the containers and volumes of its own runs and leaves the test image on the host.

```sh
bun run build
bun run test:docker
```

The Modal integration test needs a real Modal account and its credentials (see [Modal](executors.md#modal)). It builds a small test image with a fake harness on Modal, clones the same public repository, calls no model and uses no real key. It starts small sandboxes in the app `ultrafuzz-test`; `ULTRAFUZZ_MODAL_TEST_APP` names another app. At the end it stops the sandboxes and deletes the Volumes of its own runs. The app and the test image stay on Modal. One of its tests calls `recover` without an ID, which reads every Volume of the environment that is named like a run ID. Set `MODAL_ENVIRONMENT` to a test environment when the default one holds many retained runs. A pass took about 90 seconds.

```sh
bun run build
bun run test:modal
```

Two GitHub workflows run in CI. `Check` runs `bun run check` and then the built command line (`--version`, `init` and `profiles`, all offline). In a second job it runs the Docker integration test. `Worker image` builds the real worker image with `docker build` and starts most pinned tools in it, each with `--version` or `--help`. It does not start the five Traverse tools (`sol2cg`, `sol2test`, `sol2bnd`, `sol-storage-analyzer`, `storage-trace`), `roundme`, `recon`, `recon-generate`, `jq`, `rg` and `git-lfs`: for these it only checks that the file is there. So this workflow cannot show that one of them starts; `recon` does not (see [Tools in the worker image](worker-image.md)). As the unprivileged user of the harness, it also compiles with each Vyper version, builds a Python environment with `uv` and selects a Solidity compiler. It runs on a pull request that changes the Dockerfile, and on request. No workflow runs the Modal integration test.

These tests do not replace live runs. The acceptance list in section 12 of the [specification](https://github.com/monad-developers/ultrafuzz/issues/1342) is still open.
