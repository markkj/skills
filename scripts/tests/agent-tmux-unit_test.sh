#!/bin/sh
# Runs the node:test suites for agent-tmux: locks, approvals, outbox,
# retention, delivery with a fake tmux, the dashboard API and its UI.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
node --test "$ROOT"/scripts/tests/unit/*.test.js
