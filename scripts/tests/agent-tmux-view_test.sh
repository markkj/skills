#!/bin/sh
# Proves `agent-tmux view` builds a status page from the saved state and
# changes nothing on disk: no lock, no runtime folder, no moved files.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_VIEW_DIR="$TMP/views"
trap 'chmod -R u+w "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT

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
listing() { (cd "$1" && find . -print | sort && find . -type f -exec cksum {} + | sort); }

at init --project data >/dev/null || fail "init"
R=$(at status | field runtime)
at member add --id w1 --role worker --cwd "$TMP" --as manager >/dev/null || fail "member add w1"
at member add --id w2 --role worker --cwd "$TMP" --as manager >/dev/null || fail "member add w2"
at member add --id old --role worker --cwd "$TMP" --as manager >/dev/null || fail "member add old"
at member set --id old --session-state retired --as manager >/dev/null || fail "retire old"
at member set --id w2 --session-state unavailable --as manager >/dev/null || fail "w2 unavailable"
at task register --task A --worker w1 --title "First <b>task</b>" --priority 1 --as manager >/dev/null || fail "register A"
at task register --task B --worker w2 --depends-on A --as manager >/dev/null || fail "register B"
at task update --task A --status Running --summary "<script>alert(1)</script>" --as w1 >/dev/null || fail "start A"
at task update --task A --status WaitingForHuman --as w1 >/dev/null || fail "A waits"
mid=$(at send --to w1 --type question --body "SECRET-BODY-TEXT" --as w2 | field message.id)
[ -n "$mid" ] || fail "send"
# A crash while typing leaves a message at `sending`.
node -e 'const f=process.argv[1];const fs=require("fs");const m=JSON.parse(fs.readFileSync(f));m.status="sending";fs.writeFileSync(f,JSON.stringify(m))' "$R/messages/$mid.json"

before=$(listing "$TMP/proj"; listing "$R")
out=$(at view --member w1) || fail "view should succeed: $out"
after=$(listing "$TMP/proj"; listing "$R")
[ "$before" = "$after" ] || fail "view must not change the group or runtime folders"

page=$(printf '%s' "$out" | field path)
case "$page" in "$TMP/views/"*.html) ;; *) fail "page should be in the views folder: $page" ;; esac
[ -f "$page" ] || fail "page not written"
rev=$(at status | field revision)
printf '%s' "$out" | field revision | grep -qx "$rev" || fail "view should report the state revision"
printf '%s' "$out" | field changed | grep -qx false || fail "view must report changed=false"

html=$(cat "$page")
has() { printf '%s' "$html" | grep -q -- "$1" || fail "page should contain: $1"; }
hasnt() { printf '%s' "$html" | grep -q -- "$1" && fail "page must not contain: $1"; true; }
has "oncall"
has "rev $rev"
has "To refresh, press open agent status again"
has 'data-count="active-members">3<'
has 'data-count="live-tasks">2<'
has 'data-count="waiting">1<'
has 'data-count="blocked">0<'
has 'data-count="unacked-messages">1<'
has 'data-member="old"'
has 'retired'
has 'First &lt;b&gt;task&lt;/b&gt;'
has '&lt;script&gt;alert(1)&lt;/script&gt;'
hasnt '<script'
hasnt 'SECRET-BODY-TEXT'
has 'data-attention="task:A:WaitingForHuman"'
has 'data-attention="member:w2:unavailable"'
has 'data-attention="deps:B"'
has "data-attention=\"message:$mid:sending\""

# a normal change, then a second view shows it
at task update --task A --status Running --as w1 >/dev/null || fail "A back to Running"
rev2=$(at status | field revision)
[ "$rev2" != "$rev" ] || fail "revision should move"
at view | field revision | grep -qx "$rev2" || fail "second view should show the new revision"
grep -q "rev $rev2" "$page" || fail "page should be rebuilt with the new revision"

# fields: "" is "not set", a stranger's id is marked, a missing field is unknown
at view --member w9 >/dev/null || fail "view as stranger"
grep -q 'w9 (not in group)' "$page" || fail "unknown member should be marked"
grep -q 'title="not set"' "$page" || fail "empty priority should show as not set"
cp "$R/state.json" "$TMP/state.bak"
node -e 'const f=process.argv[1];const fs=require("fs");const s=JSON.parse(fs.readFileSync(f));delete s.tasks.B.summary;fs.writeFileSync(f,JSON.stringify(s))' "$R/state.json"
at view >/dev/null || fail "view with a missing field"
grep -q 'class="unknown">unknown<' "$page" || fail "missing field should show unknown"
cp "$TMP/state.bak" "$R/state.json"

# a held group lock does not slow the view down
mkdir "$R/.lock" && echo "$$" > "$R/.lock/owner"
start=$(date +%s)
at view >/dev/null || fail "view under a held lock"
[ $(( $(date +%s) - start )) -lt 3 ] || fail "view must not wait on the lock"
[ -d "$R/.lock" ] || fail "view must not remove someone else's lock"
rm -rf "$R/.lock"

# a message file that is gone by the time it is read is skipped
ln -s "$TMP/nowhere.json" "$R/messages/zz-gone.json"
at view >/dev/null || fail "a vanished message must not fail the view"
grep -q 'zz-gone' "$page" && fail "a vanished message should be skipped"
rm "$R/messages/zz-gone.json"

# broken state: a coded error, an error page, never a stack trace
echo '{' > "$R/state.json"
out=$(at view) && fail "corrupt state should fail"
printf '%s' "$out" | code_of | grep -qx corrupt_state || fail "corrupt state code: $out"
grep -q 'This is not a snapshot' "$(printf '%s' "$out" | field error.path)" || fail "corrupt state should write an error page"
echo '{"tasks":[]}' > "$R/state.json"
at view | code_of | grep -qx bad_state_shape || fail "wrong shape should be bad_state_shape"
if [ "$(id -u)" != 0 ]; then
  cp "$TMP/state.bak" "$R/state.json" && chmod 000 "$R/state.json"
  at view | code_of | grep -qx state_unreadable || fail "unreadable state should be state_unreadable"
  chmod 644 "$R/state.json"
fi
cp "$TMP/state.bak" "$R/state.json"

# no state at all
at view --group "$TMP/proj/data/groups/none" | code_of | grep -qx no_state || fail "missing group should be no_state"

# an old-layout group gets a message and nothing is moved
OLD="$TMP/proj/data/groups/legacy"
mkdir -p "$OLD" && cp "$TMP/state.bak" "$OLD/state.json"
before=$(listing "$OLD"; ls "$AGENT_TMUX_STATE_DIR")
at view --group "$OLD" | code_of | grep -qx old_layout || fail "old layout should be reported"
after=$(listing "$OLD"; ls "$AGENT_TMUX_STATE_DIR")
[ "$before" = "$after" ] || fail "view must not move an old-layout group"

# the views folder cannot be written
: > "$TMP/notadir"
AGENT_TMUX_VIEW_DIR="$TMP/notadir" at view | code_of | grep -qx view_write_failed || fail "unwritable views folder should be view_write_failed"
AGENT_TMUX_VIEW_DIR="$TMP/notadir" at view | field error.path | grep -qx undefined || fail "a failed write must not point at an older page"

# an unreadable messages folder is an error, not "no messages"
if [ "$(id -u)" != 0 ]; then
  chmod 000 "$R/messages"
  at view | code_of | grep -qx messages_unreadable || fail "unreadable messages folder should be messages_unreadable"
  chmod 755 "$R/messages"
fi

# a missing revision or group name shows as unknown, never "undefined"
node -e 'const f=process.argv[1];const fs=require("fs");const s=JSON.parse(fs.readFileSync(f));delete s.revision;delete s.group.name;fs.writeFileSync(f,JSON.stringify(s))' "$R/state.json"
at view >/dev/null || fail "view with no revision"
grep -q 'undefined' "$page" && fail "page must not show undefined"
cp "$TMP/state.bak" "$R/state.json"

# a pending structured approval shows read-only, with no way to decide it here
echo "# diagram" > "$TMP/proj/data/diagram.md"
apr=$(at approval request --task A --kind artifact-confirm --gate-key diagram:A:1 --artifact "$TMP/proj/data/diagram.md" --key va --as w1 | field approval.id)
[ -n "$apr" ] || fail "approval request for the view"
before=$(listing "$R")
at view >/dev/null || fail "view with an approval"
[ "$before" = "$(listing "$R")" ] || fail "view must not change the runtime folder with approvals present"
grep -q "data-approval=\"$apr\"" "$page" || fail "page should list the pending approval"
grep -q 'This page cannot approve anything' "$page" || fail "page should say it cannot approve"
grep -q '<form\|<button\|<script' "$page" && fail "the static page must have no form, button or script"
grep -q "data-attention=\"approval-request:$apr:1\"" "$page" || fail "the approval should be an attention row"
grep -q 'data-count="pending-approvals">1<' "$page" || fail "the approvals count should be 1"

echo "ok"
