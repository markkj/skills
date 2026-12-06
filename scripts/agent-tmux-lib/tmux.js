"use strict";

const { spawnSync } = require("child_process");

// AGENT_TMUX_SOCKET picks a separate tmux server (tmux -L); tests use it so
// they never touch the human's own server.
function tmux(args, { input } = {}) {
  const sock = process.env.AGENT_TMUX_SOCKET;
  const full = sock ? ["-L", sock, ...args] : args;
  const r = spawnSync("tmux", full, { encoding: "utf8", input });
  return { ok: r.status === 0, out: (r.stdout || "").replace(/\n$/, ""), err: (r.stderr || "").trim() };
}

function available() {
  return spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
}

function hasSession(name) {
  return tmux(["has-session", "-t", `=${name}`]).ok;
}

const INFO = "#{pane_id}\t#{pane_dead}\t#{window_active_clients}\t#{pane_in_mode}\t#{pane_current_command}\t#{window_id}\t#{session_name}\t#{window_name}\t#{pane_start_command}";

function paneInfo(target) {
  if (!target) return { alive: false, reason: "no_pane" };
  const r = tmux(["display-message", "-p", "-t", target, INFO]);
  if (!r.ok || !r.out) return { alive: false, reason: "pane_gone" };
  const [pane_id, dead, clients, inMode, command, window_id, session, window, ...start] = r.out.split("\t");
  // tmux prints empty fields, and exits 0, for a pane id that has closed.
  if (!pane_id || (target.startsWith("%") && pane_id !== target)) return { alive: false, reason: "pane_gone" };
  return {
    alive: dead !== "1",
    pane_id,
    viewers: Number(clients) || 0,
    in_mode: inMode === "1",
    command,
    start: start.join("\t"),
    window_id,
    session,
    window,
    reason: dead === "1" ? "pane_dead" : "",
  };
}

function findWindow(session, window) {
  const r = tmux(["list-panes", "-t", `=${session}:=${window}`, "-F", "#{pane_id}"]);
  return r.ok && r.out ? r.out.split("\n")[0] : "";
}

function envFlags(env) {
  const out = [];
  for (const [k, v] of Object.entries(env || {})) out.push("-e", `${k}=${v}`);
  return out;
}

// Opens a detached window and returns its pane id. The session is created
// when it does not exist yet.
function openWindow({ session, window, cwd, command, env }) {
  const common = ["-d", "-P", "-F", "#{pane_id}", "-c", cwd, ...envFlags(env)];
  const r = hasSession(session)
    ? tmux(["new-window", ...common, "-t", `=${session}:`, "-n", window, command])
    : tmux(["new-session", ...common, "-s", session, "-n", window, command]);
  if (!r.ok) return { ok: false, error: r.err || "tmux refused to open the window" };
  return { ok: true, pane_id: r.out.trim() };
}

function capture(target, lines = 12) {
  const r = tmux(["capture-pane", "-p", "-J", "-t", target, "-S", `-${lines}`]);
  return r.ok ? r.out : null;
}

// Claude Code's input box line is the prompt mark followed by a no-break
// space (U+00A0); past prompts in the scrollback use a normal space. So the
// last line that starts with mark + NBSP is the live box. Suggested replies
// and context chips are drawn dim (SGR 2), so dim text does not count as
// typed. No such line means we cannot tell, and the caller queues.
const ESC = /\x1b\[[0-9;?]*[A-Za-z]/g;
const DIM_SPAN = /\x1b\[2m[\s\S]*?(?:\x1b\[(?:0|22)?m|$)/g;
const MARK = "\u276f\u00a0";

function inputState(target) {
  const r = tmux(["capture-pane", "-p", "-e", "-J", "-t", target, "-S", "-40"]);
  if (!r.ok) return "unknown";
  const lines = r.out.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf(MARK);
    if (at < 0 || lines[i].slice(0, at).replace(ESC, "").trim() !== "") continue;
    const typed = lines[i].slice(at + MARK.length).replace(DIM_SPAN, "").replace(ESC, "");
    return typed.replace(/[\s\u00a0]+/g, "") === "" ? "empty" : "typed";
  }
  return "unknown";
}

// Literal text first, then Enter as its own key, so the text is never read as
// key names. Newlines are flattened so the box holds one plain line. A failed
// Enter after the text went in leaves the outcome unknown: stage tells which.
function sendLine(target, text) {
  const flat = String(text).replace(/[\r\n]+/g, " ");
  const a = tmux(["send-keys", "-t", target, "-l", flat]);
  if (!a.ok) return { ok: false, stage: "literal", error: a.err };
  const b = tmux(["send-keys", "-t", target, "Enter"]);
  return b.ok ? { ok: true } : { ok: false, stage: "enter", error: b.err };
}

// Shows a short notice on every client that is looking at the pane's window,
// without touching the pane's input.
function notify(target, text) {
  const info = paneInfo(target);
  if (!info.alive) return 0;
  const r = tmux(["list-clients", "-F", "#{client_name}\t#{window_id}"]);
  if (!r.ok || !r.out) return 0;
  let shown = 0;
  for (const line of r.out.split("\n")) {
    const [client, windowId] = line.split("\t");
    if (windowId !== info.window_id) continue;
    if (tmux(["display-message", "-c", client, "-d", "8000", String(text).slice(0, 200)]).ok) shown++;
  }
  return shown;
}

// The same notice for every client attached to a tmux session.
function notifySession(session, text) {
  const r = tmux(["list-clients", "-F", "#{client_name}\t#{session_name}"]);
  if (!r.ok || !r.out) return 0;
  let shown = 0;
  for (const line of r.out.split("\n")) {
    const [client, name] = line.split("\t");
    if (name !== session) continue;
    if (tmux(["display-message", "-c", client, "-d", "8000", String(text).slice(0, 200)]).ok) shown++;
  }
  return shown;
}

function setHook(session, name, command) {
  return tmux(["set-hook", "-t", `=${session}`, name, command]).ok;
}

module.exports = { tmux, available, hasSession, paneInfo, findWindow, openWindow, capture, inputState, sendLine, notify, notifySession, setHook };
