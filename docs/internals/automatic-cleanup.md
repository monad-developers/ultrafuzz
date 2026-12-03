# Automatic cleanup

Automatic cleanup runs the cleanup pass without a command of the operator, after the operator said yes once. It is the same on both executors. Three modules hold it. `src/automatic-cleanup.ts` has the decision file, the question of `launch` and the two changes of `cleanup --timer`. `src/host-timer.ts` has the `HostTimer` service, which writes and removes the systemd units. `src/operator.ts` is the platform module for the terminal ([Platform modules](platform-modules.md)). The pass itself is `Retention.cleanup` ([Retention](retention.md)). [Executors](../executors.md#automatic-cleanup) describes the feature for a user.

## The decision

- The decision is one file, `<home>/automatic-cleanup.json`, with the schema `ultrafuzz.automatic-cleanup.v2`: `decision` (`accepted` or `declined`), `decided_at`, `timer` (the kind `systemd-user`, the name of the timer unit and `installed_at`, or `null`) and, after a failure of the timer, `error`. It is written with mode 0600 to a temporary file that is then renamed, and the write cannot be interrupted.
- The decision belongs to the workspace and not to the user or the executor: a pass works on the registry of one workspace, and the unit names one workspace.
- A file that is present is never followed by a question, also when its content does not fit the schema. Such a file counts as no decision for the notice and for `watch`, so a damaged file turns automatic cleanup off and never on.
- `remembered` reads the decision and never fails. An absent file, a file that cannot be read and a file that does not fit the schema give no decision.
- Every change of the file is made under a lock on the path of the file, with the lock module of the registry ([Platform modules](platform-modules.md)). The lock directory is `<home>/automatic-cleanup.json.lock`.
- `accepted` with `timer: null` is a state of its own: the operator said yes and the host has no timer. The pass of `watch` runs in that state. So `watch` is the fallback of a host without a systemd user session, and nothing else reads `timer`.
- The file is not checked against the units later. A unit that was removed by hand, and a `bun` or a checkout that moved, are not noticed. `cleanup --timer install` writes the units and the file again.

## The question

- The question is asked in one place: `launch`, on either executor. `Engine.launch` takes it as an optional step and runs it after the last check of the launch and before the run ID is made, so before anything exists in the registry or at the executor. A launch that is refused by a check therefore asks nothing and prints no notice, and the pinned output of every refusal is unchanged. A step that fails later, for example the preparation of the source, comes after the question.
- No other command asks. A question in `status` or `list` would add a line to commands whose output other programs read.
- The question needs four facts: stdin is a terminal, stderr is a terminal, the variable `CI` is not set, and the output format is text. The first three come from the `Operator` reference, which a test replaces. Without one of them the launch asks nothing and writes nothing, so the question comes at the next launch at a terminal.
- The question and every line about automatic cleanup go to stderr. The result of `launch` on stdout is the same in every case.
- `y` and `yes`, in any case and with spaces around, are a yes. Every other answer is a no, also the empty one and the end of the input. Ctrl-C at the question ends the command with code 130 and writes nothing ([Platform modules](platform-modules.md)).
- The launch tries the lock once. Two launches that start at the same moment thus ask once: the one that does not get the lock prints the notice and starts its run. The launch that holds the lock reads the file again before it asks.
- A yes installs the timer and writes `accepted`. When the install fails, `accepted` is written with `timer: null` and the error, and one line says that the timer is not installed and that `watch` still runs the pass.
- A no removes the timer of the workspace through `HostTimer.remove` and writes `declined`. The decision file can be gone while the units are still there, for example after the file was deleted or after the workspace was made again at the same path, and without consent nothing may remove a store on its own. `HostTimer.remove` looks for the two unit files first and runs no command without them, so a no on a workspace that never had a timer starts no `systemctl`. When the removal fails, `declined` is written with the error, as `cleanup --timer remove` writes it, and one line on stderr names the timer unit and says that `ultrafuzz cleanup --timer remove` removes it. That line takes the place of the notice at that launch. The name of the unit comes from `timerUnitOf`, a function of the path of the workspace alone.
- The notice is one fixed sentence. A launch prints it when it could not ask, after a no, at each launch while the decision is `declined` or cannot be read, and when the lock was busy. It is not printed while the decision is `accepted`, with or without a timer.
- A failure inside this step, expected or not, becomes one line on stderr with the notice, and the launch goes on. The consent must never cost a run.

## The two changes of `cleanup --timer`

- `install` installs the timer and writes `accepted`, as a yes does. `remove` removes the timer and writes `declined`. Neither asks, so both work without a terminal, with `--json` and in CI. Neither runs a pass.
- Both wait for the lock for about one second and then fail with a sentence that says that another command works on the decision.
- A timer that cannot be installed or removed does not undo the decision: the file is written with the error, and the command ends with code 1. The decision is what the operator said, and the timer is one of the two things that act on it.
- The command prints one line, or with `--json` one line with the schema `ultrafuzz.cleanup.v2` and the one field `automatic`. The JSON line of a pass has no such field.

## The timer

- The timer is a systemd timer of the user and its service: two files in the unit directory of the user, `ultrafuzz-cleanup-<id>.service` and `ultrafuzz-cleanup-<id>.timer`, where `<id>` is the first 8 hex digits of the SHA-256 of the absolute path of the workspace. Two workspaces thus have two timers, and the timer of a workspace is found again from its path alone.
- A systemd user timer was chosen because the two files and one `enable` call can be installed, read and removed exactly. A line in a crontab is a change inside a file that other programs share, and cron does not make up a run that was missed. There is no fallback to cron, and Ultrafuzz does not call `loginctl enable-linger`, which changes state outside the unit directory.
- The unit directory, the runtime and the entry are the `TimerPlace` reference: `$XDG_CONFIG_HOME/systemd/user` or `~/.config/systemd/user`, `process.execPath` and `Bun.main`. A test gives the reference a temporary directory.
- The service is `Type=oneshot` with one `ExecStart` line: the runtime, the entry, `--home`, the workspace and `cleanup`. It names no executor, because the pass handles both. It has no `Environment=` line and no credential: a token in a unit file is a second copy of a secret, readable with the mode of the unit. So the pass of the timer finds Modal credentials only in the profile file of Modal, and without them it leaves the Modal runs ([Retention](retention.md)).
- The three paths are written inside double quotes. A path with a double quote, a line feed or a carriage return is refused, because it would end the quote or the line. A percent sign is doubled, because systemd reads `%` as the start of a specifier. A dollar sign in the entry or in the workspace is doubled, because systemd expands `$NAME` in the arguments of `ExecStart`. A runtime with a dollar sign is refused: the runtime is the program of the line, the documentation of systemd states the `$$` form for arguments, and whether it holds for the program is not proven. A backslash is doubled, because systemd reads an escape inside quotes. These three forms come from the documentation of systemd. No systemd has read a unit that Ultrafuzz wrote.
- The timer has `OnCalendar=hourly`, `RandomizedDelaySec=10min` and `Persistent=true`, and it is wanted by `timers.target`. One pass each hour is cheap: a pass in which no run is old enough loads no executor and sends no request.
- The install writes both files, then runs `systemctl --user daemon-reload`, then `systemctl --user enable --now <timer>`, each through the `Subprocess` service with a limit of 30 seconds.
- A failed install leaves no unit. When a file cannot be written or `daemon-reload` fails, the files are deleted. When `enable` fails, the timer is disabled, the files are deleted and systemd is reloaded, so no link stays under `timers.target.wants`. The deletion of the files in this rollback has a limit of 10 seconds, so a file system that does not answer cannot hold the command. The failure is a `HostTimerFailure` with the last words of `systemctl`.
- The removal runs `systemctl --user disable --now <timer>`, deletes both files and runs `daemon-reload`. The files are deleted also when `disable` fails, and that failure is reported after the reload. Without a unit file it runs no command and succeeds, so `remove` works on a host without systemd.
- `HostTimer` is in the application layer and takes the workspace as an argument. A test of a command replaces it, so no test can reach `systemctl`.

## The pass of the timer and the pass of `watch`

- Both run `Retention.cleanup` for every run of the workspace, not as a dry run. The timer does it through the `cleanup` command, and `watch` calls the service in each cycle ([Run lifecycle](run-lifecycle.md)).
- The timer needs the decision only at the install: the unit exists because the answer was yes. `watch` reads the decision in each cycle.
- Without a decision and with `declined`, nothing removes a store on its own, on either executor. `cleanup` by hand does not read the decision.
- The two differ in their environment. The timer has the environment of the systemd user manager. `watch` has the environment of the shell that started it, so it is the way for the Modal runs of an operator whose token is only in the environment.
