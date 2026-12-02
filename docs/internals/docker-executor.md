# Docker executor

The Docker executor runs one container and one named volume for each run, through the `docker` command. `src/docker.ts` holds `dockerExecutor`, which implements the executor contract of `src/executor.ts`. `src/docker-cli.ts` holds the `DockerCli` service, and `src/docker-archive.ts` unpacks what `docker cp` wrote. This page states the facts that the three modules rest on. [Executors](../executors.md) describes what a user sees.

## The docker client: `src/docker-cli.ts`

- The live layer of `DockerCli` is the only place that names the program `docker`. The system finds it on the search path of this process at each call. The arguments are an array, and no shell reads them.
- A client gets the environment of this process as it is at the moment of the call, so `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG` select the daemon. A command can add variables for its one client.
- Without input, a client has no stdin, so it cannot wait for the terminal. The input of a command is a text or a file.
- The stdout of a client goes to one of four places. Kept in memory: the answer holds the last 4 mebibytes of stdout and the last 64 kibibytes of stderr, counted in characters. Shown: stdout and stderr both go to file descriptor 2 of this process, never to descriptor 1, so the output of a pull or a build cannot enter the `--json` output of a command. A file: the client writes the file itself, because an archive of outputs can be many gigabytes. A file with a byte limit: this process writes the file and counts the bytes.
- A client that prints more than the byte limit is killed. The answer is then `OutputLimitReached`, not an exit code, and the file is never larger than the limit.
- A client that a signal from 1 to 31 ended has exit code 1. A client that a signal from 32 to 64 ended has exit code 0, as every child has ([Platform modules](platform-modules.md), "Child processes").
- A client runs in the process group of this process, so the interrupt key of the terminal reaches it directly.
- An interrupted command stops its client as `src/subprocess.ts` stops a child that shares the group: the client gets SIGTERM, then SIGKILL after the kill grace period of 5 seconds, and the wait for its end stops after one more period. The signal goes to the client alone, not to a process that the client started, such as a build plugin. The command ends when the output pipes of the client are closed, so a process of the client that keeps a pipe open holds it for up to 10 seconds. A client whose output is shown, as a pull or a build, has no pipe and holds nothing.
- A client that cannot run fails with `DockerCliFailure`. When the system found no `docker` program, its sentence is the advice to install Docker or to use another executor. Every other failure has the words of the system: a redirect file that cannot be opened, an output file that cannot be written, a start that the system refused. A missing redirect file and a missing program both have the system code `ENOENT`, and only the missing program gives the advice to install Docker.
- `startAndLeaveRunning` starts a client and returns when the system has started it. The client leads its own process group and holds no descriptor of this process, so it runs on when this process ends.

## What a run has in Docker

- The container and the volume of a run are both named `ultrafuzz-<run-id>` and carry the label `ultrafuzz.run=<run-id>`, so both are found without the local registry. The label `ultrafuzz.schema` holds the schema of the run record.
- Before a name is given to docker, the executor checks the run ID and both names. A name starts with a letter or a digit and holds only letters, digits, `_`, `.` and `-`. So docker cannot read a name as an option, and `docker cp` cannot read it as `container:path`.
- A container or a volume that has the name of a run and not its label belongs to someone else. The executor never touches it: an operation that reads it fails, and a removal reports it as retained.
- The volume is the only mount of the container. No host directory and no Docker socket enter it.
- The volume holds the workspace and the home of the harness. The harness user must be able to run a new file from each of them and to take an exclusive file lock there, because the build tools and package caches of an audit need both. The integration test (`bun run test:docker`) checks this on a Docker Engine.
- The key reaches the container by name: the argument is `--env OPENROUTER_API_KEY`, and the value is in the environment of the one client that creates the container. The key is in no argument, no label and no uploaded file.
- The container starts as root, because the worker prepares the store and then runs the harness as an unprivileged user. `--init` gives the container an init process that reaps orphans.
- The entrypoint is `timeout`. It ends a worker that hangs: it sends SIGTERM 120 seconds after the deadline of the run, so a healthy worker has ended by itself before, and SIGKILL 300 seconds later. The same 300 seconds are the stop timeout of the container and the grace period of a cancellation.
- The code relies on `timeout` to pass a SIGTERM that it receives on to the worker. `docker stop` signals the entrypoint, and the worker must get that signal to write its record in the grace period. This is why a custom image needs a GNU-style `timeout`. No test shows it on a Docker Engine: the integration test (`bun run test:docker`) cancels a run, but the worker also reads the file `cancelled`, so that test passes without the signal.
- Docker reports many states of a container, and the executor reads three. `created` is a container that never started: Docker has no runtime for the run, and the observation is `Unknown`. `running`, `paused` and `restarting` are a live container. Every other state is a container that has ended, and the observation carries its exit code.

## Images

- With `image` in the configuration, that image is used as it is. It is pulled when the local image store does not have it.
- Without `image`, the Dockerfile of the package is built once for each content. The tag is `ultrafuzz-worker:` and the first 16 hexadecimal digits of the SHA-256 of the Dockerfile, and the label `ultrafuzz.dockerfile` holds the whole digest.
- The build context is a new private directory that holds only the Dockerfile, `dist/worker.js` and `plugins/`. The checkout and its secrets never reach the daemon.
- After a build the executor asks for the image again. A builder that does not load its result into the local image store is reported at once, in words that name the cause.
- The package root is the `PackageRoot` reference of `src/executor.ts`. Tests give another directory.
- Before a launch, the engine calls `prepare`, and `launch` then checks the host and the image again. A launch therefore asks docker for the host and the image twice.

## Launch

- The order is: host check, image, runtime staged, staged inputs admitted, volume created, container created and not started, staging tree uploaded, `job.json` and `run.json` uploaded, container started. The worker never sees a store that is filled in part.
- The host check fails when the daemon runs no Linux containers or has fewer CPUs or less memory than the run asks for. Docker would otherwise refuse later, or run with less. A CPU count or a memory size that is not above zero is read as a daemon that did not answer, and the sentence names what `docker info` printed. The check is there because a docker client can answer `docker info` with exit code 0 and empty server fields when the daemon does not answer. That behaviour of the client is not verified on this host.
- One walk over the staging tree refuses what must not enter the store and makes the rest readable by the harness user. A symbolic link whose target is absolute or outside the staged run is refused, and so is every entry that is no file, directory or link. A directory and an executable file get mode 0755 and any other file gets 0644, whatever the umask of the host was.
- The archive of the staging tree is written beside the staging directory, not in the temporary directory of the system, because it can be large. Its entries carry no user and group of the host, so the store holds root-owned files whoever runs the command.
- The deadline of the job starts after the large upload. The second upload replaces the `job.json` of the first one with the job that has this deadline.
- The two start files and their archive are in a private directory that only this launch makes. No file of a launch has a name that another user of the machine can make first.
- A launch fails with `LaunchNotStarted` in two cases: a step before the volume is created failed, or a later step failed and Docker confirmed that neither the container nor the volume is left. Every other failure is `LaunchUnconfirmed`, and the engine keeps the run open for `status`.
- After a failed step the executor removes what never ran. It removes the container only when its state is `created`: a container that ran is evidence and stays. A container that never started has no evidence, but its configuration holds the key, so it goes. Then it removes the volume. Only an answer of Docker counts as a confirmation. When Docker cannot be asked or a removal fails, the launch error is the one reported, and the launch is unconfirmed.
- This removal runs only after a failure. An interruption removes nothing, because the user may be about to look at what is there.
- Before the call that creates the container, an interruption ends the launch when the docker client in flight has ended, and what exists stays. The executor marks those steps as interruptible, so this holds also for the engine, which allows no interruption while it asks. From that call to the start, the launch cannot be interrupted: only the answer of the call says whether the daemon has the container, and a container that exists and never starts holds the key for nothing. The container ID then reaches the engine, which writes it to the record before the interruption takes effect.
- The interrupt key of the terminal still reaches the docker clients of that part, because they are in the process group of the command. A client that it ends fails its step, and the launch is then settled as after any other failed step.
- Two failures are unconfirmed although nothing was created: a record that belongs to another executor or has unusable names, and a private directory of the start files that cannot be made.

## Reading the store

- `docker cp CONTAINER:PATH -` writes a tar archive of one file or one directory of the store. When the container of the run is gone and its volume is there, the executor reads the volume through a reader container: it mounts the volume read-only, has no network, is never started, and is named `ultrafuzz-reader-<run-id>-<8 hexadecimal digits>` with the label `ultrafuzz.reader=<run-id>`. The random part lets two commands read one volume at the same time.
- A reader container is a scoped resource. It is removed when the read ends, fails or is interrupted. An interruption while docker creates it ends the read when the client of the creation has ended, and the removal is still asked for, because the daemon may have the container. A reader that docker refused to create is not removed. A removal that fails changes nothing in the result of the read. A process that is killed leaves the reader behind.
- A removal of a reader container, of a temporary directory or of a temporary archive is given up after the `CleanupTimeLimit` of 30 seconds. The docker client of a removal that is given up is then stopped as `src/subprocess.ts` stops every child: it gets SIGTERM, then SIGKILL after the kill grace period of 5 seconds, and the wait for its end stops after one more period. So a daemon that does not answer holds the end of a command for at most 40 seconds for each reader container: the limit and two kill grace periods. A client that ends at SIGTERM holds it for the limit only. No other docker command has a time limit.
- A temporary archive is removed as a file. A directory at the path of an archive is not removed, and neither is what it holds.
- docker has no answer for "this path does not exist" that a program can read. The executor matches three wordings on stderr: `No such container:path`, `Could not find the file` and `no such file or directory`. A read that matches is a store without that file, not a failure. The tests that run without Docker take these wordings from a fake client. Only the integration test (`bun run test:docker`) meets the wording of a Docker Engine: it asks for the status of a run in flight, whose store has no `complete.json` yet.
- A record file is read through a file with a byte limit of 17 mebibytes: 16 for the largest record that is accepted and 1 for the archive around it. The worker keeps its own records below 1 mebibyte. A larger file is not read to its end.
- A record is unpacked in a private directory and must be exactly one regular file. A link is never a record. The text keeps a byte order mark, so a record that starts with one is not JSON.
- The failure `StoredRecordUnusable` means that a stored record cannot be used and that a new read gives the same result: the file is too large, is not one regular file, is not JSON, or is not a run record. `observe` then answers as for a run without a completion record, so the engine can end the run and collect its outputs, and writes one line to stderr unless the run has already ended. A run that ended with such a record got the line from the status call that ended it. The engine asks the executor about that run again at each later `status`, and the line is not repeated then. The exception is a run that ended as lost while Docker had neither its container nor its volume: no store was read then, so when its store shows later with such a record, that run never gets the line. In a scan of all stores, `recover` skips such a store with one line; for a named run it fails.
- Every other failure of a read stays a failure: a daemon that does not answer, a failed copy, an archive that the tar library refuses, a file of this machine that cannot be written. The next `status` then reads again, and a good run is not ended as a run without a record.
- A completion record with the ID of another run fails the observation.

## Unpacking an archive: `src/docker-archive.ts`

- Every entry must be the copied file or directory, or lie below it. Another entry fails the whole read, and so does every entry that the tar library would skip with a warning, such as a path with `..`.
- Only regular files and directories are written, with mode 0644 and 0755 and the current user as owner. Modes and owners of the store are not kept.
- No link is ever made, so a link in the store cannot redirect a later write. A symbolic link and a special file are left out and listed as omitted.
- Docker stores the second name of a hard-linked file as a link entry. For a copied directory, such a name gets a copy of the file as a new regular file, when this archive gave the file as a regular file below the copied directory. An existing path is never replaced.
- A link entry is small and its copy is a whole file. So the copies together get at most as many bytes as the archive has, and the other names are listed as omitted with that cause. Without this limit an archive of 1 mebibyte with 40 more names of one file would write 41 mebibytes.
- For a record file no link entry gets a copy.
- The outputs of a run are copied to an archive beside the destination and unpacked from there. A store without outputs gives an empty directory: a worker that never started wrote none, and the engine still packages what it has.

## Cancel

- A cancellation first writes the file `cancelled` into the store and then asks the daemon to stop the container. The worker reads that file too, so a stop request reaches it when the signal is lost. A marker that cannot be written does not prevent the stop.
- The stop client is started and left running. The code relies on the daemon to send SIGTERM at once and SIGKILL after 300 seconds also when the client and this process have ended. No test ends the stop client or this process before the container has stopped: the integration test (`bun run test:docker`) is the only test that cancels a run on a Docker Engine, and it ends neither.
- A container that has ended or never started has nothing to stop, and the answer is still `stop-requested`. Without a container the answer is `runtime-unknown`, and the engine decides what that means.
- The volume and the container stay.

## Looking at a store and removing it

- Docker gives a volume no ID. The identity of the store of a run is the name of the volume, its two labels and the creation time that Docker reports.
- `inspectStore` sends one command: `docker volume inspect --format '{{.Name}} {{.CreatedAt}} {{index .Labels "ultrafuzz.run"}} {{index .Labels "ultrafuzz.schema"}}' <name>`. It answers for every volume that has the name in the record, whatever its labels are. The removal judges the labels.
- The `id` of a Docker store is the name, an `@` and the creation time, for example `ultrafuzz-<run-id>@2026-11-03T12:00:00Z`. A volume that is made again under the same name has another creation time, so it has another `id`. Docker reports the creation time in whole seconds: a volume that is removed and made again in the same second with the same two labels cannot be told from the first one. For a volume without a creation time the `id` ends with the `@`, and the creation time of the identity is `null`.
- `removeStore` sends at most four commands, in this order:
  1. `docker container inspect` by name. Without a container the removal goes on. The removal stops, and nothing is removed, for a container without the label of the run, for a container that is `running`, `paused` or `restarting` (the reason is `the container still runs`), and for a container whose ID is not the ID in the record, when the record holds a full ID of 64 digits.
  2. `docker rm <full id>`, without `--force`. The ID is the one that the first command printed, so the command cannot reach a container that got the name in between. Docker refuses a container that runs. A removal that Docker refuses stops here too.
  3. The command of `inspectStore` again. The volume is removed only when it carries the label `ultrafuzz.run` with the ID of the run and the label `ultrafuzz.schema` with the schema of this version, and when its `id` is the expected one. Otherwise `docker volume rm` is not sent.
  4. `docker volume rm <name>`.
- The answer lists two resources in this order: the container and the volume. When the removal stops at the container, the volume is `retained` with the reason of the container.
- The container goes first for two reasons: Docker refuses to remove a volume that a container refers to, and the configuration of the container holds the key.
- `No such container` and `no such volume` in the answer of a removal mean `absent`: someone else removed it in between. Every other failure of `docker volume rm` is `retained` with the words of docker and this hint: `Remove reader containers of the run: docker ps -aq --filter label=ultrafuzz.reader=<run-id>`. The usual cause is a reader container that a killed command left. The removal does not look for that wording, so it does not depend on it. The wording of a Docker Engine for a volume in use is not verified on this host.
- Reader containers and the worker image are never removed: another command can be reading through a reader, and all runs share the image.
- The operation fails only when the record is not a usable Docker record or when docker cannot be asked for the container. From the second look at the volume on, what goes wrong is the reason of the volume, so the answer still says what happened to the container.
- The two removals after a failed launch ("Launch" above) are older and do not use these steps: they remove by name what the same launch just made.

## Recover

- `recover` lists the volumes with the label `ultrafuzz.run` and reads them one after another in the order of the listing. For each it reads `complete.json`, and `run.json` only when the first is absent.
- A record is returned only when its ID, its executor and its volume name match the volume that held it. Every other volume of the listing is returned as a failure with a reason, and one line `Skipped Docker volume <name>: <reason>` goes to stderr: a record that cannot be used, a volume without `run.json` and `complete.json`, a record that does not match, and a volume whose read failed. The next volume is still read. For one named run, a record that cannot be used and a read that failed fail the call.
- The reader containers of `recover` use the image of the current configuration, not the image in the record.
