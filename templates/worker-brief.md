---
task_id: <TASK-ID>
worker: <worker-id>
parent: <parent member id; the Manager for a top-level task>
parent_task: <parent TASK-ID; empty for a top-level task>
group: <group path>
written: <ISO-8601 time>
---

# Brief: <TASK-ID>

> Written by the Manager, or by the parent Worker for a child task, and registered with `agent-tmux task brief` (a child's brief comes with `agent-tmux child create`). The Worker reads it and does not edit it. A new assignment gets a new brief.

## goal

<1-3 sentences: what must be true when this task is done.>

## paths

- **task record:** `<task-*.md path, or "minimal: this brief">`
- **repo / worktree:** `<path>`
- **read:** `<files or artifacts the Worker should start from>`

## acceptance

- <criterion the Worker can check>

## depends_on

- `<TASK-ID>` — <the version or handoff time this brief relies on, or "none">

## allowed_writes

- `<paths this Worker may change>` (for a child task: only paths inside its parent's own allowed_writes)
- Its own handoff file: `workers/<worker-id>-<TASK-ID>-handoff.md`
- Task state only through `agent-tmux task ...`

## return

<The artifact the Worker must leave behind, besides the handoff.>

## execution

```yaml
mode: specified        # specified | auto
skills:                # free-form names, in the order to use them; empty when auto
  - <skill-name>
instructions: <free text, e.g. "Investigate first; do not modify production.">
```

## shared decisions

- <only the confirmed group decisions that touch this task>
