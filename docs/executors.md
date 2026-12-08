# Executors

This page describes the two executors, Docker and Modal: what a run uses on each, what stays there afterwards and how to remove it, by hand, with `cleanup` or with automatic cleanup.

A run keeps the executor that it was launched on. `status`, `wait`, `collect` and `cancel` use the executor in the run record.

## Docker (default)

Each run has one detached container and one named volume. Both are named `ultrafuzz-<run-id>` and carry the label `ultrafuzz.run=<run-id>`. The volume is the only mount of the container. The container gets no host directory and no Docker socket, and it is not privileged. Its network is not restricted.

Read these points before you use it:

- **The key is readable through Docker.** The key of the run is in the environment of the container, under the variable of its [model route](config.md#model-routes): the OpenRouter key as `OPENROUTER_API_KEY` for OpenCode, the OpenAI key as `CODEX_API_KEY` for Codex, and the Anthropic key as `ANTHROPIC_API_KEY` for Claude Code. A run of Claude Code on a Claude subscription has the token there as `CLAUDE_CODE_OAUTH_TOKEN`, in place of the key. A run of Codex on a ChatGPT subscription has the whole text of the login file there as `ULTRAFUZZ_CODEX_AUTH_JSON`, with its access token and its refresh token: see [ChatGPT login file](security.md#chatgpt-login-file). No other key is there. Anyone who can use Docker on that machine can read it, for example with `docker inspect`. It stays there after the run ended, until you remove the container. Use a key that has a spending limit at the provider, whichever provider it is: Ultrafuzz enforces none.
- **Nothing is deleted automatically until you turn that on.** The container, the volume, the worker image and the local files of every run stay until you remove them. `cleanup` removes the container and the volume of each run that ended longer ago than the retention period ([Cleanup](#cleanup)). It runs when you start it, and on its own only after you turned automatic cleanup on ([Automatic cleanup](#automatic-cleanup)). The worker image and the local files are never removed. The one exception is a launch that failed before its container started: its container and its volume are removed, and the run is recorded as failed with nothing to collect.
- **The first image build takes a long time.** Without `image` under `[docker]`, the first launch builds the package Dockerfile as `ultrafuzz-worker:<hash>`. Later launches use that image again. With `image` set, that image is used as it is, and it is pulled when it is absent.
- **A run does not survive the host.** The container continues when the command line exits. It does not continue after a host restart or a stop of the Docker daemon. `recover` rebuilds local records from retained volumes. It does not continue an audit.

List what Ultrafuzz left in Docker:

```sh
docker ps -a --filter label=ultrafuzz.run
docker ps -a --filter label=ultrafuzz.reader   # Reader containers that a stopped command left.
docker volume ls --filter label=ultrafuzz.run
docker image ls --filter label=ultrafuzz.dockerfile
```

List and remove the container and the volume of one run. Replace `RUN_ID`.

```sh
docker ps -a --filter label=ultrafuzz.run=RUN_ID
docker volume ls --filter label=ultrafuzz.run=RUN_ID
docker rm ultrafuzz-RUN_ID          # The container, with its copy of the key.
docker ps -aq --filter label=ultrafuzz.reader=RUN_ID | xargs -r docker rm   # Reader containers of the run, if any.
docker volume rm ultrafuzz-RUN_ID   # The outputs of the run in Docker. Collect first.
```

Remove the container before the volume. `docker rm` refuses a container that is still running. After a run has ended you can remove its container and keep its volume: `status`, `collect` and `recover` then read the volume through a short-lived container that is never started. This needs the worker image. Such a reader container is named `ultrafuzz-reader-<run-id>-<random>` and carries the label `ultrafuzz.reader=<run-id>`, not `ultrafuzz.run`. The command removes it when it ends, also when Ctrl-C or SIGTERM stops the command. When Docker does not answer, that removal holds the end of the command for up to 40 seconds. A command that is killed, or that gets a second signal more than two seconds after the first, can leave a reader container behind, and it then keeps the volume in use: remove it before the volume. The local files of a run are in `~/.ultrafuzz/runs/<run-id>/`.

A custom image must provide `sh`, `mkdir`, `cp`, `touch`, `sync` at `/usr/bin/sync`, a GNU-style `timeout`, `bun` and the harness. User 10001 must be able to run `bun`, because the worker writes the exports of a run as that user. For the same reason, a file `/opt/ultrafuzz/worker.js` that the image already has must be readable by user 10001: the start of the container copies the worker over it, and the file keeps its mode. The container is created with `--init`, so the Docker host must provide `docker-init`.

## Modal

Select Modal with `executor = "modal"` under `[defaults]`, or with `--executor modal` for one run. The host needs Modal credentials and a `[modal]` table. It needs no Docker.

**What is tested.** The live test with a stub harness (`bun run test:modal`, see [Development and tests](development.md)) has passed on a real Modal account, but not with the cases that later changes added ([Status](status.md#not-proven)). The [evidence matrix](status.md#evidence-matrix) lists the real runs: each of them was on Modal. `ultrafuzz watch` collected each report. Those runs used a worker from an earlier commit of this release.

**Credentials.** Ultrafuzz uses the Modal client library. The library reads `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` from the environment. Without them it reads the profile file `~/.modal.toml`, which `modal token new` of the Modal command line writes. `MODAL_ENVIRONMENT` selects the Modal environment. `environment` in the `[modal]` table, when set, is used instead of it. A launch checks for credentials before it builds the image and before it clones the source. The credentials stay on the host.

**Configuration.**

```toml
[modal]
app = "ultrafuzz"
cpu = 8
memory_mib = 65536
timeout_seconds = 86100 # 3600 to 86400. A run on Modal gets 86100 at most.
# environment = "main"
# image = "im-..." # Optional: a Modal image ID or a registry image.
```

- `app` is the Modal app that holds the sandboxes. It is created when it does not exist.
- `cpu` is the number of CPU cores of the worker sandbox. Modal counts and bills them as physical cores. `memory_mib` is its memory. Each value is the reservation and also the limit, so a run cannot use more. Measured: a sandbox with `cpu = 8` and `memory_mib = 65536` shows 8 processors and about 64 GiB.
- `timeout_seconds` covers the same stages as on Docker: source setup in the worker, the harness, the continuation and the export. Modal ends every sandbox after 24 hours at most, and the worker needs 300 seconds after its deadline to write its completion record. So a run on Modal gets 86,100 seconds at most. A larger value, from the configuration or from `--timeout`, is lowered to 86100, and the run record shows the value that was used.

**First launch.** Run `bun run build` first: the worker bundle is uploaded with each run. Without `image`, Modal builds the worker image from the package Dockerfile: the base image of the `FROM` line and the `ARG`, `ENV`, `RUN`, `USER` and `WORKDIR` lines. `COPY`, `CMD` and `ENTRYPOINT` lines are left out, because Modal has no build context. `launch` prints one line and then waits for the build. The build output is on the page of the app in the Modal dashboard. The first build took about 4 minutes. Later launches use the same image again. A change of one of these lines builds the whole image again. With `image` set, that image is used as it is.

```sh
export MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=... # or: modal token new
export OPENROUTER_API_KEY=... # the key of the harness of the run
bun run build
bun dist/cli.js launch example --label first-run --executor modal
bun dist/cli.js wait RUN_ID
```

**What a run uses.** Each run has one worker sandbox and one Modal Volume. Both are named with the run ID. The Volume is mounted at `/run-data`. The sandbox continues when the command line exits. Short helper sandboxes (`debian:bookworm-slim`, 0.25 CPU, 256 MiB, 30 minutes at most) upload the run inputs at launch and read the Volume for `recover`, and for `status` and `wait` after the worker ended. The helper that packs and copies the outputs for a collection has 6 hours at most, because the time of a collection grows with the outputs. It is stopped when the collection ends. `status` and `wait` also start one when a launch has no sandbox yet (once a minute at most) and when Modal does not know the sandbox of a run. When a worker has just ended and its completion record is not visible, the helper looks again for up to 25 seconds. For a run that has already ended without a completion record, each later `status <id>` starts one helper for one look, as long as the Volume exists.

**A request without an answer.** While a worker runs, a status check looks for the completion record through the worker sandbox. If Modal does not answer such a look in 30 seconds, the command continues without it. The copy of the outputs in a collection has a limit too (see [Result package](results.md)). In both cases the request stays open, and an open request can keep a process alive. So every command ends the process itself when it has printed its result, with its usual exit code. This case has not been seen on a real Modal account.

**What stays on Modal.** One Volume for each run, the app, and the image. `cleanup` deletes the Volume of each run that ended longer ago than the retention period ([Cleanup](#cleanup)). It runs when you start it, and on its own only after you turned automatic cleanup on ([Automatic cleanup](#automatic-cleanup)). The app and the image are never deleted. The one exception is a launch that failed before its worker sandbox started: its Volume is deleted, and the run is recorded as failed with nothing to collect. The Volume is kept when the request for the worker sandbox ended with a connection error, because Modal can have accepted it. Delete such a Volume by hand when no sandbox with the run ID exists.

**The Volume is sensitive.** The key of the run enters the sandbox only as a Modal secret with one entry, the variable of its [model route](config.md#model-routes), and Ultrafuzz redacts it from the collected outputs. The Volume also holds the harness state (its home directory and its session database) and the workspace. These are not redacted. The harness and its tools have the key in their environment, so a file there can contain it. A run of Codex on a ChatGPT subscription has its login as the file `auth.json` in that home while the harness runs. The worker removes the file when the harness has ended, and a worker that was killed before that leaves it on the Volume. Delete the Volume after you collected the run.

List and delete what is retained, with the Modal command line. Replace `RUN_ID`. Add `--env NAME` when you do not use the default environment.

```sh
modal volume list            # One Volume for each retained run. Its name is the run ID.
modal volume delete RUN_ID   # The outputs, the harness state and the workspace of the run. Collect first.
modal app list               # The app. Its page in the dashboard lists the sandboxes.
modal app stop ultrafuzz     # Ends the app and every sandbox in it, also runs that are not finished.
```

Use `cancel` to stop one run. The local files of a run are in `~/.ultrafuzz/runs/<run-id>/`.

**A run from before the Volume ID was recorded.** The record of a Modal run holds the ID of its Volume in `executor.volume_id`. A run that was launched before this field existed has none, and neither has a run whose launch failed before Modal answered with a Volume. Ultrafuzz then never deletes its Volume, because only the name would say which Volume it is: `cleanup` lists such a run as `kept` with the reason `launched before store identities were recorded; remove the Volume by hand`, and it does not ask Modal about it. Remove such a Volume by hand when you have collected the run. `ENVIRONMENT` is `environment` under `executor` in `~/.ultrafuzz/runs/RUN_ID/run.json`; leave `--env` out when the record names none.

```sh
modal volume delete RUN_ID --env ENVIRONMENT
```

**Recover.** `recover RUN_ID --executor modal` reads the Volume of that run. `recover` without an ID reads every configured executor, and `recover --executor modal` only Modal. For Modal it reads every Volume of the environment that is named like a run ID, one after the other, each through a helper sandbox. It also finds runs that were launched from another machine in the same environment. With many retained Volumes it takes a long time. Delete the Volumes of collected runs, or use a separate Modal environment.

## Cleanup

`cleanup` removes the store of each old run at the executor: the container and the volume of a Docker run, the Volume of a Modal run.

```sh
bun dist/cli.js cleanup --dry-run            # Show what would be removed.
bun dist/cli.js cleanup                      # Remove it.
bun dist/cli.js cleanup --executor docker    # Only the runs of one executor.
```

- **Which runs.** A run is old enough when it ended at least as long ago as the retention period: 7 days, or `days` under `[retention]` in the configuration ([Configuration](config.md#the-retention-period)). The time is `finished_at` of the local record. For a run that was recorded as lost, this is the time of that verdict. A run that is prepared, launching or running is never taken, at any age, and neither is a run that the executor does not know for the moment. A run that never reached the executor has no store and is not listed.
- **Collection and publication are not conditions.** A run that was not collected or not published loses its store all the same, and its report is then lost. The dry run marks each such run with `NOT COLLECTED`. Run `watch` or `collect` first if you want the reports. `cleanup` itself collects nothing.
- **What stays.** The local files of a run are never touched: the record, the package and the report under `~/.ultrafuzz/runs/<run-id>/`. Published results are never touched. `cleanup` does not change the state, the status, the end, the collection or the publication of a run.
- **Only runs of this workspace.** `cleanup` works on the runs in the registry of the workspace, each on the executor in its record, whatever the default executor is now. It does not list the stores at the executor. A store without a local record is found by `recover`, and after that it is a run like every other.
- **A dry run.** `--dry-run` looks at the store of each old run and prints what a pass would do. It removes nothing, writes nothing and takes no lock. A run that ended without a completion record and whose runtime the executor still has alive is shown as `kept`, as a pass keeps it. A run that ended with a completion record is different: the executor looks at its container or sandbox only at the removal itself, so the dry run shows `would delete` for it also when the pass then keeps it because the container or sandbox still runs.
- **Outcomes.** `deleted`: the store is gone, and the record gets the time and the resources. `absent`: the executor has no store under the name of the run. Nothing is written then, because other credentials, another Modal environment or another Docker host give the same answer; the run is looked at again at each pass. `kept`: nothing was removed, for the reason on the line: another command works on the run, the container or the sandbox still runs, the record has no end time, a Modal record has no Volume ID, or the Modal credentials were not found. `failed`: the executor could not be asked, or it refused the removal of one resource. The record gets the error, the next pass tries again, and the exit code is 1.
- **One executor that cannot be asked** does not stop the pass. Each of its old runs fails with the sentence of that executor, for example that the Docker daemon does not answer, and the runs of the other executor are handled.
- **Without Modal credentials** the old runs on Modal are left as they are: each is `kept` with the reason `the credentials of the executor were not found`, nothing is written to its record, and the exit code does not change. One line on stderr says so. The Docker runs are handled.
- **A run that another command works on** is kept. `cleanup` waits up to 30 seconds for the lock of a run and then goes on with the next one.

## Automatic cleanup

Automatic cleanup is off until you turn it on, and it is the same on both executors. While it is off, nothing removes a store on its own, and `cleanup` by hand works as always.

- **The question.** The first `launch` at a terminal asks one time whether the stores of old runs may be removed automatically. `y` or `yes` turns it on, and every other answer, also an empty one, leaves it off. The answer is written to `automatic-cleanup.json` in the workspace, and no later launch asks again. A no also removes a timer that an earlier `cleanup --timer install` left for the workspace, for example when `automatic-cleanup.json` was deleted since. If that removal fails, one line on stderr names the timer unit and the command that disables it: `systemctl --user disable --now NAME.timer`. Run that command then. `cleanup --timer remove` does not help at that point when the two unit files are already deleted, because it runs no `systemctl` without them. A launch without a terminal on stdin and on stderr, with `--json`, or with the variable `CI` set asks nothing and writes nothing.
- **The notice.** While the workspace has no yes, each launch that passed its checks prints one line on stderr, also when the launch then fails at the executor: `Automatic cleanup is off: the stores of runs stay at the executor until ultrafuzz cleanup is run. Turn it on with ultrafuzz cleanup --timer install.`
- **Without a terminal.** `cleanup --timer install` turns automatic cleanup on, and `cleanup --timer remove` turns it off. Neither asks a question, and neither runs a cleanup pass. Use them also to change the answer later.

```sh
bun dist/cli.js cleanup --timer install   # Turn automatic cleanup on and install the timer.
bun dist/cli.js cleanup --timer remove    # Turn it off and remove the timer.
```

When automatic cleanup is on, two things run the pass of `cleanup`, with the same rules as the command without options: every run of the workspace, on the executor in its record, after the retention period. A run that was not collected loses its store and its report all the same, so collect within the retention period.

- **A timer on the host.** Ultrafuzz installs a systemd timer of your user that runs `cleanup` for the workspace every hour, with a random delay of up to 10 minutes. A run that was missed while the machine was off is made up at the next start of the timer. The timer is two files that Ultrafuzz owns, in `$XDG_CONFIG_HOME/systemd/user/`, or in `~/.config/systemd/user/` without that variable: `ultrafuzz-cleanup-<8 hex digits>.service` and the `.timer` of the same name. The digits come from the path of the workspace, so each workspace has its own timer. The service line holds the path of the `bun` program, the path of the command-line file and the path of the workspace, as they were at the install. It holds no executor name, no environment and no credential. After you moved the checkout, `bun` or the workspace, run `cleanup --timer install` again.
- **`watch`.** Each cycle of `watch` runs the same pass after it refreshed its runs ([Watch many runs](watch.md)).

See and remove the timer. `cleanup --timer install` prints the name of the timer unit, and `automatic-cleanup.json` holds it as `timer.unit`. `NAME` is that name without the ending `.timer`.

```sh
systemctl --user list-timers 'ultrafuzz-cleanup-*'   # The timers, with the last and the next run.
systemctl --user status NAME.service                 # The outcome of the last run.
journalctl --user -u NAME.service                    # The lines that the runs printed.
bun dist/cli.js cleanup --timer remove               # Disable the timer and delete both files.
```

`cleanup --timer remove` runs `systemctl --user disable --now NAME.timer`, deletes the two files and reloads systemd. It deletes the two files also when `systemctl` fails. It then prints one line with the name of the timer unit and with that `systemctl` command, and ends with code 1. Run the command yourself then: a second `cleanup --timer remove` finds no unit file, runs no `systemctl` and says that automatic cleanup is off. A run of the timer ends with code 1 when a removal failed, so systemd then shows the service as failed; the next run tries again.

- **The timer does not have your shell.** It runs with the environment of the systemd user manager. For Modal runs it therefore needs the credentials in `~/.modal.toml`, which `modal token new` writes: `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` of a shell do not reach it. Ultrafuzz never writes a Modal token into a unit or into another file. When the Modal credentials are not found, a pass leaves the old Modal runs as they are, says so in one line, and still removes the stores of the old Docker runs. The pass of `watch` has the environment of the shell that started it, so it is the way for the Modal runs then. In the same way, a Docker host that only a variable of your shell selects is not the Docker host of the timer.
- **When the timer runs.** A systemd timer of a user runs while the systemd manager of that user runs. On most systems that is while the user is logged in, unless lingering is on for the user. Ultrafuzz does not change that setting.
- **A host without a systemd user session.** When `systemctl --user` is missing or fails, no timer is installed and no unit file is left. Automatic cleanup is still on: one line says that the timer is not installed, `cleanup --timer install` ends with code 1, and only the pass of `watch` removes stores. There is no other kind of timer.
- **The decision is not checked against the units.** Ultrafuzz does not notice a unit that was removed by hand. `cleanup --timer install` writes both files again.

## How the store of a run is removed

Each executor can remove the store of one run, and `cleanup` is the command that asks for it.

The removal works on a run that has a local record. A store without a record is found by `recover`, which writes a record for it. The executor first looks at the store and notes its identity. Immediately before the removal it looks again and removes the store only when it is still the same one. It never stops a run: while the container or the sandbox runs, nothing is removed. Use `cancel` for that. The local files of the run are not touched.

- **Docker.** The container is removed first, by its ID and without force, and then the volume. A container or a volume that does not carry the label of the run is left alone, and so is a volume that was made again under the same name since the first look. Docker gives a volume no ID, so the identity is its name, its labels `ultrafuzz.run` and `ultrafuzz.schema` and its creation time. Reader containers and the worker image are never removed. A reader container that a killed command left keeps the volume in use, and the volume then stays. List such containers with `docker ps -aq --filter label=ultrafuzz.reader=RUN_ID` and remove them.
- **Modal.** Only the Volume is removed, by its ID and never by its name. The Volume must have the ID in the record, so a Volume that someone made again under the name of the run is left alone. The app and the environment are those of the record, not those of the current configuration. The ended sandbox, the app and the image stay. A run without a recorded Volume ID keeps its Volume (see "A run from before the Volume ID was recorded" above).

Each resource ends as deleted, absent or retained with the reason. `cleanup` records these resources in the run record ([Result package](results.md#the-outcome-of-a-cleanup)).
