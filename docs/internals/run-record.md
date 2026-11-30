# Run record

A run record is the JSON object in `runs/<id>/run.json`. Its schema name is `ultrafuzz.run.v2`. The worker writes the same object as `run.json` and `complete.json` in the store of the run, and `job.json` holds it in the field `record`. `src/types.ts` holds the schemas `RunRecord` and `WorkerJob`. This page states the facts about the record that no name in the code carries.

## Fields

- `source.commit` and `profile.sha256` are empty strings from the creation of the record until the launch has cloned the source and staged the profile.
- `end` and `exit_code` describe the last harness call. When the worker sent a continuation, `continuation.initial_end` and `continuation.initial_exit_code` say how the first harness call ended. A record that was written before these two fields existed does not have them.
- `unknown_since` and `unrecorded` are host-owned: only the host writes them, and the host drops them from a completion record that it reads from the store of a run. `HostOwnedRunFields` names the two. `unknown_since` is the time since which the executor has not known a run that the host holds as running. It is absent or `null` while the executor knows the run. `unrecorded` is true when the host ended the run without the completion record of the worker. A later `status` asks the executor again and uses the record if it is there then.
- `collection` is the outcome of the local collection. `publication` is the outcome of the optional publication, and the two are independent. `publication.state` is `disabled` for a run that stays on this machine, which is the normal case.
- `collection.path` is the absolute local directory of the collected package, once one exists. A collection with the state `collected` and the path `null` means that the run never reached the executor, so nothing exists to collect.
- `collection.report` is the absolute local path of a `report.md` in the package that is not empty, or `null`.
- `executor` holds the resources that the run got and the handles of the executor. `executor.volume_name` names the durable store of the run: a Modal Volume or a named Docker volume. `executor.runtime_id` is the Modal sandbox ID or the Docker container ID. It is `null` until the executor reports it.
- `job.json` is staged in the durable store of the run. It never holds a credential.
