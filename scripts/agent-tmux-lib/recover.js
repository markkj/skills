"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { CliError, withLock, writeJson, readJson, now, sleepMs } = require("./store");
const state = require("./state");
const checkpoint = require("./checkpoint");
const tmux = require("./tmux");
const messages = require("./messages");
const paths = require("./paths");

const BIN = messages.BIN;
const PLUGIN_SETTINGS = '{"enabledPlugins":{"markkj-skills@markkj-skills":true}}';

function q(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function sessionName(s) {
  return `agent-${String(s.group.name).replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

function projectsDir() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

// Claude Code writes the transcript only after the first turn. Look in every
// project folder, so the cwd-to-folder naming rule does not matter.
function transcriptExists(sessionId) {
  if (!sessionId) return false;
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectsDir());
  } catch {
    return false;
  }
  return dirs.some((d) => fs.existsSync(path.join(projectsDir(), d, `${sessionId}.jsonl`)));
}

function firstPrompt(group, member, resumed, moved) {
  if (moved) {
    return `agent-tmux: this conversation has moved into the Manager window of group ${group}. Keep using the manager-tmux skill here. Run ${BIN} status --group ${group} --compact and ${BIN} inbox --group ${group} --for ${member.id} --pending --compact, then carry on.`;
  }
  if (resumed) {
    return `agent-tmux: this session was resumed after its tmux window was lost. Do not redo side effects. Run ${BIN} status --group ${group} --compact and ${BIN} inbox --group ${group} --for ${member.id} --pending --compact, then continue from your last handoff or report what is uncertain.`;
  }
  if (member.role === "manager") return `Use the manager-tmux skill. Group: ${group}`;
  return `Use the worker-tmux skill. Group: ${group}. Worker: ${member.id}. Brief: ${path.join(group, "workers", `${member.id}-brief.md`)}`;
}

function launchCommand(group, member, sessionId, resumed, moved) {
  const claude = process.env.AGENT_TMUX_CLAUDE || "claude";
  const idFlag = resumed ? `--resume ${q(sessionId)}` : `--session-id ${q(sessionId)}`;
  const name = `${path.basename(group)}-${member.id}`;
  const settings = process.env.AGENT_TMUX_SETTINGS || PLUGIN_SETTINGS;
  return `${claude} ${idFlag} -n ${q(name)} --settings ${q(settings)} ${q(firstPrompt(group, member, resumed, moved))}`;
}

function windowEnv(group, member) {
  const env = { AGENT_TMUX_GROUP: group, AGENT_TMUX_ID: member.id, AGENT_TMUX_BIN: BIN };
  if (process.env.AGENT_TMUX_SOCKET) env.AGENT_TMUX_SOCKET = process.env.AGENT_TMUX_SOCKET;
  return env;
}

// What should happen to one member's window. Pure: reads tmux and disk only.
function planMember(s, member) {
  const session = member.tmux_session || sessionName(s);
  const window = member.window || member.id;
  let pane = member.pane_id;
  let info = tmux.paneInfo(pane);
  // A pane id from before a tmux restart may now belong to another window.
  if (info.alive && (info.session !== session || info.window !== window)) info = { alive: false, reason: "pane_rebound" };
  if (!info.alive) {
    pane = tmux.findWindow(session, window);
    info = tmux.paneInfo(pane);
  }
  // The window's start command carries the session id it was launched with,
  // so a window with the right name but another process is not taken over.
  const ours = info.alive && member.launch_id && info.start.includes(member.launch_id);
  if (ours) return { id: member.id, action: "reuse", pane_id: pane, session, window };
  if (info.alive) {
    return { id: member.id, action: "unavailable", reason: "window_name_taken_by_another_process", pane_id: pane, session, window };
  }
  if (!member.cwd || !fs.existsSync(member.cwd)) {
    return { id: member.id, action: "unavailable", reason: `missing_cwd ${member.cwd || "(none)"}`, session, window };
  }
  if (member.session_id && transcriptExists(member.session_id)) {
    return { id: member.id, action: "resume", session_id: member.session_id, session, window };
  }
  if (member.session_id) {
    // Saved before launch but no turn ran, so nothing to resume; the id is free.
    return { id: member.id, action: "new", session_id: member.session_id, session, window, note: "no_history" };
  }
  return { id: member.id, action: "new", session_id: crypto.randomUUID(), session, window };
}

// The Claude Code process that ran this CLI through its Bash tool, found by
// walking up the parent processes.
function findClaudePid() {
  // Tests run inside a Claude session themselves, so they turn the lookup off.
  if (process.env.AGENT_TMUX_PID_LOOKUP === "off") return 0;
  const { spawnSync } = require("child_process");
  let pid = process.ppid;
  for (let i = 0; i < 20 && pid > 1; i++) {
    const r = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" });
    const m = (r.stdout || "").trim().match(/^(\d+)\s+(.+)$/);
    if (!m) return 0;
    if (path.basename(m[2]).toLowerCase() === "claude") return pid;
    pid = Number(m[1]);
  }
  return 0;
}

// Moving a running conversation: two Claude processes must never write one
// transcript, so the new window waits for the original to exit, then resumes.
function planAdopt(group, s, sessionId, waitPid) {
  const mgr = s.members[s.manager];
  const current = planMember(s, mgr);
  if (current.action === "reuse") {
    if (mgr.launch_id === sessionId) return current;
    throw new CliError("manager_exists", `group already has a live Manager window (${current.session}:${current.window}); switch to it instead`);
  }
  if (!transcriptExists(sessionId)) throw new CliError("adopt_no_history", `no transcript for session ${sessionId}, so there is no conversation to move`);
  const pid = Number(waitPid) || findClaudePid();
  if (!pid) throw new CliError("no_claude_process", "cannot find the Claude Code process to wait for; pass --wait-pid, or /exit first and run start without --adopt-session");
  if (!mgr.cwd || !fs.existsSync(mgr.cwd)) throw new CliError("missing_cwd", `manager folder ${mgr.cwd || "(none)"} does not exist`);
  return { id: mgr.id, action: "adopt", session_id: sessionId, wait_pid: pid, session: current.session, window: current.window };
}

function survives(pane) {
  const ms = Number(process.env.AGENT_TMUX_LAUNCH_CHECK_MS || 1500);
  for (let waited = 0; waited < ms; waited += 100) {
    if (!tmux.paneInfo(pane).alive) return false;
    sleepMs(100);
  }
  return tmux.paneInfo(pane).alive;
}

function execMember(group, s, step) {
  const member = s.members[step.id];
  if (step.action === "reuse") {
    state.memberSet(group, "system", { id: step.id, "pane-id": step.pane_id, window: step.window, "tmux-session": step.session });
    return { ...step };
  }
  if (step.action === "unavailable") return { ...step };
  const resumed = step.action === "resume" || step.action === "adopt";
  // Saved before tmux runs, so a crash between the two cannot lose the id.
  state.memberSet(group, "system", { id: step.id, "session-id": step.session_id, "launch-id": step.session_id, "session-state": "starting", window: step.window, "tmux-session": step.session });
  const opened = tmux.openWindow({
    session: step.session,
    window: step.window,
    cwd: member.cwd,
    command: step.action === "adopt"
      ? `echo ${q(`agent-tmux: this window takes over Claude session ${step.session_id}. Type /exit in the original session to move it here.`)}; while kill -0 ${step.wait_pid} 2>/dev/null; do sleep 1; done; ${launchCommand(group, member, step.session_id, true, true)} || ${q(BIN)} member set --group ${q(group)} --id ${q(member.id)} --session-state unavailable --as system >/dev/null`
      : launchCommand(group, member, step.session_id, resumed),
    env: windowEnv(group, member),
  });
  if (!opened.ok) {
    state.memberSet(group, "system", { id: step.id, "session-state": "unavailable" });
    return { ...step, action: "unavailable", reason: `tmux: ${opened.error}` };
  }
  state.memberSet(group, "system", { id: step.id, "pane-id": opened.pane_id });
  installWindowHook(group, step.session);
  // A launch that fails (bad flag, used session id) closes its window at
  // once. Report it instead of claiming the session is back.
  if (!survives(opened.pane_id)) {
    state.memberSet(group, "system", { id: step.id, "session-state": "unavailable" });
    return { ...step, action: "unavailable", reason: "claude_exited_at_launch", command: launchCommand(group, member, step.session_id, resumed) };
  }
  return { ...step, pane_id: opened.pane_id };
}

// When the human switches windows, a pane may stop being watched; try the
// queue again then.
function installWindowHook(group, session) {
  const cmd = `run-shell -b ${q(`${q(BIN)} deliver --group ${q(group)} >/dev/null 2>&1`)}`;
  tmux.setHook(session, "session-window-changed", cmd);
  tmux.setHook(session, "client-session-changed", cmd);
}

function wanted(s, member) {
  if (member.role === "manager") return true;
  if (!member.session_id) return false;
  return Object.values(s.tasks).some((t) => t.worker === member.id && !t.closed && t.state !== "Completed");
}

function checkFiles(s) {
  const missing = [];
  for (const t of Object.values(s.tasks)) {
    for (const field of ["ledger", "handoff", "brief"]) {
      if (t[field] && !fs.existsSync(t[field])) missing.push({ task: t.id, field, path: t[field] });
    }
  }
  return missing;
}

// Restores state.json from the last copy that parsed. The broken file is
// kept beside it so nothing is lost.
function restoreState(group, dryRun) {
  const rt = paths.runtime(group);
  paths.migrate(group);
  const f = path.join(rt, "state.json");
  try {
    const s = readJson(f);
    if (s) return { restored: false };
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
  }
  const good = path.join(rt, "checkpoint", "state.last-good.json");
  let copy = null;
  try {
    copy = readJson(good);
  } catch {
    copy = null;
  }
  if (!copy) throw new CliError("no_good_state", "state.json is unreadable and there is no last good copy");
  if (dryRun) return { restored: false, would_restore: true, revision: copy.revision };
  if (fs.existsSync(f)) fs.renameSync(f, path.join(rt, `state.corrupt-${Date.now()}.json`));
  writeJson(f, copy);
  return { restored: true, revision: copy.revision };
}

function reconcile(group, s, steps, dryRun) {
  const lost = new Set(steps.filter((x) => x.action !== "reuse").map((x) => x.id));
  const recoveryPending = [];
  for (const t of Object.values(s.tasks)) {
    if (t.state === "Running" && lost.has(t.worker)) {
      recoveryPending.push(t.id);
      if (!dryRun) {
        state.mutate(group, "system", "", (st) => {
          const task = st.tasks[t.id];
          if (task.state !== "Running") return { changed: false };
          task.state = "RecoveryPending";
          task.summary = `Window lost while Running (${now()}). Check progress and side effects before retry.`;
          task.revision += 1;
          task.updated = now();
          task.updated_by = "system";
          return { changed: true };
        }, (st) => checkpoint.write(group, st));
      }
    }
  }
  const uncertain = [];
  const reshow = [];
  const repaired = dryRun ? [] : messages.repair(group);
  const quarantined = messages.quarantine(group, dryRun);
  for (const m of messages.all(group)) {
    if (m.status === "sending") uncertain.push({ id: m.id, to: m.to, type: m.type });
    if (m.status === "input-sent" && lost.has(m.to)) {
      reshow.push(m.id);
      // Showing it again in the next prompt is safe: it is context only, and
      // the recipient acks each id once.
      if (!dryRun) messages.change(group, m.id, (x) => void (x.context_shown = ""));
    }
  }
  return { recoveryPending, uncertain, reshow, repaired, quarantined };
}

function recover(group, actor, args) {
  const dryRun = Boolean(args["dry-run"]);
  if (!tmux.available()) throw new CliError("no_tmux", "tmux is not installed");
  return withLock(paths.runtime(group), () => {
    const restore = restoreState(group, dryRun);
    const s = dryRun && restore.would_restore ? readJson(path.join(paths.runtime(group), "checkpoint", "state.last-good.json")) : state.read(group);
    if (!dryRun) state.requireManager(s, actor || "human");
    const { manifest } = checkpoint.load(group);
    const members = Object.values(s.members).filter((m) => wanted(s, m));
    members.sort((a, b) => (a.role === "manager" ? -1 : b.role === "manager" ? 1 : 0));
    const adoptStep = args["adopt-session"] && !dryRun ? planAdopt(group, s, String(args["adopt-session"]), args["wait-pid"]) : null;
    const steps = members.map((m) => (adoptStep && m.id === s.manager ? adoptStep : planMember(s, m)));
    const done = dryRun || args["no-open"] ? steps : steps.map((step) => execMember(group, s, step));
    const rec = reconcile(group, s, done, dryRun);
    const after = dryRun ? s : state.read(group);
    let delivered = null;
    if (!dryRun) {
      checkpoint.write(group, after);
      // Deliver anything queued for the windows that are back, after the
      // outbox has turned committed events into messages.
      delivered = messages.deliverAll(group);
    }
    return {
      changed: !dryRun,
      dry_run: dryRun,
      state_restored: Boolean(restore.restored || restore.would_restore),
      previous_shutdown: manifest ? (manifest.clean_shutdown ? "clean" : "unclean") : "no_checkpoint",
      adopted: done.filter((x) => x.action === "adopt").map((x) => x.id).join(","),
      reused: done.filter((x) => x.action === "reuse").map((x) => x.id),
      resumed: done.filter((x) => x.action === "resume").map((x) => x.id),
      created: done.filter((x) => x.action === "new").map((x) => ({ id: x.id, note: x.note || "" })),
      unavailable: done.filter((x) => x.action === "unavailable").map((x) => ({ id: x.id, reason: x.reason })),
      recovery_pending: rec.recoveryPending,
      waiting_for_human: Object.values(after.tasks).filter((t) => t.state === "WaitingForHuman").map((t) => t.id),
      uncertain_messages: rec.uncertain,
      reshown_messages: rec.reshow,
      repaired_messages: rec.repaired,
      quarantined_messages: rec.quarantined,
      outbox: delivered ? delivered.outbox : { left: Object.keys(after.outbox || {}).length },
      pending_approvals: Object.values(after.approvals || {}).filter((a) => a.status === "pending").map((a) => ({ id: a.id, task: a.task_id, kind: a.kind })),
      missing_files: checkFiles(after),
    };
  }, { name: ".recover", timeoutMs: 30000 });
}

function start(group, actor, args) {
  return recover(group, actor || "human", { ...args, "dry-run": false });
}

// Opens one member, for dispatch. Reuses a live window and never opens a
// second session for the same member.
function open(group, actor, args) {
  return withLock(paths.runtime(group), () => {
    let s = state.read(group);
    const who = actor || "human";
    state.requireActor(s, who);
    const member = s.members[args.id];
    if (!member) throw new CliError("unknown_member", `no member ${args.id}`);
    const byParent = !state.isManager(s, who);
    if (byParent && state.parentOf(s, member.id) !== who) throw new CliError("not_parent", `only the manager or ${state.parentOf(s, member.id)} opens ${member.id}`);
    const reopening = byParent && member.session_state === "retired";
    if (reopening) {
      state.reserveReopen(group, who, member.id);
      s = state.read(group);
    }
    const step = planMember(s, s.members[args.id]);
    const r = execMember(group, s, step);
    // A reopen that did not launch gives its slot back.
    if (reopening && r.action === "unavailable") state.memberSet(group, "system", { id: member.id, "session-state": "retired" });
    return { changed: r.action !== "reuse" && r.action !== "unavailable", ...r };
  }, { name: ".recover", timeoutMs: 30000 });
}

module.exports = { start, recover, open, planMember, launchCommand, transcriptExists, sessionName };
