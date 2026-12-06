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
  state.json              members, sessions, live tasks in full, closed tasks as one line,
                          live approval records, the outbox of notices not sent yet
  messages/<id>.json      messages still waiting
  messages/archive/       the newest acked messages (30 by default)
  messages/dedup/<id>.json  one small tombstone per acked keyed message, kept for the life of the group
  messages/quarantine/    live message files that did not parse, moved aside by recover
  checkpoint/             manifest.json, manifest.last-good.json, state.last-good.json,
                          state.pre-approvals.json (the file as it was before its first v0.4 write)
  archive/tasks/<id>.json full record of each closed task, with its approval history
  dashboard/<id>.json     one descriptor per running dashboard server (mode 0600)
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
- A lock folder holds an owner line: pid, a random token, and the time. A live owner is never pushed out, however long it holds the lock. The caller waits, then fails with `locked`. A dead owner's lock is taken over only after the same owner line is read twice. The lock is moved aside before it is deleted, so a newer owner is put back. A reused pid counts as alive and is waited for.
- A lock is released only while it still carries its holder's token. Taking a lock this process already holds fails with `lock_nested` instead of hanging.
- A file is written to a temp file with a random name, created exclusively and flushed to disk, then renamed over the old one, so a crash never leaves half a file. A failed write removes its temp file.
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
- A Worker claims it is done with `task handoff --done`. The same state write queues `task-done` for its direct parent in the outbox (the Manager for a top-level task). Only the Manager sets `Completed` of a top-level task, after the human approves; a child's `Completed` is its parent's call.
- `task close` keeps one line in the state and moves the full record to `archive/tasks/`. Tasks that depend on it still see `Completed`.

## Messages

```mermaid
stateDiagram-v2
  [*] --> pending: send / broadcast (saved first)
  pending --> sending: recipient ready
  sending --> input_sent: typed into the pane
  pending --> input_sent: added to the next prompt
  input_sent --> archived: ack (archive, tombstone, then remove)
  archived --> tombstone: pruned past the newest 30
  tombstone --> [*]: kept for the life of the group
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
- **Acks:** an `ack` writes the archive copy, then a tombstone for a keyed message, then removes the live file, then prunes. A crash between steps is finished by the next delivery or `recover`: a live file beside an acked copy with the same id and recipient is removed. Inbox, delivery, recovery and checkpoints only read what still waits.
- **Retention by count:** the archive keeps the newest `AGENT_TMUX_ARCHIVE_MAX_MESSAGES` acked messages (default 30, any whole number from 0 to 100000), newest `acked_at` first, ties by id. A bad value is refused before anything is pruned. Files that do not parse, are not regular, or are not acked are reported and left alone. `AGENT_TMUX_ARCHIVE_DAYS` is ignored, with one warning per group. `agent-tmux message prune [--dry-run]` runs the same pass by hand.
- **Keys:** a keyed message's id comes from its key and recipient, as before. Its tombstone keeps a fingerprint of sender, recipient, type, task, reply-to, body and artifact. The same key with the same content returns `repeated: true`; with other content it fails with `idempotency_conflict`. An unkeyed message may be forgotten after pruning; its ack then returns `unknown_message`, and nothing is replayed.
- **The delivery race:** delivery claims only messages still `pending`, checks the pane again right before typing, and never moves a message the prompt hook already showed back to `pending`. A failed Enter after the text went in leaves the message `sending` (uncertain), never typed again by itself.
- **Prompt budget:** the prompt hook adds at most 10 messages and 12,000 bytes, oldest first. A message too big for the budget comes as a pointer with its id. The rest wait for the next prompt, and a line says how many.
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
4. Finishes half-done acks, moves live message files that do not parse to `messages/quarantine/`, lists messages left at `sending` as uncertain and never types them again by itself. Messages already shown are shown again in the next prompt, which is safe because each id is acked once.
5. Sends what the outbox still holds, then delivers whatever was queued. It lists approvals still waiting.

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
| `agent-tmux-lib/approvals.js` | Structured approvals: request, list, get, decide, consume, artifact checks |
| `agent-tmux-lib/outbox.js` | Sends notices a state change committed, at most once per key |
| `agent-tmux-lib/dashboard.js` | The local dashboard server: routes, token, lifetime |
| `agent-tmux-lib/dashboard-ui/` | The dashboard page, its script and its styles |
| `agent-tmux-lib/faults.js` | Crash points that only an in-process test can arm |

## Tests

| Test | Covers |
|------|--------|
| `scripts/tests/agent-tmux-state_test.sh` | Ownership, transitions, dependencies, stale revisions, repeated keys, path limits, 20 parallel writes, a corrupt state file, close, ack and archive, the runtime folder split, moving an old group |
| `scripts/tests/agent-tmux-tmux_test.sh` | Delivery, busy and typed-input queuing, dim suggestions, broadcast, kill-server recovery, failed launches, a second `start`, retiring a window |
| `scripts/tests/agent-tmux-adopt_test.sh` | Moving the current conversation into the Manager window, and each refusal |
| `scripts/tests/agent-tmux-approvals_test.sh` | End to end with real tmux: request, dashboard, reject, re-request, approve, owner told and resuming on a receipt, the Manager never told, outbox replay on `start`, count retention, a plain session untouched |
| `scripts/tests/agent-tmux-browser_test.sh` | The dashboard in headless Chrome under its CSP (skips without Chrome) |
| `scripts/tests/agent-tmux-unit_test.sh` | The node:test suites in `scripts/tests/unit/`: locks and atomic writes (S01-S07), messages and retention (M01-M15), approvals (A01-A18), the dashboard API and UI (U01-U11), notices (N01-N04), recovery (R02-R04) |
| `scripts/test-coverage.sh` | Runs the suites with V8 coverage on every Node process and checks the thresholds |

The tmux tests use their own tmux server (`AGENT_TMUX_SOCKET`), their own state root (`AGENT_TMUX_STATE_DIR`), and a fake `claude` (`AGENT_TMUX_CLAUDE`), so they never touch your real sessions.

## Limits

- A group's live state is on one machine. Another machine sees the briefs and handoffs through sync, but not the live state.
- No background polling. Delivery runs at turn ends, at prompts, on window switches, and on `start`.
- A turn that was running when the machine went down cannot be brought back. Its task waits in `RecoveryPending` to be checked.
- Message bodies over 2,000 characters are refused. Send a file path instead.
- The dashboard proves nothing about who clicked. Code running as your user can read its token or run the CLI as `human`. It keeps other sites and other machines out; it is not a lock against you.
- An artifact cannot be locked against edits by your own user. Its digest is checked when the human decides and again when the owner consumes the grant. Read it again right before you act on it.
- The band's approval count is read at turn boundaries, so it can be a turn old. The dashboard is the live view.

## Structured approvals

Two kinds only: `child-start` (a child's brief) and `artifact-confirm` (an explicit binary gate, today the coding-plan diagram). Other human gates stay in the window that asked.

```mermaid
stateDiagram-v2
  [*] --> pending: approval request
  pending --> approved: human approves
  pending --> rejected: human rejects
  pending --> invalidated: rebrief, retry, drop, close, newer artifact
  approved --> consumed: owner consumes
  approved --> invalidated
  rejected --> [*]
  invalidated --> [*]
  consumed --> [*]
```

```sh
agent-tmux approval request --task T --kind child-start --gate-key G --artifact /path --summary TEXT --key K
agent-tmux approval list --pending [--for MEMBER]
agent-tmux approval get --id APR
agent-tmux approval decide --id APR --decision approve --expected-version 1 --as human --key K
agent-tmux approval decide --id APR --decision reject --expected-version 1 --reason TEXT --as human --key K
agent-tmux approval consume --id APR --gate-key G --expected-version 2 --key K
```

- **Binding:** each record names its owner, task, gate key, the task's gate version, and the SHA-256 of the artifact's bytes. Decide and consume check all of them again under the lock. A changed or deleted artifact fails with `artifact_changed`.
- **Who:** the task's owner asks; a parent may ask for its own child's start. Only `human` decides. Only the owner consumes. Errors: `human_only`, `not_owner`, `unknown_approval`, `stale_approval`, `artifact_changed`, `bad_transition`, `bad_artifact`, `approval_conflict`, `approval_required`.
- **Artifacts:** a regular text file up to 256 KiB, whose real path is inside the group folder (`child-start`) or the project folder (`artifact-confirm`). Symlinks out of that root, binary files and missing files are refused. A larger file means asking the human in the window instead.
- **Gate version:** a new brief, a retry, a drop or a close moves it on and invalidates open grants. A progress update does not.
- **Child start:** `task update --status Running` on a child checks that its grant is still approved or consumed, on the same gate version and brief bytes. The direct `task approve --as human` still works when there is no request; with one open, it must name `--approval-id` and `--expected-version` and goes through the same checks.
- **Notices:** the decision and an outbox event are written together. The event becomes an `approval-decision` message to the owner only. The message is a pointer: the owner runs `approval get` and trusts the record. The Manager is not told.
- **History:** closing or dropping a task moves its approval records into `archive/tasks/<id>.json`.

## Outbox

A state change that must tell someone writes the notice into `state.json` in the same write: an approval decision, and `task handoff --done`. Sending happens after the lock is released, with the event's stable key, and the event is removed only after the message exists. A crash before the send leaves the event; a crash after it makes the retry a keyed repeat. `deliver`, `start`, and the prompt and stop hooks send up to 20 at a time. A failed send keeps the event with its reason, shown in the dashboard. Nothing retries in the background.

## Dashboard

The **open agent status** button runs `agent-tmux dashboard --no-open`, which starts a small Node server for this group and prints its URL. The button opens it with `open` or `xdg-open`. If the server does not start, the read-only page (`agent-tmux view`) opens instead. The **static view** button opens the read-only page directly.

```mermaid
flowchart LR
  B[Band button] -->|agent-tmux dashboard| S[Node server on 127.0.0.1:port]
  S -->|URL with #token=| B
  B -->|open URL| BR[Browser]
  BR -->|Bearer token| S
  S -->|read| ST[(state.json, messages)]
  S -->|approve / reject only| AP[approvals.decide + outbox]
```

- **Where:** `127.0.0.1` on a free port, one server per press, scoped to the group it started for. No daemon, no global server, nothing started by an ordinary prompt or hook.
- **Lifetime:** it stops after 15 minutes without an authenticated request, after 8 hours in any case, or on SIGTERM. It removes its descriptor only if the descriptor is its own.
- **Access:** a 32-byte random token, in the URL fragment only (never in a query or a log). The page moves it to tab storage and clears it from the address bar. Every API call sends `Authorization: Bearer`. The Host header must be `127.0.0.1:<port>`. A decision also needs the exact Origin, JSON, and at most 16 KiB.
- **Routes:** `GET /`, `GET /assets/app.js`, `GET /assets/app.css`, `GET /api/health`, `GET /api/snapshot`, `GET /api/approvals/:id`, `POST /api/approvals/:id/decision`. Anything else is 404. Answers: 401 no token, 403 wrong host or origin, 404 unknown, 409 stale or conflict, 413 too big, 422 invalid, 500 internal, with no path or secret in the body.
- **Headers:** `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `nosniff`, `no-store`, `no-referrer`. No CORS.
- **Page:** every value is set as text, never as HTML. It refreshes every 2 seconds while visible, never two requests at once, backs off 2/4/8/16/30 seconds on errors, keeps the last good view, and marks it stale. A decision needs a pick, a second confirm click, and the version and digest the human saw. On a conflict it loads the latest and asks again. There is no batch approve.
- **Model calls:** none. Neither the server nor the page calls a model.

## Migration and rollback

- **Upgrade:** nothing to run. A v0.3 `state.json` reads with no approvals and no outbox. The first write saves the original to `checkpoint/state.pre-approvals.json`, then adds the fields. The read-only view never writes. A future `approval_schema` fails with `bad_schema` and changes nothing.
- **Existing archives:** the first prune writes a tombstone for every keyed archived message before it deletes any, so old keys stay deduplicated.
- **Rollback:** stop any dashboard (close its tab and wait, or `kill` the pid it printed). Before real use, reverting the branch is enough. After real use, resolve or note pending approvals and outbox events first (`approval list --pending`, `status`). v0.3 ignores those fields and would not send the outbox. Restore `checkpoint/state.pre-approvals.json` only with the human's say-so, and never over live task changes.
