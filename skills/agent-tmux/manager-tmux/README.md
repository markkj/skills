# manager-tmux architecture

How the Manager, the Workers, and the `agent-tmux` CLI fit together. The rules each session follows are in [`SKILL.md`](SKILL.md) and [`../worker-tmux/SKILL.md`](../worker-tmux/SKILL.md). This file explains the parts and why they are built this way.

## Goal

One person runs several related tasks at once in Claude Code. One Manager session tracks the group, and each Worker runs in its own session and tmux window. The person can talk to any session directly. Nobody copies messages between windows.

Each group stands alone. There is no registry above Managers, no background service, and no autonomous loop.

## Parts

| Part | What it is | Owns |
|------|------------|------|
| `manager-tmux` skill | The Manager session's rules | Splitting work, briefs, routing messages, asking the human, closing tasks |
| `worker-tmux` skill | Each Worker session's rules | Doing one task with the chosen skills, its handoff, reporting |
| `scripts/agent-tmux` | A small Node CLI with no packages | Every change to shared state, every message, every window |
| Plugin hooks | `Stop` and `UserPromptSubmit` call `agent-tmux hook` | Marking a session idle or busy, delivering queued messages |
| tmux | One session per group, `agent-<group>`, with one window per member | Running the Claude Code processes |

```mermaid
flowchart LR
  H[Human] <--> M[Manager window<br/>manager-tmux]
  H <-.direct talk.-> W1[Worker window<br/>worker-tmux]
  H <-.direct talk.-> W2[Worker window<br/>worker-tmux]
  M --> CLI[agent-tmux CLI]
  W1 --> CLI
  W2 --> CLI
  HK[Stop / UserPromptSubmit hooks] --> CLI
  CLI --> RT[(Local runtime folder<br/>state, messages, checkpoint)]
  CLI --> TX[tmux<br/>open, resume, deliver]
  M --> PP[(Project Path group folder<br/>group.md, briefs, handoffs)]
  W1 --> PP
  W2 --> PP
```

The agents decide what to do. The CLI only checks and stores. It refuses a change from a session that does not own the task, a move to a state that is not allowed, a start before dependencies are done, and an update based on an old revision.

## Where data lives

A group lives in two places, split by who reads it and how often it changes.

```text
$PROJECT_PATH/<project>/groups/<group>/          synced with your notes; a person reads it
  group.md                goal, scope, confirmed shared decisions
  workers/
    <worker>-brief.md     written by the Manager
    <worker>-<task>-handoff.md   written by that Worker
  artifacts/tools/<name>/ a tool shared by several tasks
  archive/decisions.md    decisions only closed tasks used

~/.claude/markkj/agent-tmux/groups/<project>-<group>-<hash>/   local only; never synced
  state.json              members, sessions, live tasks in full, closed tasks as one line
  messages/<id>.json      messages still waiting
  messages/archive/       acked messages, kept 7 days so a retried send is still seen as a repeat
  checkpoint/             manifest.json, manifest.last-good.json, state.last-good.json
  archive/tasks/<id>.json full record of each closed task
  .lock, .msglock, .recover, .deliver-<id>   lock folders
  hook-errors.log
```

- **Why split it:** runtime files change every few seconds. Synced through git or a cloud service, they would cause constant changes, lock folders showing up on other machines, and "conflicted copy" files of `state.json`.
- **The `<hash>`** comes from the full group path, so two groups with the same names in different Project Paths never share a folder.
- **`$AT status`** prints the local folder as `runtime`. `AGENT_TMUX_STATE_DIR` replaces the whole `groups` root, and `CLAUDE_CONFIG_DIR` moves `~/.claude`.
- **Older groups** kept runtime files in the Project Path. The first command that loads such a group moves them to the local folder once.
- **A task's own record** stays where it always was, `$PROJECT_PATH/<project>/<WORK_ID>/task-*.md`, and is the source of truth for its workflow status. A task-specific tool goes next to it in `<WORK_ID>/tools/<name>/`.

## Writes are safe

- Every change runs under the group lock. It reads the state, checks it, changes it, then writes it.
- A file is written to a temp file, flushed to disk, then renamed over the old one, so a crash never leaves half a file.
- Each change can carry `--key`. A second call with the same key returns the first result and changes nothing.
- After every committed change, the checkpoint is written again and the previous good copy is kept.

## Tasks

```mermaid
stateDiagram-v2
  [*] --> Pending: registered, dependency open
  [*] --> Ready: registered, no open dependency
  Pending --> Ready: dependencies Completed
  Ready --> Running: Worker starts
  Running --> WaitingForHuman: gate or question
  WaitingForHuman --> Ready
  WaitingForHuman --> Running
  Running --> Blocked
  Blocked --> Ready
  Running --> Failed
  Failed --> Ready: retry (Manager)
  Running --> Completed: Manager, after the human approves, handoff on disk
  Running --> RecoveryPending: window lost while Running
  RecoveryPending --> Ready
  RecoveryPending --> Running
  Completed --> Closed: task close
```

- These are orchestration states only. The task's ledger keeps its own workflow status, and `status` shows both side by side.
- A Worker claims it is done with `task handoff --done`. That also sends `task-done` to the Manager. Only the Manager sets `Completed`, after the human approves.
- `task close` keeps one line in the state and moves the full record to `archive/tasks/`. Tasks that depend on it still see `Completed`.

## Messages

```mermaid
stateDiagram-v2
  [*] --> pending: send / broadcast (saved first)
  pending --> sending: recipient ready
  sending --> input_sent: typed into the pane
  pending --> input_sent: added to the next prompt
  input_sent --> archived: ack
  archived --> [*]: pruned after 7 days
```

Each message is saved before anything is delivered. Delivery follows these rules:

| Recipient window | What happens |
|------------------|--------------|
| Nobody is looking, the last turn ended, and the input box is empty | A pointer line is typed in. The message itself comes with that prompt |
| Someone is looking at it | A tmux notice shows, and the message is added to that person's next prompt there |
| Busy, typed text in the box, or anything unclear | Stays queued |

- **When delivery is tried again:** when a turn ends (the `Stop` hook), at the next prompt (`UserPromptSubmit`), when the human switches windows (a tmux hook), and on `start`.
- **"Nobody is looking":** `#{window_active_clients}` is 0.
- **"Input box is empty":** the last line starting with `❯` plus a no-break space has nothing after it except dim text. Claude Code draws suggested replies and context chips dim, so they do not count as typed.
- **Why a pointer line:** text is typed with `send-keys -l`, and Enter is sent as a separate key. Only a short pointer line is ever typed. The message body never goes through the keyboard.
- **Acks:** an `ack` moves the message out of the live folder at once. Inbox, delivery, recovery and checkpoints only read what still waits. Archived messages older than 7 days are deleted (`AGENT_TMUX_ARCHIVE_DAYS`).
- **Recipients:** each recipient gets its own message, even from a broadcast, so each acks on its own.
- **Bodies are data:** they reach the recipient labeled as coming from another session, not as the human's words. No message can lift an approval gate.

## Sessions and windows

| Command | Does |
|---------|------|
| `start` | Opens or recovers the group: the Manager, plus each Worker that has a session and a live task |
| `start --adopt-session <id>` | Moves the current conversation into the Manager window. The window waits for the original Claude process to exit, then runs `claude --resume <id>` with the plugin on (the same `--settings` as `claude-kj`) |
| `open --id <member>` | Opens one member's window, or reuses it if it is already live |
| `recover --dry-run` | Shows what `start` would do, and changes nothing |

- **Identity:** each window's start command carries the session id it was launched with. A live window counts as a member's only if that id matches. A window with the right name but a different process is never taken over.
- **Saved before launch:** a member's session id is saved before tmux runs anything. Claude Code writes its transcript only after the first turn, so a session with a transcript is resumed with `--resume`, and one without starts fresh with the same id.
- **Window variables:** `AGENT_TMUX_GROUP`, `AGENT_TMUX_ID`, `AGENT_TMUX_BIN`. The hooks read them, so they do nothing outside a group window.
- **Failed launches:** a launch that dies at once is reported as `unavailable` with the command to try by hand. A launch that fails after an adopt wait marks the member `unavailable`.
- **Retiring:** closing a Worker's last task closes its window and marks it `retired`. Its session id stays, so `open` resumes it with full history, and `start` leaves it alone.

## Recovery

After a tmux crash or a reboot, the disk still holds the runtime folder. `start` then:

1. Takes the `.recover` lock. A broken `state.json` is restored from `checkpoint/state.last-good.json`, and the broken copy is kept.
2. Reuses live windows, resumes lost ones with `--resume`, and reports any it cannot bring back, with the reason.
3. Moves a `Running` task whose window was lost to `RecoveryPending`. Its Worker checks what actually happened before anything is retried.
4. Lists messages left at `sending` as uncertain and never types them again by itself. Messages already shown are shown again in the next prompt, which is safe because each id is acked once.
5. Delivers whatever was queued.

Running `start` again changes nothing. Recovering one group does not touch another.

## Module map

| File | Job |
|------|-----|
| `scripts/agent-tmux` | Shell entry point |
| `agent-tmux-lib/cli.js` | Parses arguments, routes commands, prints one JSON line |
| `agent-tmux-lib/paths.js` | Works out the local runtime folder, moves old groups over |
| `agent-tmux-lib/store.js` | Lock folders, atomic writes, errors |
| `agent-tmux-lib/state.js` | Members, tasks, transitions, dependency checks, close |
| `agent-tmux-lib/messages.js` | Send, broadcast, readiness, delivery, ack, archive |
| `agent-tmux-lib/tmux.js` | Pane info, opening windows, input box check, typing, notices |
| `agent-tmux-lib/recover.js` | Start, open, adopt, recover |
| `agent-tmux-lib/checkpoint.js` | Recovery manifest and last good copies |
| `agent-tmux-lib/close.js` | Close out: archive, retire the window, the `/compact` hint |
| `agent-tmux-lib/hook.js` | What the `Stop` and `UserPromptSubmit` hooks run |

## Tests

| Test | Covers |
|------|--------|
| `scripts/tests/agent-tmux-state_test.sh` | Ownership, transitions, dependencies, stale revisions, repeated keys, path limits, 20 parallel writes, a corrupt state file, close, ack and archive, the runtime folder split, moving an old group |
| `scripts/tests/agent-tmux-tmux_test.sh` | Delivery, busy and typed-input queuing, dim suggestions, broadcast, kill-server recovery, failed launches, a second `start`, retiring a window |
| `scripts/tests/agent-tmux-adopt_test.sh` | Moving the current conversation into the Manager window, and each refusal |

The tmux tests use their own tmux server (`AGENT_TMUX_SOCKET`), their own state root (`AGENT_TMUX_STATE_DIR`), and a fake `claude` (`AGENT_TMUX_CLAUDE`), so they never touch your real sessions.

## Limits

- A group's live state is on one machine. Another machine sees the briefs and handoffs through sync, but not the live state.
- No background polling. Delivery runs at turn ends, at prompts, on window switches, and on `start`.
- A turn that was running when the machine went down cannot be brought back. Its task waits in `RecoveryPending` to be checked.
- Message bodies over 2,000 characters are refused. Send a file path instead.
