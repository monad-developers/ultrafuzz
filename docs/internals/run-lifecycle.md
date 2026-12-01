# Run lifecycle

A run moves from `prepared` to `launching` to `running` to `finished`. This page states who moves it, who may write which field of its record, and the rules that no name in the code carries. Three modules hold the code. `src/executor.ts` is the contract with one execution platform. `src/reconciler.ts` holds what `status` and `collect` do for one run. `src/engine.ts` holds `launch`, `cancel`, `recover`, `wait` and `watch`. [Run record](run-record.md) describes the record, and [Run registry](run-registry.md) describes its writes and its two locks.

## The services

- `ExecutorRegistry` gives the executor for a name. It loads an executor at the first use of its name and keeps it for the life of the process. A run keeps the executor that it was launched on, whatever the default of the configuration is now. An engine that works only on Docker runs never loads the Modal adapter.
- `RunReconciler` has `status` and `collect`. Each one holds the operation lock of the run from its start to its end, so only one command at a time observes, collects and publishes a run.
- `Publisher` publishes one local package. It fails with `ResultsMerged` or with `PublicationFailed`.
- `Engine` reads the configuration once, when its layer is built. A command builds one engine.
- `wait`, `watch` and the properties step of `launch` call `status` through `RunReconciler`. A test replaces that one service to make a status call fail or take long.
- `stagingOperations` stages the source, the dependencies and the inputs of a launch (`src/source.ts`, [Source and publication](source-and-publication.md)). `packageOutputs` redacts and packages the outputs that a collection downloaded (`src/artifacts.ts`, [Redaction](redaction.md)). They are plain functions, because each has one implementation and no test replaces it. `src/application.ts` provides the production layer of each service.

## The executor contract

- `prepare` checks the host and prepares the image. It creates nothing for the run, so a failure there is a failed launch with nothing on the platform.
- `launch` copies the staging directory to a new store of the run, starts the detached worker and returns the ID of the runtime. It fails with `LaunchNotStarted` when it is sure that nothing of the run is left on the platform: nothing was created, or everything that was created was removed again. Every other failure is `LaunchUnconfirmed`: the platform can have accepted the run.
- A failure at the contract has one of four classes. `LaunchNotStarted` and `LaunchUnconfirmed` are the two outcomes of a failed `launch`. The engine asks only whether a failure is `LaunchNotStarted`: every other failure of a launch keeps the run open. `ExecutorFailure` carries the failure of an executor module as its cause, and its sentence is the sentence of that cause. `ExecutorRefused` holds a sentence of the code that both executors share, for example that the worker bundle is missing or that a staged input cannot be uploaded.
- The engine calls `launch` in a region that cannot be interrupted. An executor marks with `Effect.interruptible` the steps that come before the first request after which the platform can have the run. From that request on, it marks nothing while the platform can have the run, so the runtime ID reaches the engine. One step after that request is marked: the Modal executor removes the Volume of a refused worker request in an interruptible step ([Modal executor](modal-executor.md)). An executor that marks no step makes the whole launch wait for its answer.
- `observe` answers with one of four cases. `Completed` carries the completion record of the worker, and the exit code of the runtime does not matter then. `Alive` means that the runtime runs. `Exited` carries the exit code of a runtime that ended without a completion record. `Unknown` means that the platform knows no runtime of the run.
- `downloadOutputs` copies the `outputs` directory of the worker to a local directory and returns the paths that it had to leave out.
- `cancel` asks the worker to stop and enforces the grace period of five minutes. The store is kept. The answer is `runtime-unknown` when the platform knows no runtime of the run, so nothing was asked to stop. A runtime that has already ended is known, and the answer is `stop-requested`. The engine fails `cancel` with an `EngineFailure` only when the answer `runtime-unknown` comes for a `running` run. Before the hand-over to the executor no runtime exists, so for a `launching` run that answer is expected: the request is recorded, and no line is written to stderr.
- `recoverRecords` reads run records from the stores that the platform still has. It launches nothing.
- Every executor mounts the store of a run at `/run-data` in the runtime. The worker command first copies the staged runtime to `/opt/ultrafuzz` and runs it from there, so the worker never runs from a mount that the run can write.
- The executor block of a new record holds the settings of the configuration and the handles that are known before the launch. Its `timeout_seconds` is the time that the run gets on that executor, which on Modal is 86,100 seconds at most. The prompt, the plan of the worker and the deadline all use the value of the record, so they agree. The prompt names 1,800 seconds less than that time, because the worker keeps the last 30 minutes of a run for one continuation and for the export. The container and the volume of a Docker run have the name `ultrafuzz-<run-id>`: Docker names share one namespace of the host, so they carry a prefix. A Modal Volume has the run ID as its name.
- The deadline of the worker starts when the executor starts the worker, after the image build and the upload. The executor writes it to the job in the store. The deadline in the staged `job.json` is a first value from the engine.

## Launch

- `launch` checks its options in a fixed order and stops at the first fault: repository, label, profile, properties, executor name, executor table, type of `publish`, results repository, timeout, name of the key variable, value of the key variable, model. Such a launch fails with an `EngineFailure` that holds the sentence of the fault, and no record exists.
- `launch` takes `LaunchOptions`, a type that the compiler checks: the repository and the label are required, and the executor, the harness, `publish` and the timeout have their types. The command line builds the options from its parsed arguments, and it refuses an unknown harness or executor before the engine is asked.
- The record is written in the state `prepared` before anything is staged. From then on the sentence of a failure starts with `Run <id>:`.
- The publication block records the results repository also when publication is off, so the record shows what was configured.
- `prepare` runs before the source is cloned, so a host or image problem shows early.
- The source snapshot leaves out tracked paths that have the name of a credential store or a cache. A build that needs such a file can fail, so the record lists the first 50 of them in `omitted`, one more entry counts the rest, and one line on stderr names the first five.
- The record becomes `launching` just before the executor is asked to launch. A cancellation that came before that moment ends the run there, with nothing to collect.
- After the executor returned the runtime ID, the engine writes the state `running`. That write drops what a status call wrote during a slow submission: the error, the mark `unrecorded`, the time `unknown_since`, the end, the exit code and the collection. The platform accepted the run, so a verdict "lost" from that time was wrong. A cancellation that came during the submission stays in the record, and the engine then forwards it to the executor.
- An interruption of the command stops a launch only in the steps that the executor marks as interruptible. The record then stays `launching`, and `status` reconciles it. From the first request after which the platform can have the run, to the write of `running` with the runtime ID and a forwarded cancellation, nothing is interrupted: the interruption takes effect after those writes. A launch that fails in that part after an interruption was requested is settled as far as the executor does it without a further interruptible step: the Docker executor removes what never ran. The Modal executor marks the removal of the Volume after a refused worker request as interruptible, so the interruption takes effect before that removal starts, and the Volume stays. In both cases the engine does not write the error: the record stays `launching`, and `status` reconciles it.
- A failed launch keeps the run open only when the executor was asked to launch and the failure is not `LaunchNotStarted`. The record then keeps its state and gets the error, and the sentence ends with the advice to use `status`. In every other case the run ends at once, as `error` or as `cancelled`, with the collection closed as `collected` without a path and the publication `disabled`: nothing exists to collect or to publish.
- The API key of the model is read from the environment at each launch. It is given to the executor only. It is not written to the record or to `job.json`, and it is removed from the text of a launch error.

## What a status call does

- A run that ended with its completion record is final. `status` does not ask the executor again. It only finishes a collection or a publication that is left.
- A `prepared` run has nothing on the platform, and the launcher can still build the image, so its age proves nothing. Only a cancellation ends it, and the executor is not asked.
- For every other run `status` asks the executor and then writes what the answer means. `reconcile` in `src/reconciler.ts` is that rule as a pure function.
- A launch writes its updates without the operation lock. So the record can change while the executor is asked. `status` compares the state, the runtime ID and the error of the record with what it read before. If one of them changed, the launch wrote a newer result, and `status` writes only `last_observed_at`.
- A cancellation that arrives while the executor is asked stays in the record, unless the answer has a completion record. The worker sets the end `cancelled` itself when a stop request reached it, so with a completion record the worker has the last word. A request that came after the worker ended changes nothing.
- The record with the state `finished` and a pending collection is written before the download starts. A collection that a crash cut is thus done again by the next `status`.
- The network work of a status call never holds the registry lock. Every write is one short update with a synchronous function.

## Who owns which field

- The worker owns the execution data: status, end, exit code, times, session, continuation, inputs, omitted paths, usage and the version of the harness.
- The host owns what it decided at launch: the label, the source, the profile with its digest, the name, model and effort of the harness, the executor block and the publication block. A completion record from the store cannot change them. Only the runtime ID in the executor block comes from the executor.
- The collection block is always the one of this machine. The package is a local file set, so the collection of a completion record is never used, and a record that `recover` rebuilt starts as not collected.
- `recover` keeps a local record that exists. Its collection and publication state is newer than the record in the store.
- `unknown_since` and `unrecorded` exist only in the local record.

## Lost runs

- An `Unknown` answer for a `running` run does not end the run. Other credentials, or another environment, give this answer for every run, and "lost" ends the work on a run. The record gets `unknown_since`, the time of the first such answer, and the run stays as it is until the answer has been the same for 30 minutes. Then it ends as `lost`. A cancelled run waits the same 30 minutes and ends as `cancelled`.
- A cancelled run whose runtime exited without a completion record ends as `cancelled`, not as `error`, and keeps the exit code of the runtime.
- An answer that knows the run again removes `unknown_since`, and the count starts anew.
- A `launching` run has no `unknown_since`. Its 30 minutes count from the hand-over to the executor (`started_at`), because the preparation before it can take longer.
- Each engine writes the warning of an unknown run once for each row of such answers. A second command writes it again, with the minutes that are left.
- A run that ended without a completion record has the mark `unrecorded`. Each later `status` asks the executor about it again, because the record can show later and "lost" can be wrong. A completion record replaces the verdict, and the run is collected again. A runtime that is alive drops the end, and the run is `running` again. An exit code for a run that was ended as `lost` corrects the end to `error` and keeps `finished_at`. The same answer as before changes nothing.
- An executor that cannot be asked, or that throws when it is asked, does not fail the status of a run that has ended. The verdict stays, one line is written, and the collection goes on, because the collected package does not need the executor. For a run that is active the failure of the executor fails the status call, and a throw is passed on as it was thrown.

## Collection and publication

- Collection and publication are two outcomes with two blocks in the record. A failed publication never hides the local report, and a failed collection is not a failed publication.
- A run is settled when it is finished, collected, and published or not to be published. Nothing is left to do for a settled run.
- A run that never reached the executor has the collection state `collected` without a path. Nothing is downloaded for it, also not when a collection is forced.
- A download goes to a fresh directory, so a new attempt cannot package files of an earlier one.
- The worker writes its transcript as a regular file. If the executor had to leave the transcript out, the collection fails. A report that is not a regular file is a missing report: the run is collected without a report, and the entry stays in `omitted`.
- A collection that fails is recorded in the record and is not an error of the command. One case is different: a forced collection that fails when an intact earlier package exists. It fails the command with a `ReconcilerFailure` and leaves the package and the record as they were. A store that was deleted after the first collection would otherwise make a settled run fail for good.
- The download, the packaging and the publication can also fail with something that is thrown and has no error type. An adapter accepts a completion record that has its schema, its ID and the name of its executor, so a record from another version, or from a sandbox that runs untrusted code, can lack a property that the code reads. `defectAsFailure` turns such a throw into the failure `Thrown`, and the outcome is recorded like every other failed collection or publication. Without it the status call would fail, the collection would stay `pending`, and each later status would download again.
- A collection in flight cannot be interrupted. The download, the package, the publication and the write of the result are one region. The region has two interruption points: at the start of the branch that records a failed download or package, and at the start of the branch that records a failed publication. So a step that fails after an interruption was requested is not recorded, and the record stays as the command read it. A step that succeeds is written, also after such a request. The reason is the interrupt key of a terminal: it reaches the docker, git and gh clients too, and the end of a client by that key is no failed collection. `watch` takes a stop request as a value, so it records such a failure.
- A launch can write its last update during a collection. The run is then active again, and the result of the collection is dropped.
- Publication reads the local package only. A new attempt needs no new download.
- `ResultsMerged` means that the pull request of the run was merged and that the new package differs from the merged files. Merged results are never changed, so no new attempt can work. The publication is closed as `published` with the reason in `error`, and the run can settle. This holds only when a pull request is known: from the record, or from the failure itself for a record that has no URL (a recovered run, or a first publication that failed after the request was made). Without a known pull request the publication is `failed`.
- A publication that succeeds removes the `error` of an earlier failed attempt. So a publication that is `published` and has an `error` is always one whose pull request was merged and that was not published again.

## Wait

- `wait` fails at once for a run that the registry does not have. Then it calls `status` every five seconds until the run is `finished`. It also returns a run whose collection failed.
- A poll fails when the status call fails, and also when it throws something that has no error type: `wait` and `watch` take such a throw as the failure `Thrown`. A completion record that lacks the harness block makes `status` throw at each call, and the loops must report that like a network failure.
- One failed poll does not end a wait of many hours. The wait gives up when polls failed for another reason than a busy lock for 10 minutes without a busy poll or a success between them.
- A busy operation lock shows that a live command works on the run, and a long collection holds the lock for longer than those 10 minutes. So a busy poll starts the count of the other failures again. The wait gives up when every poll failed, for any reason, for 2 hours.
- A row of failures of the other kind gets one line on stderr, and a busy lock gets one line every ten minutes.
- The five seconds, the 10 minutes and the 2 hours are the `WaitLimits` reference of `src/engine.ts`. `wait` takes the run ID only; a test gives the reference other values.

## Watch

- A stop request is a value. The watch looks at it before each run and races it against the pause. It never interrupts a status call, so the collection and the publication of the run in work are completed, and the watch returns its rows. A stop request that is there before the pause ends the pause at once.
- The pause is an `Effect.sleep`. It lasts its full length also for an interval above 2^31 - 1 ms, which is the longest delay that a JavaScript timer holds: a timer that gets a longer delay ends at once (Bun 1.4.4 sets the delay to 1 ms). Effect sleeps for a longer time in parts of that length (`MAX_TIMER_MILLIS` in its internals).
- With IDs the set of runs is fixed, and an ID of another form is an error of the caller. Without IDs each cycle reads the registry again and picks up new runs. Each record is read on its own, so one damaged record does not hide the other runs. The first cycle fails when the registry cannot be read, and a later cycle writes one line and goes on with the runs that it has.
- A record that is absent or damaged ends the work on that run, because no retry repairs it. A damaged record is reported once.
- The runs are refreshed oldest first. A run that already runs when the watch starts gets no `started` event.
- Before each run, and before the end, the watch reads the record of each run again. Another command can change a run that the watch holds as done: a slow launch revives a run that a poll ended as lost, and `collect` settles a run that the watch gave up. A read error at this point changes nothing in what the watch holds. It is left to the status call that follows, which meets the same error and reports it.
- A status call that fails or throws is tried again in each cycle, and the first failure of a row writes one line. One run whose status cannot be read does not end the work on the other runs. The number of failures is not a limit. The run is given up when every call for it failed for 2 hours.
- A collection or a publication that failed is tried again later. The pause before the second attempt is 2 minutes, and each later pause is twice as long. After five failures in a row the run is given up. A success, or a run that is active again, starts the count again, and the publication is a step with its own count.
- The 2 hours and the five failures are the `WatchLimits` reference of `src/engine.ts`. The 2 minutes are the `FirstRetryDelayMs` reference of the same module. The watch reads both when it starts. The interval of the cycles is an argument, because `--interval` sets it.
- A status call that takes long gets one line every ten minutes. A fiber beside the call writes it and ends with the call.
- The watch writes one progress line before the first pause and then at most one in ten minutes.
- The lines for stderr and the events are written in the order in which they happen. All lines go through `Console.error`, which writes with `process.stderr.write`.
