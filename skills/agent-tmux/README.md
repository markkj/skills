# agent-tmux

Run several related tasks at once in Claude Code. One Manager session keeps track of the group, and each Worker does one task in its own Claude Code session, in its own tmux window. You can talk to any window directly. Nobody copies text between windows.

This folder holds the two skills. The CLI they share is in `scripts/agent-tmux`.

| Part | What it does | Read |
|------|--------------|------|
| [`manager-tmux`](manager-tmux/SKILL.md) | Starts or recovers a group, proposes who does what, opens Workers, routes messages, asks you for approval, closes tasks | [`SKILL.md`](manager-tmux/SKILL.md) |
| [`worker-tmux`](worker-tmux/SKILL.md) | Reads its brief, does one task with the named skills, writes a handoff, reports back | [`SKILL.md`](worker-tmux/SKILL.md) |
| `scripts/agent-tmux` | A small Node CLI with no packages. Every change to shared state, every message and every window goes through it | `scripts/agent-tmux` with no arguments |

For the full design (data layout, task and message states, recovery, module map, tests), see [`manager-tmux/README.md`](manager-tmux/README.md).

## Architecture

```mermaid
flowchart TB
  H([Human])

  subgraph TMUX["tmux session agent-&lt;group&gt;"]
    direction LR
    M["Manager window<br/>Claude Code + manager-tmux"]
    W1["Worker window<br/>Claude Code + worker-tmux"]
    W2["Worker window<br/>Claude Code + worker-tmux"]
    S["Setup Worker window<br/>(only for Work Setup)"]
  end

  subgraph PLUGIN["markkj-skills plugin"]
    HK["Stop / UserPromptSubmit hooks<br/>run agent-tmux hook"]
  end

  subgraph CLI["scripts/agent-tmux (Node CLI)"]
    direction TB
    C["cli.js<br/>parse, route, one JSON line"]
    ST["state.js<br/>members, tasks, rules"]
    MS["messages.js<br/>send, deliver, ack, retention"]
    AP["approvals.js + outbox.js<br/>human approvals, committed notices"]
    DB["dashboard.js<br/>local server for the button"]
    RC["recover.js<br/>start, open, resume"]
    TX["tmux.js<br/>windows, typing, notices"]
    STO["store.js + paths.js<br/>locks, atomic writes, folders"]
    C --> ST & MS & RC & AP & DB
    AP --> ST
    DB --> AP
    MS --> TX
    RC --> TX
    ST & MS & RC --> STO
  end

  RT[("Local runtime folder<br/>~/.claude/markkj/agent-tmux/groups/…<br/>state.json (with approvals and outbox), messages/, checkpoint/")]
  BR["Browser dashboard<br/>127.0.0.1, token in URL fragment"]
  PP[("Project Path group folder (synced)<br/>group.md, briefs, handoffs")]
  LG[("Task ledgers<br/>&lt;WORK_ID&gt;/task-*.md")]

  H <--> M
  H -->|open agent status| BR
  BR <-->|approve or reject a request| DB
  H <-.talk directly.-> W1
  H <-.talk directly.-> W2
  M & W1 & W2 & S -->|every shared change| C
  HK --> C
  STO --> RT
  TX -->|open window, type pointer line| TMUX
  M -->|briefs, group.md| PP
  W1 & W2 -->|handoffs| PP
  W1 & W2 -->|workflow status| LG
```

What to take from it:

- **The agents decide. The CLI only checks and stores.** It refuses a change from a session that does not own the task, a move to a state that is not allowed, a start before dependencies are done, and an update based on an old revision.
- **Two kinds of storage.** Fast-changing runtime files stay on this machine and are never synced. What a person reads (group goal, briefs, handoffs) lives in the Project Path and syncs with your notes.
- **The task ledger stays the source of truth** for each task's workflow status. Group state only tracks orchestration: who runs what, and in which state.
- **No background loop.** Hooks deliver queued messages when a turn ends, at the next prompt, and when you switch windows. The dashboard polls only while its tab is visible, and calls no model.
- **The Manager is not a relay.** Child starts, approval requests and decisions show in the dashboard and in state. The Manager hears about top-level completion, shared decisions and blockers.
- **Each group stands alone.** There is no registry above Managers.

## A task from start to finish

```mermaid
sequenceDiagram
  actor H as Human
  participant M as Manager
  participant CLI as agent-tmux
  participant W as Worker
  H->>M: add DATA-123, use workflow-high
  M->>H: proposed split
  H->>M: approve, dispatch
  M->>CLI: member add, task register, brief
  CLI->>W: open window, resume or start session
  W->>CLI: task update Running
  W-->>H: human gates inside the workflow
  W->>CLI: task handoff --done
  CLI->>M: task-done message
  M->>H: ask to approve Completed
  H->>M: approve
  M->>CLI: task update Completed, task close
  CLI->>W: retire window (session kept)
```

## Messages

```mermaid
flowchart LR
  A[Sender] -->|send / broadcast| Q[(saved as pending)]
  Q --> R{Recipient window}
  R -->|nobody looking, idle, empty input| P[type a short pointer line]
  R -->|someone looking| N[tmux notice, added to next prompt]
  R -->|busy or unclear| Q
  P & N --> K[recipient acts, then acks]
  K --> AR[(newest 30 archived; a keyed tombstone stays)]
```

- A message is saved before anything is delivered. Only a short pointer line is ever typed. The body never goes through the keyboard.
- Bodies reach the recipient labeled as data from another session, not as your words. No message can lift an approval gate.
- A message stuck in `sending` after a crash is reported as uncertain and is never typed again by itself.
- A retried send with the same key is a repeat for the life of the group, even after the archive is pruned. The same key with different content is refused.

## Approvals and the dashboard

A child's start, and the coding-plan diagram inside a group, can be approved from the **open agent status** dashboard instead of the child's window. Both ways stay. Other gates (open questions, review calls, production changes) stay in their window.

```mermaid
sequenceDiagram
  participant W as Worker
  participant C as agent-tmux
  participant S as state.json
  participant U as Dashboard
  actor H as Human
  W->>C: approval request
  C->>S: pending + WaitingForHuman
  U->>C: list, preview
  H->>U: approve what is shown
  U->>C: decide id + version + digest
  C->>S: decision + outbox event, one write
  C->>W: approval-decision message (pointer only)
  W->>C: approval get, approval consume
  W->>W: resume that one gate
```

The dashboard runs on `127.0.0.1` with a one-time token and closes itself after 15 idle minutes. It keeps other sites and machines out. It cannot tell you from other code running as your user. See [`manager-tmux/README.md`](manager-tmux/README.md#dashboard) for the routes, headers and limits.

## Quick start

1. Run `claude-kj`, then `/manager-tmux`. Give it a project name and a group name.
2. Type `/exit`, then `tmux attach -t agent-<group>`. The same conversation carries on in the Manager window.
3. Add tickets in plain words, approve the split, then say `dispatch`.
4. Switch to any Worker window to talk with it. Go back to the Manager and say `status`.

After a crash or a reboot, this reopens the group. Running it again is safe:

```sh
scripts/agent-tmux start --group "$PROJECT_PATH/<PROJECT_NAME>/groups/<group>"
```
