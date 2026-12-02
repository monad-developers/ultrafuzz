# Run record

A run record is the JSON object in `runs/<id>/run.json`. Its schema name is `ultrafuzz.run.v2`. The worker writes the same object as `run.json` and `complete.json` in the store of the run, and `job.json` holds it in the field `record`. `src/types.ts` holds the schemas `RunRecord` and `WorkerJob`. This page states the facts about the record that no name in the code carries.

## Validation in place

- A stored record is checked and then the parsed object itself is used. No decoded copy of a record is written. The key order of the file stays, and a key that this version does not know stays at every depth. A record that a newer version wrote keeps its fields when this version updates it.
- The record schemas have no default value, no brand and no transformation. `checked` accepts only a schema whose type and encoded form are the same type, so a schema that changes a value does not compile there.
- The schema `RunRecord` describes the record that this version writes, and the type `RunRecord` in the code comes from it. In the schema every number is finite, because JSON has no form for `NaN`: a `NaN` in memory would be written as `null`.
- An optional field of the schema can be absent, and in memory it can hold `undefined`. A launch builds the record with `scope: undefined` for a repository without a scope. JSON drops such a key.
- The schema is read-only, and the type `RunRecord` is mutable, because the engine and the worker assign to the fields of a record.
- The run registry does not check a stored record against the whole schema. It checks a fixed set of properties and trusts the rest ([Run registry](run-registry.md)). So the type `RunRecord` says more about a record from the registry than the registry checked: a property outside the check can be absent or can have another type. A record that was changed in memory gets the same check again when the registry writes it.

## Fields

- `source.commit` and `profile.sha256` are empty strings from the creation of the record until the launch has cloned the source and staged the profile.
- `end` and `exit_code` describe the last harness call. When the worker sent a continuation, `continuation.initial_end` and `continuation.initial_exit_code` say how the first harness call ended. A record that was written before these two fields existed does not have them.
- `continuation_skipped` is optional. The worker sets it when a harness call ended without a report and it sent no continuation: `cancelled`, `no-session` or `insufficient-time`, the first that holds in this order. It is absent in every other record, also in each record that was written before the field existed. `continuation` is `null` in a record that has it.
- `unknown_since` and `unrecorded` are host-owned: only the host writes them, and the host drops them from a completion record that it reads from the store of a run. `HostOwnedRunFields` names the two. `unknown_since` is the time since which the executor has not known a run that the host holds as running. It is absent or `null` while the executor knows the run. `unrecorded` is true when the host ended the run without the completion record of the worker. A later `status` asks the executor again and uses the record if it is there then.
- `collection` is the outcome of the local collection. `publication` is the outcome of the optional publication, and the two are independent. `publication.state` is `disabled` for a run that stays on this machine, which is the normal case.
- `collection.path` is the absolute local directory of the collected package, once one exists. A collection with the state `collected` and the path `null` means that the run never reached the executor, so nothing exists to collect.
- `collection.report` is the absolute local path of a `report.md` in the package that is not empty, or `null`.
- `executor` holds the resources that the run got and the handles of the executor. `executor.volume_name` names the durable store of the run: a Modal Volume or a named Docker volume. `executor.runtime_id` is the Modal sandbox ID or the Docker container ID. It is `null` until the executor reports it.
- `executor.volume_id` is the ID that Modal gave the Volume of the run. Only a Modal record has it. A name can be given to a new Volume after the old one is deleted, and the ID cannot, so the ID is what says that a Volume is the one that the launch made. The launch writes it into the local record, into `job.json` and into the `run.json` of the store, and the worker carries it into `complete.json`. It is the last key of `executor`. A record that was written before the field existed does not have it, and it still loads. `recover` writes the ID of the Volume that held the record into a record that it rebuilds and that has none. A Docker record has no such field, because Docker gives a volume no ID.
- `job.json` is staged in the durable store of the run. It never holds a credential.
