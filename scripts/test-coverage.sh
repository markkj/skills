#!/bin/sh
# Runs the agent-tmux node:test suites and shell tests with V8 coverage
# turned on for every Node process they start (CLI calls, hooks inside fake
# tmux windows, the dashboard server), then reports and checks coverage.
# No package to install: NODE_V8_COVERAGE is built into Node.
#   COVERAGE_DIR=<dir>  keep the raw data and summary there (default: a temp dir)
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
OUT=${COVERAGE_DIR:-$(mktemp -d)}
rm -rf "$OUT/raw"
mkdir -p "$OUT/raw"
NODE_V8_COVERAGE="$OUT/raw"
export NODE_V8_COVERAGE

failed=0
node --test "$ROOT"/scripts/tests/unit/*.test.js > "$OUT/unit.tap" 2>&1 || failed=1
grep -E '^# (tests|pass|fail)' "$OUT/unit.tap" | sed 's/^/unit /'
for t in "$ROOT"/scripts/tests/agent-tmux-*_test.sh; do
  case "$t" in *agent-tmux-unit_test.sh) continue ;; esac
  if sh "$t" > "$OUT/$(basename "$t").log" 2>&1; then echo "pass  $(basename "$t")"; else echo "FAIL  $(basename "$t")"; failed=1; fi
done
unset NODE_V8_COVERAGE
node "$ROOT/scripts/tests/coverage-report.js" "$OUT/raw" "$ROOT/scripts/agent-tmux-lib" "$OUT/coverage-summary.json" | tee "$OUT/coverage-summary.txt" || failed=1
echo "coverage data: $OUT"
exit $failed
