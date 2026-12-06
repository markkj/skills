#!/bin/sh
# Install or update markkj-skills from this repo. Run it again after a pull
# to pick up new skills.
#
#   ./scripts/install.sh                 plugin off in plain claude; start a
#                                        markkj session with claude-kj
#   ./scripts/install.sh --global        plugin on in every session
#   ./scripts/install.sh --per-session   same as the default (older name)
#   ./scripts/install.sh --center        also link this repo's CLAUDE.md to
#                                        ~/.claude/CLAUDE.md (optional)
set -eu

REPO=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
CLAUDE=${CLAUDE_BIN:-claude}
PLUGIN="markkj-skills@markkj-skills"
PER_SESSION=true
GLOBAL=false
ASKED_PER_SESSION=false
CENTER=false

for arg in "$@"; do
  case "$arg" in
    --per-session) ASKED_PER_SESSION=true ;;
    --global) GLOBAL=true; PER_SESSION=false ;;
    --center) CENTER=true ;;
    *) echo "usage: $0 [--global | --per-session] [--center]" >&2; exit 2 ;;
  esac
done
if $GLOBAL && $ASKED_PER_SESSION; then
  echo "error: --global and --per-session do not go together" >&2
  exit 2
fi

# Checked before anything changes, so a refusal leaves the plugin as it was.
# It never replaces a CLAUDE.md that is not already a link to this repo.
CENTER_SRC="$REPO/CLAUDE.md"
CENTER_DEST=${CLAUDE_CENTER_FILE:-$HOME/.claude/CLAUDE.md}
if $CENTER; then
  if [ -L "$CENTER_DEST" ]; then
    if [ "$(readlink "$CENTER_DEST")" != "$CENTER_SRC" ]; then
      echo "error: $CENTER_DEST links to $(readlink "$CENTER_DEST"), not this repo. Move it aside, then re-run." >&2
      exit 1
    fi
  elif [ -e "$CENTER_DEST" ]; then
    echo "error: $CENTER_DEST exists and is not this repo's. Move it aside, then re-run." >&2
    exit 1
  fi
fi

# The CLI wants ./path, not a bare path; the trailing slash marks it local.
if "$CLAUDE" plugin marketplace list 2>/dev/null | grep -q "markkj-skills"; then
  "$CLAUDE" plugin marketplace update markkj-skills
else
  "$CLAUDE" plugin marketplace add "$REPO/"
fi
"$CLAUDE" plugin install "$PLUGIN"
# install skips a plugin that is already there, so update pulls in new skills.
"$CLAUDE" plugin update "$PLUGIN"

# Copies made by the old link-skills.sh load beside the plugin's own skills
# (each skill listed twice, and loaded even with the plugin off). A folder is
# ours only when it has this pack's marker and a name this repo ships: a skill
# copied from an old copy carries the marker too, and must stay. Removing the
# marker from it means later runs leave it alone without a note.
SKILLS_DIR=${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}
for marker in "$SKILLS_DIR"/*/.markkj-skills-installed; do
  [ -f "$marker" ] || continue
  copy=$(dirname "$marker")
  name=$(basename "$copy")
  if [ -f "$REPO/skills/$name/SKILL.md" ] || [ -f "$REPO/skills/agent-tmux/$name/SKILL.md" ]; then
    rm -rf "$copy"
    echo "removed old copy $copy"
  else
    rm -f "$marker"
    echo "kept $copy: not a skill in this repo, so it stays; removed its old markkj marker"
  fi
done

if $PER_SESSION; then
  # --scope user: auto-detect could pick a project scope and leave the
  # global true in ~/.claude/settings.json.
  "$CLAUDE" plugin disable --scope user "$PLUGIN"

  if [ -n "${MARKKJ_SHELL_RC:-}" ]; then
    RC=$MARKKJ_SHELL_RC
  else
    case "${SHELL:-}" in
      */bash) RC="$HOME/.bashrc" ;;
      *) RC="$HOME/.zshrc" ;;
    esac
  fi

  BEGIN="# >>> markkj-skills claude-kj >>>"
  END="# <<< markkj-skills claude-kj <<<"
  touch "$RC"
  TMP_RC="$RC.markkj.$$"
  awk -v begin="$BEGIN" -v end="$END" '
    $0 == begin { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip { print }
  ' "$RC" > "$TMP_RC"
  {
    echo "$BEGIN"
    echo "alias claude-kj='claude --settings '\"'\"'{\"enabledPlugins\":{\"$PLUGIN\":true}}'\"'\"''"
    echo "$END"
  } >> "$TMP_RC"
  mv "$TMP_RC" "$RC"

  echo "markkj-skills is off by default. Run claude-kj for a markkj session."
  echo "Open a new shell or run: source $RC"
else
  "$CLAUDE" plugin enable --scope user "$PLUGIN"
  echo "markkj-skills is on in every Claude Code session."
fi

if $CENTER; then
  mkdir -p "$(dirname "$CENTER_DEST")"
  ln -sfn "$CENTER_SRC" "$CENTER_DEST"
  echo "CLAUDE.md $CENTER_DEST -> $CENTER_SRC"
fi

echo "Done. Restart Claude Code, or run /reload-plugins, to load the new skills."
