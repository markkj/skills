#!/bin/sh
# Proves start --adopt-session moves the current Claude conversation into the
# group's Manager window: the window waits for the original process to exit,
# then resumes the same session id. It refuses when that would be unsafe.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
command -v tmux >/dev/null 2>&1 || { echo "skip: no tmux"; exit 0; }

TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_SOCKET="at-adopt-$$"
ORIG=""
cleanup() {
  [ -n "$ORIG" ] && kill "$ORIG" 2>/dev/null || true
  tmux -L "$AGENT_TMUX_SOCKET" kill-server 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() {
  echo "fail: $1" >&2
  [ -f "$TMP/logs/manager.log" ] && cat "$TMP/logs/manager.log" >&2
  exit 1
}
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"; }
wait_for() {
  i=0
  while ! sh -c "$1" >/dev/null 2>&1; do
    i=$((i + 1)); [ $i -gt 75 ] && fail "timed out waiting for: $2"
    sleep 0.2
  done
}

mkdir -p "$TMP/logs" "$TMP/claude/projects/-fake" "$TMP/work"
export CLAUDE_CONFIG_DIR="$TMP/claude"
export FAKE_LOG_DIR="$TMP/logs"
export AGENT_TMUX_CLAUDE="$TMP/fake-claude"
cat > "$AGENT_TMUX_CLAUDE" <<'EOF'
#!/bin/sh
sid=""; mode=new
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id) sid=$2; shift 2 ;;
    --resume) sid=$2; mode=resume; shift 2 ;;
    -n|--settings) shift 2 ;;
    *) shift ;;
  esac
done
echo "start $mode $sid" >> "$FAKE_LOG_DIR/$AGENT_TMUX_ID.log"
exec sleep 300
EOF
chmod +x "$AGENT_TMUX_CLAUDE"

G="$TMP/proj/data/groups/g1"
export AGENT_TMUX_GROUP="$G"
"$CLI" init --project data --cwd "$TMP/work" >/dev/null
R=$("$CLI" status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).runtime))')

SID=11111111-2222-3333-4444-555555555555
# no transcript: there is no conversation to move
"$CLI" start --adopt-session "$SID" --wait-pid 1 --as human | field error.code | grep -qx adopt_no_history || fail "adopting a session with no history must be refused"
echo '{}' > "$TMP/claude/projects/-fake/$SID.jsonl"

# not run from inside Claude Code and no --wait-pid: nothing to wait for
AGENT_TMUX_PID_LOOKUP=off "$CLI" start --adopt-session "$SID" --as human | field error.code | grep -qx no_claude_process || fail "must refuse when the original process is unknown"

# the original session is still running: the window waits, then resumes it
sleep 300 &
ORIG=$!
out=$("$CLI" start --adopt-session "$SID" --wait-pid "$ORIG" --as human)
echo "$out" | field adopted | grep -qx manager || fail "manager should be adopted: $out"
tmux -L "$AGENT_TMUX_SOCKET" list-windows -a -F '#{window_name}' | grep -qx manager || fail "manager window missing"
sleep 1.5
[ -f "$TMP/logs/manager.log" ] && fail "claude resumed while the original was still running"
tmux -L "$AGENT_TMUX_SOCKET" capture-pane -p -t "=agent-g1:=manager" | grep -q "Type /exit" || fail "window should say it is waiting"
kill "$ORIG"; ORIG=""
wait_for "grep -qx 'start resume $SID' '$TMP/logs/manager.log'" "resume after the original exits"
node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1])).members.manager; if (m.session_id!==process.argv[2]||m.launch_id!==process.argv[2]) process.exit(1)' "$R/state.json" "$SID" || fail "manager should carry the adopted session id"

# adopting again while that window is live changes nothing
"$CLI" start --adopt-session "$SID" --wait-pid 1 --as human | field reused | grep -q manager || fail "second adopt should reuse the live window"

# a group whose manager already has another live session refuses a new one
"$CLI" start --adopt-session 99999999-2222-3333-4444-555555555555 --wait-pid 1 --as human | field error.code | grep -qx manager_exists || fail "must not replace a live manager"

# a launch that fails after the wait marks the manager unavailable
tmux -L "$AGENT_TMUX_SOCKET" kill-server
rm -f "$TMP/logs/manager.log"
sleep 300 &
ORIG=$!
AGENT_TMUX_CLAUDE=false "$CLI" start --adopt-session "$SID" --wait-pid "$ORIG" --as human >/dev/null
kill "$ORIG"; ORIG=""
wait_for "'$CLI' status | grep -q '\"id\":\"manager\",\"role\":\"manager\",\"session_state\":\"unavailable\"'" "manager unavailable after a failed launch"

echo "ok"
