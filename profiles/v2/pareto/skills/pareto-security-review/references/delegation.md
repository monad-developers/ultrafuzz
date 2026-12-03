# Start, wait for and close a subagent

The coordinator prompt says which task to launch and when. This page says how
to launch one task on each harness. Use the section of the harness that runs
this session; `harness` in the `[runtime]` section of the review configuration
names it. Every task is one fresh subagent that receives the complete rendered
task prompt and nothing else. The task name is a run-local label: keep a note
of which subagent has which label. A subagent never starts another subagent.

## OpenCode

Start each task with one call of the `task` tool, with `subagent_type` set to
`general` and the complete rendered task prompt as the prompt. The call returns
when the subagent has finished: wait for its result before you judge the task.
To run tasks at the same time, make their `task` calls together, within the
configured concurrency.

## Claude Code

Start each task with one call of the `Agent` tool, with `subagent_type` set to
`general-purpose` and the complete rendered task prompt as the prompt. Always
set the subagent type. The subagent must start with a fresh context: never fork
this session, because a fork carries the whole coordinator conversation into
the task. Run the subagent in the foreground and wait for its result; do not
run it in the background. To run tasks at the same time, send their `Agent`
calls in one message. At most 20 subagents can be open at once.

## Codex

Start each task with `spawn_agent` and the complete rendered task prompt. Then
call `wait_agent` until that agent has finished, and read its result. Then call
`close_agent` for every finished agent, also for one that failed. An agent that
is not closed keeps one of the 20 agent threads, and a later `spawn_agent` is
refused when all threads are in use. To run tasks at the same time, spawn them
first and wait for them after, with at most 20 agents open at once.
