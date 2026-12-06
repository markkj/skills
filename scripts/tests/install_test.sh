#!/bin/sh
# install.sh adds the marketplace and installs or updates the plugin, and
# removes old copied skills it owns. By default it turns the plugin off and
# writes one claude-kj alias; --global leaves it on in every session instead.
# --per-session is the old name for the default. --center links CLAUDE.md, never over a file
# that is not this repo's; without --center it leaves CLAUDE.md alone.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "fail: $1" >&2
  exit 1
}

cat > "$TMP/claude" <<'STUB'
#!/bin/sh
echo "$*" >> "$CLAUDE_LOG"
if [ "$1 $2 $3" = "plugin marketplace list" ]; then
  echo "${STUB_MARKETPLACES:-}"
fi
STUB
chmod +x "$TMP/claude"
export CLAUDE_BIN="$TMP/claude"
export CLAUDE_LOG="$TMP/log"
export MARKKJ_SHELL_RC="$TMP/zshrc"
export CLAUDE_CENTER_FILE="$TMP/claude-home/CLAUDE.md"
echo "# mine" > "$MARKKJ_SHELL_RC"

# Old link-skills.sh copies load beside the plugin's skills, so the installer
# removes them. A skill without the marker is someone else's and stays. A
# skill copied from an old copy carries the marker but has a name this repo
# does not ship, so it stays too.
export CLAUDE_SKILLS_DIR="$TMP/skills"
mkdir -p "$CLAUDE_SKILLS_DIR/plan" "$CLAUDE_SKILLS_DIR/impeccable"
echo "/old/repo" > "$CLAUDE_SKILLS_DIR/plan/.markkj-skills-installed"
mkdir -p "$CLAUDE_SKILLS_DIR/manager-tmux"
echo "/old/repo" > "$CLAUDE_SKILLS_DIR/manager-tmux/.markkj-skills-installed"
echo "# other" > "$CLAUDE_SKILLS_DIR/impeccable/SKILL.md"
cp -R "$CLAUDE_SKILLS_DIR/plan" "$CLAUDE_SKILLS_DIR/my-plan"
echo "# mine" > "$CLAUDE_SKILLS_DIR/my-plan/SKILL.md"

out=$(sh "$ROOT/scripts/install.sh")
[ -f "$CLAUDE_SKILLS_DIR/my-plan/SKILL.md" ] || fail "removed a copied skill this pack does not ship"
[ -e "$CLAUDE_SKILLS_DIR/manager-tmux" ] && fail "old copy of a skill under skills/agent-tmux/ was not removed"
echo "$out" | grep -q "kept $CLAUDE_SKILLS_DIR/my-plan" || fail "kept copy not reported: $out"
[ -e "$CLAUDE_SKILLS_DIR/my-plan/.markkj-skills-installed" ] && fail "marker left on a kept skill"
out=$(sh "$ROOT/scripts/install.sh")
echo "$out" | grep -q "my-plan" && fail "second run still reports the kept skill: $out"
[ -f "$CLAUDE_SKILLS_DIR/my-plan/SKILL.md" ] || fail "second run removed the kept skill"
grep -q "plugin marketplace add $ROOT/" "$CLAUDE_LOG" || fail "marketplace not added: $(cat "$CLAUDE_LOG")"
grep -q "plugin install markkj-skills@markkj-skills" "$CLAUDE_LOG" || fail "plugin not installed"
grep -q "plugin update markkj-skills@markkj-skills" "$CLAUDE_LOG" || fail "plugin not updated"
[ -e "$CLAUDE_SKILLS_DIR/plan" ] && fail "old copied skill not removed"
[ -f "$CLAUDE_SKILLS_DIR/impeccable/SKILL.md" ] || fail "removed a skill this pack does not own"
grep -q "plugin disable --scope user markkj-skills@markkj-skills" "$CLAUDE_LOG" || fail "plain install must turn the plugin off"
grep -q "plugin enable" "$CLAUDE_LOG" && fail "plain install must not turn the plugin on"
count=$(grep -c "^alias claude-kj=" "$MARKKJ_SHELL_RC")
[ "$count" = "1" ] || fail "expected one claude-kj alias after two runs, got $count"
grep -q '^# mine$' "$MARKKJ_SHELL_RC" || fail "existing rc lines lost"
grep -q 'enabledPlugins' "$MARKKJ_SHELL_RC" || fail "alias does not turn the plugin on"
[ -e "$CLAUDE_CENTER_FILE" ] && fail "plain install must not link CLAUDE.md"

# --per-session is the old name for the default and still works
: > "$CLAUDE_LOG"
STUB_MARKETPLACES="  ❯ markkj-skills" sh "$ROOT/scripts/install.sh" --per-session > /dev/null
grep -q "plugin marketplace update markkj-skills" "$CLAUDE_LOG" || fail "known marketplace not updated"
grep -q "plugin disable --scope user markkj-skills@markkj-skills" "$CLAUDE_LOG" || fail "--per-session did not turn the plugin off"

# --global turns the plugin on everywhere and adds no alias
: > "$CLAUDE_LOG"
echo "# mine" > "$MARKKJ_SHELL_RC"
sh "$ROOT/scripts/install.sh" --global > /dev/null
grep -q "plugin enable --scope user markkj-skills@markkj-skills" "$CLAUDE_LOG" || fail "--global did not turn the plugin on"
grep -q "plugin disable" "$CLAUDE_LOG" && fail "--global must not turn the plugin off"
grep -q "claude-kj" "$MARKKJ_SHELL_RC" && fail "--global must not add the alias"
if sh "$ROOT/scripts/install.sh" --global --per-session > /dev/null 2>&1; then fail "--global with --per-session accepted"; fi


# --center links CLAUDE.md, and a second run keeps the link it made
sh "$ROOT/scripts/install.sh" --center > /dev/null || fail "--center run failed"
sh "$ROOT/scripts/install.sh" --center > /dev/null || fail "second --center run failed"
[ "$(readlink "$CLAUDE_CENTER_FILE")" = "$ROOT/CLAUDE.md" ] || fail "CLAUDE.md not linked to this repo"

# a CLAUDE.md that is not this repo's: refuse before changing anything
rm "$CLAUDE_CENTER_FILE"
echo "# mine" > "$CLAUDE_CENTER_FILE"
: > "$CLAUDE_LOG"
if sh "$ROOT/scripts/install.sh" --center > /dev/null 2>&1; then
  fail "replaced a CLAUDE.md it does not own"
fi
grep -q '^# mine$' "$CLAUDE_CENTER_FILE" || fail "own CLAUDE.md was changed"
[ -s "$CLAUDE_LOG" ] && fail "plugin was touched before the CLAUDE.md check failed"

# an unknown flag is refused
if sh "$ROOT/scripts/install.sh" --nope > /dev/null 2>&1; then fail "unknown flag accepted"; fi

echo "ok"
