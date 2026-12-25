---
name: grill-me
description: >-
  Requirement and intent interrogation — challenge ambiguity, assumptions,
  constraints, scope, success criteria, and edge cases before creating a spec,
  design, or plan. Use when the user says grill me, names grill-me, or asks to
  pressure-test/clarify a task, or when the goal, scope, or success criteria
  are too unclear to write a spec or plan. Does not design or plan.
---

# Grill Me

This skill replaces the old `socratic` workflow skill for work clarification.

Default light ask-when-unsure (1–3 questions, no silent assumptions) lives in [`problem-decompose`](../problem-decompose/SKILL.md). This skill is the **work-clarity gate** for a full interrogation session.

**Prose:** Sentences in the markdown follow [`humanizer`](../humanizer/SKILL.md). Keep this skill's headings, YAML, links, and checkboxes.

**AI Sessions:** When you write the task file, add or update this session's row under `## AI Sessions`. See [`work-intake-automation`](../work-intake-automation/SKILL.md#ai-sessions).

## Same folder as the task

Write **only** into the folder that already has `task-*.md`:

```text
$PROJECT_PATH/<PROJECT_NAME>/<WORK_ID>/
├── task-<slug>.md
└── discussion/questions-grill-me-<slug>.md
```

Never write `discussion/` at the git repo root or vault root. No task file → STOP; name [`work-intake-automation`](../work-intake-automation/SKILL.md) first.

## Boundary

`grill-me` answers: **What are we missing or assuming?**

It may clarify:
- goal and desired outcome
- scope and non-goals
- success / acceptance criteria
- constraints and dependencies
- examples and edge cases
- unknowns and unresolved decisions
- evidence needed to consider the work complete

It must **not**:
- choose architecture or implementation details
- write an implementation plan
- create product code
- silently invent requirements
- put `status` on a grill-me / discussion file (work status lives only on `task-*.md`)

## Harness

| Phase | Do | Verify | STOP if |
|---|---|---|---|
| **0 — Load context** | Read the task/spec/context the user names | Goal and known facts identified | Source/context cannot be located |
| **1 — Find uncertainty** | Separate known facts, assumptions, unknowns, decisions | No important uncertainty is hidden inside prose | — |
| **2 — Grill** | Ask focused questions, 1–3 at a time; write unanswered ones to `discussion/questions-grill-me-<slug>.md` using [`templates/open-questions.md`](../../templates/open-questions.md) | Blocking unknowns are resolved, accepted, or recorded for the user to fill **A:** | User cannot answer a critical blocker |
| **3 — Synthesize** | Restate clarified goal, scope, criteria, constraints, remaining assumptions | User agrees or corrects the synthesis | User rejects synthesis → continue phase 2 |
| **4 — Ledger** | If a task file exists: append the execution log; list the questions file under **Open questions** / **Clarify**; no `status` on the discussion file | Task is the status ledger | Task update fails |
| **5 — Handoff** | Recommend the next artifact: direct execution, `requirement-spec`, `design`, research, or `plan` | Next stage matches the work | — |

## Question lenses

Use only the lenses that matter:

- **Outcome:** What changes when this is done?
- **Scope:** What is explicitly in/out?
- **Behavior:** What should happen in normal and failure cases?
- **Evidence:** How will we know it works?
- **Constraints:** Compatibility, deadline, policy, performance, ownership, dependencies?
- **Assumptions:** What are we treating as true without proof?
- **Edge cases:** What would make the obvious solution wrong?
- **Priority:** If constraints conflict, what wins?

## Handoff rule

Do not force every task through every stage.

```text
unclear task -> grill-me -> clear task

clear small task            -> execute / domain workflow
clear requirement-heavy task -> requirement-spec
clear architecture-heavy task -> design (or requirement-spec first when behavior is not yet fixed)
clear coding task             -> plan when planning is requested; plan opens coding-plan
```

## Context Budget

**Required:** `task-*.md`; `context.md` if present; the user's current answers.

**Read only when needed:** exact source snippets or repository facts needed to ask a high-value question.

**Avoid loading:** whole repo scans, implementation details unrelated to ambiguity, archived discussions/plans.

**Context update:** create or rewrite `context.md` when clarification produces stable facts, constraints, decisions, or unresolved questions. Do not copy the Q&A transcript. Unanswered questions live in `discussion/questions-grill-me-*.md` (fill **A:**). If a task file exists, list that path on the task. See [`../../CONTEXT.md`](../../CONTEXT.md).
