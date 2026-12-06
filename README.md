# markkj-skills

A Claude Code plugin for artifact-driven work. Each skill does one job: capture a task, clarify it, write a spec, a design or a plan, then verify and review the result. Stages are optional. The task record in your Project Path folder is what one stage hands to the next.

The plugin also tracks each task: a band above the prompt shows the task and current step, and a report shows tokens and estimated cost per task and per step.

> [!WARNING]
> Most of this repo was built by vibe coding: written quickly with an AI agent and checked mainly by its own tests, not by careful human review. Use it at your own risk. Read the hooks and scripts before you install them. The installer changes your Claude Code plugin settings, edits your shell rc file, and deletes old skill copies in `~/.claude/skills`. The cost numbers are estimates, not a bill.

## Requirements

- Claude Code
- Node.js 18 or newer (the hooks run on Node)
- git
- macOS or Linux

## Install

Clone the repo, then run the one installer from it. Run it again after `git pull` to pick up new skills, then restart Claude Code or run `/reload-plugins`.

### Per session (default)

```sh
./scripts/install.sh
source ~/.zshrc   # or open a new shell
```

The plugin stays off until you start a session with `claude-kj`. A session cannot turn it on after it starts, so pick `claude-kj` when you open the session. If an older install left the plugin on in every session, this run turns it off. `--per-session` still works and does the same thing.

Windows opened by `/manager-tmux` turn the plugin on by themselves, so workers get the skills even though plain `claude` does not.

### On in every session

```sh
./scripts/install.sh --global
```

### Also link CLAUDE.md (optional)

Add `--center` to either command to link this repo's [`CLAUDE.md`](CLAUDE.md) to `~/.claude/CLAUDE.md`. See [Optional: CLAUDE.md](#optional-claudemd).

### What the installer does

| Step | Command it runs | Default | `--global` |
|------|-----------------|:-------------:|:---------------:|
| 0. Check `~/.claude/CLAUDE.md` (only with `--center`) | stops before any change if that file exists and is not a link to this repo | | |
| 1. Add this repo as a plugin source | `claude plugin marketplace add ./`, or `marketplace update` when already added | ✓ | ✓ |
| 2. Install or update the plugin | `claude plugin install markkj-skills@markkj-skills`, then `claude plugin update` | ✓ | ✓ |
| 3. Remove old skill copies | deletes a folder in `~/.claude/skills` only when it holds the `.markkj-skills-installed` marker and its name is a skill in this repo; other marked folders are kept, listed once, and have the marker removed | ✓ | ✓ |
| 4. Turn the plugin off or on in your user settings | default: `claude plugin disable --scope user markkj-skills@markkj-skills`; `--global`: `claude plugin enable --scope user …` | off | on |
| 5. Add the `claude-kj` alias | writes one block to `~/.zshrc` (or `~/.bashrc`) | ✓ | |
| 6. Link `CLAUDE.md` (only with `--center`) | `~/.claude/CLAUDE.md` -> this repo's `CLAUDE.md` | | |

Step 3 is there because the old `link-skills.sh` copied skills into `~/.claude/skills`. Those copies loaded beside the plugin, so every skill showed up twice, even with the plugin off. Folders without the marker, such as skills from other packs, are left alone.

The alias in step 5 sits between two marker lines:

```sh
# >>> markkj-skills claude-kj >>>
alias claude-kj='claude --settings '"'"'{"enabledPlugins":{"markkj-skills@markkj-skills":true}}'"'"''
# <<< markkj-skills claude-kj <<<
```

`--settings` turns the plugin on for that one session only. Your saved settings keep it off.

After a default install:

| You type | You get |
|----------|---------|
| `claude` | A plain session with no markkj skills, hooks or band |
| `claude-kj` | The skills, the band, tracking and the report |

Run the installer again at any time. It updates the marketplace instead of adding it twice, and replaces the alias block instead of adding another one.

### Update

The plugin is read straight from this folder. Pull the repo, then run `/reload-plugins` in an open session, or start a new one.

### Uninstall

```sh
claude plugin uninstall markkj-skills@markkj-skills
claude plugin marketplace remove markkj-skills
```

Then delete the lines between `# >>> markkj-skills claude-kj >>>` and `# <<< markkj-skills claude-kj <<<` in your shell rc file.

## Use

Two commands start the workflow:

| Command | What it does |
|---------|--------------|
| `/workflow-loop-fast` | Runs the smallest stage path until there is a result or a step needs you. |
| `/workflow-high` | Runs intake, then waits until you say the task is ready. Then one skill starts. For a clear code change that is `coding-plan`, which shows the test input and output for you to review before any production code. Otherwise it is `design` or a normal plan. |

You can also call any skill by name, for example `/plan` or `/design`. Claude can also pick a skill on its own when your request matches its description.

`problem-decompose` applies to every task. `humanizer` applies whenever Claude writes sentences a person will read, in a file or in chat. The other skills run when a command or you name them.

**Token use:** the skills are not tuned for tokens yet. They can pull in more context than a task needs.

## Manager and Workers (tmux)

Run several related tasks at once. One Manager session keeps track, and each Worker runs in its own Claude Code session in a tmux window. Sessions message each other through the Manager, so you never copy text between windows.

| Command | What it does |
|---------|--------------|
| `/manager-tmux` | Starts or recovers a group, proposes who does what, opens Workers, routes messages, runs Work Setup, and shows status. |
| `/worker-tmux` | Runs inside a Worker window. Reads the brief, does the task with the skills the brief names, and reports back. |
| `scripts/agent-tmux` | The small CLI both skills use for every shared change. Run it with no arguments for its commands. |

### How to use it

1. Run `claude-kj`, then `/manager-tmux`. Give it a project name and a group name. It opens a tmux session called `agent-<group>` whose Manager window takes over this same conversation. Type `/exit`, then `tmux attach -t agent-<group>` (or `tmux switch-client -t agent-<group>` inside tmux). The conversation carries on there.
2. Add tickets in plain words, with skills if you want them: "add DATA-123, use workflow-high, investigate only".
3. Approve the split, then say `dispatch`. Each Worker opens in its own window. In a new folder, answer Claude Code's trust question there first.
4. Switch to a Worker window to talk with it directly. It tells the Manager what changed. Then go back to the Manager and say `status`.

After a crash or a reboot, run this from any shell. Running it again is safe:

```sh
scripts/agent-tmux start --group "$PROJECT_PATH/<PROJECT_NAME>/groups/<group>"
```

It reopens the lost windows, resumes each saved Claude Code session with `--resume`, marks interrupted work `RecoveryPending`, and lists anything it could not confirm. Add `recover --dry-run` instead of `start` to see the plan first.

### How messages are delivered

| The target window | What happens |
|-------------------|--------------|
| Nobody is looking, its turn has ended, and its input box is empty | A pointer line is typed in. The message itself comes with that prompt. |
| You are looking at it | A tmux notice shows, and the message is added to your next prompt there. Nothing is typed over your input. |
| Busy, has typed text, or anything is unclear | Queued. It goes out after the next turn ends, at the next prompt, or when you switch windows. |

Messages are saved before they are delivered, and they count as done only when the recipient acks them. An acked message leaves the inbox at once, so the inbox holds only what still needs action. A repeated send with the same key is ignored for the life of the group. The same key with other content is refused.

### Approvals and the dashboard

The **open agent status** button opens a live dashboard in your browser for the group. It shows the worker tree, tasks, what needs attention, and approvals waiting. There you can approve or reject a child's brief, or a coding-plan diagram, after reading it. You can still say yes in the window that asked. The **static view** button opens the older read-only page.

- It runs only on `127.0.0.1`, with a one-time token, and stops after 15 idle minutes.
- It calls no model, and it cannot decide anything but those two kinds of request.
- The Manager is not told about routine child starts or approvals, so its context stays small.

### When a task is done

After you approve `Completed`, the Manager runs `agent-tmux task close`. That shrinks what the group carries without touching live tasks:

- The task becomes one line in the state. Its full record moves to `archive/tasks/<id>.json`, and `status` lists only live tasks.
- Decisions only that task used move from `group.md` to `archive/decisions.md`.
- A Worker with no live task left has its window closed. Its session is kept, so it can be resumed later.
- The Manager gives you a `/compact` line that keeps the live tasks. Run it in the Manager window when you choose.

### Files

A group lives in two places. Only what a person reads goes in the Project Path, which may be synced. Runtime data stays local and is never synced:

```text
$PROJECT_PATH/<PROJECT_NAME>/groups/<group>/          synced with your notes
  group.md            goal, scope, confirmed shared decisions
  workers/            briefs and handoffs
  archive/decisions.md

~/.claude/markkj/agent-tmux/groups/<project>-<group>-<hash>/   local only
  state.json          live tasks in full, closed tasks as one line
  messages/           messages still waiting; archive/ keeps the newest 30 acked,
                      dedup/ keeps a small tombstone per keyed message
  checkpoint/         recovery manifest and the last good state
  archive/tasks/      full records of closed tasks
```

`agent-tmux status` prints the local folder as `runtime`. Set `AGENT_TMUX_STATE_DIR` to move it. See [`skills/agent-tmux/manager-tmux/README.md`](skills/agent-tmux/manager-tmux/README.md) for the full architecture.

Each task's own `task-*.md` stays where it always was and stays the record of its lifecycle. The templates are [`templates/worker-brief.md`](templates/worker-brief.md) and [`templates/worker-handoff.md`](templates/worker-handoff.md).

### Limits in this version

- There is no background polling. Delivery runs when a turn ends, when a prompt is sent, or when you switch windows. Status updates when you ask.
- A Worker's own skill gates still stop in that Worker's window. A message cannot clear them or stop a running turn.
- Recovery needs the disk to survive. It cannot bring back a turn that was running when the machine went down. That work is marked `RecoveryPending` to be checked.
- No autonomous loop and no registry across groups. Each Manager stands alone.

## Configure

### Project Path

Run this once:

```sh
./scripts/resolve-project-path.sh
```

It prints one folder and saves it in `~/.config/markkj-skills/project-path`. Task folders live there:

```text
$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/
```

If that file is missing and `OBSIDIAN_BASE_VAULT_PATH` points at an existing folder, the script creates `$OBSIDIAN_BASE_VAULT_PATH/Projects` and saves that path. A saved path is never changed.

### Plugin setting

| Setting | Default | What it does |
|---------|---------|--------------|
| `track_turns` | on | Writes `usage.jsonl` and `report.html` after each turn, and shows the band. Change it in the `/plugin` menu. |

### Environment variables

| Variable | Default | What it does |
|----------|---------|--------------|
| `MARKKJ_CONFIG_DIR` | `$XDG_CONFIG_HOME/markkj-skills`, else `~/.config/markkj-skills` | Where the ledger, report, Project Path file and wraps live. |
| `PROJECT_PATH` | the saved Project Path | Overrides the saved Project Path. |
| `MARKKJ_WORKTREE_ROOT` | `~/workspace/working-place` | Where `coding-plan` worktrees live. Tracking reads the task name from this path. |

## Task tracking

The plugin's hooks are [`hooks/claude-hooks.json`](hooks/claude-hooks.json) (Stop, SubagentStop, UserPromptSubmit) and [`hooks/claude-band.json`](hooks/claude-band.json) (the band).

```text
~/.config/markkj-skills/
  project-path
  usage.jsonl     # one row per turn and per subagent run
  report.html     # every task, grouped
  wraps/<skill>.txt
```

**Band.** A line above the prompt reads `markkj · <task> · <step> · open report`. It shows this session only and updates after each turn. The button opens `report.html` in your browser.

**Task.** A turn belongs to the task whose `task-*.md` sits in the working folder or a parent folder. In a `coding-plan` worktree, the task is the work name from the path `<worktree root>/<WORK_NAME>/<repo>`, or from the branch `mark/<WORK_NAME>`.

**Step (action).** The step is the last markkj skill called in the session, through the Skill tool or a slash command. It stays until another markkj skill runs, so a follow-up turn such as "fix that" still counts toward that step. Skills from other plugins do not change it. Neither do `humanizer` and `problem-decompose`, which load on almost every turn. Turns before any markkj skill count as `other`.

**Tokens.** A turn's tokens are the sum of every API call since your last prompt. Subagent runs get their own row in the parent session, marked with the agent type. Their tokens come from the subagent's own transcript. Their step is the markkj skill they called, or the parent's step when they called none.

**Cost.** The report shows an estimate at Anthropic API list prices, from [`hooks/prices.json`](hooks/prices.json). Cache writes count at 2× the input price for the 1-hour cache and 1.25× for the 5-minute cache. On a Claude subscription you are not billed per token, so read it as a way to compare tasks, not as a bill. A model missing from the table shows `—`. A total marked `+` leaves some turns out. Update `prices.json` when prices change.

## Wraps

Other skills attach through a list, not through the skill text. Put one skill name per line:

```text
~/.config/markkj-skills/wraps/code-review.txt
ponytail
```

When `code-review` runs, the prompt hook tells Claude to load each installed skill named in that file. A missing file or a missing skill is skipped. `code-review` itself does not name ponytail.

## Core model

```text
Capture -> Clarify -> Define -> Design -> Plan -> Execute -> Verify -> Review
```

Not every task uses every stage.

[`workflow`](skills/workflow/SKILL.md) only asks which command to run. [`workflow-loop-fast`](skills/workflow-loop-fast/SKILL.md) runs the path below and pauses when a stage needs the user (empty **A:**, review **Your call**, coding-plan diagram confirm). [`workflow-high`](skills/workflow-high/SKILL.md) stops after intake until you say the task is ready.

- **Capture** — `work-intake-automation`: what work exists?
- **Clarify** — `grill-me`: what is ambiguous or assumed?
- **Define** — `requirement-spec`: what exactly should be true?
- **Design** — `design`: how should it work?
- **Plan** — `plan`: what executable steps will we take? It opens `coding-plan` only when the task clearly asks to write or change code.
- **Verify** — `verify`: did the result satisfy the task/spec?
- **Review** — artifact-specific review: is this artifact/result good enough to proceed?

## Workflow diagram

```mermaid
flowchart TD
    A[Incoming work] --> WI[work-intake-automation]
    WI --> T[Durable task record on Project Path]

    T --> C{Clear enough for next action?}
    C -- No --> G[grill-me]
    G --> C

    C -- Yes --> R{What kind of work / rigor is needed?}

    R -- Simple --> EX[Execute directly / domain workflow]
    R -- Research or investigation --> RS[Research / investigate]
    R -- Needs durable requirements --> S[requirement-spec]
    R -- Already-defined but needs solution design --> D[design]
    R -- Ready for executable planning --> PI[plan]

    S --> SR{Spec review needed?}
    SR -- Yes --> SRV[spec-review]
    SRV --> SOK{Ready?}
    SOK -- No --> S
    SOK -- Yes --> DN{Design needed?}
    SR -- No --> DN

    DN -- Yes --> D
    DN -- No --> PN{Planning needed?}

    D --> DR{Design review needed?}
    DR -- Yes --> DRV[design-review]
    DRV --> DOK{Ready?}
    DOK -- No --> D
    DOK -- Yes --> PN
    DR -- No --> PN

    PN -- No --> EX
    PN -- Yes --> PI

    PI --> CP{Software coding work?}
    CP -- Yes --> COD[coding-plan]
    CP -- No --> GP[Domain-specific plan]

    COD --> PR{Plan review needed?}
    GP --> PR
    PR -- Yes --> PRV[plan-review]
    PRV --> POK{Ready to execute?}
    POK -- No --> PI
    POK -- Yes --> EXEC[Execute]
    PR -- No --> EXEC

    EXEC --> V[verify]
    V --> RT{Result type}
    RT -- Code --> CR[code-review]
    RT -- Non-code --> RR[Domain/result review]
    CR --> DONE[Done]
    RR --> DONE
    EX --> DONE
    RS --> DONE
```

## Recommended paths

### Small task

```text
work-intake-automation -> coding-plan -> verify (when useful)
```

### Clear software change

```text
work-intake-automation
-> plan                      # opens coding-plan for this clear code change
-> execute
-> verify
-> code-review
```

### Normal feature

```text
work-intake-automation
-> grill-me?             # only if unclear
-> requirement-spec
-> one next step:
   design, then stop                         # how it should work is still open
   plan                                  # opens coding-plan only for a clear code job
     plan-review? -> execute -> verify -> code-review
                                           # only when plan opened coding-plan
```

### High-risk / platform / architecture change

Same fork as a normal feature. Always run `grill-me` and `spec-review`. Add `design-review` only when that fork includes `design`.

### Non-coding work

```text
work-intake-automation
-> grill-me?             # ambiguity only
-> requirement-spec?     # durable definition only when useful
-> research / investigate / write / operate / execute
-> verify / result review when useful
```

`work-intake-automation` is intentionally domain-agnostic. A task does **not** become a coding task just because it was captured here.

## Artifact ownership

```text
$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/          # same folder as task-*.md
├── task-<slug>.md                 # work-intake-automation: durable ledger
├── context.md                     # compact handoff cache; created lazily
├── requirement-spec-<slug>.md     # requirement-spec: optional; one or more over time
├── design-<slug>.md               # design: optional; one or more over time
├── plan-<slug>.md                 # plan, or coding-plan when the job is code
├── discussion/                    # needs your input: questions, notes, ADRs
│   └── questions-<stage>-<slug>.md
├── reports/                       # results: reviews, verification, metric reports
│   ├── spec-review-<slug>.md
│   ├── design-review-<slug>.md
│   └── verification-<slug>.md
└── docs/                          # lasting reference: setup, runbooks, how-to
    └── setup-<slug>.md
```

All three folders sit next to `task-*.md`, never at the repo root. Pick the folder by what the file is for:

- `discussion/` holds something still open, like a question you answer on an **A:** line, a note, or a decision record.
- `reports/` holds a result from a review, a check, or a measurement. Nobody edits it after it is written.
- `docs/` holds something people come back to, like setup steps or a runbook.

Product code goes through `coding-plan`, which creates the git worktree here:

```text
~/workspace/working-place/<WORK_NAME>/<repo-name>
```

with branch:

```text
mark/<WORK_NAME>
```

## Token-efficient context flow

Each stage should receive **artifacts, not conversation history**. The shared policy lives in [`CONTEXT.md`](CONTEXT.md), with a reusable template at [`templates/context.md`](templates/context.md).

```mermaid
flowchart LR
    RAW[Raw source / chat / Jira] --> TASK[task-*.md]
    TASK --> CTX[context.md
compact cache]
    TASK --> SPEC[spec-*.md]
    SPEC --> CTX
    CTX --> DESIGN[design-*.md]
    DESIGN --> CTX
    CTX --> PLAN[plan-*.md]
    PLAN --> CTX
    CTX --> EXEC[Execute]
    EXEC --> VERIFY[verify]
    VERIFY --> CTX
    CTX --> REVIEW[review]

    CODE[Relevant repo files only] --> DESIGN
    CODE --> PLAN
    CODE --> EXEC
    CODE --> REVIEW
```

The intended compression model is:

```text
raw source/history
    -> normalized task
    -> compact confirmed context
    -> stage-specific artifact
    -> smallest sufficient handoff to next stage
```

`context.md` is **not another log**. Keep it bounded (target <= ~1,200 words), rewrite stale information, preserve only confirmed facts/decisions/relevant code pointers/open blockers, and link to authoritative artifacts instead of copying them. `work-intake-automation` does not create it; later stages create it lazily when useful.

## Skill boundaries

| Skill | Question it answers | Must not own |
|---|---|---|
| `workflow` | Which command, fast or high? | Running the work itself |
| `workflow-loop-fast` | Which smallest path, when do we pause, and when is the next stage a different job for a sub-agent? | Replacing a stage skill, filling **A:** / **Your call**, or opening `coding-plan` for a vague task |
| `workflow-high` | When is the task ready, and which one skill starts? | Looping stages, opening `coding-plan` when the task does not ask to write code, or writing code before the test is accepted |
| `problem-decompose` | What is the problem, split small, with Soln/Pros/Cons — and what must we ask instead of assuming? (**auto-apply**) | spec/design/plan artifacts; full `grill-me` sessions |
| `humanizer` | Do these sentences match our plain voice, wherever they are written? (**auto-apply**) | Chat problem format; code, commands, identifiers; required headings, YAML, links, checkboxes |
| `work-intake-automation` | What work exists and where is its durable record? | spec/design/plan/code |
| `grill-me` | What are we missing or assuming? | solution design / implementation plan |
| `requirement-spec` | What should be true? | architecture / implementation order |
| `spec-review` | Is the definition complete and testable? | implementation |
| `design` | How should the desired behavior work? | file-level execution todos |
| `design-review` | Is this a sound solution to the spec? | code changes |
| `plan` | What are the steps, and does this job use `coding-plan`? | foundational requirements/design decisions; a second plan file when `coding-plan` writes the plan |
| `coding-plan` | How do we implement this software change safely? | changing agreed requirements silently |
| `plan-review` | Is the plan safe and executable? | implementation |
| `verify` | Did the result satisfy the contract? | assuming tests alone prove completion |
| `code-review` | Is the actual code correct against task/spec/design/plan? | redefining requirements |
| `daily-check-in` | What should we do today, from open tasks and yesterday's log? | editing tasks, specs, designs, or plans |

## Routing principle

Use the **smallest workflow that preserves correctness**. Stages are gates, not ceremony.

A solid task may skip `grill-me`. A tiny task may skip `requirement-spec`, `design`, and planning. A research task may never touch `coding-plan`. A risky platform change may use every review gate.

## Repository layout

```text
.claude-plugin/
  plugin.json          # plugin manifest: hooks, settings
  marketplace.json     # local marketplace for the installer
  icon.png
hooks/
  claude-hooks.json    # Stop, SubagentStop, UserPromptSubmit
  claude-band.json     # the band module
  band/register.tsx    # band: task, step, open report
  record-turn.js       # writes usage.jsonl and report.html
  prices.json          # model prices for cost estimates
  on-stop.sh, on-prompt.sh, wrap-prompt.js
skills/<name>/SKILL.md # one folder per skill
templates/             # shared templates the skills use
scripts/
  install.sh           # install or update the plugin; --global, --center
  agent-tmux           # state and tmux CLI for manager-tmux / worker-tmux
  resolve-project-path.sh
  test.sh              # run every test and validate the plugin
  tests/
```

## Develop

```sh
./scripts/test.sh
```

This runs every test in `scripts/tests/` and `claude plugin validate`. Add a `*_test.sh` file there for new behavior. Each test is a plain shell script that prints `ok` or exits non-zero.

To try a change, edit the files, then run `/reload-plugins` in a session.

To release, bump `version` in [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json).

## Optional: CLAUDE.md

[`CLAUDE.md`](CLAUDE.md) holds personal thinking rules. It is not part of the plugin. To use it on your machine:

```sh
./scripts/install.sh --center   # add --global to keep the plugin on everywhere
```

`--center` links it to `~/.claude/CLAUDE.md`. If you already have a `CLAUDE.md` that is not this repo's, the installer stops before it changes anything.

## License

MIT. See [`LICENSE`](LICENSE).
