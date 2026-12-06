#!/bin/sh
# Proves the manager-tmux and worker skills ship with frontmatter, and that the
# brief and handoff templates carry every field of the orchestration contract.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)

fail() {
  echo "fail: $1" >&2
  exit 1
}

for skill in manager-tmux worker-tmux; do
  file="$ROOT/skills/agent-tmux/$skill/SKILL.md"
  [ -f "$file" ] || fail "missing $file"
  [ "$(sed -n 1p "$file")" = "---" ] || fail "$skill: frontmatter must start on line 1"
  grep -q "^name: $skill\$" "$file" || fail "$skill: name must equal the folder name"
  grep -q "^description:" "$file" || fail "$skill: description missing"
done

brief="$ROOT/templates/worker-brief.md"
[ -f "$brief" ] || fail "missing $brief"
for field in task_id parent parent_task goal paths acceptance depends_on allowed_writes return execution mode skills instructions; do
  grep -q "$field" "$brief" || fail "brief template lacks $field"
done

handoff="$ROOT/templates/worker-handoff.md"
[ -f "$handoff" ] || fail "missing $handoff"
for field in task_id status findings decisions blockers pending_human artifacts updated next_action; do
  grep -q "$field" "$handoff" || fail "handoff template lacks $field"
done

grep -q "templates/worker-brief.md" "$ROOT/skills/agent-tmux/manager-tmux/SKILL.md" || fail "manager-tmux must link the brief template"
grep -q "templates/worker-handoff.md" "$ROOT/skills/agent-tmux/worker-tmux/SKILL.md" || fail "worker-tmux must link the handoff template"

# Child Workers: the approval is recorded only after a human yes in the child's own window.
worker="$ROOT/skills/agent-tmux/worker-tmux/SKILL.md"
for phrase in "child create" "task approve --task" "--as human" "--to parent" "task drop" "## Child Workers"; do
  grep -q -- "$phrase" "$worker" || fail "worker-tmux must cover: $phrase"
done
grep -q "scope or acceptance, not just its wording" "$worker" || fail "worker-tmux must send a child scope change up"
grep -q "child-started" "$ROOT/skills/agent-tmux/manager-tmux/SKILL.md" || fail "manager-tmux must handle child-started"

# Nested skills load only when the manifest names their folder.
grep -q '"./skills/agent-tmux/"' "$ROOT/.claude-plugin/plugin.json" || fail "plugin.json must list ./skills/agent-tmux/"
for f in "$ROOT"/skills/agent-tmux/*/*.md; do
  for link in $(grep -o '](\.[^)#]*' "$f" | sed 's/^](//'); do
    [ -e "$(dirname "$f")/$link" ] || fail "broken link in $f: $link"
  done
done

echo "ok"
