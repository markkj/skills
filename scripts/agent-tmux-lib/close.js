"use strict";

const fs = require("fs");
const path = require("path");
const state = require("./state");
const messages = require("./messages");
const tmux = require("./tmux");

// Acked messages about a closed task leave the live folder, so inbox,
// delivery and checkpoints stop reading them. Unacked ones stay.
function archiveMessages(group, taskId) {
  return messages.withMessages(group, () => {
    const dest = path.join(messages.dir(group), "archive");
    let moved = 0;
    for (const m of messages.all(group)) {
      if (m.task !== taskId || m.status !== "acknowledged") continue;
      fs.mkdirSync(dest, { recursive: true });
      fs.renameSync(path.join(messages.dir(group), `${m.id}.json`), path.join(dest, `${m.id}.json`));
      moved++;
    }
    return moved;
  });
}

// Closes the worker's window once it has no live task. The session id stays,
// so open --id resumes it with its history. A window someone is using or a
// turn still running is left alone.
function retire(group, workerId) {
  const s = state.read(group);
  const m = s.members[workerId];
  if (!m) return { id: workerId, window: "no_member" };
  const info = tmux.paneInfo(m.pane_id);
  let window;
  if (!info.alive) window = "already_gone";
  else if (!m.launch_id || !info.start.includes(m.launch_id)) window = "left_open_not_ours";
  else if (info.viewers > 0) window = "left_open_human_watching";
  else if (m.session_state === "busy") window = "left_open_busy";
  else window = tmux.tmux(["kill-window", "-t", m.pane_id]).ok ? "closed" : "left_open_kill_failed";
  if (window === "closed" || window === "already_gone") {
    state.memberSet(group, "system", { id: workerId, "session-state": "retired" });
  }
  return { id: workerId, window, session_id: m.session_id };
}

function compactHint(group) {
  const s = state.read(group);
  const live = Object.values(s.tasks).filter((t) => !t.closed);
  const closed = Object.values(s.tasks).filter((t) => t.closed).map((t) => t.id);
  const liveText = live.length ? live.map((t) => `${t.id} (${t.state}, ${t.worker})`).join("; ") : "none";
  return `/compact Keep: group ${s.group.name} at ${group}; live tasks ${liveText}; open decisions in group.md; pending approvals and unacked messages. Drop: the details of closed tasks ${closed.join(", ") || "none"}; their handoffs and archive/tasks/*.json are on disk.`;
}

function close(group, actor, args, after) {
  const r = state.close(group, actor, args, after);
  const out = { ...r };
  if (r.changed) {
    out.archived_messages = archiveMessages(group, args.task);
    if (r.worker_done) out.retired = retire(group, r.task.worker);
  }
  out.compact_hint = compactHint(group);
  return out;
}

function drop(group, actor, args, after) {
  const r = state.drop(group, actor, args, after);
  const out = { ...r };
  if (r.changed) {
    out.archived_messages = [...r.dropped, ...r.closed].reduce((n, id) => n + archiveMessages(group, id), 0);
    out.retired = r.workers_done.map((w) => retire(group, w));
  }
  out.compact_hint = compactHint(group);
  return out;
}

module.exports = { close, drop, retire, compactHint };
