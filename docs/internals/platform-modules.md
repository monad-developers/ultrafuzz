# Platform modules

Six modules in `src/` wrap the foreign APIs for child processes, lock files, file system failures, process output, the process entry and Promise code. The code that is moved to Effect builds on them. The source files that are not moved yet still call those APIs directly. This page states the facts that each module rests on. The tests of each module pin the behaviour of the module. The facts about Bun and about the lock library are the reasons for that behaviour, and no test here pins the library itself.

## Child processes: `src/subprocess.ts`

The `Subprocess` service starts a child process through `node:child_process`.

- The output listeners are attached in the same turn of the event loop as the spawn. Under Bun, a listener that is attached later, even directly after the `spawn` event, gets nothing from a child that has already ended. The output is kept in a queue until a reader takes it.
- While the lead process runs, a reader that falls behind pauses the pipe. The child then waits in its write call, and the queue stays small.
- When the lead process has ended, both pipes are read to their end without a pause, so `closed` does not wait for a reader. The rest of the output stays in the queue for a later reader. What a descendant still writes is kept in memory until a reader takes it or the scope closes.
- Without an environment in the options, a child gets the environment of this process. With one, it gets only those variables.
- Without input, the stdin of a child is `/dev/null`, so a command that reads stdin sees its end at once.
- A child leads its own process group unless the caller asks for the inherited group. A signal goes to the whole group, so descendants of the child get it too.
- The end of a child is a value: `Exited` with the code, or `Signaled` with the signal.
- `run` returns two separate facts: `ending` is the end of the child at `closed`, and `cutoff` says whether `run` stopped the command. `cutoff` is `timed-out` when `run` killed the group at the time limit, `output-limit-reached` when the output passed a byte limit, and `none` otherwise. The output up to the kill is returned.
- A cutoff does not replace the ending. A lead process that ended with code 0 before the time limit keeps `Exited` with code 0 when a descendant holds a pipe until the kill at the time limit. A caller that needs only the exit code reads `ending` and ignores `cutoff`.
- `exited` is the end of the lead process. `closed` comes when its output pipes are closed too. A descendant that holds a pipe keeps `closed` open.
- When the scope of a spawned child closes before the child has closed, the group gets SIGTERM. After the `KillGrace` period (5 seconds) it gets SIGKILL. After a second period the module stops waiting, because a descendant that the signals do not reach can hold a pipe open. When the scope closes after the child has closed, the release signals nothing.
- A signal that the caller sends through the handle always goes to the group, also after the lead process has ended, so the caller can end descendants that outlive the lead.
- A program that cannot start is a `SpawnError`. A redirect file that cannot be opened is a `RedirectError`. Both can carry the code `ENOENT`, and the tag tells them apart.
- The output setting of `run` is one tagged value: `Captured`, `ParentStderr`, `File` or `BoundedFile`. Each variant has only the settings that `run` reads for it. The tail limit of stdout exists only for captured output. The tail limit of stderr exists for every variant except `ParentStderr`, where `run` reads no stream. `spawn` takes `Piped`, `ParentStderr` or `File`, and has no tail limits because its output is a stream.
- With the output on the parent's stderr, both streams of the child go to file descriptor 2 of this process. With the output in a file, the child writes to the descriptor itself, and the file is readable by its owner only.
- This process closes its copies of the input and output descriptors directly after the start of the child, also when the start fails. The child holds its own copies.
- With the output in a file that has a byte limit, `run` reads the pipe and writes the file itself. A chunk that would pass the limit is not written, so the file is never larger than the limit. The group gets SIGKILL, the rest of the output is dropped, and `cutoff` is `output-limit-reached`. A chunk that one write call takes only in part is written to its end.
- A write to that file that fails is a `WriteError`. It has no code, so it cannot be taken for a program that was not found. The child is killed, and the error comes after the child has closed.
- A detached command is not awaited. The call returns its process ID when the system has started it, and this process can end while the command runs. The command leads its own process group, and its three standard descriptors are `/dev/null`, so it holds no pipe of this process.

## Lock files: `src/lock.ts`

`lock(file, policy)` holds a `proper-lockfile` lock until its scope closes. The lock is the directory `<file>.lock`.

- The library is called without retries. The waits are done by Effect, so an interrupted waiter stops at once. The library cannot stop a wait that it has started: a waiter inside the library waits until the retry time of the library ends.
- `registryPolicy` gives up after 50 pauses of 20 ms. `operationPolicy` gives up after 120 pauses of 250 ms.
- A try that fails is tried again after the pause of the policy, whatever the reason. A reason that goes away during the wait costs only a wait. After the last try a held lock fails with `LockBusy`. Any other reason fails with `LockFailed`, in the words and with the code of the system or of the library.
- A release that fails ends the scope with a defect. The defect is a `LockFailed` with the sentence and the code of the library, and a Promise caller gets it as the rejection. A finalizer has no error channel, and the failure must not be lost. A lock directory that is already gone does not fail the release.
- The library reads the time with `Date.now()` and compares it with the modification time of the lock directory. A held lock looks stale when the system time moves forward by more than the stale time of its policy, as `setSystemTime` does in a test.
- The library checks a held lock on a timer. When the lock directory is gone or belongs to another holder at that check, the library throws from the timer, outside the scope of the lock, and the process ends with an uncaught error. The module does not replace that handler of the library.

## File system failures: `src/files.ts`

The moved code reads and writes files through the `FileSystem` service of Effect, with the layer of `@effect/platform-bun`.

- A failure of that service is a `PlatformError`. Its message is a sentence of Effect, and the error of the system is its cause.
- `failInSystemWords` turns a `PlatformError` into a `FileSystemFailure`. Its message is the sentence of the system, for example `EACCES: permission denied, scandir '<path>'`, and its `code` is the code of the system. These are the sentence and the code that a user saw before the move.
- `isMissing` is true for a path that does not exist, and `ifPresent` gives no value for such a path. A module decides with them, before the conversion, what a missing file means for it.

## Process output: `src/console.ts`

`ProcessConsole` is the `Console` of Effect on `process.stdout.write` and `process.stderr.write`. The write function is looked up at each call.

- The console of Bun does not write through `process.stdout.write`. A test that replaces that function sees nothing from the default console.
- `log`, `info` and `debug` go to stdout. `error` and `warn` go to stderr. Each call is one line.
- Every other method of the `Console`, such as `dir`, `table`, `trace`, `assert`, `group`, `time` and `count`, fails with an error that names the method. The console of Bun would write its output past the two write functions.

## Process entry: `src/runtime.ts`

`runMain` runs the program of an entry point.

- When the program ends, stdout and stderr are closed, and then the process exits. So a megabyte of output arrives whole at a pipe, also at a reader that starts late. `process.exit` alone does not wait for the output that a pipe has not taken yet.
- The exit does not wait for a timer that is still alive.
- The runner prints nothing for a failure. The entry point turns a failure into output, in one place.
- The exit code is 0 for success, 1 for a failure or a defect, and the code of a `ProcessExit` failure.
- SIGINT and SIGTERM interrupt the program. Its finalizers run, and the exit code is 130 or 143.
- A program that claimed the `Stop` service is not interrupted. It gets the signal as a value. `watch`, `viewer` and the worker need this: each one finishes work after the signal.
- A repeated signal within two seconds is ignored, because some senders signal a process and then its group. The entry point decides what a later repeat does. For the command line it ends the process at once with the code of the signal. For the worker it does nothing: a cancellation and the deadline timer of the container can each send a SIGTERM, and the worker must still finish its record.
- The program gets `ProcessConsole`. A line that it prints through `Console` comes after the output that it wrote to the process stream before. The console of Bun writes past the process stream, so its line can arrive in the middle of output that a pipe has not taken yet.
- The logger of Effect writes to stderr, so a log line cannot enter the output on stdout.

## Promise code: `src/legacy.ts`

`toPromise` and `fromPromise` connect code that is not moved to Effect yet. A rejection and a failure keep their sentence in both directions. An Effect that Promise code runs through `toPromise` gets `ProcessConsole` and the logger on stderr, as the program of `runMain` does. The module is deleted when no Promise code is left.

The module also has Promise functions with the names that the modules had before their move. Each one runs the service of the moved module with the production layers, and rejects with the error shape that the callers read today. [Run registry](run-registry.md) lists the shapes for the registry. The functions for profiles take the workspace directory as their first argument, because a catalog belongs to a workspace.

The module is also the place where the engine and the code that is not moved meet ([Run lifecycle](run-lifecycle.md)):

- `effectExecutor` gives a Promise executor class the executor contract. An answer `{ code, runtime_id, complete }` becomes one of the four cases of `observe`, the boolean of `cancel` becomes `stop-requested` or `runtime-unknown`, and a launch error that is not `LaunchNotStarted` becomes `LaunchUnconfirmed`. `executorRegistryOf` makes the registry of the Docker and Modal classes, which it loads with a dynamic import.
- `stageRuntime`, `startingJob` and `storedRecord` are the Promise forms of three functions of `src/executor.ts` for the two adapters. `storedRecord` throws the `SyntaxError` of the JSON parser, or an error whose sentence starts with `Invalid `, because the adapters tell a damaged record from a transport failure by these two marks.
- `publisherOf`, `sourceStagingOfPromiseCode` and `outputPackageOfPromiseCode` are the layers that call `src/publish.ts`, `src/source.ts` and `src/artifacts.ts`.
- `createEngine` gives the command line and the dashboard the Promise object that they call: `collect(id, force)`, `wait(id, { interval, patience, busy })`, `recover(id, name)` and `watch` with its options of before, with an `AbortSignal` as the stop request and with the events and rows in their shape of before. A rejection has the error of an executor, a publisher or the source code itself, not its wrapper, so a caller that reads `code` still finds it. The `sleep` option of `watch` replaces the pause between two cycles and no other pause; only tests of the command line set it.
