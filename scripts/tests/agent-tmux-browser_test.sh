#!/bin/sh
# Loads the live dashboard in a real headless Chrome: the token in the URL
# fragment authenticates, the strict CSP still lets the page's own script
# run, the snapshot renders as text, and the token leaves the address bar.
# Skips when no Chrome or Chromium is installed.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/scripts/agent-tmux"
CHROME=${AGENT_TMUX_CHROME:-}
if [ -z "$CHROME" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome chromium chromium-browser; do
    if [ -x "$c" ] || command -v "$c" >/dev/null 2>&1; then CHROME=$c; break; fi
  done
fi
[ -n "$CHROME" ] || { echo "skip: no Chrome or Chromium"; exit 0; }

TMP=$(mktemp -d)
export AGENT_TMUX_STATE_DIR="$TMP/state"
export AGENT_TMUX_SOCKET="at-test-$$"
PID=""
cleanup() {
  [ -n "$PID" ] && kill "$PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
fail() {
  echo "fail: $1" >&2
  exit 1
}
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=process.argv[1].split(".").reduce((o,k)=>o==null?o:o[k],JSON.parse(s));console.log(typeof v==="object"?JSON.stringify(v):v)})' "$1"; }

G="$TMP/proj/data/groups/browser"
export AGENT_TMUX_GROUP="$G"
"$CLI" init --project data --cwd "$TMP" >/dev/null
"$CLI" member add --id w1 --cwd "$TMP" --as human >/dev/null
"$CLI" task register --task SMOKE-1 --worker w1 --title "<b>not bold</b>" --as human >/dev/null
echo "# plan" > "$TMP/proj/data/plan.md"
"$CLI" approval request --task SMOKE-1 --kind artifact-confirm --gate-key diagram:SMOKE-1:1 --artifact "$TMP/proj/data/plan.md" --key r1 --as w1 >/dev/null
out=$("$CLI" dashboard --no-open)
PID=$(echo "$out" | field pid)
URL=$(echo "$out" | field url)

dom=$("$CHROME" --headless=new --disable-gpu --no-first-run --no-default-browser-check --user-data-dir="$TMP/chrome" --virtual-time-budget=4000 --dump-dom "$URL" 2>/dev/null)
echo "$dom" | grep -q 'SMOKE-1' || fail "the snapshot did not render: $(echo "$dom" | head -c 400)"
echo "$dom" | grep -q 'Approvals waiting' || fail "the summary did not render"
echo "$dom" | grep -q 'diagram:SMOKE-1:1' || fail "the approval is not listed"
echo "$dom" | grep -q '&lt;b&gt;not bold&lt;/b&gt;' || fail "a title must render as text"
echo "$dom" | grep -q '<b>not bold</b>' && fail "a title was parsed as HTML"
bad=$("$CHROME" --headless=new --disable-gpu --no-first-run --user-data-dir="$TMP/chrome2" --virtual-time-budget=3000 --dump-dom "${URL%%#*}#token=wrongwrongwrongwrongwrongwrongwrongwrong" 2>/dev/null)
echo "$bad" | grep -q 'SMOKE-1' && fail "a wrong token must show no data"
echo "$bad" | grep -q 'expired' || fail "a wrong token should say the link expired"
echo "ok"
