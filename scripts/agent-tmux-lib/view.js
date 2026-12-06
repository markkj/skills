"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { CliError, writeAtomic, now } = require("./store");
const paths = require("./paths");
const state = require("./state");

// The page is for looking only. Nothing here takes the group lock, runs the
// old-layout move, or creates anything under the runtime folder, so a press
// never waits on a writer and never changes what the agents see.

function viewsRoot() {
  if (process.env.AGENT_TMUX_VIEW_DIR) return process.env.AGENT_TMUX_VIEW_DIR;
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(claude, "markkj", "agent-tmux", "views");
}

function readState(group, rt) {
  const file = path.join(rt, "state.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      if (fs.existsSync(path.join(group, "state.json"))) {
        throw new CliError("old_layout", "This group uses the old file layout. Run any agent-tmux command in the group once, then try again.");
      }
      throw new CliError("no_state", `no state for ${group}`);
    }
    throw new CliError("state_unreadable", `cannot read ${file}: ${err.code || err.message}`);
  }
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    throw new CliError("corrupt_state", `cannot parse ${file}`);
  }
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (!isObj(s) || !isObj(s.group) || !isObj(s.members) || !isObj(s.tasks) || !Object.values(s.tasks).every(isObj) || !Object.values(s.members).every(isObj)) {
    throw new CliError("bad_state_shape", `${file} is not a group state`);
  }
  return s;
}

function readMessages(rt) {
  const dir = path.join(rt, "messages");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw new CliError("messages_unreadable", `cannot read ${dir}: ${err.code || err.message}`);
  }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      // Acked and moved to the archive between readdir and read.
      continue;
    }
    try {
      const m = JSON.parse(text);
      if (m.status === "acknowledged") continue;
      out.push({ id: m.id, from: m.from, to: m.to, type: m.type, task: m.task, status: m.status, created: m.created });
    } catch {
      out.push({ id: name.replace(/\.json$/, ""), status: "unreadable" });
    }
  }
  return out;
}

const WAITING = "WaitingForHuman";
const ATTENTION_STATES = [WAITING, "Blocked", "Failed", "RecoveryPending"];

function snapshot(group, member) {
  const rt = paths.runtime(group);
  const s = readState(group, rt);
  const messages = readMessages(rt);
  const tasks = Object.values(s.tasks);
  const live = tasks.filter((t) => !t.closed);
  // Depth-first from the root Manager, so each child sits under its parent.
  const ordered = [];
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id) || !s.members[id]) return;
    seen.add(id);
    ordered.push(s.members[id]);
    for (const m of Object.values(s.members)) if (m.id !== id && state.parentOf(s, m.id) === id) visit(m.id);
  };
  visit(s.manager);
  for (const m of Object.values(s.members)) visit(m.id);
  const members = ordered.map((m) => ({
    id: m.id,
    role: m.role,
    parent: state.parentOf(s, m.id),
    depth: state.depthOf(s, m.id),
    session_state: m.session_state,
    window: m.window,
    tasks: live.filter((t) => t.worker === m.id).map((t) => t.id),
  }));
  const liveTasks = live.map((t) => ({
    id: t.id,
    title: t.title,
    priority: t.priority,
    worker: t.worker,
    parent_task: t.parent_task || "",
    approval: t.parent_task ? (t.approval ? `${t.approval.by} ${t.approval.at}` : "not yet") : "",
    state: t.state,
    ledger_status: state.ledgerStatus(t.ledger),
    deps_open: state.openDeps(s, t),
    done_claimed: t.done_claimed,
    summary: t.summary,
    updated: t.updated,
  }));
  const attention = [];
  for (const t of liveTasks) {
    if (ATTENTION_STATES.includes(t.state)) attention.push({ key: `task:${t.id}:${t.state}`, text: `${t.id}: ${t.state}` });
  }
  for (const m of members) {
    if (m.session_state === "unavailable") attention.push({ key: `member:${m.id}:unavailable`, text: `${m.id}: session unavailable` });
  }
  for (const t of liveTasks) {
    if (t.deps_open.length) attention.push({ key: `deps:${t.id}`, text: `${t.id}: waiting on ${t.deps_open.join(", ")}` });
  }
  for (const t of liveTasks) {
    if (t.parent_task && t.approval === "not yet" && t.state === "WaitingForHuman") attention.push({ key: `approval:${t.id}`, text: `${t.id}: waiting for a human approval in ${t.worker}'s window` });
  }
  for (const t of liveTasks) {
    const dropped = (s.tasks[t.id].depends_on || []).filter((d) => s.tasks[d] && s.tasks[d].state === "Dropped");
    if (dropped.length) attention.push({ key: `dropped-dep:${t.id}`, text: `${t.id}: depends on dropped ${dropped.join(", ")}; drop or replace it` });
  }
  // Older files have no approvals field: that reads as none, and nothing is
  // written back here.
  const isObj2 = (v) => v && typeof v === "object" && !Array.isArray(v);
  const records = isObj2(s.approvals) ? Object.values(s.approvals).filter(isObj2) : [];
  const pendingApprovals = require("./approvals").sortedRecords({ tasks: s.tasks, approvals: Object.fromEntries(records.map((r) => [r.id, r])) }, { pending: true }).map((r) => ({
    id: r.id,
    task_id: r.task_id,
    owner: r.owner,
    kind: r.kind,
    gate_key: r.gate_key,
    version: r.version,
    priority: (s.tasks[r.task_id] || {}).priority || "",
    summary: r.summary || "",
    artifact: { name: path.basename(String((r.artifact || {}).path || "")), sha256: (r.artifact || {}).sha256 || "", size: (r.artifact || {}).size || 0 },
    created_at: r.created_at,
  }));
  for (const a of pendingApprovals) attention.push({ key: `approval-request:${a.id}:${a.version}`, text: `${a.task_id}: ${a.kind} approval waits for a human (${a.owner})` });
  const outbox = isObj2(s.outbox) ? Object.values(s.outbox).filter(isObj2) : [];
  for (const e of outbox) if (e.attempts > 0) attention.push({ key: `outbox:${e.id}`, text: `notification to ${e.to} not sent yet: ${e.last_error || "retrying"}` });
  for (const m of messages) {
    if (s.members[m.to] && s.members[m.to].session_state === "retired") attention.push({ key: `retired-recipient:${m.id}`, text: `message ${m.id} waits for retired ${m.to}` });
  }
  for (const m of messages) {
    if (m.status === "sending" || m.status === "unreadable") attention.push({ key: `message:${m.id}:${m.status}`, text: `message ${m.id} to ${m.to || "unknown"}: ${m.status === "sending" ? "delivery uncertain" : "unreadable"}` });
  }
  const perRecipient = {};
  for (const m of messages) perRecipient[m.to || "unknown"] = (perRecipient[m.to || "unknown"] || 0) + 1;
  let who = member || "";
  if (who && !s.members[who]) who = `${who} (not in group)`;
  return {
    header: { group: s.group.name, project: s.group.project, path: group, member: who || undefined, snapshot_at: now(), revision: s.revision },
    counts: {
      "active-members": members.filter((m) => m.session_state !== "retired").length,
      "live-tasks": live.length,
      waiting: live.filter((t) => t.state === WAITING).length,
      blocked: live.filter((t) => t.state === "Blocked").length,
      closed: tasks.length - live.length,
      "unacked-messages": messages.length,
      "pending-approvals": pendingApprovals.length,
    },
    members,
    tasks: liveTasks,
    closed: tasks.filter((t) => t.closed).map((t) => ({ id: t.id, worker: t.worker, parent_task: t.parent_task || "", state: t.state, reason: t.drop_reason || "", summary: t.summary, handoff: t.handoff })),
    attention,
    approvals: pendingApprovals,
    outbox: outbox.length,
    messages,
    per_recipient: perRecipient,
  };
}

function esc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// undefined/null was never recorded; "" is what the CLI saves for unset.
function cell(value) {
  if (value === undefined || value === null) return '<span class="unknown">unknown</span>';
  if (Array.isArray(value)) return value.length ? esc(value.join(", ")) : '<span class="unset" title="none">—</span>';
  if (value === "") return '<span class="unset" title="not set">—</span>';
  return esc(value);
}

function table(cols, rows, attr) {
  if (!rows.length) return '<p class="empty">None.</p>';
  const head = cols.map(([label]) => `<th>${esc(label)}</th>`).join("");
  const body = rows.map((r) => `<tr${attr ? ` ${attr(r)}` : ""}>${cols.map(([, key]) => `<td>${cell(r[key])}</td>`).join("")}</tr>`).join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>\n${body}\n</tbody></table>`;
}

const STYLE = `body{font:14px/1.45 -apple-system,system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1d1d1f;background:#fff}
h1{font-size:1.3rem;margin:0}h2{font-size:1rem;margin:1.6rem 0 .5rem;text-transform:uppercase;letter-spacing:.04em;color:#555}
.meta{color:#555;margin:.3rem 0 1rem}.counts{display:flex;flex-wrap:wrap;gap:.5rem}.counts div{border:1px solid #ddd;border-radius:6px;padding:.4rem .8rem}
.counts b{font-size:1.2rem;display:block}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.3rem .5rem;border-bottom:1px solid #eee;vertical-align:top}
th{font-weight:600;color:#555}.unset{color:#aaa}.unknown{color:#b45309}.empty{color:#777}ul.attention li{margin:.2rem 0}
tr.retired td{color:#999}.error{border:1px solid #b91c1c;background:#fef2f2;padding:1rem;border-radius:6px}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.meta,h2,th{color:#aaa}th,td{border-color:#333}.counts div{border-color:#333}.error{background:#2a1111}}`;

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head>
<body>
${body}
</body></html>
`;
}

const COUNT_LABELS = [
  ["active-members", "Active members"],
  ["live-tasks", "Live tasks"],
  ["waiting", "WaitingForHuman"],
  ["blocked", "Blocked"],
  ["closed", "Closed tasks"],
  ["unacked-messages", "Messages not acked"],
  ["pending-approvals", "Approvals waiting"],
];

function render(snap) {
  const h = snap.header;
  const counts = COUNT_LABELS.map(([k, label]) => `<div><b data-count="${k}">${snap.counts[k]}</b>${esc(label)}</div>`).join("");
  const attention = snap.attention.length
    ? `<ul class="attention">${snap.attention.map((a) => `<li data-attention="${esc(a.key)}">${esc(a.text)}</li>`).join("")}</ul>`
    : '<p class="empty">Nothing needs attention.</p>';
  const members = table(
    [["Member", "label"], ["Role", "role"], ["Parent", "parent"], ["Session", "session_state"], ["Window", "window"], ["Live tasks", "tasks"]],
    snap.members.map((m) => ({ ...m, label: `${"\u00a0\u00a0".repeat(Math.max(0, m.depth - 1))}${m.depth > 0 ? "└ " : ""}${m.id}` })),
    (m) => `data-member="${esc(m.id)}" data-depth="${m.depth}"${m.session_state === "retired" ? ' class="retired"' : ""}`,
  );
  const tasks = table(
    [["Task", "id"], ["Title", "title"], ["Priority", "priority"], ["Worker", "worker"], ["Parent task", "parent_task"], ["Approval", "approval"], ["Orchestration", "state"], ["Ledger", "ledger_status"], ["Open deps", "deps_open"], ["Done claimed", "done_claimed"], ["Summary", "summary"], ["Updated", "updated"]],
    snap.tasks,
    (t) => `data-task="${esc(t.id)}" data-parent-task="${esc(t.parent_task)}"`,
  );
  const approvals = table(
    [["Approval", "id"], ["Task", "task_id"], ["Owner", "owner"], ["Kind", "kind"], ["Gate", "gate_key"], ["Artifact", "artifact_name"], ["SHA-256", "sha"], ["Requested", "created_at"]],
    (snap.approvals || []).map((a) => ({ ...a, artifact_name: a.artifact.name, sha: a.artifact.sha256.slice(0, 12) })),
    (a) => `data-approval="${esc(a.id)}"`,
  );
  const recipients = Object.entries(snap.per_recipient).map(([to, n]) => `${esc(to)}: ${n}`).join(" · ");
  const messages = table([["Message", "id"], ["Type", "type"], ["From", "from"], ["To", "to"], ["Task", "task"], ["Status", "status"], ["Created", "created"]], snap.messages);
  const closed = table([["Task", "id"], ["Worker", "worker"], ["Parent task", "parent_task"], ["State", "state"], ["Reason", "reason"], ["Summary", "summary"], ["Handoff", "handoff"]], snap.closed);
  return page(
    `Agent status · ${h.group ?? "unknown"}`,
    `<h1>Agent status · ${cell(h.project)} / ${cell(h.group)}</h1>
<p class="meta">Snapshot ${esc(h.snapshot_at)} · rev ${cell(h.revision)} · viewing as ${cell(h.member)}<br>
This page does not update itself. To refresh, press open agent status again.</p>
<div class="counts">${counts}</div>
<h2>Attention</h2>
${attention}
<h2>Approvals waiting</h2>
<p class="meta">This page cannot approve anything. Decide in the live dashboard or in the owner's window.</p>
${approvals}
<h2>Members</h2>
${members}
<h2>Tasks</h2>
${tasks}
<h2>Messages not acked</h2>
${recipients ? `<p>${recipients}</p>` : ""}
${messages}
<details><summary>Closed tasks (${snap.closed.length})</summary>
${closed}
</details>`,
  );
}

function renderError(err, group) {
  return page(
    "Agent status · error",
    `<h1>Agent status</h1>
<div class="error"><p><b>${esc(err.code)}</b>: ${esc(err.message)}</p>
<p>Group: ${esc(group)}<br>Time: ${esc(now())}</p>
<p>This is not a snapshot. No group data is shown.</p></div>`,
  );
}

function pageFile(group) {
  return path.join(viewsRoot(), `${path.basename(paths.runtime(group))}.html`);
}

function write(file, html) {
  try {
    writeAtomic(file, html);
  } catch (err) {
    // No path: the file there, if any, is an older page.
    throw new CliError("view_write_failed", `cannot write ${file}: ${err.code || err.message}`);
  }
}

function run(group, args) {
  const file = args.out ? path.resolve(args.out) : pageFile(group);
  const member = args.member || process.env.AGENT_TMUX_ID || "";
  let snap;
  try {
    snap = snapshot(group, member);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    try {
      writeAtomic(file, renderError(err, group));
      err.extra = { ...err.extra, path: file };
    } catch {
      // The error itself is what matters; no page is fine.
    }
    throw err;
  }
  write(file, render(snap));
  return { changed: false, path: file, revision: snap.header.revision, snapshot_at: snap.header.snapshot_at };
}

module.exports = { snapshot, render, run, viewsRoot, readState };
