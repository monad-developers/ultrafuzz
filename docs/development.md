# Development and tests

This page describes the checks, the two live tests and the CI workflows.

```sh
bun run check
```

`check` runs the type checker, the unit tests (`bun test`), the Python tests of the Pareto tools and the build. It needs Bun, Git and Python 3.11 or later. It needs no Docker, no Modal account and no key. You can also run the Pareto tests alone:

```sh
bun run test:pareto
```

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
