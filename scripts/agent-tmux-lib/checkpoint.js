"use strict";

const fs = require("fs");
const path = require("path");
const { writeJson, readJson, now } = require("./store");
const paths = require("./paths");

const MANIFEST_SCHEMA = 1;

function dir(group) {
  return path.join(paths.runtime(group), "checkpoint");
}

function pendingMessages(group) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(path.join(paths.runtime(group), "messages"));
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(paths.runtime(group), "messages", name), "utf8"));
      if (m.status !== "acknowledged") out.push({ id: m.id, to: m.to, type: m.type, task: m.task, status: m.status });
    } catch {
      out.push({ id: name.replace(/\.json$/, ""), status: "unreadable" });
    }
  }
  return out;
}

function manifestOf(group, state, extra = {}) {
  return {
    schema: MANIFEST_SCHEMA,
    state_revision: state.revision,
    written: now(),
    group: state.group,
    manager: state.manager,
    members: Object.values(state.members).map((m) => ({
      id: m.id,
      role: m.role,
      session_id: m.session_id,
      cwd: m.cwd,
      tmux_session: m.tmux_session || "",
      window: m.window,
      pane_id: m.pane_id || "",
      skills: m.skills || [],
    })),
    tasks: Object.values(state.tasks).map((t) => ({
      id: t.id,
      worker: t.worker,
      state: t.state,
      revision: t.revision,
      depends_on: (t.depends_on || []).map((d) => ({ id: d, state: state.tasks[d] ? state.tasks[d].state : "missing" })),
      execution: t.execution,
      ledger: t.ledger,
      handoff: t.handoff,
      brief: t.brief,
      waiting_for_human: t.state === "WaitingForHuman",
    })),
    pending_messages: pendingMessages(group),
    approvals: Object.values(state.approvals || {}).map((a) => ({ id: a.id, task: a.task_id, kind: a.kind, status: a.status, version: a.version })),
    outbox: Object.keys(state.outbox || {}),
    clean_shutdown: Boolean(extra.clean_shutdown),
  };
}

// Called after each committed change. The state file is the record; the
// manifest is the recovery view, and the copy kept beside it is the last
// state that parsed, so a torn or corrupt state.json can be restored.
function write(group, state, extra) {
  const d = dir(group);
  fs.mkdirSync(d, { recursive: true });
  writeJson(path.join(d, "state.last-good.json"), state);
  const current = path.join(d, "manifest.json");
  try {
    const prev = readJson(current, "corrupt_manifest");
    if (prev) writeJson(path.join(d, "manifest.last-good.json"), prev);
  } catch {
    // Keep the older last-good copy when the current manifest is unreadable.
  }
  const manifest = manifestOf(group, state, extra);
  writeJson(current, manifest);
  return manifest;
}

function load(group) {
  const d = dir(group);
  for (const name of ["manifest.json", "manifest.last-good.json"]) {
    try {
      const m = readJson(path.join(d, name), "corrupt_manifest");
      if (m && m.schema === MANIFEST_SCHEMA) return { manifest: m, source: name };
    } catch {
      // Try the next copy.
    }
  }
  return { manifest: null, source: "" };
}

module.exports = { write, load, manifestOf, pendingMessages };
