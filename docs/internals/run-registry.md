# Run registry

The run registry of a workspace is the directory `<home>/runs`. `src/store.ts` holds the `RunRegistry` service, which reads and writes it. `WorkspaceHome` in `src/home.ts` gives the absolute path of the workspace. This page states the facts that the service rests on. [Run record](run-record.md) describes the record itself.

## Layout

- Each run has one directory with the run ID as its name, and the record is the file `run.json` in it. The engine keeps the other local files of the run in the same directory.
- The registry and a run directory are made with mode 0700, and a record with mode 0600. A directory that exists keeps its mode.
- The registry and a run directory must be real directories, and a record must be a real file. A symbolic link in one of these places is refused, so a registry cannot reach outside the workspace.
- A run ID has the form `YYYYMMDD-HHMMSS-<8 hex digits>`. A name of another form is refused before the registry is read, so an ID cannot be a path.
- `list` ignores a name in the registry that is no run ID. A file with the name of a run fails the list.
- `list` skips a run directory that has no record. A launch or a `recover` is then between the making of the directory and the first write.
- `list` returns the newest run first, by `created_at`. Of two runs with the same time, the one with the larger ID is first.
- `list` leaves out a record that cannot be read as a record: one that is a symbolic link, that is not JSON, or that does not pass the check of a record. For each one it writes one line to standard error, `Run <id>: the record cannot be read (<sentence of the failure>). The list does not show this run.`, with the secrets of the environment redacted, and the other runs are listed. The registry writes the line itself, so every caller of `list` gets it. The `list` command is the only caller: `watch` reads the records on its own and has its own line for such a record. The JSON object of the `list` command has no field for these records, and its exit code is 0.
- A record that the file system refuses to give, for example for missing rights, fails `list` in the words of the system.
- `list` goes through the entries of the registry in the order of their names, compared as JavaScript compares strings (by UTF-16 code unit, without a locale), and not in the order in which the file system lists the directory. The lines for records that cannot be read are in that order. Of two entries that fail the list, the list fails with the sentence of the one whose name is first, on every file system.

## The check of a record

- The registry checks a record on every read, write and update. A record passes when all of these are true: `id` is the ID of the run; `schema` is `ultrafuzz.run.v2`; `state` and `status` each have one of their values; `label` and `created_at` are strings; `source.repository` is a string; `publication` and `usage` are there with any value but `null`, `false`, `0` and the empty string; `executor.name` is `docker` or `modal`; `executor.volume_name` is a string; `collection.state` has one of its values.
- The registry checks no other property, and this set is frozen. The whole schema `RunRecord` would refuse records that workspaces hold: a record of an earlier version that does not have a field which came later, and a record that an earlier build wrote for a launch request that had a value of another type, for example a number as `effort`.

## Writes

- A record is written as `JSON.stringify(record, null, 2)` and one newline. The keys keep the order of the object.
- A record is first written to a new file `.run-<uuid>.tmp` in the run directory and then renamed to `run.json`. A reader sees the old file or the new one, never a part of one, so a read takes no lock. The write and the rename cannot be interrupted. A write or a rename that fails removes the temporary file. A removal that fails, or that does not end in 10 seconds, is given up, so the caller gets the failure of the write in the words of the system. After a rename that worked there is no temporary file, and nothing is removed.
- `write` replaces the record of a run without reading it. The engine calls it for a new run, and for a recovered run under the operation lock after it found no record.
- `update` reads the record, calls the update function once, checks the result and writes it, all under the registry lock. So no update is lost when two commands change one run.
- An update function is synchronous. It runs while the registry lock is held, and a waiter for that lock gives up after about one second, so nothing that waits for a network or a disk may run there. A function that returns a promise is refused: its result is no run record.
- The record that an update function returns must pass the check of a record, which includes the ID of the run. Otherwise nothing is written.
- `write` and `update` make the run directory. An update of a run that the registry does not have fails with `RunNotFound` and leaves an empty run directory behind, which `list` skips.

## Locks

- A run has two locks. Both are directories that `proper-lockfile` makes in the run directory: `registry.lock` and `operation.lock`. Every Ultrafuzz process that works on the workspace uses these names and this protocol, also a process of another version, so they cannot change.
- The registry lock is held for one write or one update. A waiter tries 51 times with 20 ms between the tries, and then fails with `RunBusy`.
- The operation lock is held for one long operation on a run: `status`, `collect`, `publish`, `recover` and the removal of the store by a cleanup pass. It lets only one command at a time observe, collect, publish or clean up a run. A waiter tries 121 times with 250 ms between the tries, which is 30 seconds, and then fails with `RunBusy`.
- The two locks are separate so that a record can be updated while a long operation runs. `launch` and `cancel` take only the registry lock.
- The locks are not re-entrant. A second `operation` on the same run in one process waits for the first one.
- `operation` fails with `RunNotFound` for a run that the registry does not have, and leaves no directory behind. `operationOnNewRun` makes the run directory first. Only `recover` uses it, because it works on a run that has no local record yet.
- The message of `RunBusy` is the sentence of the lock library, `Lock file is already being held`.

## Failures

- `RunNotFound`: the registry, the run directory or the record does not exist. The message names the registry and the `list` command.
- `RunRegistryFailure` has three cases, each with its own sentence. The ID has another form (`Invalid run ID: <id>`). The record is a symbolic link, is not JSON, or does not pass the check of a record, which includes that its ID is the name of its directory. For text that is not JSON the message is the sentence of the JSON parser. A byte order mark at the start of the file stays in the text, so such a file is not JSON. For the other cases it is `Invalid run record: <id>` or `Run record must not be a symlink: <id>`. The third case is a registry or a run directory that is not a real directory.
- `FileSystemFailure` and `LockFailed`: every other failure of the file system or of the lock library, in the words and with the code of the system.
