---
name: coding-plan
description: >-
  Coding plan workflow — required quality attributes (reliability, scalability,
  maintainability), implementation outline diagrams (components + call flow),
  feature-first plan todos as small e2e feedback loops, git worktree off
  main/master on branch mark/<WORK_ID>_<TASK_SLUG> (slug alone when there is no
  WORK_ID), test-first execution,
  match project structure and test style. Use when the user explicitly asks for
  a coding plan, mentions coding-plan, wants diagram-backed plan todos
  for implementation, plan hands off a clear code job, or any skill is about to
  change product code.
---

# Coding Plan

Understand the task and the active spec or design before planning. This skill adds **coding-plan-specific** rules for diagram-backed plans and test-first execution. When [`workflow-high`](../workflow-high/SKILL.md) sent you here, its test-case review gate happens before production code.

**Do not auto-apply** for a requirement spec, a design, or a plan that is not code. Load this skill before any product code: the user named `coding-plan`, [`plan`](../plan/SKILL.md) handed off a clear code job, or another skill is about to edit the repo.

**Prose:** Sentences in the markdown follow [`humanizer`](../humanizer/SKILL.md). Keep this skill's headings, YAML, links, and checkboxes.

**AI Sessions:** When you write the task file, add or update this session's row under `## AI Sessions`. See [`work-intake-automation`](../work-intake-automation/SKILL.md#ai-sessions).

## Same folder as the task

Write the plan origin and any questions **only** into the folder that already has `task-*.md`:

```text
$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/
├── task-<slug>.md
├── plan-<slug>.md
└── discussion/questions-plan-<slug>.md
```

Never write `discussion/` at the git repo root or the Project Path root. Do not invent a discussion path under the git repo.

**Light work needs no task folder.** When the job is small and clear and no task record exists, do not ask for one. Start your reply with one line `Task: <3-6 word summary>`; the usage hook reads it as the session's task. Keep the plan in chat, and name the worktree after the slug alone (`WORK_NAME` = `<TASK_SLUG>`). Ask for a task folder only when the work needs a durable record: a spec, a design, or open questions.

**Core rule: already know what to do.** This skill turns a **clear** task/spec/design into diagrams and todos. It does not invent requirements or architecture. Same gate as [`plan`](../plan/SKILL.md).

**Core rule: test-first.** For behavior changes, write or extend a **failing test first**, then minimal code to pass, then verify. Do not add production logic for new behavior without a failing test (unless the user opts out).

**Core rule: match the project.** New code and tests follow the **same structure and conventions** as that repo.

**Core rule: comment only when required.** Write a comment only when the next reader must have it: a constraint the code does not show, a workaround and why it exists, or an invariant a later edit would break. Leave out comments that restate the name, the step, or the type. Never name the task, todo, ticket, `WORK_NAME`, branch, or plan step in a comment (no `// Task 3: add retry`, no `// for WORK-123`). Say the context or the logic itself, so the comment still makes sense after the plan is gone. If the nearest similar file has no comments, add none.

**Core rule: follow the diagram.** Implementation must match the agreed **implementation outline diagram**. If the design changes, update the diagram first, then todos and code.

**Core rule: work in a worktree.** For an existing repo, implement in a git worktree at `~/workspace/working-place/<WORK_NAME>/<repo-name>`, branched off local `main`/`master` as `mark/<WORK_NAME>` with `--no-track` — see [worktree setup](#worktree-setup-phase-7). Never commit or push to `main`/`master`; the base is a start point, never an upstream.

**Harness rule:** Run plan phases **in order**; run each todo with the [execution harness](#execution-harness-per-todo). Do not skip gates. On **STOP**, report and wait.

## Plan harness (before code)

| Phase                      | Do                                                                                                                                                                                                                                                                                                                  | Verify                                                                                                         | STOP if                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **0 — Preconditions**      | User named `coding-plan`, or `plan` handed off a clear code job; load task + **Active spec** / **Active design** / **Active plan** when present; read repo layout and 1–2 similar features                                                                                                                        | Task (or stated goal) and stack/test style identified                                                          | No task and goal unknown, or repo unreadable → ask                                                                                              |
| **1 — Readiness**          | Confirm we **already know what to do**. Goal/acceptance unclear → `grill-me` / `requirement-spec`. Architecture still open when it matters → `design`. Write blockers to `discussion/questions-plan-<slug>.md` (**A:**). Only narrow planning questions (owner, sequencing, verify command).                                   | Acceptance criteria exist; no implementation-critical ambiguity                                                | Missing requirement/design decision → STOP; do not draw diagrams or invent todos. Recommend the earlier skill.                                  |
| **2 — Quality attributes** | Fill [quality attributes table](#quality-attributes-block-required-in-plan-output)                                                                                                                                                                                                                                  | All three rows filled or N/A with reason                                                                       | Blank row → STOP; no diagram yet                                                                                                                |
| **3 — Feature map**        | Name user-visible behaviors; group features                                                                                                                                                                                                                                                                         | Behaviors trace to acceptance criteria                                                                         | Cannot trace to criteria → back to readiness                                                                                                    |
| **4 — Diagram**            | Mermaid component + call flow per feature group                                                                                                                                                                                                                                                                     | User confirms diagram                                                                                          | User objects or diagram incomplete → revise; STOP before todos                                                                                  |
| **5 — Todos**              | One plan todo per small e2e iteration; each has `verify:`. **Last todo is always** Manual test & verify (not a code slice) | Slice count + 1 last verify todo; last title contains `Manual test & verify` | Layer-only todos, or last todo is another slice → fix before implement |
| **6 — Plan file**          | Write a free `plan-<slug>.md` (or `plan-<slug>-N.md` if taken) in the task folder via `scripts/resolve-project-path.sh` | Plan file exists with a checkbox todo list; no overwrite. Light work with no task folder: plan in chat instead | `scripts/resolve-project-path.sh` unset, or work needs a durable record and no task folder known → ask; STOP before implement |
| **7 — Worktree**           | Resolve `WORK_NAME` (`<WORK_ID>_<TASK_SLUG>`, or slug alone with no `WORK_ID`); for each repo the work touches, add a git worktree at `~/workspace/working-place/<WORK_NAME>/<repo-name>` from local `main`/`master` on branch `mark/<WORK_NAME>` with `--no-track` — see [worktree setup](#worktree-setup-phase-7) | Worktree path exists per repo; `git branch --show-current` = `mark/<WORK_NAME>`; no upstream on the new branch | No `TASK_SLUG`, dirty base repo, branch/worktree name taken, upstream points at `main`/`master`, or not a git repo → ask; STOP before implement |

**Forbidden before phase 7 complete:** production code for new behavior (except trivial one-liners user agreed to skip). All implementation happens **inside the worktree**, never on `main`/`master`. Do not invent spec/design decisions to pass readiness.

### Planning readiness (phase 1)

A coding plan is not the place to resolve foundational ambiguity. Same rule as [`plan`](../plan/SKILL.md):

- Goal, scope, or acceptance criteria unclear → **STOP**. Recommend `grill-me` or `requirement-spec`. Write `discussion/questions-plan-<slug>.md` (**A:**).
- How to build it still open (APIs, data model, job vs request, etc.) and it matters → **STOP**. Recommend `design`.
- Small, already-clear work may skip spec/design. Do not skip readiness.
- Only ask narrow planning questions (execution owner, verify command, sequencing).

Do not draw diagrams or write todos until this phase passes.

### Plan file layout (phase 6)

Write the plan here:

```text
$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/plan-<slug>.md
```

Prefer the task folder from an existing task record ([`plan`](../plan/SKILL.md) / [`work-intake-automation`](../work-intake-automation/SKILL.md)). `plan` sends a clear code job here to write the one plan file. If none exists and the work is light, keep the plan in chat ([light work](#same-folder-as-the-task)); otherwise ask for the Project Path project and work folder before writing. Run `scripts/resolve-project-path.sh` for Project Path; if unset → **STOP** and report.

**One task → many plans.** Write a **new** plan file; never overwrite. If `plan-<slug>.md` exists, use `plan-<slug>-2.md`, then `-3`, … until free. **Append** to the task’s **Plans** list and set **Active plan** to the new file. If several plans exist and the user did not say which to execute, ask once — default is **Active plan**.

Keep the todo list as a markdown checkbox list in the plan body, so progress lives in one place and Obsidian shows clickable boxes. Do not put todos in YAML frontmatter. Put `verify:` on its own line under each todo. Mark a todo done by changing `- [ ]` to `- [x]`.

```markdown
# Plan: <Short plan name>

> <One-sentence outcome and approach.>

## Todos

- [ ] **<[Feature] Slice 1: outcome-oriented todo>**
  - verify: <check>
- [ ] **<[Feature] Slice 2: outcome-oriented todo>**
  - verify: <check>
- [ ] **Manual test & verify**
  - verify: <real user path and each acceptance criterion>
```

### Worktree setup (phase 7)

Implement in a **dedicated git worktree** branched off the base branch, so `main`/`master` and the user's current checkout stay untouched.

**Applies when** the repo path already exists and is a git repo. If it is not a git repo, or the user asked to work in place, say so and skip this phase.

**Identifier: `WORK_NAME` = `<WORK_ID>_<TASK_SLUG>`.** The folder and the branch share this one name, so the traceable id and a readable label travel together.

- **`WORK_ID`** — from the task record, the same folder name as `$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/` in [`work-intake-automation`](../work-intake-automation/SKILL.md). Jira work → the issue key (`PROJ-123`); manual work → `YYYYMMDD-short-slug`.
- **`TASK_SLUG`** — the kebab-case slug from the task/plan filename (`plan-<slug>.md` → `<slug>`). Ad-hoc work with no plan file → derive it from the work title and confirm with the user.

**`WORK_ID` is optional.** Plenty of work arrives with no Jira key and no task record. Never invent one, and never block on it:

| Case                                                            | `WORK_NAME`                              | Example                      |
| --------------------------------------------------------------- | ---------------------------------------- | ---------------------------- |
| Both parts known                                                | `<WORK_ID>_<TASK_SLUG>`                  | `PROJ-123_add-export-button` |
| No `WORK_ID`                                                    | `<TASK_SLUG>` alone                      | `add-export-button`          |
| `WORK_ID` already ends with the slug (manual `YYYYMMDD-<slug>`) | `<WORK_ID>` alone — no duplicated suffix | `20260826-fix-login-timeout` |

`TASK_SLUG` is the only required part. Missing it → ask for a short name for the work; that is the one STOP condition here.

**Branch name:** `mark/<WORK_NAME>`.

**Worktree path:** `~/workspace/working-place/<WORK_NAME>/<repo-name>` — never a sibling of the repo. One folder per work item in the shared hub; inside it, one folder per repo that work touches. Work spanning several repos keeps those checkouts side by side under the same work folder. Product code reaches this path only by loading this skill.

```text
~/workspace/working-place/
├── PROJ-123_add-export-button/      # WORK_ID + TASK_SLUG
│   ├── client-app/                  # worktree of client-app, branch mark/PROJ-123_add-export-button
│   └── client-api/                  # worktree of client-api, branch mark/PROJ-123_add-export-button
├── refactor-token-cache/            # no WORK_ID — slug only
│   └── auth-service/                # branch mark/refactor-token-cache
└── 20260826-fix-login-timeout/      # manual WORK_ID already carries the slug
    └── auth-service/                # branch mark/20260826-fix-login-timeout
```

```bash
REPO_PATH="<existing repo path>"
WORK_ID="<WORK_ID from the task record, e.g. PROJ-123 — empty when there is none>"
TASK_SLUG="<kebab-case task slug, e.g. add-export-button — required>"
REPO_NAME="$(basename "$REPO_PATH")"

case "$WORK_ID" in
  "")            WORK_NAME="$TASK_SLUG" ;;              # no WORK_ID: slug only
  *"$TASK_SLUG") WORK_NAME="$WORK_ID" ;;                # WORK_ID already ends with the slug
  *)             WORK_NAME="${WORK_ID}_${TASK_SLUG}" ;; # both parts
esac

WORK_DIR="$HOME/workspace/working-place/$WORK_NAME"
WORKTREE="$WORK_DIR/$REPO_NAME"

mkdir -p "$WORK_DIR"
# Base branch: local main, else local master
BASE=$(git -C "$REPO_PATH" show-ref --verify --quiet refs/heads/main && echo main || echo master)

# --no-track: start from $BASE but do NOT make it the upstream
git -C "$REPO_PATH" worktree add --no-track -b "mark/$WORK_NAME" "$WORKTREE" "$BASE"

# Verify: base is only a start point, not an upstream
git -C "$WORKTREE" branch --show-current                        # mark/<WORK_NAME>
git -C "$WORKTREE" rev-parse --abbrev-ref '@{upstream}' 2>&1    # expect "no upstream configured"
```

`git worktree add` refuses a non-empty target, so create only `$WORK_DIR` — never `$WORKTREE` itself.

#### Rules

1. Branch from the **local** `main` (or `master`) branch — not `origin/main`, and never from the current feature branch unless the user asks. The local ref is used as-is, so it may be behind the remote; if freshness matters, say so and ask before pulling.
2. **Multi-repo work:** repeat the command per repo. Each repo gets its own `<repo-name>` folder under the same work folder and the **same** branch name `mark/<WORK_NAME>`.
3. Never reuse or force an existing branch or worktree path. If `<WORK_NAME>/<repo-name>` or the branch is taken, ask: reuse that worktree, or pick a new suffix (`<WORK_NAME>-2` for both path and branch). An existing work folder is fine — only the `<repo-name>` leaf must be free.
4. Verify before any code: the worktree directory exists, inside it `git branch --show-current` prints `mark/<WORK_NAME>`, and the branch has **no upstream** yet.
5. Run all todos, tests, and commands from `~/workspace/working-place/<WORK_NAME>/<repo-name>` — not the original checkout. For multi-repo work, `cd` to the right repo folder per todo.
6. Record each worktree path and branch in the plan file so a later session can resume there.
7. Do not remove the worktree or task folder when done; the user decides when to `git worktree remove`.

### Never track or push to the base branch

`--no-track` is not optional. Per `git worktree add --[no-]track`: _"When creating a new branch, if `<commit-ish>` is a branch, mark it as 'upstream' from the new branch."_ Without it, `mark/<WORK_NAME>` can be created with `main`/`master` as its upstream — then a bare `git push` targets the **base branch** instead of the new one and commits land on `master`.

Set the upstream explicitly on the **first** push, and only to the matching remote branch:

```bash
git -C "$WORKTREE" push -u origin "mark/$WORK_NAME"
```

#### Push rules

1. Never run a bare `git push` in the worktree before the upstream is set by the command above.
2. After the first push, `git rev-parse --abbrev-ref '@{upstream}'` must print `origin/mark/<WORK_NAME>`. Anything naming `main` or `master` → **STOP**, do not push again, and report.
3. Never `git push origin HEAD:main`, `HEAD:master`, or any refspec whose target is the base branch. Landing on the base branch happens through a PR, not a push.
4. Never `git pull`/`git merge` in a way that fast-forwards the base branch, and never commit while `git branch --show-current` prints `main` or `master`.

## Quality attributes (required in every plan)

**Reference:** Kleppmann, _Designing Data-Intensive Applications_ — reliability, scalability, and maintainability as the three core quality attributes for data-intensive systems. Apply them to every non-trivial coding plan.

**Do not skip.** Before diagrams and todos, state how the planned work affects each attribute. If an attribute is **not** materially affected, say **N/A** and why in one line — do not leave it blank.

### Reliability

> The system should continue to work correctly even in the face of adversity (hardware or software faults and even human error.)

**Plan must cover:** failure modes, error handling, retries/timeouts, idempotency, data safety, and how tests prove graceful degradation or clear failure.

### Scalability

> As the user grows (data volume, traffic volume or complexity) there should be reasonable ways of dealing with that growth.

**Plan must cover:** expected growth axis (traffic, data, complexity), bottlenecks introduced or removed, and whether the design stays reasonable at 10× without premature optimization.

### Maintainability

> Over time many different people will work on the system (engineering and operations, both maintaining current behavior and adapting the system to new use cases) and they should all be able to work on it **productively**.

**Plan must cover:** layout and naming fit the repo, testability, observability/logging if peers use it, and whether a new contributor can follow the diagram and todos without tribal knowledge.

### Quality attributes block (required in plan output)

Include this table in the plan (chat and plan body) before the implementation outline diagram:

| Attribute       | Impact on this work | Plan choices |
| --------------- | ------------------- | ------------ |
| Reliability     | …                   | …            |
| Scalability     | …                   | …            |
| Maintainability | …                   | …            |

Diagrams, feature groups, and todos must reflect material impacts — e.g. reliability → error-path tests in todos; maintainability → match repo layout in diagram labels.

---

## Match the project (before you write)

During **Understand**, inspect how this repo is organized. During **Plan**, state which patterns you will follow.

### Production code

- Same **layout**, **naming**, **patterns** (errors, DI, logging), and **dependencies** as neighboring code.
- Do not invent a new style or add libraries unless asked.
- **Comments:** only a must-have. A hidden constraint, a workaround and why, or an invariant the code cannot show. Never reference the task name, todo, ticket, or plan step. Match the comment density of the nearest similar file.

### Tests

Discover what the repo uses, then mirror it:

- **Layout:** co-located `*_test.go`, `__tests__/`, `tests/integration/`, etc.
- **Levels:** unit, integration, e2e — use what similar features use.
- **Style:** same framework, mocks, fixtures, and run commands as peers.

**Not sure** — look at 1–2 similar features, then **ask**. If the answer must be durable, write `discussion/questions-plan-<slug>.md` using [`templates/open-questions.md`](../../templates/open-questions.md) (user fills **A:**).

---

## Plan (coding-plan)

No production code until the plan is agreed (except trivial one-liners).

### 1. Think feature-first

Plan from user-visible features/capabilities, not files or layers.

```text
feature/API behavior → component + call-flow diagram → small e2e feedback-loop todos
```

For each feature, name the behavior first:

- `Register user`
- `Get user info`
- `Reject duplicate email`

Then map the components needed to make that behavior work.

### 2. Ask: split into small e2e iterations?

Map the stack from the codebase:

```text
controller → service → repository / domain → db
```

Ask:

> Split into **feature groups** with **one plan todo per small e2e feedback-loop iteration**? Or **one todo** for the full feature?

| Choice   | Plan                                                                             |
| -------- | -------------------------------------------------------------------------------- |
| Split    | Feature groups in chat; **each small e2e iteration = separate plan todo** |
| One todo | Single todo; verify at API/IT boundary                                           |
| Unsure   | Recommend small iterations for 3+ layers or multiple endpoints                   |

### 3. Implementation outline diagram (required)

Before todos and code, show diagrams for user confirmation.

#### Include

1. **Component diagram** — layers/boxes and dependencies
2. **Call flow** — sequence of calls, main functions, errors

Use **Mermaid**. Use real names from the repo when known.

#### Example (register user)

Component:

```mermaid
flowchart LR
  Client --> UserController
  UserController --> UserService
  UserService --> UserRepository
  UserRepository --> DB[(DB)]
```

Call flow:

```mermaid
sequenceDiagram
  participant C as Client
  participant Ctrl as UserController
  participant Svc as UserService
  participant Repo as UserRepository
  C->>Ctrl: POST /users/register
  Ctrl->>Svc: register(dto)
  Svc->>Repo: save(user)
  Repo-->>Svc: user
  Svc-->>Ctrl: result
  Ctrl-->>C: 201
```

#### Diagram gate in an agent-tmux group

When `AGENT_TMUX_GROUP` and `AGENT_TMUX_ID` are set, this window is a Worker in a group. The human may confirm the diagram here, as always, or in the group's dashboard:

1. Save the diagrams to a file in the task folder, for example `plan-<slug>-diagram.md`.
2. Run `$AT approval request --task <task> --kind artifact-confirm --gate-key coding-plan-diagram:<task>:<n> --artifact <that file> --summary "Confirm the implementation diagram" --key diagram-<task>-<n>`, with `$AT` the agent-tmux CLI and `<n>` the diagram's attempt number.
3. Wait. If the human confirms here, carry on as usual. If an `approval-decision` message arrives, run `$AT approval get --id <apr>`. Trust its `status`, not the message body.
4. `approved` → `$AT approval consume --id <apr> --gate-key coding-plan-diagram:<task>:<n> --expected-version <N> --key use-<apr>`. Read the diagram file again right before you go on. A changed file needs a new request with the next `<n>`.
5. `rejected` → read the reason, revise the diagram, then request again with the next `<n>`.

The dashboard approves or rejects the diagram as a whole. A change request still comes in this window. Outside a group, this section does not apply.

#### Rules

- Required for non-trivial features; one diagram per feature group (or one diagram with sections).
- Small e2e iterations and plan todos must map to the diagram.
- Do not add functions or calls not on the diagram without updating it and asking.

### 4. Feature groups and plan todos

| Level               | Meaning                                                        | Where                         |
| ------------------- | -------------------------------------------------------------- | ----------------------------- |
| Task                | Overall goal                                                   | Plan title                    |
| Feature group       | One API/capability                                             | Chat outline only             |
| Small e2e iteration | One thin behavior feedback loop that may touch multiple layers | **One plan todo each**        |

**Critical:** 5 small e2e iterations in outline → **5 slice todos + 1 last `Manual test & verify`**. Do not nest multiple iterations in one todo. Do not skip the last todo.

**Last todo (required):** After every code slice, add **one** closing todo for the whole plan:

- Title: `Manual test & verify` (optional `[Feature]` prefix).
- This is **not** a coding slice. No new production code unless a bug showed up in the manual path.
- `verify:` lists the real user path (UI clicks or HTTP as a person would) and each acceptance criterion.
- Mark done only after that path actually ran and the criteria held. Automated tests green is not enough.

**Do not split by layer by default.** If the same feature milestone needs controller + service, put them in the **same todo**. Add repository/DB in that same todo too when needed to make that milestone pass.

Prefix titles: `[Register] Slice 1: route through repo stub`

### Todo granularity — small e2e feedback loops

Split todos by **one behavior milestone that can go green**. A todo should touch controller, service, repository, DB, and tests together when those pieces are all needed for that milestone.

| Split todos by (good)                                                | Do not split todos by (bad)                             |
| -------------------------------------------------------------------- | ------------------------------------------------------- |
| First green API path: controller + service + repo stub/fake          | DTO, request struct, response struct alone              |
| Persisting the behavior to the real DB                               | Controller, service, repo as unrelated layer-only todos |
| One externally visible rule: validation, duplicate email, auth, etc. | Imports, wiring-only, “add file”, rename                |
| One end-to-end capability milestone                                  | Single field, mapper line, private helper unless huge   |

**Rule:** Everything needed for **one named behavior milestone** lives in **one todo**. Types, helpers, wiring, and stubs that exist only for that milestone belong **inside** that todo — not their own plan items.

Only split controller, service, repository, or DB into separate todos when they represent different behavior milestones or the repo explicitly requires separate PR-sized steps.

#### Example (register user API)

- **Good (one todo):** `[Register] Slice 1: controller -> service -> repo stub returns 201` — create the controller API, service, repo interface/stub, request/response types, and tests needed to make the first API path pass.
- **Good (next todo):** `[Register] Slice 2: save user to DB` — update controller/service/repo only as needed to persist through the real DB and verify with repo/IT coverage.
- **Good (last todo):** `Manual test & verify` — register a user in the real app/API and check acceptance criteria. Not a code slice.
- **Bad (over-split):** todo 1 `CreateUserRequest` · todo 2 `UserController` · todo 3 `UserService` · todo 4 `UserRepository`

Same for other APIs: start with the thinnest passing path, then add persistence, validation, error cases, and integration coverage as separate small e2e iterations.

### 5. Small e2e iteration order (per feature)

Follow the **repo’s real stack**. Typical sequence (skip layers the project doesn’t have):

| Step | Iteration         | Do                                                                            | Verify                                             |
| ---- | ----------------- | ----------------------------------------------------------------------------- | -------------------------------------------------- |
| 1    | Thin passing path | Controller route/request + service + repo stub/fake; minimal success response | Highest cheap feature/API test green               |
| 2    | Real persistence  | Update controller/service/repo/DB together as needed to save the user         | Feature/API or integration test proves persistence |
| 3+   | Business rules    | Add validation, duplicate checks, domain rules, errors one rule at a time     | Feature/API test proves the rule                   |
| last | Full flow         | Only if repo uses IT/e2e                                                      | IT or HTTP test green                              |

Default to the **smallest vertical slice** that proves useful behavior, unless the repo usually does otherwise.

**Inside each todo:** failing feature/API test → minimal code across needed components → verify e2e feedback loop → complete → next. Layer unit tests are support, not the main reason to split todos.

### 6. Example: user APIs

**Plan title:** `User APIs — register + get info`

**Register** — each row is one plan todo:

| Todo                                                                 | Verify                                             |
| -------------------------------------------------------------------- | -------------------------------------------------- |
| `[Register] Slice 1: controller -> service -> repo stub returns 201` | First feature/API test green                       |
| `[Register] Slice 2: save user to DB`                                | Feature/API or integration test proves persistence |
| `[Register] Slice 3: validate request fields`                        | Feature/API validation tests green                 |
| `[Register] Slice 4: reject duplicate email`                         | Feature/API duplicate-error tests green            |
| `[Register] Slice 5: full registration flow`                         | IT green if project has IT                         |

**Get user info** — separate todos:

| Todo                                                            | Verify                                         |
| --------------------------------------------------------------- | ---------------------------------------------- |
| `[GetUser] Slice 1: route -> service -> repo stub returns user` | First feature/API test green                   |
| `[GetUser] Slice 2: load user from DB`                          | Feature/API or integration test proves DB load |
| `[GetUser] Slice 3: return 404 when missing`                    | Feature/API not-found tests green              |
| `[GetUser] Slice 4: full get-user flow`                         | IT if project uses it                          |

#### Last todo (whole plan, required)

| Todo                     | Verify                                                          |
| ------------------------ | --------------------------------------------------------------- |
| `Manual test & verify`   | Real register + get-user path works; acceptance criteria hold |

### 7. Plan checklist

Follow [Plan harness](#plan-harness-before-code) phases 0–7. Quick list:

1. Plan mode
2. **Readiness** — already know what to do, or STOP
3. **Quality attributes table** — confirm or N/A with reason
4. Feature groups by user-visible behavior
5. **Diagram** (component + call flow) — user confirms
6. Feature groups aligned with diagram and quality attributes
7. **One plan todo per small e2e feedback-loop iteration** with `verify:`, then **one last `Manual test & verify`**
8. Write `plan-<slug>.md` in the task folder
9. **Worktree** from `main`/`master` on `mark/<WORK_NAME>` — [worktree setup](#worktree-setup-phase-7)
10. Implement only what the diagram shows — [execution harness](#execution-harness-per-todo) per todo, inside the worktree

### 8. Ask during planning

Ask only **narrow** planning questions: verify command, todo order, worktree path. If scope, acceptance criteria, or architecture are unclear, do **not** keep planning — go back to phase 1 (readiness).

---

## Execution harness (per todo)

For each plan todo, in order:

| Step             | Do                                                                                                | Verify                                                                                                                       | STOP if                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **0 — Worktree** | Confirm the working directory is `~/workspace/working-place/<WORK_NAME>/<repo-name>` from phase 7 | `pwd` matches the worktree; `git branch --show-current` = `mark/<WORK_NAME>`; upstream is unset or `origin/mark/<WORK_NAME>` | On `main`/`master`, outside the worktree, or upstream names the base branch → STOP; do not edit or push |
| **1 — Scope**    | Confirm todo maps to diagram; list files to touch                                                 | Matches one behavior milestone                                                                                               | Scope grew → update diagram and plan first                                                              |
| **2 — Red**      | Write or extend failing test (repo style)                                                         | Test fails for the right reason                                                                                              | No test and user did not opt out → STOP                                                                 |
| **3 — Green**    | Minimal code across needed layers. Comment only a must-have (hidden constraint, workaround and why, or an invariant), never the task name. | Target test passes                                                                                                           | —                                                                                                       |
| **4 — Refactor** | Clean up only if needed; keep tests green                                                         | Related tests still pass                                                                                                     | Regression → fix before next todo                                                                       |
| **5 — Complete** | Mark todo done only after verify                                                                  | `verify:` line satisfied                                                                                                     | —                                                                                                       |

**Last todo — `Manual test & verify`:** Skip red/green coding. Walk the real user path (UI or HTTP as a person would). Check every acceptance criterion. Do not mark complete because unit tests passed. If a bug shows up, stop, fix it (new failing test if behavior), then re-run this todo.

**Opt out:** user says skip tests — note it in chat; use another verify method if cheap. The last `Manual test & verify` todo is still required unless the user explicitly skips it too.

---

## Work a plan todo (test-first)

Match the **diagram** for that feature.

```
1. Failing feature/API test (repo style) — verify fails correctly
2. Minimal code across needed components — verify feature/API passes
3. Regression — related tests still pass
```

- One small e2e feedback-loop iteration per todo; mark complete only after verify.
- Scope grows → stop, ask, update diagram and todos.

**Bug fix:** failing test repro when possible. **Refactor:** tests green before and after.

---

## Trivial work

Skip formal plan and diagram; verify if cheap.

---

**Working well if:** plan harness phases 0–7 done (readiness passed), quality attributes table filled, diagram confirmed, last plan todo is `Manual test & verify`, work happens in a `mark/<WORK_NAME>` worktree off `main`/`master`, code matches call flow, each small e2e iteration is its own plan todo with verify, execution harness completed per todo.

## Context Budget

**Required first:** task, `context.md`, active spec/design, the chosen plan, and repo-local agent instructions.

**Progressive repo loading:** locate task-mentioned symbols/files first → direct callers/callees → 1-2 neighboring implementations/tests → broaden only when a plan assumption cannot be resolved.

**Avoid loading:** entire repository trees, unrelated services, full Jira/chat history already normalized into artifacts, archived plans, broad git history.

**Context update:** after planning, rewrite `context.md` with the active plan, important repo paths/symbols, verified assumptions, remaining blockers, and commands/tests the executor will need. Keep implementation todos in the plan, not in `context.md`. See [`../../CONTEXT.md`](../../CONTEXT.md).
