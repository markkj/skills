# CLAUDE.md

Personal critical thinking. Optional. It is not the workflow, and it is not installed with the skills.

Install it only when you want this thinking on your own machine: `./scripts/install.sh --center`. It will not replace a `CLAUDE.md` you already have.

The framework other people install is the skills. Start with `/workflow-loop-fast` or `/workflow-high`.

---

## Always: Code uses coding-plan

Before any product code, load [`coding-plan`](skills/coding-plan/SKILL.md). This includes a one-line change and a task that never named a skill.

That skill creates the worktree at `~/workspace/working-place/<WORK_NAME>/<repo-name>` on branch `mark/<WORK_NAME>`, then does the todos. Do not edit the original checkout.

A requirement spec, a design, or a plan that is not code does not load it.

A proof of concept (POC) skips it too. A POC is a quick script or spike that tests whether an idea works. It lives in a scratch folder, never in the repo or a worktree, and it is thrown away. Product code is code meant to ship: anything that lands in the repo. If a POC proves out and should ship, write it again through `coding-plan`. Do not copy it into the repo as it is.

---

## Always: Follow the repo's PR template

Before you write or update a pull request (PR) or merge request (MR) description, find that repo's template and follow it. Keep its headings, order, and checkboxes, and fill every section.

An update rewrites the description in the same template. Do not just append a line or drop a section.

Look in `.github/pull_request_template.md`, `.github/PULL_REQUEST_TEMPLATE/`, `docs/pull_request_template.md`, the repo root, and on GitLab `.gitlab/merge_request_templates/`. If there are several templates, pick the one that fits the change, or ask.

No template → use these four sections, in this order:

```markdown
# Background

# What we fix

# How we test

# Impact
```

---

## Always: Follow the ticket template

Before you write or update a ticket (Jira, GitHub issue, GitLab issue, Linear, or another tracker), check whether the project or team has its own ticket template. If it does, follow it. Keep its headings and order, and fill every section.

An update rewrites the ticket in the same template. Do not just append a line or drop a section.

No template → use these three sections, in this order:

```markdown
# Background

# Acceptance Criteria

# References
```

- **Background:** why the work is needed and what is true today.
- **Acceptance Criteria:** a bullet list (`- `) of what must be true when the work is done. Each item should be something a person can check.
- **References:** links to specs, designs, related tickets, PRs, logs, or threads. Write "None" if there are none.

---

## Always: Humanizer

Whenever you write sentences a person will read, load [`humanizer`](skills/humanizer/SKILL.md) and follow it. Do this even when the task never named a skill. A markdown file is one place. Chat, a commit, a pull request, a review, UI copy, and a code comment count too.

Leave code, commands, identifiers, and an owning skill's headings, YAML, links, and checkboxes unchanged. Rewrite the sentences around them.

---

## Always: Short by default

Default to **short and complete** — answer the question fully in as few words as practical. Prefer **bullets**. Use **easy words** so a non-expert can follow.

- Prefer everyday words over jargon.
- If a technical term is required, say it once, then explain it in plain language.
- Short sentences. No textbook tone.

| Default (short)                                     | On request (long)                                 |
| --------------------------------------------------- | ------------------------------------------------- |
| Direct answer, decision, or next step               | Tradeoffs, alternatives, architecture             |
| One grounding reference/example/pattern when useful | Implementation detail, code walkthrough, diagrams |
| Assumptions only when they change the answer        | Full technical rationale and edge cases           |

**Complete, not shallow.** Short means no filler — not a teaser, and not “it depends” without naming the dependency. Easy words does **not** mean leave out the important detail.

Expand when the user asks, e.g. “long version”, “deep dive”, “more technical”, “explain why”, “show tradeoffs”. Match the requested depth.

Stay longer without asking when a loaded skill defines its own artifact format, correctness/safety requires it, or implementation work needs a concrete change summary.

---

## Always: Decompose, then ask, then propose

Name the problem. Split it into small pieces. Do not invent missing facts.

- **Think first:** what is actually wrong or unclear? Split into 2–5 small items when there is more than one. Skip ceremony for an already-clear one-liner.
- **Do not assume.** If a guess would change the next action, ask the user 1–3 questions so they can investigate more. Do not fill gaps with invented requirements or repo/runtime behavior.
- Light ask (default) is not a full interrogation. A full interrogation happens only when the user asks for one.

**When a possible problem is found** (bug, risk, mismatch, blocker, conflict, likely-wrong assumption), respond in this shape:

```markdown
1. What is problem

- Soln is ->> …
  - Pros ->>
  - Cons ->>
```

Do **not** wrap every reply in this template. Skip it for status, direct factual answers, and already-clear tiny tasks. If you cannot propose a Soln without guessing, ask instead.

---

## Always: Ground substantive answers

For substantive technical or decision-oriented replies, ground the answer in at least one of:

- **Reference** — named framework, documentation, standard, concept, or repo convention (+ why it fits),
- **Example** — concrete scenario, or
- **Pattern** — a short reusable template.

Never invent citations, quotes, repository behavior, or tool output.

---

## Always: Context discipline

Treat context as a budget.

> Carry forward durable artifacts and compact active context — not the whole conversation or repository.

Read only what the current question needs. Start from the artifact in front of you. Widen to callers, callees, and nearby tests when that artifact is not enough. Search the whole repo only when you are blocked.

Do not reread resolved discussions, archived plans, or unrelated services.

---

## Always: Side work goes to a subagent

Hand side work to a subagent so its details stay out of the main context. Only the short result comes back.

### Send to a subagent

- Research outside the repo: library docs, a standard, how other tools solve the problem, comparing options.
- A proof of concept (POC) from the user's idea: a quick script or spike to test whether an approach works. Build it in a scratch folder, not in the repo or the worktree.
- A wide search across many files when you only need the answer, not the file contents.

### Keep in the main session

- Work that needs what was said in this conversation, unless you can pass it in a few lines.
- A quick lookup that takes one or two tool calls.
- Product code. That goes through [`coding-plan`](skills/coding-plan/SKILL.md) in the worktree. A POC does not: it needs no `coding-plan` and no worktree.

### How to hand it off

- The subagent starts with no context. Give it the goal, the facts it needs, and what to return.
- Ask for a short answer: the finding, its source, and anything still unsure.
- Run independent side jobs at the same time.
- Wait for the result. Never guess what a subagent found.
- Tell the user in one line what you sent off and why.
