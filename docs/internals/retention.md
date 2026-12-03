# Retention

Cleanup removes the store of a run at the executor when the run ended longer ago than the retention period. `src/retention.ts` holds the `Retention` service with one operation, `cleanup`. It has two callers: the command in `src/commands/cleanup.ts`, which the timer of automatic cleanup also starts, and the cycle of `watch` in `src/engine.ts` ([Automatic cleanup](automatic-cleanup.md)). This page states the rules of a pass and the reasons that no name in the code carries. [Executors](../executors.md#cleanup) describes the command for a user, and [Run lifecycle](run-lifecycle.md) describes the two executor operations that a pass uses.

## The service

- `Retention.layer` needs the run registry, the executor registry, the workspace and the file system. It does not need the engine, the reconciler or the publisher. The layer of the engine holds it, because `watch` runs the pass, so every engine command builds it. Building it reads the configuration, which the engine reads too, and asks no executor. An executor is loaded only when a pass meets a run that is old enough. So a host without a Docker daemon or without Modal credentials can fail only inside a pass, and there the failure is the outcome of one run.
- The layer reads the configuration once, when it is built. The retention period of a pass is `retention.days` of that configuration ([Workspace and configuration](configuration.md)).
- `cleanup` takes `dryRun`, an optional executor name and two optional values for a caller that runs many passes: `attempted` and `stopRequested`. `attempted` is a set of run IDs. The pass leaves the runs of the set out, and it adds each run that it puts into its result, whatever the outcome, and each run whose record it could not read. A run that is not old enough is not added, so a later pass takes it when its time has come. `stopRequested` is looked at before each run, and a pass that sees it true ends with the runs that it has. The command gives neither. `cleanup` returns one value: the period, the cutoff, the runs that were old enough with the outcome of each, and the count of ended runs that are younger. The command prints that value as text or as the JSON line `ultrafuzz.cleanup.v2`. `watch` turns each `deleted` and each `failed` item of the value into one event. No line of another command gets a new field.
- `cleanup` fails only when the directory of the runs cannot be read. Everything about one run is a value in the result.

## Which runs a pass takes

- A pass works on the runs of the local registry, whatever their executor, each on the executor in its own record. With an executor name it works only on the runs of that executor. It never lists the stores of a platform: a listing on Modal reads the names of the Volumes of everyone in the environment, and it would be one request in every pass. A store without a record is found by `recover`.
- The pass reads the directory of the runs and then each record on its own, oldest first. A record that cannot be read gets one line on stderr and is left out, so one damaged record does not stop the cleanup of the others. `RunRegistry.list` is not used: it leaves a damaged record out with a line of its own, which says that the list does not show the run, and the pass writes its own line for such a run.
- The rule for one record is a pure function of the record, the time and the period:
  1. A run that is not `finished` has no store to remove. This holds for `prepared`, `launching` and `running` at every age, also for a running run that the executor does not know (`unknown_since`). Such a run is not in the result.
  2. A run that never reached the executor (collection `collected` without a path) has no store, and a run whose `cleanup.state` is `deleted` has none any more. Neither is in the result.
  3. A finished run without a `finished_at` that is a time is kept with the reason `no end time`.
  4. A finished run that ended less than `days` ago is not old enough. It is counted and not listed.
  5. A Modal record without `executor.volume_id` is kept with the reason `launched before store identities were recorded; remove the Volume by hand`. Only the name would say which Volume it is, and a name is not an identity ([Run record](run-record.md)). The executor is not asked.
  6. Every other run is old enough, whatever its end: completed, error, timeout, cancelled or lost, with or without a completion record.
- The time of a run is `finished_at` of the local record. For a run that the host ended as lost, it is the time of that verdict, which is later than the real end. The rule thus keeps such a store for longer, never for shorter.
- A run that ended exactly `days` ago is old enough.
- Collection and publication are not conditions. The specification puts the cleanup above the report: a store is removed also when the run was not collected or not published, and the report is then lost. The pass does not try a last collection first, because a collection that fails would then block the cleanup. Each item of the result has `report_lost`, which is true when the run is not collected.
- A failed earlier attempt (`cleanup.state` is `failed`) does not change the rule: the run is taken again by each pass.
- No executor is loaded and no request is made when no run is old enough.

## What a pass does for one run

For each run that is old enough, one after the other:

1. It takes the operation lock of the run, the lock that `status` and `collect` hold. A lock that another command holds is not an error: the outcome is `kept` with the reason `another command is working on this run`, and the pass goes on. The lock is tried for 30 seconds, as for every operation.
2. It reads the record again and applies the rule again. A status call can have revived the run in the meantime, and another pass can have removed the store. A run that is no longer old enough is kept, and a store that is recorded as removed is `absent`.
3. For a run that ended without a completion record (`unrecorded`), it asks the executor with `observe`. The answer `Alive` keeps the run with the reason `the runtime still runs`: a run that was ended as lost under other credentials can still run, and the next `status` revives it. A run with a completion record is not observed, because an observation on Modal starts a helper sandbox.
4. It asks the executor with `inspectStore` for the identity of the store. Without a store the outcome is `absent`.
5. It asks the executor with `removeStore` to remove the store with that identity. The executor looks at the store again immediately before the removal ([Docker executor](docker-executor.md), [Modal executor](modal-executor.md)).
6. It writes the `cleanup` block into the record with one update of the registry.

- Steps 5 and 6 are one region that cannot be interrupted, as a collection is. An interruption of the command takes effect after the write, so a store that was removed is always recorded as removed.
- The answer of `removeStore` becomes the outcome of the run. A resource that is retained because the runtime still runs keeps the run, with the words of the executor, and nothing is written. Every other retained resource fails the run with its reason. Without a retained resource the run is `deleted` when at least one resource was deleted, and `absent` when the platform had none left.
- Only `deleted` and `failed` are written. A `failed` block stays in the record until a later attempt writes a new block, also when that later pass keeps the run or finds no store. `absent` is not written, because other credentials, another Modal environment or another Docker host give the same answer, and a written verdict would end the cleanup of a store that still exists. `kept` is not written, because nothing happened.
- An executor that cannot be loaded or asked fails the run and not the pass: the outcome is `failed` with the sentence of the executor, the block records it, and the next run is handled. The sentences are redacted like every stored error.
- Credentials that were not found are the one exception. The Modal executor fails with the error `CredentialsNotFound` of `src/executor.ts` when the profile has no whole pair of credentials, and it sends no request then. A pass and a dry run keep the run with the reason `the credentials of the executor were not found`: nothing was tried, so nothing is written, and the exit code does not change. The first such run of a pass writes one line on stderr, and the later old runs of that executor are kept with the same reason without a question to the executor. So a pass without the shell of the operator, as a timer runs it, leaves the Modal runs and still cleans the Docker runs. The pass reads no credential itself: it only sees the error of the executor.
- A write that fails after a removal turns the outcome into `failed` with a sentence that says so.
- The pass never calls `status` or `collect`: the operation lock is not re-entrant. It changes no field of a record but `cleanup`.

## The dry run

- A dry run applies the same rule and then takes steps 3 and 4 of a pass with the same code: `observe` for a run without a completion record, then `inspectStore`. It takes no lock, writes no record and sends no removal. Its outcomes are `would-delete`, `absent`, `kept` (for the two reasons of the rule, with `the runtime still runs` for a run without a completion record whose runtime the executor has alive, and with `the credentials of the executor were not found`) and `failed` when the executor cannot be asked for another reason.
- The observation is the one that `status` makes, with its effects at the executor: on Modal it can start a helper sandbox that reads the Volume, and it stops a sandbox that stayed too long after its completion record.
- A run with a completion record is not observed, in a dry run as in a pass. For such a run the executor looks at the runtime only inside `removeStore`, which a dry run does not call, and no executor operation gives that look without the removal. So a run with a completion record whose container or sandbox still runs is shown as `would-delete`, and the pass then keeps it with the words of the executor.

## The exit code

`cleanup` ends with code 1 when the outcome of at least one run is `failed`, in a pass and in a dry run. `absent` and `kept` are not failures.

## After a removal

`settled` and the collection in `src/reconciler.ts` read `cleanup.state`. [Run lifecycle](run-lifecycle.md) states what `status`, `collect`, `wait` and `watch` do for a run whose store is removed.
