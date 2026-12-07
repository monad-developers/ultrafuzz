# Platform modules

Six modules in `src/` wrap the foreign APIs for child processes, lock files, file system failures, process output, the terminal of the operator and the process entry. The other modules build on them, and `src/application.ts` connects the modules for the command line. This page states the facts that each module rests on. The tests of each module pin the behaviour of the module. The facts about Bun and about the lock library are the reasons for that behaviour, and no test here pins the library itself.

## Child processes: `src/subprocess.ts`

The `Subprocess` service starts a child process through `node:child_process`.

- The output listeners are attached in the same turn of the event loop as the spawn. Under Bun, a listener that is attached later, even directly after the `spawn` event, gets nothing from a child that has already ended. The output is kept in a queue until a reader takes it.
- While the lead process runs, a reader that falls behind pauses the pipe. The child then waits in its write call, and the queue stays small. So a caller of `spawn` reads both streams at the same time: a caller that reads one stream to its end first waits without end for a child that fills the other pipe before it writes to the first.
- Each stream of a spawned child has one reader. A reader takes all that is queued in one piece. A reader that stops early discards the part of that piece that it did not use, and a second reader of the same stream does not get it.
- When the lead process has ended, both pipes are read to their end without a pause, so `closed` does not wait for a reader. The output of a stream that nobody has read stays in the queue for its reader. What a descendant still writes is kept in memory until a reader takes it or the scope closes.
- `run` reads both streams at the same time and decodes each one as one UTF-8 text. A character whose bytes arrive in two chunks is one character, and a leading byte order mark is removed. The streams of `spawn` are bytes, and the caller decodes them.
- Without an environment in the options, a child gets the environment of this process. With one, it gets only those variables.
- Without input, the stdin of a child is `/dev/null`, so a command that reads stdin sees its end at once.
- A child leads its own process group unless the caller asks for the inherited group. A signal goes to the whole group, so descendants of the child get it too.
- The end of a child is a value: `Exited` with the code, or `Signaled` with the signal. This holds for the signals 1 to 31. A child that a signal from 32 to 64 ended (the real-time signals of Linux) is reported as `Exited` with code 0, because `node:child_process` of Bun 1.4.4 reports that end with code 0 and without a signal, and no field of the child holds the signal. A caller then takes the killed child for a success with a part of its output. `Bun.spawn` reports 128 plus the signal number for the same child. Nothing in ultrafuzz sends such a signal.
- `run` returns two separate facts: `ending` is the end of the child at `closed`, and `cutoff` says whether `run` stopped the command. `cutoff` is `timed-out` when `run` killed the group at the time limit, `output-limit-reached` when the output passed a byte limit, and `none` otherwise. The output up to the kill is returned.
- A cutoff does not replace the ending. A lead process that ended with code 0 before the time limit keeps `Exited` with code 0 when a descendant holds a pipe until the kill at the time limit. A caller that needs only the exit code reads `ending` and ignores `cutoff`.
- `exited` is the end of the lead process. `closed` comes when its output pipes are closed too. A descendant that holds a pipe keeps `closed` open.
- A caller of `spawn` can leave the output through the handle: the module closes its own end of both pipes, `closed` comes at once for a child whose lead process has ended, and each stream ends with what was read by then. This is for a caller that must not wait for a process that holds a pipe and that no signal to the group reaches. The export child of the worker is the one caller that does so.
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
- A release that fails after work that succeeded ends the scope with a defect. The defect is a `LockFailed` with the sentence and the code of the library. A finalizer has no error channel, and the failure must not be lost. After work that failed or was interrupted, a release that fails is ignored: a defect of a finalizer would turn the failure of the work into a defect too, and the caller would lose its type. A lock directory that is already gone does not fail the release.
- The library reads the time with `Date.now()` and compares it with the modification time of the lock directory. A held lock looks stale when the system time moves forward by more than the stale time of its policy, as `setSystemTime` does in a test.
- The library checks a held lock on a timer. When the lock directory is gone or belongs to another holder at that check, the library throws from the timer, outside the scope of the lock, and the process ends with an uncaught error. The module does not replace that handler of the library.

## File system failures: `src/files.ts`

The code reads and writes files through the `FileSystem` service of Effect, with the layer of `@effect/platform-bun`.

- A failure of that service is a `PlatformError`. Its message is a sentence of Effect, and the error of the system is its cause.
- `failInSystemWords` turns a `PlatformError` into a `FileSystemFailure`. Its message is the sentence of the system, for example `EACCES: permission denied, scandir '<path>'`, and its `code` is the code of the system. So a user reads the words of the system, and a caller can read its code.
- `isMissing` is true for a path that does not exist, and `ifPresent` gives no value for such a path. A module decides with them, before the conversion, what a missing file means for it.
- `copyOneFileOrLink` is the one file operation that does not go through the service. It calls `cp` of `node:fs/promises` without the recursive option, because the `copy` of the service always copies a whole tree. A file replaces the file at the destination and keeps its mode, and a link stays a link. A directory at the source fails in the words of the system (`Path is a directory: cp returned EISDIR …`), and nothing is copied. The worker copies the prompt and each exported workspace file with it, so a path that turns into a directory after the worker looked at it cannot bring a tree into the outputs.
- Five calls of the service do more, or less, than their names say. Each one has a function in this module whose name says what it does, and the other modules call that function. The lint rule `no-raw-file-call` refuses the five calls in every other module of `src/` (see [Rules](../development.md#rules)):
  - `readTextWithoutByteOrderMark` is `readFileString` of the service. It drops a byte order mark at the start of the file. A module that must keep the mark reads the bytes and decodes them with `textWithByteOrderMarkKept`.
  - `existsFollowingLinks` is `exists`. It follows links: a link to a file or to a directory exists, and a link to nothing does not. A path below a file fails in the words of the system (`ENOTDIR`), so a caller that wants a plain yes or no turns a failure into a no.
  - `sortedNamesIn` and `namesInAnyOrder` are `readDirectory`. The service gives the names in the order of the directory, which is not the same on every file system. `sortedNamesIn` sorts them by code unit. `namesInAnyOrder` gives them as they come. Its callers walk a tree, count the names or pack them into an archive, so the order shows only in the order of the top members of that archive and in which of two failures comes first.
  - `copyWholeTree` is `copy`. It copies a directory with everything below it and has no filter. A link stays a link, and a link with a relative target becomes a link to the absolute path in the source tree. The caller says whether a file that is at the destination is kept or replaced.
  - `removeWholeTree` is `remove` with the options `recursive` and `force`. It removes a directory with everything below it, or one file. A link is removed and not what it points to, and a path with nothing is no failure. A `remove` without `recursive` removes one file or one link, and a module calls it on the service. It fails for a directory, also an empty one, in the words of the system (`Path is a directory: rm returned EISDIR …`).

## Thrown values: `src/thrown.ts`

- `sentenceOf` gives the sentence of a thrown value: the message of an `Error`, and the text of every other value. `systemCode` gives the code of a system error.
- `parsedJson` parses JSON text and fails with the error that its caller builds from the sentence of the parser.
- `defectAsFailure` turns a defect into the failure `Thrown`, which keeps the thrown value as its cause. A loop that must go on after a throw without an error type uses it.
- The module imports only `effect`, so the worker bundle can use it.

## Process output: `src/console.ts`

`ProcessConsole` is the `Console` of Effect on `process.stdout.write` and `process.stderr.write`. The write function is looked up at each call.

- The console of Bun does not write through `process.stdout.write`. A test that replaces that function sees nothing from the default console.
- `log`, `info` and `debug` go to stdout. `error` and `warn` go to stderr. Each call ends with one newline. A value that is not a string is shown as `Bun.inspect` shows it, which can take more than one line.
- Every other method of the `Console`, such as `dir`, `table`, `trace`, `assert`, `group`, `time` and `count`, fails with an error that names the method. The console of Bun would write its output past the two write functions.

## The terminal of the operator: `src/operator.ts`

`Operator` is a reference with three facts and one question: whether stdin is a terminal, whether stderr is a terminal, whether the variable `CI` is set to a text that is not empty, and `answer`, which writes a question and reads one line. It is the only code that reads `process.stdin` and the only user of `node:readline`. A test replaces the reference, so no test reads a terminal.

- The question is written to stderr, so stdout holds only the result of the command.
- The end of the input without a line is the empty answer. This is what a closed stdin and Ctrl-D give.
- On a terminal, `node:readline` takes Ctrl-C itself: it reads the key in raw mode and emits `SIGINT` on its interface, and the process gets no signal. Without a listener for that event, the interface of Bun 1.4.4 pauses and closes, which looks like the end of the input, so Ctrl-C would be read as the empty answer. The module therefore listens for that event, closes the interface without an answer and sends SIGINT to its own process. The entry runner then interrupts the command, which ends with code 130. A caller thus cannot take Ctrl-C for a no. Both facts were seen on a pseudo terminal with Bun 1.4.4.
- An interruption of the command while the question waits closes the interface.

## Process entry: `src/runtime.ts`

`runMain` runs the program of an entry point.

- When the program ends, stdout and stderr are closed, and then the process exits. So a megabyte of output arrives whole at a pipe, also at a reader that starts late. `process.exit` alone does not wait for the output that a pipe has not taken yet.
- The exit does not wait for a timer that is still alive.
- The runner prints nothing for a failure. The entry point turns a failure into output, in one place.
- The exit code is 0 for success, 1 for a failure or a defect, and the code of a `ProcessExit` failure.
- SIGINT and SIGTERM interrupt the program. Its finalizers run, and the exit code is 130 or 143.
- A program that claimed the `Stop` service is not interrupted. It gets the signal as a value. `watch` and the worker need this: each one finishes work after the signal.
- A repeated signal within two seconds is ignored, because some senders signal a process and then its group. The entry point decides what a later repeat does. For the command line it ends the process at once with the code of the signal. For the worker it does nothing: a cancellation and the deadline timer of the container can each send a SIGTERM, and the worker must still finish its record.
- The program gets `ProcessConsole`. A line that it prints through `Console` comes after the output that it wrote to the process stream before. The console of Bun writes past the process stream, so its line can arrive in the middle of output that a pipe has not taken yet.
- The logger of Effect writes to stderr, so a log line cannot enter the output on stdout.

## Composition: `src/application.ts`

`applicationLayer` is the one place that connects the modules for the command line. `src/cli.ts` provides it to the command tree. `runMain` adds the `Stop` service, `ProcessConsole` and the logger on stderr.

- The layer provides `FileSystem` (the layer of `@effect/platform-bun`), `Subprocess`, `DockerCli`, `Git`, `GitHubCli`, `Publisher`, `HostTimer` and `ExecutorRegistry`. Each one is built once for the process.
- Each service class has its production layer as `layer`. The registry is the exception: its production layer is made in `src/application.ts`, because only that module may name both executors.
- The registry loads `src/docker.ts` or `src/modal.ts` with a dynamic import at the first use of the name of the executor. The Modal executor gets `ModalSdk.layer` at that moment, and that layer is the only code that loads the `modal` package. So a command that works on no Modal run does not load the package, and the built command line starts on a host that does not have it.
- A module or a package that cannot be loaded is an `ExecutorFailure` with the sentence of the loader.
- The command tree builds `RunRegistry`, `Workspace` and `ProfileCatalog` for each command, because the workspace directory comes from `--home` ([Command line](command-line.md)). On top of them it builds `Retention` for `cleanup`, and `Engine` for every command but `init`, `profiles` and `cleanup`. The layer of the engine builds `RunReconciler` and `Retention` ([Retention](retention.md)).
- The worker has its own layer in `src/worker.ts`: `FileSystem` and `Subprocess`. The worker does not import `src/application.ts`, so the worker bundle holds no module of the host.
