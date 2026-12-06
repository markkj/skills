#!/bin/sh
# Proves the state CLI validates every shared change: ownership, allowed
# transitions, dependency gates, stale revisions, repeated requests, path
# boundaries, and parallel writers that must not lose an update.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "fail: $1" >&2
  exit 1
}

G="$TMP/proj/data/groups/oncall"
export AGENT_TMUX_GROUP="$G"
unset AGENT_TMUX_ID || true

at() { "$CLI" "$@" 2>/dev/null; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"; }
code_of() { field error.code; }

# init is idempotent
at init --project data >/dev/null || fail "init failed"
R=$("$CLI" status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).runtime))')
[ -f "$R/state.json" ] || fail "state.json missing"
case "$R" in "$TMP/state/"*) ;; *) fail "runtime folder should sit under AGENT_TMUX_STATE_DIR: $R" ;; esac
for x in state.json messages checkpoint .lock; do [ -e "$G/$x" ] && fail "runtime file $x must not be in the Project Path"; done
[ -d "$G/workers" ] || fail "workers folder should stay in the Project Path"
at init --project data | field changed | grep -qx false || fail "second init should not change state"

at member add --id w1 --role worker --cwd "$TMP" --as manager >/dev/null || fail "member add w1"
at member add --id w2 --role worker --cwd "$TMP" --as manager >/dev/null || fail "member add w2"

# register, with a dependency
at task register --task A --worker w1 --title "first" --skills workflow-high --as manager | field task.state | grep -qx Ready || fail "A without deps should be Ready"
at task register --task B --worker w2 --depends-on A --as manager | field task.state | grep -qx Pending || fail "B with open dep should be Pending"
at task register --task A --worker w1 --as manager | code_of | grep -qx exists || fail "duplicate register should be refused"
at task register --task C --worker nobody --as manager | code_of | grep -qx unknown_member || fail "unknown worker should be refused"

# only the manager or the owning worker may change a task
at task update --task A --status Running --as w2 | code_of | grep -qx not_owner || fail "w2 must not update A"
at task update --task A --status Running --summary "started" --as w1 | field task.state | grep -qx Running || fail "w1 should start A"

# dependency gate
at task update --task B --status Running --as w2 | code_of | grep -qx dependency_open || fail "B must wait for A"

# invalid transition
at task update --task A --status Pending --as w1 | code_of | grep -qx bad_transition || fail "Running -> Pending must be refused"

# stale revision
rev=$(at task get --task A | field task.revision)
at task update --task A --status Blocked --expected-revision $((rev - 1)) --as w1 | code_of | grep -qx stale_revision || fail "stale revision should be refused"

# idempotent retry with a key: the second call changes nothing
at task update --task A --status WaitingForHuman --key k1 --as w1 | field changed | grep -qx true || fail "first keyed update"
r1=$(at task get --task A | field task.revision)
at task update --task A --status WaitingForHuman --key k1 --as w1 | field changed | grep -qx false || fail "repeated key must not change"
r2=$(at task get --task A | field task.revision)
[ "$r1" = "$r2" ] || fail "repeated key bumped the revision"

# Completed needs the manager and a handoff on disk
at task update --task A --status Ready --as w1 >/dev/null
at task update --task A --status Running --as w1 >/dev/null
at task update --task A --status Completed --as manager | code_of | grep -qx no_handoff || fail "Completed without handoff"
mkdir -p "$G/workers"
echo "# handoff" > "$G/workers/w1-handoff.md"
at task handoff --task A --artifact "$TMP/elsewhere.md" --as w1 | code_of | grep -qx outside_group || fail "handoff outside the group"
at task handoff --task A --artifact "$G/workers/w1-handoff.md" --done --as w1 | field task.done_claimed | grep -qx true || fail "handoff --done"
at task update --task A --status Completed --as w1 | code_of | grep -qx manager_only || fail "worker cannot mark Completed"
at task update --task A --status Completed --as manager | field task.state | grep -qx Completed || fail "manager completes A"

# B becomes Ready once A is Completed
at task update --task B --status Ready --as w2 | field task.state | grep -qx Ready || fail "B should be Ready now"

# ledger binding: must be an existing task-*.md
at task bind-ledger --task B --path "$TMP/missing/task-b.md" --as w2 | code_of | grep -qx bad_ledger || fail "missing ledger"
mkdir -p "$TMP/proj/data/WORK-2"
printf '# B\n\n- **Status:** Planning\n' > "$TMP/proj/data/WORK-2/task-b.md"
at task bind-ledger --task B --path "$TMP/proj/data/WORK-2/task-b.md" --as w2 | field task.ledger | grep -q "task-b.md" || fail "bind ledger"
at status --compact | field tasks | grep -q '"ledger_status":"Planning"' || fail "status should read the ledger status"

# a tool manifest in the owning task's folder is inside the project, so it is accepted
mkdir -p "$TMP/proj/data/WORK-2/tools/pipes"
echo "# manifest" > "$TMP/proj/data/WORK-2/tools/pipes/manifest.md"
at task handoff --task B --artifact "$TMP/proj/data/WORK-2/tools/pipes/manifest.md" --as w2 | field task.handoff | grep -q "tools/pipes/manifest.md" || fail "manifest in the project folder should be accepted"
mkdir -p "$TMP/proj/other"
echo "# x" > "$TMP/proj/other.md"
at task handoff --task B --artifact "$TMP/proj/other.md" --as w2 | code_of | grep -qx outside_group || fail "a file outside the project folder must be refused"

# failed tasks come back only through retry
at task update --task B --status Running --as w2 >/dev/null
at task update --task B --status Failed --as w2 >/dev/null
at task update --task B --status Ready --as w2 | code_of | grep -qx bad_transition || fail "Failed -> Ready needs retry"
at task retry --task B --as manager | field task.state | grep -qx Ready || fail "retry"

# close: only Completed tasks, archived in full, slim in state, hidden from status
at task close --task B --as manager | code_of | grep -qx not_completed || fail "close needs Completed"
at task close --task A --as w1 | code_of | grep -qx manager_only || fail "only the manager closes"
mkdir -p "$R/messages"
printf '{"id":"mA1","to":"w1","task":"A","type":"note","status":"acknowledged","body":"x","artifact":""}\n' > "$R/messages/mA1.json"
printf '{"id":"mA2","to":"w1","task":"A","type":"note","status":"pending","body":"y","artifact":""}\n' > "$R/messages/mA2.json"
out=$(at task close --task A --as manager)
echo "$out" | field task.closed | grep -qx true || fail "close A: $out"
echo "$out" | field compact_hint | grep -q "/compact" || fail "close should suggest /compact"
[ -f "$R/archive/tasks/A.json" ] || fail "full task A was not archived"
grep -q '"execution"' "$R/archive/tasks/A.json" || fail "archive should hold the full record"
node -e 'const t=JSON.parse(require("fs").readFileSync(process.argv[1])).tasks.A; if (t.execution||t.depends_on) process.exit(1)' "$R/state.json" || fail "state should keep only a slim A"
[ -f "$R/messages/archive/mA1.json" ] || fail "acked message for A should be archived"
[ -f "$R/messages/mA2.json" ] || fail "unacked message must stay"
at status --compact | field tasks | grep -q '"id":"A"' && fail "closed A should be hidden from compact status"
at status --compact | field done | grep -qx 1 || fail "status should count closed tasks"
at status --compact --all | field tasks | grep -q '"id":"A"' || fail "--all should show closed A"
at task close --task A --as manager | field changed | grep -qx false || fail "second close should change nothing"
at task register --task D --worker w2 --depends-on A --as manager | field task.state | grep -qx Ready || fail "closed A still counts as Completed for deps"

# a handled message leaves the live folder at once; the archive keeps its key
at member add --id w9 --cwd "$TMP" --as manager >/dev/null
at send --to w9 --type note --body "first" --key once-9 --as manager >/dev/null
mid=$(at inbox --for w9 | field messages | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')
at ack --message-id "$mid" --as w9 | field message.status | grep -qx acknowledged || fail "ack"
[ -f "$R/messages/$mid.json" ] && fail "acked message should leave the live folder"
[ -f "$R/messages/archive/$mid.json" ] || fail "acked message should be in the archive"
at inbox --for w9 | field messages | grep -qx '\[\]' || fail "inbox should be empty after ack"
at send --to w9 --type note --body "first" --key once-9 --as manager | field changed | grep -qx false || fail "a retried key after ack must not send again"
at ack --message-id "$mid" --as w9 | field changed | grep -qx false || fail "second ack should change nothing"

# the archive keeps the newest N acked messages; a file it cannot read stays
echo '{}' > "$R/messages/archive/old.json"
sleep 0.01
at send --to w9 --type note --body "second" --as manager >/dev/null
mid2=$(at inbox --for w9 | field messages | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')
AGENT_TMUX_ARCHIVE_MAX_MESSAGES=1 "$CLI" ack --message-id "$mid2" --as w9 2>/dev/null | field pruned | grep -qx 1 || fail "ack should prune down to 1"
[ -f "$R/messages/archive/old.json" ] || fail "an unreadable archive file must be left alone"
[ -f "$R/messages/archive/$mid.json" ] && fail "the older acked message should be pruned"
[ -f "$R/messages/archive/$mid2.json" ] || fail "the newest acked message must stay"
[ -f "$R/messages/dedup/$mid.json" ] || fail "a pruned keyed message keeps its tombstone"
at send --to w9 --type note --body "first" --key once-9 --as manager | field repeated | grep -qx true || fail "a pruned key is still a repeat"
at send --to w9 --type note --body "changed" --key once-9 --as manager | field error.code | grep -qx idempotency_conflict || fail "a reused key with new content must conflict"

# parallel writers: 20 updates of the session state, none lost
i=0
while [ $i -lt 20 ]; do
  "$CLI" task register --task "P$i" --worker w1 --as manager >/dev/null 2>&1 &
  i=$((i + 1))
done
wait
n=$(at status --compact | field tasks | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).filter(t=>t.id.startsWith("P")).length))')
[ "$n" = 20 ] || fail "parallel registers lost updates: $n of 20"

# a broken state file is reported, not overwritten
cp "$R/state.json" "$TMP/good.json"
echo '{broken' > "$R/state.json"
at task get --task A | code_of | grep -qx corrupt_state || fail "corrupt state should be reported"
grep -q '{broken' "$R/state.json" || fail "corrupt state was overwritten"
cp "$TMP/good.json" "$R/state.json"

# a group from before the split keeps its state: runtime files move out once
OLD="$TMP/proj/data/groups/old"
mkdir -p "$OLD/messages"
node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1]));s.group.path=process.argv[2];fs.writeFileSync(process.argv[2]+"/state.json",JSON.stringify(s))' "$R/state.json" "$OLD"
echo '{"id":"mold","to":"w1","status":"pending","body":"x","artifact":"","type":"note"}' > "$OLD/messages/mold.json"
"$CLI" status --group "$OLD" | field tasks | grep -q '"id":"B"' || fail "migrated group should keep its tasks"
[ -e "$OLD/state.json" ] && fail "old state.json should have moved out of the Project Path"
ROLD=$("$CLI" status --group "$OLD" | field runtime)
[ -f "$ROLD/messages/mold.json" ] || fail "old messages should have moved"

echo "ok"
