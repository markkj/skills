"use strict";

// Shared setup for the node:test suites: a private state root, a tmux socket
// name that no server uses, and small group builders. Nothing here touches
// the human's tmux server, Claude config or real groups.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const LIB = path.resolve(__dirname, "..", "..", "agent-tmux-lib");
const BIN = path.resolve(__dirname, "..", "..", "agent-tmux");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "at-unit-"));
process.env.AGENT_TMUX_STATE_DIR = path.join(TMP, "state");
process.env.AGENT_TMUX_VIEW_DIR = path.join(TMP, "views");
process.env.AGENT_TMUX_SOCKET = `at-unit-none-${process.pid}`;
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, "claude");
delete process.env.AGENT_TMUX_GROUP;
delete process.env.AGENT_TMUX_ID;
delete process.env.AGENT_TMUX_ARCHIVE_DAYS;
delete process.env.AGENT_TMUX_ARCHIVE_MAX_MESSAGES;
process.on("exit", () => fs.rmSync(TMP, { recursive: true, force: true }));

const lib = (name) => require(path.join(LIB, name));

let n = 0;
function group(name) {
  n += 1;
  const g = path.join(TMP, "proj", "data", "groups", `${name || "g"}${n}`);
  lib("state").init(g, { project: "data", cwd: TMP, actor: "human" });
  return g;
}

function runtime(g) {
  return lib("paths").runtime(g);
}

function readState(g) {
  return JSON.parse(fs.readFileSync(path.join(runtime(g), "state.json"), "utf8"));
}

function writeState(g, s) {
  fs.writeFileSync(path.join(runtime(g), "state.json"), JSON.stringify(s));
}

function brief(g, id, text) {
  const f = path.join(g, "workers", `${id}-brief.md`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text || `# brief ${id}\n`);
  return f;
}

// manager -> A (task TA, Running) -> child A1 (task TA1, with a brief).
function tree(name) {
  const g = group(name);
  const state = lib("state");
  state.memberAdd(g, "human", { id: "A", cwd: TMP });
  state.memberAdd(g, "human", { id: "B", cwd: TMP });
  state.register(g, "human", { task: "TA", worker: "A", priority: "2" });
  state.register(g, "human", { task: "TB", worker: "B", priority: "1" });
  state.update(g, "A", { task: "TA", status: "Running" });
  state.update(g, "B", { task: "TB", status: "Running" });
  const b = brief(g, "A1");
  state.childCreate(g, "A", { id: "A1", task: "TA1", "parent-task": "TA", brief: b });
  return { g, brief: b };
}

function cli(args, env) {
  const r = spawnSync(process.execPath, [path.join(LIB, "cli.js"), ...args], { encoding: "utf8", env: { ...process.env, ...(env || {}) } });
  let json = null;
  try {
    json = JSON.parse(r.stdout.trim().split("\n").pop());
  } catch {
    json = null;
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

function code(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return "no_error";
}

function listing(dir) {
  const out = [];
  const walk = (d) => {
    let names = [];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const f = path.join(d, name);
      const st = fs.lstatSync(f);
      out.push(`${path.relative(dir, f)} ${st.isFile() ? fs.readFileSync(f, "utf8").length + ":" + st.mtimeMs : "d"}`);
      if (st.isDirectory()) walk(f);
    }
  };
  walk(dir);
  return out.join("\n");
}

module.exports = { TMP, LIB, BIN, lib, group, tree, runtime, readState, writeState, brief, cli, code, listing };
