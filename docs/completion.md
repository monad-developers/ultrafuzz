# Completion and timeouts

This page describes when a run ends, what the runner does when the report is missing, and what the outcome fields mean.

The timeout covers source setup in the worker, the harness, the continuation and the export. It starts when the worker is started, after the image build and the upload. The minimum is one hour and the maximum is 24 hours. On Modal a run gets 86,100 seconds at most. The first harness call must end 30 minutes before the deadline. The continuation must end 10 minutes before it. At the deadline the optional workspace export stops; the run record lists what was skipped.

If the harness exits without a nonempty `report.md`, Ultrafuzz sends one continuation message to the same harness session. It does this only when a session ID exists, the run was not cancelled, and at least five minutes remain for it. The message asks the agent to finish its task and write the report. There is no manual resume command.

`cancel` asks the worker to stop. The worker then has five minutes: it stops the optional export of the sessions and of the workspace after 150 seconds, writes its record, and ends itself when the five minutes are over. This also holds for a stop request that arrives during the export. A worker that is still alive after that is killed. On Docker the Docker daemon does this. On Modal a timer in the sandbox does this, and the next `status` or `wait` stops a sandbox that still runs. Each executor also stops a worker that runs past its deadline.

`status: succeeded` means that a nonempty report exists. The report must be a regular file: a `report.md` that is a link is not a report, and the continuation message says so. `end` and `exit_code` describe the execution separately, so a cancelled run can still have a report. When the worker wrote its completion record, `end` is what the worker recorded: a `cancel` that came after the worker ended does not change it. A worker that ended without a record before the `cancel` is still recorded as `cancelled`. After a continuation they describe the second harness call; `continuation.initial_end` and `continuation.initial_exit_code` keep the outcome of the first one. A run with missing usage data can still succeed.

The OpenCode task guard is a temporary workaround for empty or truncated subagent results. It continues the affected subagent at most two times and then reports a failure. A unit test with a fake client covers this rule. No test loads the guard into OpenCode; the five real runs did. See [upstream issue 52378](https://github.com/anomalyco/opencode/issues/52378) and [upstream issue 59051](https://github.com/anomalyco/opencode/issues/59051).

For comparable experiments, the automatic continuation is the only extra message. Operator prompts, extra continuations, handed-over files or raised limits change the experiment. The runner does not check this.
