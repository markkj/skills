#!/bin/sh
# Proves Workers can run child Workers safely: create inside the limits,
# no root rights for anyone but the Manager, a recorded human approval before
# a child runs, results to the direct parent, drop and close, and peer messages.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_VIEW_DIR="$TMP/views"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "fail: $1" >&2
  exit 1
}

G="$TMP/proj/data/groups/tree"
export AGENT_TMUX_GROUP="$G"
unset AGENT_TMUX_ID || true

at() { "$CLI" "$@" 2>/dev/null; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"; }
code_of() { field error.code; }
expect_code() { got=$(code_of); [ "$got" = "$1" ] || fail "$2: expected $1, got $got"; }
brief() { mkdir -p "$G/workers" && echo "# brief $1" > "$G/workers/$1-brief.md" && echo "$G/workers/$1-brief.md"; }
mstate() { at status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const m=j.members.find(x=>x.id===process.argv[1]);const t=j.tasks.find(x=>x.id===process.argv[1]);console.log(JSON.stringify(m||t||null))})' "$1"; }

at init --project data >/dev/null || fail "init"
R=$(at status | field runtime)
for w in A B; do at member add --id $w --cwd "$TMP" --as manager >/dev/null || fail "add $w"; done
at task register --task TA --worker A --as manager >/dev/null || fail "register TA"
at task register --task TB --worker B --as manager >/dev/null || fail "register TB"
at task update --task TA --status Running --as A >/dev/null || fail "start TA"

# --- flat groups: every member's parent is the Manager, and status says so
mstate A | grep -q '"parent":"manager"' || fail "a flat member's parent should be the manager"
mstate manager | grep -q '"parent":""' || fail "the manager has no parent"

# --- only the real Manager has Manager rights
at member add --id M2 --role manager --as manager | expect_code bad_role "a second manager-role member"
node -e 'const f=process.argv[1];const fs=require("fs");const s=JSON.parse(fs.readFileSync(f));s.members.X={id:"X",role:"manager",cwd:"",session_id:"",window:"",session_state:"unavailable"};fs.writeFileSync(f,JSON.stringify(s))' "$R/state.json"
at member add --id Y --as X | expect_code manager_only "a manager-role member with another id"

# --- create
b=$(brief A1)
out=$(at child create --id A1 --task TA1 --parent-task TA --brief "$b" --title "part one" --key c1 --as A) || fail "create A1: $out"
printf '%s' "$out" | field member.parent | grep -qx A || fail "A1's parent should be A"
printf '%s' "$out" | field task.parent_task | grep -qx TA || fail "TA1's parent task should be TA"
printf '%s' "$out" | field member.cwd | grep -qx "$TMP" || fail "cwd should default to the parent's"
printf '%s' "$out" | field task.brief | grep -qx "$b" || fail "brief should be recorded"
rev=$(at status | field revision)
at child create --id A1 --task TA1 --parent-task TA --brief "$b" --key c1 --as A | field repeated | grep -qx true || fail "a repeat with the same key should be repeated"
[ "$(at status | field revision)" = "$rev" ] || fail "a repeat must change nothing"
at inbox --for manager --as manager | grep -q '"type":"child-started"' && fail "a routine child must not notify the manager"

# keys are per actor: B may reuse "c1"
at task update --task TB --status Running --as B >/dev/null || fail "start TB"
at child create --id B1 --task TB1 --parent-task TB --brief "$(brief B1)" --key c1 --as B | field task.id | grep -qx TB1 || fail "B's key c1 must not collide with A's"

# refusals
at child create --id A1 --task TX --parent-task TB --brief "$b" --key c9 --as B | expect_code member_exists "reusing another parent's member id"
at child create --id parent --task TX --parent-task TA --brief "$(brief parent)" --as A | expect_code reserved_id "id parent"
at child create --id Z --task TX --parent-task TA --brief "$(brief Z)" --role manager --as A | expect_code bad_role "a manager child"
at child create --id Z --task TX --parent-task TA --brief "$b" --as A | expect_code bad_brief_path "brief at another member's path"
at child create --id Z --task TX --parent-task TA --brief "$(brief Z)" --cwd "$TMP/nope" --as A | expect_code missing_cwd "missing cwd"
at child create --id Z --task TX --parent-task TB --brief "$(brief Z)" --as A | expect_code not_owner "a parent task that is not yours"
at child create --id Z --task TX --parent-task TA --brief "$(brief Z)" --depends-on TA --as A | expect_code dependency_on_ancestor "depending on your parent task"
at task register --task TX --worker A1 --as manager | expect_code not_top_level_member "a top-level task for a child"
at task register --task TX --worker B --depends-on TB1 --as manager >/dev/null || fail "a top-level task may depend on another branch's child task"
at task update --task TA --status Blocked --as A >/dev/null || fail "block TA"
at child create --id Z --task TY --parent-task TA --brief "$(brief Z)" --as A | expect_code parent_not_running "create while the parent task is not Running"
at task update --task TA --status Ready --as A >/dev/null && at task update --task TA --status Running --as A >/dev/null || fail "restart TA"

# limits: only child create checks them; the Manager is never limited
at limits set --depth 1 --as A | expect_code manager_only "limits set by a worker"
at limits set --depth 1 --as manager >/dev/null || fail "limits set"
at status | field limits.depth | grep -qx 1 || fail "status should show the limits"
at member add --id C --cwd "$TMP" --as manager >/dev/null || fail "the manager is not limited"
at limits set --depth 3 --children 1 --as manager >/dev/null || fail "limits set children"
at child create --id A2 --task TA2 --parent-task TA --brief "$(brief A2)" --as A | expect_code limit_children "a second child over the per-parent limit"
live=$(at status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).members.filter(m=>m.session_state!=="retired").length))')
at limits set --children 4 --members "$((live + 1))" --as manager >/dev/null || fail "limits set members"
brief A2 >/dev/null; brief A3 >/dev/null
( at child create --id A2 --task TA2 --parent-task TA --brief "$G/workers/A2-brief.md" --as A > "$TMP/r1" ) &
( at child create --id A3 --task TA3 --parent-task TA --brief "$G/workers/A3-brief.md" --as A > "$TMP/r2" ) &
wait
ok=$(cat "$TMP/r1" "$TMP/r2" | grep -c '"ok":true' || true)
[ "$ok" = 1 ] || fail "exactly one of two racing creates for the last slot should pass, got $ok"
cat "$TMP/r1" "$TMP/r2" | grep -q '"code":"limit_members"' || fail "the other should be limit_members"
at limits set --members 12 --as manager >/dev/null
echo "slice1 ok"

# --- approval: a child task runs only after a recorded human approval
at task update --task TA1 --status WaitingForHuman --as A1 >/dev/null || fail "a child may go Ready -> WaitingForHuman"
at task update --task TA1 --status Running --as A1 | expect_code approval_required "child runs before approval"
at task update --task TA1 --status Running --as A | expect_code not_owner "the parent starts its child"
at task update --task TA1 --status Running --as manager | expect_code approval_required "the manager starts a child before approval"
for who in A1 A manager system; do at task approve --task TA1 --as $who | expect_code human_only "approve as $who"; done
at task approve --task TA --as human | expect_code not_child_task "approve a top-level task"
at task approve --task TA1 --as human | field task.approval.by | grep -qx human || fail "approve as human"
at task approve --task TA1 --as human | field changed | grep -qx false || fail "a second approve changes nothing"
at task update --task TA1 --status Running --as A1 | field task.state | grep -qx Running || fail "A1 runs after approval"

# a new brief takes the approval away and sends the child back to the human
at task brief --task TA1 --artifact "$G/workers/A1-brief.md" --as B | expect_code not_owner "another branch briefs A1"
out=$(at task brief --task TA1 --artifact "$G/workers/A1-brief.md" --as A)
printf '%s' "$out" | field task.approval | grep -qx null || fail "a re-brief should clear the approval: $out"
printf '%s' "$out" | field task.state | grep -qx WaitingForHuman || fail "a re-brief should stop a running child"
at task approve --task TA1 --as human >/dev/null && at task update --task TA1 --status Running --as A1 >/dev/null || fail "re-approve A1"

# depth: Manager -> A -> A1 -> A11 is 3 levels, one more is refused
at child create --id A11 --task TA11 --parent-task TA1 --brief "$(brief A11)" --as A1 >/dev/null || fail "A1 creates A11"
at task approve --task TA11 --as human >/dev/null && at task update --task TA11 --status Running --as A11 >/dev/null || fail "start A11"
at child create --id A111 --task TA111 --parent-task TA11 --brief "$(brief A111)" --as A11 | expect_code limit_depth "a 4th level"
mstate A11 | grep -q '"depth":3' || fail "A11 should be at depth 3"

# retry by the direct parent clears the approval
at task update --task TA11 --status Failed --as A11 >/dev/null || fail "A11 fails"
at task retry --task TA11 --as A | expect_code not_owner "a grandparent retries"
at task retry --task TA11 --as A1 | field task.approval | grep -qx null || fail "retry should clear the approval"
at task update --task TA11 --status Running --as A11 | expect_code approval_required "a retried child needs a new approval"
echo "slice2 ok"

# --- results go to the direct parent
at task approve --task TA11 --as human >/dev/null && at task update --task TA11 --status Running --as A11 >/dev/null || fail "restart A11"
echo "handoff" > "$TMP/proj/data/h-A11.md"
at task handoff --task TA11 --artifact "$TMP/proj/data/h-A11.md" --done --as A11 >/dev/null || fail "A11 hands off"
at inbox --for A1 --as A1 | grep -q '"type":"task-done"' || fail "task-done should reach A1"
at inbox --for manager --as manager | grep -q '"type":"task-done","task":"TA11"' && fail "the manager must not get A11's task-done"
at task update --task TA11 --status Completed --as A | expect_code not_owner "a grandparent completes"
at task update --task TA11 --status Completed --as A1 | field task.state | grep -qx Completed || fail "the direct parent completes"

# a parent cannot finish before its children
at child create --id A12 --task TA12 --parent-task TA1 --brief "$(brief A12)" --as A1 >/dev/null || fail "A1 creates A12"
echo "handoff" > "$TMP/proj/data/h-A1.md"
at task handoff --task TA1 --artifact "$TMP/proj/data/h-A1.md" --done --as A1 >/dev/null || fail "A1 hands off"
at task update --task TA1 --status Completed --as A | expect_code children_open "A1 done with A12 open"
at task drop --task TA12 --reason "not needed" --as A | expect_code not_owner "a grandparent drops"
at task drop --task TA12 --reason "not needed" --as A1 | field dropped | grep -q TA12 || fail "A1 drops A12"
at task update --task TA1 --status Completed --as A | field task.state | grep -qx Completed || fail "A completes A1 once its children are done or dropped"

# drop takes the subtree, but never under a running task
at child create --id B11 --task TB11 --parent-task TB1 --brief "$(brief B11)" --as B1 | expect_code parent_not_running "B1 not started yet"
at task approve --task TB1 --as human >/dev/null && at task update --task TB1 --status Running --as B1 >/dev/null || fail "start B1"
at child create --id B11 --task TB11 --parent-task TB1 --brief "$(brief B11)" --as B1 >/dev/null || fail "B1 creates B11"
at task drop --task TB1 --reason x --as B | expect_code task_running "drop a running child"
at task update --task TB1 --status Blocked --as B1 >/dev/null || fail "block B1"
at task approve --task TB11 --as human >/dev/null && at task update --task TB11 --status Running --as B11 >/dev/null || fail "start B11"
at task drop --task TB1 --reason x --as manager | expect_code descendant_running "drop over a running grandchild"
at task update --task TB11 --status Blocked --as B11 >/dev/null || fail "block B11"
out=$(at task drop --task TB1 --reason "replaced" --as B)
printf '%s' "$out" | field dropped | grep -qx '\["TB11","TB1"\]' || fail "drop should take the subtree, deepest first: $out"
at status --all | grep -q '"id":"TB1","worker":"B1","state":"Dropped"' || fail "TB1 should show Dropped"
at status --all | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).tasks.find(x=>x.id==="TB11");process.exit(t.parent_task==="TB1"&&t.drop_reason==="replaced"?0:1)})' || fail "a closed record keeps parent_task and the reason"
at task get --task TX | field task.state | grep -qx Pending || fail "a task that depends on a dropped task stays Pending"

# close by the parent, and nothing closes or retires over open work below
at task close --task TA --as manager | expect_code descendants_open "close a task with open children"
at member set --id A --session-state retired --as A | expect_code descendants_open "retire a member with open children"
at task close --task TA11 --as A | expect_code not_owner "a grandparent closes"
at task close --task TA11 --as A1 | field task.closed | grep -qx true || fail "A1 closes A11's task"
mstate A11 >/dev/null
at status | grep -q '"id":"A11","role":"worker","session_state":"retired"' || fail "closing A11's last task should retire A11"
echo "slice3 ok"

# --- peers talk directly; the manager sees no copy
mid=$(at send --to B --type question --body "which table?" --as A | field message.id)
[ -n "$mid" ] && [ "$mid" != undefined ] || fail "A sends to B"
at inbox --for B --as B | grep -q "\"id\":\"$mid\"" || fail "B gets A's message"
at inbox --for manager --as manager | grep -q "\"id\":\"$mid\"" && fail "the manager must not get a copy"
rid=$(at send --to A --type answer --body "events" --reply-to "$mid" --as B | field message.id)
at inbox --for A --as A | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s).messages.find(x=>x.id===process.argv[1]);process.exit(m&&m.reply_to===process.argv[2]?0:1)})' "$rid" "$mid" || fail "a reply names the message it answers"
at ack --message-id "$mid" --as B >/dev/null || fail "B acks"
at send --to B --type status --body "nephew to uncle" --as A1 | field message.to | grep -qx B || fail "A1 sends across branches"

# parent is a recipient name
at send --to parent --type question --body "q" --as A1 | field message.to | grep -qx A || fail "A1's parent is A"
at send --to parent --type question --body "q" --as A | field message.to | grep -qx manager || fail "A's parent is the manager"
at send --to manager --type setup-request --body "need a tool" --as A1 | field message.to | grep -qx manager || fail "setup-request still reaches the root"
at send --to A11 --type status --body "late" --as A1 | field recipient_retired | grep -qx true || fail "a send to a retired member says so"
at send --to B --type status --body "x" --as A | field recipient_retired | grep -qx false || fail "a live recipient is not retired"
echo "slice4 ok"

# --- the status page shows the tree
kid=$(at status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).tasks.find(x=>x.id==="TA2"||x.id==="TA3");console.log(t.id+" "+t.worker)})')
set -- $kid
at task update --task "$1" --status WaitingForHuman --as "$2" >/dev/null || fail "a child waits for approval"
retired_mid=$(at send --to A11 --type status --body "late again" --key late2 --as A1 | field message.id)
page=$(at view | field path)
html=$(cat "$page")
order=$(printf '%s' "$html" | grep -o 'data-member="[^"]*"' | sed 's/data-member="//; s/"//' | tr '\n' ' ')
case "$order" in "manager A A1 A11 A12 "*) ;; *) fail "members should be in tree order, got: $order" ;; esac
printf '%s' "$html" | grep -q 'data-member="A11" data-depth="3"' || fail "A11 should be marked depth 3"
printf '%s' "$html" | grep -q 'data-task="TA1" data-parent-task="TA"' || fail "TA1 row should name its parent task"
printf '%s' "$html" | grep -q "data-attention=\"approval:$1\"" || fail "a child waiting for approval should be under attention"
printf '%s' "$html" | grep -q 'data-attention="dropped-dep:TX"' || fail "a task waiting on a dropped task should be under attention"
printf '%s' "$html" | grep -q "data-attention=\"retired-recipient:$retired_mid\"" || fail "a message to a retired member should be under attention"
printf '%s' "$html" | grep -q 'replaced' || fail "a dropped task should show its reason"
printf '%s' "$html" | grep -q '<th>Approval</th>' || fail "tasks should have an Approval column"
echo "slice6 ok"

# --- review fixes
# a refused create leaves nothing behind
rev=$(at status | field revision)
at child create --id Q1 --task TQ1 --parent-task TA --brief "$(brief Q1)" --depends-on TA --as A >/dev/null || true
[ "$(at status | field revision)" = "$rev" ] || fail "a refused create must change nothing"
at task get --task TQ1 | code_of | grep -qx unknown_task || fail "a refused create must leave no task"

# dropping a task closes, not drops, a descendant that already Completed
at member add --id D --cwd "$TMP" --as manager >/dev/null
at task register --task TD --worker D --as manager >/dev/null && at task update --task TD --status Running --as D >/dev/null || fail "start TD"
at child create --id D1 --task TD1 --parent-task TD --brief "$(brief D1)" --as D >/dev/null || fail "create D1"
at task approve --task TD1 --as human >/dev/null && at task update --task TD1 --status Running --as D1 >/dev/null || fail "start D1"
at child create --id D11 --task TD11 --parent-task TD1 --brief "$(brief D11)" --as D1 >/dev/null || fail "create D11"
at task approve --task TD11 --as human >/dev/null && at task update --task TD11 --status Running --as D11 >/dev/null || fail "start D11"
echo h > "$TMP/proj/data/h-D11.md"
at task handoff --task TD11 --artifact "$TMP/proj/data/h-D11.md" --done --as D11 >/dev/null
at task update --task TD11 --status Completed --as D1 >/dev/null || fail "D1 completes D11"
at task register --task TUSE --worker B --depends-on TD11 --as manager >/dev/null || fail "another branch depends on TD11"
at task update --task TD1 --status Blocked --as D1 >/dev/null || fail "block D1"
out=$(at task drop --task TD1 --reason "stop" --as D)
printf '%s' "$out" | field dropped | grep -qx '\["TD1"\]' || fail "only unfinished tasks are dropped: $out"
at status --all | grep -q '"id":"TD11","worker":"D11","state":"Completed","closed":true' || fail "a Completed descendant is closed as Completed"
at task get --task TUSE | field task.state | grep -qx Ready || fail "a task depending on a Completed descendant is not stuck"

# open child tasks are counted even when their member is not
at limits set --children 1 --as manager >/dev/null
at child create --id E1 --task TE1 --parent-task TD --brief "$(brief E1)" --as D >/dev/null || fail "create E1"
at member set --id E1 --session-state retired --as E1 >/dev/null || fail "E1 retires itself"
at child create --id E2 --task TE2 --parent-task TD --brief "$(brief E2)" --as D | expect_code limit_child_tasks "an open child task still takes the slot"
at limits set --children 4 --as manager >/dev/null
mstate A | grep -q '"tasks":\["TA"\]' || fail "status should list a member's live tasks"
at member add --id S --role setup --cwd "$TMP" --as manager >/dev/null
at task register --task TS --worker S --as manager >/dev/null && at task update --task TS --status Running --as S >/dev/null || fail "start TS"
at child create --id S1 --task TS1 --parent-task TS --brief "$(brief S1)" --as S | expect_code not_worker "a setup member creates a child"
echo "review ok"
