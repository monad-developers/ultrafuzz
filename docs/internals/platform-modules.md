# Platform modules

Five modules in `src/` are the only places that touch a foreign API for child processes, lock files, process output, the process entry and Promise code. The rest of the source uses them and stays free of those APIs. This page states the facts that each module rests on. Each fact has a test that names it.

## Child processes: `src/subprocess.ts`

The `Subprocess` service starts every child process, through `node:child_process`.

- The output listeners are attached in the same turn of the event loop as the spawn. Under Bun, a listener that is attached later, even directly after the `spawn` event, gets nothing from a child that has already ended. The output is kept in a queue until a reader takes it.
- While the lead process runs, a reader that falls behind pauses the pipe. The child then waits in its write call, and the queue stays small.
- When the lead process has ended, both pipes are read to their end without a pause, so `closed` does not wait for a reader. The rest of the output stays in the queue for a later reader. What a descendant still writes is kept in memory until a reader takes it or the scope closes.
- A child leads its own process group unless the caller asks for the inherited group. A signal goes to the whole group, so descendants of the child get it too.
- The end of a child is a value: `Exited` with the code, or `Signaled` with the signal. `run` adds `TimedOut` for a child that it killed at its time limit, and `OutputLimitReached` for output that passed a byte limit. The output up to the kill is returned.
- `exited` is the end of the lead process. `closed` comes when its output pipes are closed too. A descendant that holds a pipe keeps `closed` open.
- When the scope of a spawned child closes before the child has closed, the group gets SIGTERM. After the `KillGrace` period (5 seconds) it gets SIGKILL. After a second period the module stops waiting. Nothing is signalled after the child has closed.
- A program that cannot start is a `SpawnError`. A redirect file that cannot be opened is a `RedirectError`. Both can carry the code `ENOENT`, and the tag tells them apart.
- With the output on the parent's stderr, both streams of the child go to file descriptor 2 of this process. With the output in a file, the child writes to the descriptor itself, and the file is readable by its owner only.
- With the output in a file that has a byte limit, `run` reads the pipe and writes the file itself. A chunk that would pass the limit is not written, so the file is never larger than the limit. The group gets SIGKILL, the rest of the output is dropped, and the ending is `OutputLimitReached`. A chunk that one write call takes only in part is written to its end.
- A write to that file that fails is a `WriteError`. It has no code, so it cannot be taken for a program that was not found. The child is killed, and the error comes after the child has closed.

## Lock files: `src/lock.ts`

`lock(file, policy)` holds a `proper-lockfile` lock until its scope closes. The lock is the directory `<file>.lock`.

- The library is called without retries. The waits are done by Effect, so an interrupted waiter stops at once. With the retries inside the library, an interrupted waiter kept waiting for the rest of the retry time (1.7 seconds of a 2 second budget in a probe).
- `registryPolicy` gives up after 50 pauses of 20 ms. `operationPolicy` gives up after 120 pauses of 250 ms.
- A held lock fails with `LockBusy`. Any other failure is a `LockFailed` and is not tried again.
- A release that fails ends the scope with a defect. The defect is a `LockFailed` with the sentence and the code of the library, and a Promise caller gets it as the rejection. A finalizer has no error channel, and the failure must not be lost. A lock directory that is already gone does not fail the release.
- The library reads the time with `Date.now()` and compares it with the modification time of the lock directory. A test that moves the system time forward while a lock is held makes the lock look stale.

## Process output: `src/console.ts`

`ProcessConsole` is the `Console` of Effect on `process.stdout.write` and `process.stderr.write`. The write function is looked up at each call.

- The console of Bun does not write through `process.stdout.write`. A test that replaces that function sees nothing from the default console.
- `log`, `info` and `debug` go to stdout. `error` and `warn` go to stderr. Each call is one line.
- Every other method of the `Console`, such as `dir`, `table`, `trace`, `assert`, `group`, `time` and `count`, fails with an error that names the method. The console of Bun would write its output past the two write functions.

## Process entry: `src/runtime.ts`

`runMain` runs the program of an entry point.

- When the program ends, stdout and stderr are closed, and then the process exits. A direct exit cut a megabyte of piped output to 64 KiB or 128 KiB. Without an exit, one live timer holds the process.
- The runner prints nothing for a failure. The entry point turns a failure into output, in one place.
- The exit code is 0 for success, 1 for a failure or a defect, and the code of a `ProcessExit` failure.
- SIGINT and SIGTERM interrupt the program. Its finalizers run, and the exit code is 130 or 143.
- A program that claimed the `Stop` service is not interrupted. It gets the signal as a value. `watch`, `viewer` and the worker need this: each one finishes work after the signal.
- A repeated signal within two seconds is ignored, because some senders signal a process and then its group. The entry point decides what a later repeat does. For the command line it ends the process at once with the code of the signal. For the worker it does nothing: a cancellation and the deadline timer of the container can each send a SIGTERM, and the worker must still finish its record.
- The logger of Effect writes to stderr, so a log line cannot enter the output on stdout.

## Promise code: `src/legacy.ts`

`toPromise` and `fromPromise` connect code that is not moved to Effect yet. A rejection and a failure keep their sentence in both directions. The module is deleted when no Promise code is left.
