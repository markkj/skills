"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Runtime data (state, messages, checkpoints, locks, logs) changes every few
// seconds and must not be synced, so it lives in a local folder. The group
// folder in the Project Path keeps only what a person reads: group.md,
// briefs, handoffs, decisions.
// ~/.claude/markkj/<tool>/...: one folder per markkj tool, local to this
// machine. AGENT_TMUX_STATE_DIR replaces the whole groups root.
function stateRoot() {
  if (process.env.AGENT_TMUX_STATE_DIR) return process.env.AGENT_TMUX_STATE_DIR;
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(claude, "markkj", "agent-tmux", "groups");
}

function slug(s) {
  return String(s).replace(/[^A-Za-z0-9_-]/g, "-");
}

function runtime(group) {
  const abs = path.resolve(group);
  const parent = path.dirname(abs);
  const project = path.basename(parent) === "groups" ? path.basename(path.dirname(parent)) : path.basename(parent);
  const hash = crypto.createHash("sha1").update(abs).digest("hex").slice(0, 8);
  return path.join(stateRoot(), `${slug(project)}-${slug(path.basename(abs))}-${hash}`);
}

const RUNTIME_ENTRIES = ["state.json", "messages", "checkpoint", path.join("archive", "tasks"), "hook-errors.log"];

// Groups made before the split kept runtime files in the Project Path. Move
// them once, so an existing group keeps its state.
function migrate(group) {
  const rt = runtime(group);
  if (fs.existsSync(path.join(rt, "state.json")) || !fs.existsSync(path.join(group, "state.json"))) return false;
  fs.mkdirSync(rt, { recursive: true });
  for (const entry of RUNTIME_ENTRIES) {
    const from = path.join(group, entry);
    if (!fs.existsSync(from)) continue;
    const to = path.join(rt, entry);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
  return true;
}

module.exports = { runtime, migrate, stateRoot };
