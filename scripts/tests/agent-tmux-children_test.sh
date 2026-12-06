#!/bin/sh
# Proves a parent opens its children's windows, the tree comes back after a
# tmux server loss with approvals kept and no duplicate windows, a dropped
# child is not reopened, and closing a child's task closes its window.
# Uses its own tmux server and a fake claude.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
command -v tmux >/dev/null 2>&1 || { echo "skip: no tmux"; exit 0; }

TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_SOCKET="at-test-$$"
cleanup() {
  tmux -L "$AGENT_TMUX_SOCKET" kill-server 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  echo "fail: $1" >&2
  for f in "$TMP"/logs/*.log; do [ -f "$f" ] && { echo "--- $f" >&2; cat "$f" >&2; }; done
  [ -f "$R/hook-errors.log" ] && { echo "--- hook errors" >&2; cat "$R/hook-errors.log" >&2; }
  exit 1
}

field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"; }

wait_for() {
  i=0
  while ! sh -c "$1" >/dev/null 2>&1; do
    i=$((i + 1))
    [ $i -gt 75 ] && fail "timed out waiting for: $2"
    sleep 0.2
  done
}

mkdir -p "$TMP/logs" "$TMP/claude" "$TMP/work"
export CLAUDE_CONFIG_DIR="$TMP/claude"
export FAKE_LOG_DIR="$TMP/logs"
export AGENT_TMUX_CLAUDE="$TMP/fake-claude"

# A stand-in for Claude Code: the same input-box mark, the same hooks per
# turn, a transcript after the first turn, and "already in use" on reuse.
cat > "$AGENT_TMUX_CLAUDE" <<'EOF'
#!/bin/sh
LOG="$FAKE_LOG_DIR/$AGENT_TMUX_ID.log"
sid=""; mode=new; prompt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id) sid=$2; shift 2 ;;
    --resume) sid=$2; mode=resume; shift 2 ;;
    -n) shift 2 ;;
    --settings) echo "settings $2" >> "$LOG"; shift 2 ;;
    *) prompt=$1; shift ;;
  esac
done
T="$CLAUDE_CONFIG_DIR/projects/-fake"
mkdir -p "$T"
if [ "$mode" = new ] && [ -f "$T/$sid.jsonl" ]; then echo "Error: Session ID $sid is already in use."; exit 1; fi
echo "start $mode $sid" >> "$LOG"
turn() {
  ctx=$(printf '{"session_id":"%s"}' "$sid" | "$AGENT_TMUX_BIN" hook prompt)
  echo "prompt: $1" >> "$LOG"
  [ -n "$ctx" ] && printf 'context: %s\n' "$ctx" >> "$LOG"
  echo '{}' >> "$T/$sid.jsonl"
  printf '{"session_id":"%s"}' "$sid" | "$AGENT_TMUX_BIN" hook stop --delay 0.1
}
[ -n "$prompt" ] && turn "$prompt"
while :; do
  # The real box shows a dim suggested reply; it must not count as typed.
  printf '\342\235\257\302\240\033[2msuggested reply\033[0m'
  IFS= read -r line || exit 0
  turn "$line"
done
EOF
chmod +x "$AGENT_TMUX_CLAUDE"


G="$TMP/proj/data/groups/tree"
export AGENT_TMUX_GROUP="$G"
CLI_() { "$CLI" "$@" 2>/dev/null; }
code_of() { field error.code; }
windows() { tmux -L "$AGENT_TMUX_SOCKET" list-windows -a | wc -l | tr -d ' '; }
brief() { mkdir -p "$G/workers" && echo "# brief $1" > "$G/workers/$1-brief.md" && echo "$G/workers/$1-brief.md"; }
idle() { wait_for "'$CLI' status | grep -q '\"id\":\"$1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "$1 idle"; }

CLI_ init --project data --cwd "$TMP/work" >/dev/null || fail "init"
R=$(CLI_ status | field runtime)
CLI_ member add --id A --cwd "$TMP/work" --as human >/dev/null
CLI_ member add --id B --cwd "$TMP/work" --as human >/dev/null
CLI_ task register --task TA --worker A --as human >/dev/null
CLI_ start --as human >/dev/null || fail "start"
CLI_ open --id A --as human | field action | grep -qx new || fail "open A"
idle A
CLI_ task update --task TA --status Running --as A >/dev/null || fail "start TA"

# the parent opens its own child; nobody else but the manager may
CLI_ child create --id A1 --task TA1 --parent-task TA --brief "$(brief A1)" --as A >/dev/null || fail "create A1"
CLI_ open --id A1 --as B | code_of | grep -qx not_parent || fail "B must not open A's child"
CLI_ open --id A1 --as A | field action | grep -qx new || fail "A opens A1"
wait_for "grep -q 'Brief: $G/workers/A1-brief.md' '$TMP/logs/A1.log'" "A1 reads its brief"
idle A1
CLI_ open --id A1 --as A | field action | grep -qx reuse || fail "a second open reuses the window"
CLI_ task approve --task TA1 --as human >/dev/null && CLI_ task update --task TA1 --status Running --as A1 >/dev/null || fail "start A1"
CLI_ child create --id A11 --task TA11 --parent-task TA1 --brief "$(brief A11)" --as A1 >/dev/null || fail "create A11"
CLI_ open --id A11 --as A1 | field action | grep -qx new || fail "A1 opens A11"
idle A11
CLI_ task approve --task TA11 --as human >/dev/null && CLI_ task update --task TA11 --status Running --as A11 >/dev/null || fail "start A11"
CLI_ child create --id A12 --task TA12 --parent-task TA1 --brief "$(brief A12)" --as A1 >/dev/null || fail "create A12"
CLI_ open --id A12 --as A1 | field action | grep -qx new || fail "A1 opens A12"
idle A12
[ "$(windows)" = 5 ] || fail "expected manager, A, A1, A11, A12 windows, got $(windows)"

# a dropped child's window closes and recovery leaves it alone
CLI_ task drop --task TA12 --reason "not needed" --as A1 | field retired | grep -q '"window":"closed"' || fail "dropping A12 should close its window"
[ "$(windows)" = 4 ] || fail "A12's window should be gone"

# tmux server lost: the tree comes back, approvals kept, no duplicates
tmux -L "$AGENT_TMUX_SOCKET" kill-server
CLI_ start --as human > "$TMP/rec.json"
for m in manager A A1 A11; do field resumed < "$TMP/rec.json" | grep -q "\"$m\"" || fail "$m should resume: $(cat "$TMP/rec.json")"; done
field resumed < "$TMP/rec.json" | grep -q '"A12"' && fail "a dropped child must not be reopened"
field recovery_pending < "$TMP/rec.json" | grep -q '"TA11"' || fail "Running TA11 should become RecoveryPending"
CLI_ task get --task TA11 | field task.approval.by | grep -qx human || fail "recovery keeps the approval"
CLI_ task update --task TA11 --status Running --as A11 | field task.state | grep -qx Running || fail "A11 runs again after checking"
CLI_ start --as human | field created | grep -qx '\[\]' || fail "a second start created windows"
[ "$(windows)" = 4 ] || fail "duplicate windows after recovery: $(windows)"
CLI_ status | grep -q '"id":"A11","role":"worker","session_state":"[a-z]*","window":"[^"]*","session_id":"[^"]*","parent":"A1","depth":3' || fail "status should show A11 under A1"

# reopening a retired child counts against the limits
live=$(CLI_ status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).members.filter(m=>m.session_state!=="retired").length))')
CLI_ limits set --members "$live" --as human >/dev/null
CLI_ open --id A12 --as A1 | code_of | grep -qx limit_members || fail "reopening A12 over the limit"
CLI_ limits set --members 8 --as human >/dev/null

# a reopen whose launch fails goes back to retired, so it holds no slot
mv "$TMP/work" "$TMP/work.gone"
CLI_ open --id A12 --as A1 | field action | grep -qx unavailable || fail "a reopen without its folder is unavailable"
CLI_ status | grep -q '"id":"A12","role":"worker","session_state":"retired"' || fail "a failed reopen should go back to retired"
mv "$TMP/work.gone" "$TMP/work"

# the parent completes and closes its child, which closes the child's window
idle A11
echo "# done" > "$G/workers/A11-TA11-handoff.md"
CLI_ task handoff --task TA11 --artifact "$G/workers/A11-TA11-handoff.md" --done --as A11 >/dev/null || fail "A11 hands off"
CLI_ task update --task TA11 --status Completed --as A1 >/dev/null || fail "A1 completes TA11"
out=$(CLI_ task close --task TA11 --as A1)
echo "$out" | field retired.window | grep -qx closed || fail "closing TA11 should close A11's window: $out"
[ "$(windows)" = 3 ] || fail "A11's window should be gone"

echo "ok"
