#!/bin/sh
# End to end with real tmux and a fake claude: a child asks for approval, the
# dashboard shows it, a rejection and a re-request, an approval of the new
# brief, the owner told through the normal message path and resuming only on
# a verified receipt, the Manager never told; an outbox event left by a crash
# sent by start; count retention with a replayed key; a plain session
# untouched.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
command -v tmux >/dev/null 2>&1 || { echo "skip: no tmux"; exit 0; }

TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_SOCKET="at-test-$$"
DASH_PID=""
cleanup() {
  [ -n "$DASH_PID" ] && kill "$DASH_PID" 2>/dev/null || true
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

command -v curl >/dev/null 2>&1 || { echo "skip: no curl"; exit 0; }
G="$TMP/proj/data/groups/appr"
export AGENT_TMUX_GROUP="$G"
CLI_() { "$CLI" "$@" 2>/dev/null; }
code_of() { field error.code; }
brief() { mkdir -p "$G/workers" && echo "# brief $1 ${2:-v1}" > "$G/workers/$1-brief.md" && echo "$G/workers/$1-brief.md"; }
idle() { wait_for "'$CLI' status | grep -q '\"id\":\"$1\",\"role\":\"worker\",\"session_state\":\"idle\"'" "$1 idle"; }

CLI_ init --project data --cwd "$TMP/work" >/dev/null || fail "init"
R=$(CLI_ status | field runtime)
CLI_ member add --id A --cwd "$TMP/work" --as human >/dev/null
CLI_ task register --task TA --worker A --as human >/dev/null
CLI_ start --as human >/dev/null || fail "start"
CLI_ open --id A --as human >/dev/null || fail "open A"
idle A
CLI_ task update --task TA --status Running --as A >/dev/null || fail "start TA"
B1=$(brief A1)
CLI_ child create --id A1 --task TA1 --parent-task TA --brief "$B1" --key c1 --as A >/dev/null || fail "create A1"
CLI_ open --id A1 --as A >/dev/null || fail "open A1"
idle A1

# the child asks; the dashboard shows it
out=$(CLI_ approval request --task TA1 --kind child-start --gate-key child-start:TA1:1 --artifact "$B1" --summary "start A1" --key r1 --as A1)
APR=$(echo "$out" | field approval.id)
[ -n "$APR" ] || fail "request: $out"
CLI_ task get --task TA1 | field task.state | grep -qx WaitingForHuman || fail "request should set WaitingForHuman"
dash=$(CLI_ dashboard --no-open --member manager) || fail "dashboard: $dash"
DASH_PID=$(echo "$dash" | field pid)
URL=$(echo "$dash" | field url)
BASE=${URL%/#*}
TOK=${URL#*#token=}
api() { curl -s -H "Authorization: Bearer $TOK" "$BASE$1"; }
decide() { curl -s -X POST -H "Authorization: Bearer $TOK" -H "Origin: $BASE" -H "Content-Type: application/json" --data "$2" "$BASE/api/approvals/$1/decision"; }
api /api/snapshot | field approvals | grep -q "$APR" || fail "dashboard should list $APR"
SHA=$(api "/api/approvals/$APR" | field current_sha256)
[ ${#SHA} = 64 ] || fail "preview digest"

# reject: the owner hears it through its pane, the Manager does not
decide "$APR" "{\"decision\":\"reject\",\"expectedVersion\":1,\"artifactSha256\":\"$SHA\",\"reason\":\"smaller scope\",\"key\":\"e2e-reject-1\"}" | field approval.status | grep -qx rejected || fail "reject"
wait_for "grep -q 'type=approval-decision' '$TMP/logs/A1.log'" "A1 gets the rejection"
CLI_ task update --task TA1 --status Running --as A1 | code_of | grep -qx approval_required || fail "a rejected child must not start"

# the parent changes the brief; the child asks again; the human approves the new bytes
B1=$(brief A1 v2)
CLI_ task brief --task TA1 --artifact "$B1" --as A >/dev/null || fail "rebrief"
idle A1
APR2=$(CLI_ approval request --task TA1 --kind child-start --gate-key child-start:TA1:2 --artifact "$B1" --key r2 --as A1 | field approval.id)
[ "$APR2" != "$APR" ] || fail "a re-request is a new record"
SHA2=$(api "/api/approvals/$APR2" | field current_sha256)
decide "$APR2" "{\"decision\":\"approve\",\"expectedVersion\":1,\"artifactSha256\":\"$SHA\",\"key\":\"e2e-approve-old\"}" | code_of | grep -qx artifact_changed || fail "an approve of the old bytes must fail"
decide "$APR2" "{\"decision\":\"approve\",\"expectedVersion\":1,\"artifactSha256\":\"$SHA2\",\"key\":\"e2e-approve-2\"}" | field approval.status | grep -qx approved || fail "approve"
wait_for "[ \$(grep -c 'type=approval-decision' '$TMP/logs/A1.log') -ge 2 ]" "A1 gets the approval"
# the owner resumes only on a verified receipt
CLI_ approval get --id "$APR2" | field artifact_current.matches | grep -qx true || fail "approval get"
CLI_ approval consume --id "$APR2" --gate-key child-start:TA1:2 --expected-version 2 --key k2 --as A1 | field receipt.approval_id | grep -qx "$APR2" || fail "consume"
CLI_ task update --task TA1 --status Running --as A1 | field task.state | grep -qx Running || fail "A1 starts"
grep -q 'approval' "$TMP/logs/manager.log" && fail "the Manager must not be told about approvals"
grep -q 'child-started' "$TMP/logs/manager.log" && fail "the Manager must not be told about a routine child"
CLI_ inbox --for manager | field messages | grep -qx '\[\]' || fail "the Manager inbox stays empty"
kill "$DASH_PID"; DASH_PID=""

# an outbox event left by a crash is sent by the next start
idle A1
echo "# done" > "$G/workers/A1-TA1-handoff.md"
node -e 'process.env.AGENT_TMUX_STATE_DIR=process.argv[3];require(process.argv[1]+"/state").setPath(process.argv[2],"A1",{task:"TA1",artifact:process.argv[2]+"/workers/A1-TA1-handoff.md",done:true},"handoff")' "$ROOT/scripts/agent-tmux-lib" "$G" "$AGENT_TMUX_STATE_DIR"
CLI_ status | field outbox | grep -qx 1 || fail "the event should wait in the outbox"
CLI_ start --as human | field outbox.sent | grep -qx 1 || fail "start should send the outbox event"
CLI_ inbox --for A | grep -q '"type":"task-done"' || fail "the parent gets task-done"
CLI_ start --as human | field outbox.sent | grep -qx 0 || fail "no second send"

# count retention: limit 2, three keyed acks, the oldest key still deduped
for i in 1 2 3; do
  mid=$(CLI_ send --to A --type note --body "n$i" --key ret-$i --as manager | field message.id)
  AGENT_TMUX_ARCHIVE_MAX_MESSAGES=2 "$CLI" ack --message-id "$mid" --as A >/dev/null 2>&1 || fail "ack $i"
done
n=$(ls "$R/messages/archive" | wc -l | tr -d ' ')
[ "$n" -le 2 ] || fail "archive should hold at most 2, has $n"
CLI_ send --to A --type note --body "n1" --key ret-1 --as manager | field repeated | grep -qx true || fail "a pruned key must still dedupe"
CLI_ inbox --for A --pending | grep -q '"body":"n1"' && fail "no new delivery for a replayed key"
CLI_ message prune --dry-run | field dry_run | grep -qx true || fail "prune dry run"

# a plain session (no group variables) is untouched
before=$(ls -R "$TMP/state" | cksum)
out=$(printf '{}' | env -u AGENT_TMUX_GROUP -u AGENT_TMUX_ID "$CLI" hook prompt)
[ -z "$out" ] || fail "a plain session got context: $out"
[ "$(ls -R "$TMP/state" | cksum)" = "$before" ] || fail "a plain session changed runtime files"

echo "ok"
