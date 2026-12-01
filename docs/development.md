# Development and tests

This page describes the checks, the layout of the source, the two live tests and the CI workflows.

```sh
bun run check
```

`check` runs six steps in this order and stops at the first one that fails. It needs Bun, Git and Python 3.11 or later. It needs no Docker, no Modal account and no key. Every step runs under Bun, so the host needs no Node.

| Step | Command | What it checks |
|---|---|---|
| Types | `bun run typecheck` | The TypeScript compiler with the strict flags of `tsconfig.json`, over `src`, `scripts` and `tests`. |
| Lint | `bun run lint` | Five rules that a file cannot switch off, over `plugins`, `scripts`, `src`, `tests` and `web`: no comments, no type assertion except `as const`, no non-null assertion, no `any`, and no global `console` in `src`. |
| Effect diagnostics | `bun run lint:effect` | The diagnostics of the Effect language service over the whole project. Errors and warnings fail the step. The step also fails when the language service did not check every file. |
| Unit tests | `CI=true bun test` | The tests in `tests/`. Some start real child processes: `sh`, `ps`, `id` and other standard tools, and Bun itself. `CI=true` gives the rules of the CI runner on your machine too: Bun then refuses `test.only`. |
| Pareto tests | `bun run test:pareto` | The Python tests of the Pareto tools. |
| Build | `bun run build` | The bundles in `dist/`: `cli.js` with the files that it loads when a command needs them, and `worker.js`, which is one file. |

You can run each step alone. `bun scripts/lint.ts <path>...` checks the files and directories that you name. In a directory it checks every TypeScript and JavaScript file.

Two lists in `package.json` belong to the lint, and one to the Effect diagnostics.

- `lintPaths` names the directories that `bun run lint` checks. It is the whole tree.
- `lintTestFilesExemptFromTheTypeAssertionNonNullAndAnyRules` names 14 test files for which the lint does not report a type assertion, a non-null assertion or `any`. They are older than the move of the source to Effect, and their assertion lines hold such expressions. The lint checks these files for comments like every other file. An entry fails the lint when its file does not exist, is not a test file directly in `tests/`, or has no violation of those three rules left. So an entry must leave the list when its file is clean. A test in `tests/lint.test.ts` holds the 14 names and fails when the list names another file. So the list can only shrink. A file that you name on the command line is checked for every rule, also when it is on the list.
- `effectDiagnosticsBaseline` names diagnostics of the Effect language service that are accepted. It is empty. Each entry would accept one diagnostic of one rule in one file, and an entry whose diagnostic is gone fails the step.

The lint allows two kinds of comment. One is `// @ts-expect-error: <reason>` in `tests/`. The other is a block of comments in `plugins/` that holds a link to a GitHub issue or pull request; the header of `plugins/ultrafuzz-task-guard.js` is the only one. Such a block is refused in every other directory. The source has no other comment. A reason that no name in the code can carry is on a page under `docs/internals/`. To change how strict an Effect diagnostic is, change its severity in the `plugins` block of `tsconfig.json`.

The type check does not read `plugins/`, because `tsconfig.json` includes only `src`, `scripts` and `tests`. The tests of the task guard therefore load the file with a dynamic import and give it a type of their own.

## Layout of the source

All of `src/` is Effect code (effect 4.1.7). An expected failure is a tagged error whose message is the sentence that the user reads. A seam that tests replace is a service. Its production layer is the member `layer` of the service class; the layer of the executor registry is in `src/application.ts`.

| Part | Modules in `src/` | Page |
|---|---|---|
| Entry and composition | `cli.ts`, `application.ts`, `runtime.ts`, `console.ts` | [Platform modules](internals/platform-modules.md) |
| Command line | `command-line.ts`, `commands/`, `output.ts` | [Command line](internals/command-line.md) |
| Dashboard | `dashboard.ts`, and the page in `web/` | [Dashboard](internals/dashboard.md) |
| Run lifecycle | `engine.ts`, `reconciler.ts`, `executor.ts` | [Run lifecycle](internals/run-lifecycle.md) |
| Run record and registry | `types.ts`, `store.ts`, `lock.ts` | [Run record](internals/run-record.md), [Run registry](internals/run-registry.md) |
| Workspace and profiles | `home.ts`, `config.ts`, `profiles.ts` | [Workspace and configuration](internals/configuration.md), [Profile catalog](internals/profiles.md) |
| Docker executor | `docker.ts`, `docker-cli.ts`, `docker-archive.ts` | [Docker executor](internals/docker-executor.md) |
| Modal executor | `modal.ts` | [Modal executor](internals/modal-executor.md) |
| Source and publication | `source.ts`, `publish.ts`, `git.ts`, `github.ts`, `host-command.ts` | [Source and publication](internals/source-and-publication.md) |
| Result package and redaction | `artifacts.ts`, `redaction.ts` | [Redaction](internals/redaction.md) |
| Worker | `worker.ts`, `harnesses.ts`, `harness-adapters.ts`, `source-archive.ts`, and `plugins/` | [Worker](internals/worker.md) |
| Child processes, files and thrown values | `subprocess.ts`, `files.ts`, `thrown.ts` | [Platform modules](internals/platform-modules.md) |

- `src/application.ts` is the only module that connects the services of the command line with their production layers. `src/worker.ts` has the layer of the worker.
- `dist/worker.js` runs inside the sandbox. `src/worker.ts` imports no module of the host, such as the engine or an executor.
- Only the layer `ModalSdk.layer` in `src/modal.ts` loads the `modal` package, and only the executor registry asks for it, when a command works on a Modal run.

`tests/support/` holds the helpers of the tests: the Effect test functions and the test clock, fakes of the platforms, and the old call shapes that the 15 older test files use. No module in `src/` exists for a test.

## Live tests

Two live tests are not part of `check`. **They create and delete real resources.** Each one cleans up only what it launched.

The Docker integration test needs a real Docker Engine. It builds a small test image with a fake harness, clones one public repository, calls no model and uses no secret. It removes the containers and volumes of its own runs and leaves the test image on the host. This includes a launch that failed half-way: the engine writes the registry entry before the launch, so the cleanup finds the run in the registry of the test. The cleanup never touches a run that the listing form of `recover` registered and that the test did not launch.

```sh
bun run build
bun run test:docker
```

The Modal integration test needs a real Modal account and its credentials (see [Modal](executors.md#modal)). It builds a small test image with a fake harness on Modal, clones the same public repository, calls no model and uses no real key. It starts small sandboxes in the app `ultrafuzz-test`; `ULTRAFUZZ_MODAL_TEST_APP` names another app. At the end it stops the sandboxes and deletes the Volumes of its own runs. The app and the test image stay on Modal. One of its tests calls `recover` without an ID, which reads every Volume of the environment that is named like a run ID. That test uses a second workspace. The cleanup deletes the Volume of every run in the registry of the first workspace, so a run of another person that the listing found must never be written there. Set `MODAL_ENVIRONMENT` to a test environment when the default one holds many retained runs. A pass took about 90 seconds.

```sh
bun run build
bun run test:modal
```

## CI

Two GitHub workflows run in CI. `Check` runs `bun run check` and then the built command line (`--version`, `init` and `profiles`, all offline). Then it runs the built command line in a folder that holds only `dist/` and `profiles/`. The step first shows that the `modal` package cannot be loaded there. `--version`, `init`, `profiles` and `list` must work there all the same, so these commands do not load the Modal client. In a second job it runs the Docker integration test. `Worker image` builds the real worker image with `docker build` and starts most pinned tools in it, each with `--version` or `--help`. It does not start the five Traverse tools (`sol2cg`, `sol2test`, `sol2bnd`, `sol-storage-analyzer`, `storage-trace`), `roundme`, `recon`, `recon-generate`, `jq`, `rg` and `git-lfs`: for these it only checks that the file is there. So this workflow cannot show that one of them starts; `recon` does not (see [Tools in the worker image](worker-image.md)). As the unprivileged user of the harness, it also compiles with each Vyper version, builds a Python environment with `uv` and selects a Solidity compiler. It runs on a pull request that changes the Dockerfile, and on request. No workflow runs the Modal integration test.

These tests do not replace live runs. The acceptance list in section 12 of the [specification](https://github.com/monad-developers/ultrafuzz/issues/1342) is still open.
