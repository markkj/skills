#!/bin/sh
# Proves messages reach a ready pane without a human relay, wait while a pane
# is busy or holds typed text, are never sent twice, and survive a tmux server
# loss; and that start after the loss resumes saved sessions without making
# duplicates. Uses its own tmux server and a fake claude.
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

G="$TMP/proj/data/groups/g1"
export AGENT_TMUX_GROUP="$G"
"$CLI" init --project data --cwd "$TMP/work" >/dev/null || fail "init"
R=$("$CLI" status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).runtime))')
"$CLI" member add --id w1 --cwd "$TMP/work" --as human >/dev/null
"$CLI" member add --id w2 --cwd "$TMP/work" --as human >/dev/null
"$CLI" task register --task A --worker w1 --as human >/dev/null

# start opens the manager; open opens a worker
"$CLI" start --as human | field created | grep -q '"manager"' || fail "start should create the manager"
"$CLI" open --id w1 --as human | field action | grep -qx new || fail "open w1"
wait_for "grep -q 'prompt: Use the worker-tmux skill' '$TMP/logs/w1.log'" "w1 first prompt"
# Plain claude keeps the plugin off, so every window must turn it on itself.
grep -q 'settings {"enabledPlugins":{"markkj-skills@markkj-skills":true}}' "$TMP/logs/w1.log" || fail "worker window started without the markkj plugin on"
wait_for "'$CLI' status | grep -q '\"id\":\"w1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "w1 idle"
"$CLI" open --id w1 --as human | field action | grep -qx reuse || fail "second open must reuse the window"
[ "$(tmux -L "$AGENT_TMUX_SOCKET" list-windows -a | wc -l | tr -d ' ')" = 2 ] || fail "expected exactly 2 windows"

# ready pane: delivered through tmux, no human relay
"$CLI" task update --task A --status Running --as w1 >/dev/null
out=$("$CLI" send --to w1 --type note --task A --body "hello from manager" --as manager)
echo "$out" | field delivery.delivered | grep -qx 1 || fail "ready pane should get the message: $out"
mid=$(echo "$out" | field message.id)
wait_for "grep -q 'body: \"hello from manager\"' '$TMP/logs/w1.log'" "message body in w1's prompt context"
grep -q "prompt: \[agent-tmux\] 1 new message" "$TMP/logs/w1.log" || fail "pointer line was not typed"
"$CLI" inbox --for w1 --pending | grep -q "\"status\":\"input-sent\"" || fail "message should be input-sent"

# only the recipient acks
"$CLI" ack --message-id "$mid" --as w2 | field error.code | grep -qx not_recipient || fail "w2 must not ack"
"$CLI" ack --message-id "$mid" --as w1 | field message.status | grep -qx acknowledged || fail "ack"

# same key twice: one message, delivered once
wait_for "'$CLI' status | grep -q '\"id\":\"w1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "w1 idle again"
"$CLI" send --to w1 --type note --body "once" --key k1 --as manager >/dev/null
"$CLI" send --to w1 --type note --body "once" --key k1 --as manager | field changed | grep -qx false || fail "repeat key should not create a message"
[ "$(grep -l '"body": "once"' "$R"/messages/*.json | wc -l | tr -d ' ')" = 1 ] || fail "duplicate message file"

# busy pane: queued, then taken at the next prompt boundary
wait_for "'$CLI' status | grep -q '\"id\":\"w1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "w1 idle before busy test"
"$CLI" member set --id w1 --session-state busy --as w1 >/dev/null
"$CLI" send --to w1 --type note --body "while busy" --as manager | field delivery.reason | grep -qx session_busy || fail "busy pane must queue"
ctx=$(printf '{}' | AGENT_TMUX_ID=w1 "$CLI" hook prompt)
echo "$ctx" | grep -q "while busy" || fail "prompt hook should add the queued message"
"$CLI" member set --id w1 --session-state idle --as w1 >/dev/null

# typed but unsent text: never typed over
pane=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).members.w1.pane_id)' "$R/state.json")
tmux -L "$AGENT_TMUX_SOCKET" send-keys -t "$pane" -l "human draft"
sleep 0.3
"$CLI" send --to w1 --type note --body "after draft" --as manager | field delivery.reason | grep -qx input_not_empty || fail "typed input must queue"
grep -q "human draft" "$TMP/logs/w1.log" && fail "draft was submitted"
tmux -L "$AGENT_TMUX_SOCKET" send-keys -t "$pane" C-u
sleep 0.3
"$CLI" deliver --for w1 | field results | grep -q '"delivered":1' || fail "deliver after the draft is cleared"

# broadcast: one message per recipient
"$CLI" broadcast --to w1,w2 --type setup-ready --artifact "$TMP/tool.md" --key b1 --as manager | field messages | grep -q '"to":"w2"' || fail "broadcast"

# a message left half-sent is reported, not replayed
"$CLI" send --to w2 --type note --body "half sent" --key hs --as manager >/dev/null
hs=$(grep -l '"body": "half sent"' "$R"/messages/*.json | head -1)
node -e 'const f=process.argv[1];const m=JSON.parse(require("fs").readFileSync(f));m.status="sending";require("fs").writeFileSync(f,JSON.stringify(m))' "$hs"

# tmux server lost: start resumes saved sessions and marks Running work
tmux -L "$AGENT_TMUX_SOCKET" kill-server
"$CLI" recover --dry-run --as human > "$TMP/dry.json"
field resumed < "$TMP/dry.json" | grep -q w1 || fail "dry run should plan to resume w1"
"$CLI" task get --task A | field task.state | grep -qx Running || fail "dry run must not change state"
"$CLI" start --as human > "$TMP/rec.json"
field resumed < "$TMP/rec.json" | grep -q '"w1"' || fail "w1 should resume: $(cat "$TMP/rec.json")"
field resumed < "$TMP/rec.json" | grep -q '"manager"' || fail "manager should resume"
field recovery_pending < "$TMP/rec.json" | grep -q '"A"' || fail "Running A should become RecoveryPending"
field uncertain_messages < "$TMP/rec.json" | grep -q 'note' || fail "half-sent message should be reported"
field previous_shutdown < "$TMP/rec.json" | grep -qx unclean || fail "shutdown should read unclean"
wait_for "grep -q 'start resume' '$TMP/logs/w1.log'" "w1 resumed with --resume"
grep -q "already in use" "$TMP/logs/w1.log" && fail "a used session id was started again"

# a launch that dies at once is reported, not counted as resumed
AGENT_TMUX_CLAUDE=false "$CLI" member add --id w3 --cwd "$TMP/work" --as human >/dev/null
out3=$(AGENT_TMUX_CLAUDE=false "$CLI" open --id w3 --as human); echo "$out3" | field reason | grep -qx claude_exited_at_launch || fail "failed launch should be reported: $out3"

# start again: nothing new
"$CLI" start --as human > "$TMP/rec2.json"
field reused < "$TMP/rec2.json" | grep -q '"w1"' || fail "second start should reuse"
field created < "$TMP/rec2.json" | grep -qx '\[\]' || fail "second start created windows"
[ "$(tmux -L "$AGENT_TMUX_SOCKET" list-windows -a | wc -l | tr -d ' ')" = 2 ] || fail "duplicate windows after second start"

# a corrupt state file is restored from the last good copy and kept aside
echo '{torn' > "$R/state.json"
"$CLI" recover --as human | field state_restored | grep -qx true || fail "state should be restored"
ls "$R"/state.corrupt-*.json >/dev/null 2>&1 || fail "corrupt state was not kept"
"$CLI" task get --task A | field task.id | grep -qx A || fail "restored state lacks task A"

# closing a worker's last task closes its window but keeps its session
"$CLI" task update --task A --status Running --as human >/dev/null || fail "A back to Running"
echo "# done" > "$G/workers/w1-A-handoff.md"
"$CLI" task handoff --task A --artifact "$G/workers/w1-A-handoff.md" --done --as w1 >/dev/null
"$CLI" task update --task A --status Completed --as human >/dev/null || fail "complete A"
wait_for "'$CLI' status | grep -q '\"id\":\"w1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "w1 idle before close"
out=$("$CLI" task close --task A --as human)
echo "$out" | field retired.window | grep -qx closed || fail "w1 window should close: $out"
tmux -L "$AGENT_TMUX_SOCKET" list-windows -a -F '#{window_name}' | grep -qx w1 && fail "w1 window still open"
"$CLI" status | grep -q '"id":"w1","role":"worker","session_state":"retired"' || fail "w1 should be retired"
sid=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).members.w1.session_id)' "$R/state.json")
[ -n "$sid" ] || fail "retired w1 lost its session id"
"$CLI" start --as human | field resumed | grep -q w1 && fail "start must not reopen a retired worker"
"$CLI" open --id w1 --as human | field action | grep -qx resume || fail "open should resume a retired worker"

echo "ok"
