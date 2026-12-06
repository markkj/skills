"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// Runs inside every Claude Code session with the plugin on. It does nothing
// unless the session was opened by agent-tmux, which sets these variables on
// the tmux window. It must never block or fail the user's turn.
function run(sub, args) {
  const group = process.env.AGENT_TMUX_GROUP;
  const id = process.env.AGENT_TMUX_ID;
  let input = {};
  try {
    const raw = fs.readFileSync(0, "utf8");
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    input = {};
  }
  if (!group || !id) return { text: "" };
  try {
    const state = require("./state");
    const fields = { id };
    if (input.session_id) fields["session-id"] = input.session_id;
    if (sub === "prompt") {
      state.memberSet(group, "system", { ...fields, "session-state": "busy" });
      // Events another command committed but could not send yet. The drain
      // only queues and delivers messages; it never grants an approval.
      try {
        if (Object.keys(state.read(group).outbox).length) require("./outbox").drain(group);
      } catch (err) {
        note(group, `prompt outbox: ${err && err.message ? err.message : err}`);
      }
      const text = require("./messages").takeForPrompt(group, id);
      return { text: text ? `${text}\n` : "" };
    }
    if (sub === "stop") {
      state.memberSet(group, "system", { ...fields, "session-state": "idle" });
      later(group, args.delay || "1");
      return { text: "" };
    }
    return { text: "" };
  } catch (err) {
    note(group, `${sub}: ${err && err.message ? err.message : err}`);
    return { text: "" };
  }
}

// Delivery runs a moment after the turn ends, outside this hook, so Claude
// Code has redrawn its input box before anything is typed into a pane.
function later(group, delay) {
  const bin = path.resolve(__dirname, "..", "agent-tmux");
  const child = spawn("sh", ["-c", `sleep ${Number(delay) || 1}; "$0" deliver --group "$1" >/dev/null 2>&1`, bin, group], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

function note(group, text) {
  try {
    const rt = require("./paths").runtime(group);
    fs.mkdirSync(rt, { recursive: true });
    fs.appendFileSync(path.join(rt, "hook-errors.log"), `${new Date().toISOString()} ${text}\n`);
  } catch {
    // Nowhere left to report; the turn goes on.
  }
}

module.exports = { run };
