---
task_id: <TASK-ID>
worker: <worker-id>
status: Running        # Running | WaitingForHuman | Blocked | Completed | Failed
updated: <ISO-8601 time>
---

# Handoff: <TASK-ID>

> Written only by this Worker, then registered with `agent-tmux task handoff`. Rewrite it each time; do not append history. Keep it short: no secrets, no raw logs, no transcript. The task state itself lives in `agent-tmux`; `status` here mirrors it for a human reader.

## findings

- <verified fact or result, with a file, command, or link that shows it>

## decisions

- **approved:** <decision the human or the Manager confirmed>
- **proposed:** <change to shared scope or a contract that still needs approval>

## blockers

- <what stops progress, or "none">

## pending_human

- <question or approval only the human can give, or "none">

## artifacts

- `<path to a spec, plan, report, branch, or PR>`

## strategy

<The skills used. Name any skill that was missing or did not fit, and any change from the brief.>

## next_action

<One line: what happens next, and who does it.>
