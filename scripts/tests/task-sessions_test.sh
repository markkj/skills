#!/bin/sh
# A Claude Stop keeps one row per session in the task file's "## AI Sessions"
# table. It changes only its own row and keeps the Note and First cells.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
RECORD="$ROOT/hooks/record-turn.js"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "fail: $1" >&2
  exit 1
}

TASK_DIR="$TMP/proj/alpha/WORK-1"
TASK="$TASK_DIR/task-one.md"
mkdir -p "$TASK_DIR" "$TMP/cfg"
printf '%s\n' "$TMP/proj" > "$TMP/cfg/project-path"
export MARKKJ_CONFIG_DIR="$TMP/cfg"
export PROJECT_PATH="$TMP/proj"

cat > "$TMP/turn.jsonl" <<'JSON'
{"type":"user","uuid":"p1","message":{"role":"user","content":"plan it"}}
{"type":"assistant","message":{"id":"o1","model":"claude-opus-5-5","content":[{"type":"tool_use","name":"Skill","input":{"skill":"markkj-skills:plan"}}],"usage":{"input_tokens":1,"output_tokens":1}}}
JSON

stop() {
  node "$RECORD" <<EOF
{"hook_event_name":"${2:-Stop}","session_id":"$1","agent_id":"ag1","cwd":"$TASK_DIR","transcript_path":"$TMP/turn.jsonl","agent_transcript_path":"$TMP/turn.jsonl"}
EOF
}

rows() {
  grep -c "^| Claude Code | \`$1\`" "$TASK" || true
}

# No section yet: the first Stop adds the heading, the table, and its row.
printf '# WORK-1: One\n\n## Goal\n\nShip it.\n' > "$TASK"
stop s1
grep -q '^## AI Sessions$' "$TASK" || fail "no AI Sessions heading: $(cat "$TASK")"
grep -q '^| Agent | Session | Resume | Model | First | Last | Stage | Note |$' "$TASK" || fail "no table header"
row=$(grep '^| Claude Code | `s1`' "$TASK")
printf '%s' "$row" | grep -q '`claude-kj --resume s1`' || fail "no resume command: $row"
printf '%s' "$row" | grep -q 'claude-opus-5-5' || fail "no model: $row"
printf '%s' "$row" | grep -q '| plan |' || fail "no stage: $row"
grep -q '^Ship it.$' "$TASK" || fail "existing body lost"

# The same session again: still one row.
stop s1
[ "$(rows s1)" = "1" ] || fail "second Stop added a row: $(cat "$TASK")"

# Notes, the first date, and other agents' rows are kept. A new session
# joins the same table, before the next section.
cat > "$TASK" <<'MD'
# WORK-1: One

## AI Sessions

| Agent | Session | Resume | Model | First | Last | Stage | Note |
|---|---|---|---|---|---|---|---|
| Codex | `019b-aaaa` | `codex resume 019b-aaaa` | gpt-5 | 2026-12-01 | 2026-12-02 | design | wrote design-one.md |
| Claude Code | `s1` | `claude-kj --resume s1` | old-model | 2026-11-30 | 2026-11-30 | design | a \| b note |

## Execution Log

- 2026-11-30 10:00 - Created task folder.
MD
stop s1
stop s2
row=$(grep '^| Claude Code | `s1`' "$TASK")
printf '%s' "$row" | grep -q '| 2026-11-30 |' || fail "First date changed: $row"
printf '%s' "$row" | grep -q 'a \\| b note |$' || fail "Note lost: $row"
printf '%s' "$row" | grep -q 'claude-opus-5-5' || fail "model not updated: $row"
printf '%s' "$row" | grep -q '| plan |' || fail "stage not updated: $row"
grep -q '^| Codex | `019b-aaaa` | `codex resume 019b-aaaa` | gpt-5 | 2026-12-01 | 2026-12-02 | design | wrote design-one.md |$' "$TASK" || fail "Codex row changed"
[ "$(rows s2)" = "1" ] || fail "new session row missing"
table_end=$(grep -n '^| Claude Code | `s2`' "$TASK" | cut -d: -f1)
log_at=$(grep -n '^## Execution Log$' "$TASK" | cut -d: -f1)
[ "$table_end" -lt "$log_at" ] || fail "new row not inside the table: $(cat "$TASK")"
grep -q 'Created task folder' "$TASK" || fail "execution log lost"

# A subagent run is part of its parent session: no row of its own.
stop s3 SubagentStop
[ "$(rows s3)" = "0" ] || fail "subagent added a row"

# Tracking off writes nothing.
CLAUDE_PLUGIN_OPTION_track_turns=false stop s4
[ "$(rows s4)" = "0" ] || fail "tracking off wrote a row"

# A session id that is not a plain id is not written into the file.
stop 'bad|id'
grep -q 'bad' "$TASK" && fail "unsafe session id written"

[ -z "$(ls "$TASK_DIR" | grep -v '^task-one.md$' || true)" ] || fail "temp file left in task folder"
echo "ok"
