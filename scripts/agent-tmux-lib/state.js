"use strict";

const fs = require("fs");
const path = require("path");
const { CliError, withLock, writeJson, readJson, now } = require("./store");
const paths = require("./paths");

const SCHEMA = 1;
const KEEP_KEYS = 500;

// Orchestration states only. A task's workflow lifecycle stays in its own
// task-*.md ledger and is read, never copied, by status.
const NEXT = {
  Pending: ["Ready", "Blocked"],
  Ready: ["Running", "Pending", "Blocked"],
  Running: ["Running", "WaitingForHuman", "Blocked", "Completed", "Failed"],
  WaitingForHuman: ["Ready", "Running", "Blocked", "Failed"],
  Blocked: ["Ready", "Pending", "Failed"],
  RecoveryPending: ["Ready", "Running", "WaitingForHuman", "Blocked", "Completed", "Failed"],
  Failed: [],
  Completed: [],
};
const STATES = Object.keys(NEXT);
const SESSION_STATES = ["idle", "busy", "unavailable", "starting", "retired"];
const ROLES = ["manager", "worker", "setup"];

function stateFile(group) {
  return path.join(paths.runtime(group), "state.json");
}

function load(group) {
  paths.migrate(group);
  const state = readJson(stateFile(group));
  if (!state) throw new CliError("no_group", `no group at ${group}; run init first`);
  if (state.schema !== SCHEMA) throw new CliError("bad_schema", `state schema ${state.schema} is not ${SCHEMA}`);
  return state;
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Every mutation runs under the group lock: read, check, change, write.
// A repeated idempotency key returns the first result and changes nothing.
function mutate(group, actor, key, fn, after) {
  return withLock(paths.runtime(group), () => {
    const state = load(group);
    if (key && state.keys && state.keys[key]) {
      return { ...state.keys[key].result, changed: false, repeated: true };
    }
    const result = fn(state);
    if (result.changed) {
      state.revision += 1;
      state.updated = now();
      state.updated_by = actor || "";
    }
    if (key) {
      state.keys = state.keys || {};
      state.keys[key] = { at: now(), result };
      const names = Object.keys(state.keys);
      for (const old of names.slice(0, Math.max(0, names.length - KEEP_KEYS))) delete state.keys[old];
    }
    if (result.changed || key) writeJson(stateFile(group), state);
    if (result.changed && after) after(state);
    return result;
  });
}

function read(group) {
  return withLock(paths.runtime(group), () => load(group));
}

function memberOf(state, id) {
  return id && state.members[id];
}

// "human" is a person at the CLI; "system" is agent-tmux itself (hooks,
// delivery, recovery). Both act with manager rights.
const TRUSTED = new Set(["human", "system"]);

function isManager(state, actor) {
  if (TRUSTED.has(actor)) return true;
  const m = memberOf(state, actor);
  return Boolean(m && m.role === "manager");
}

function requireActor(state, actor) {
  if (!actor) throw new CliError("no_actor", "say who is acting with --as or AGENT_TMUX_ID");
  if (!TRUSTED.has(actor) && !memberOf(state, actor)) throw new CliError("unknown_member", `no member ${actor}`);
}

function requireManager(state, actor) {
  requireActor(state, actor);
  if (!isManager(state, actor)) throw new CliError("manager_only", `${actor} is not the manager`);
}

function taskOf(state, id) {
  const task = state.tasks[id];
  if (!task) throw new CliError("unknown_task", `no task ${id}`);
  return task;
}

function openDeps(state, task) {
  return (task.depends_on || []).filter((d) => !state.tasks[d] || state.tasks[d].state !== "Completed");
}

function list(value) {
  if (!value || value === true) return [];
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function touch(task, actor) {
  task.revision += 1;
  task.updated = now();
  task.updated_by = actor;
}

function init(group, { project, managerId = "manager", cwd, actor }) {
  fs.mkdirSync(group, { recursive: true });
  return withLock(paths.runtime(group), () => {
    paths.migrate(group);
    const existing = readJson(stateFile(group));
    if (existing) return { changed: false, revision: existing.revision, group };
    const state = {
      schema: SCHEMA,
      revision: 1,
      group: { path: group, name: path.basename(group), project: project || "", created: now() },
      manager: managerId,
      members: {
        [managerId]: { id: managerId, role: "manager", cwd: path.resolve(cwd || process.cwd()), session_id: "", window: "", session_state: "unavailable" },
      },
      tasks: {},
      keys: {},
      updated: now(),
      updated_by: actor || "",
    };
    for (const d of ["workers", "artifacts"]) fs.mkdirSync(path.join(group, d), { recursive: true });
    for (const d of ["messages", "checkpoint"]) fs.mkdirSync(path.join(paths.runtime(group), d), { recursive: true });
    writeJson(stateFile(group), state);
    return { changed: true, revision: 1, group };
  });
}

function memberAdd(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireManager(state, actor);
    const id = args.id;
    if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) throw new CliError("bad_id", "member id must be letters, digits, _ . -");
    const role = args.role || "worker";
    if (!ROLES.includes(role)) throw new CliError("bad_role", `role must be one of ${ROLES.join(", ")}`);
    if (state.members[id]) return { changed: false, member: state.members[id] };
    state.members[id] = {
      id,
      role,
      cwd: args.cwd ? path.resolve(args.cwd) : "",
      session_id: "",
      window: "",
      session_state: "unavailable",
      skills: list(args.skills),
      added: now(),
    };
    return { changed: true, member: state.members[id] };
  }, after);
}

const MEMBER_FIELDS = {
  "session-id": "session_id",
  window: "window",
  "pane-id": "pane_id",
  "tmux-session": "tmux_session",
  cwd: "cwd",
  "session-state": "session_state",
  "launch-id": "launch_id",
};

function memberSet(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const member = memberOf(state, args.id);
    if (!member) throw new CliError("unknown_member", `no member ${args.id}`);
    if (actor !== args.id && !isManager(state, actor)) throw new CliError("not_owner", `${actor} cannot change ${args.id}`);
    let changed = false;
    for (const [flag, field] of Object.entries(MEMBER_FIELDS)) {
      if (args[flag] === undefined) continue;
      let value = String(args[flag]);
      if (field === "session_state" && !SESSION_STATES.includes(value)) {
        throw new CliError("bad_session_state", `session state must be one of ${SESSION_STATES.join(", ")}`);
      }
      if (field === "cwd") value = path.resolve(value);
      if (member[field] !== value) {
        member[field] = value;
        changed = true;
      }
    }
    if (args["session-state"] !== undefined) member.state_at = now();
    return { changed, member };
  }, after);
}

function register(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireManager(state, actor);
    const id = args.task;
    if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) throw new CliError("bad_task_id", "task id must be letters, digits, _ . -");
    if (state.tasks[id]) throw new CliError("exists", `task ${id} is already registered`);
    const worker = memberOf(state, args.worker);
    if (!worker || worker.role === "manager") throw new CliError("unknown_member", `no worker ${args.worker}`);
    const deps = list(args["depends-on"]);
    for (const d of deps) if (!state.tasks[d]) throw new CliError("unknown_task", `dependency ${d} is not registered`);
    const skills = list(args.skills);
    const task = {
      id,
      title: args.title || "",
      worker: args.worker,
      project: args.project || state.group.project || "",
      work_id: args["work-id"] || "",
      priority: args.priority || "",
      depends_on: deps,
      execution: {
        mode: args.mode || (skills.length ? "specified" : "auto"),
        skills,
        instructions: args.instructions || "",
      },
      state: "Pending",
      summary: "",
      ledger: "",
      handoff: "",
      brief: "",
      done_claimed: false,
      revision: 1,
      created: now(),
      updated: now(),
      updated_by: actor,
    };
    task.state = openDeps(state, task).length ? "Pending" : "Ready";
    state.tasks[id] = task;
    return { changed: true, task };
  }, after);
}

function update(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    if (actor !== task.worker && !isManager(state, actor)) throw new CliError("not_owner", `${actor} does not own ${task.id}`);
    if (args["expected-revision"] !== undefined && Number(args["expected-revision"]) !== task.revision) {
      throw new CliError("stale_revision", `task ${task.id} is at revision ${task.revision}`, { revision: task.revision });
    }
    const to = args.status || task.state;
    if (!STATES.includes(to)) throw new CliError("bad_status", `status must be one of ${STATES.join(", ")}`);
    if (to === "Ready" || to === "Running") {
      const open = openDeps(state, task);
      if (open.length) throw new CliError("dependency_open", `waiting on ${open.join(", ")}`, { open });
    }
    if (to !== task.state && !NEXT[task.state].includes(to)) {
      throw new CliError("bad_transition", `${task.state} -> ${to} is not allowed`);
    }
    if (to === "Completed") {
      if (!isManager(state, actor)) throw new CliError("manager_only", "only the manager marks a task Completed");
      if (!task.handoff || !fs.existsSync(task.handoff)) throw new CliError("no_handoff", "Completed needs a handoff on disk");
    }
    const summary = args.summary !== undefined ? String(args.summary).slice(0, 500) : task.summary;
    if (to === task.state && summary === task.summary) return { changed: false, task };
    task.state = to;
    task.summary = summary;
    if (to === "Running") task.done_claimed = false;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

function retry(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireManager(state, actor);
    const task = taskOf(state, args.task);
    if (!["Failed", "Blocked", "RecoveryPending"].includes(task.state)) {
      throw new CliError("bad_transition", `retry works on Failed, Blocked or RecoveryPending, not ${task.state}`);
    }
    task.state = openDeps(state, task).length ? "Pending" : "Ready";
    task.done_claimed = false;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

function bindLedger(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    if (actor !== task.worker && !isManager(state, actor)) throw new CliError("not_owner", `${actor} does not own ${task.id}`);
    const ledger = args.path ? path.resolve(args.path) : "";
    if (!ledger || !/^task-.+\.md$/.test(path.basename(ledger)) || !fs.existsSync(ledger)) {
      throw new CliError("bad_ledger", "ledger must be an existing task-*.md file");
    }
    if (task.ledger === ledger) return { changed: false, task };
    task.ledger = ledger;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

function setPath(group, actor, args, field, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    const owner = field === "brief" ? isManager(state, actor) : actor === task.worker || isManager(state, actor);
    if (!owner) throw new CliError("not_owner", `${actor} cannot set the ${field} of ${task.id}`);
    const file = args.artifact ? path.resolve(args.artifact) : "";
    // A handoff may be a task's own file, such as a tool manifest next to its
    // task-*.md, so it may sit anywhere in the group's project folder
    // ($PROJECT_PATH/<project>/groups/<group> -> $PROJECT_PATH/<project>).
    // A brief is the manager's and stays inside the group.
    const parent = path.dirname(group);
    const root = field === "handoff" && path.basename(parent) === "groups" ? path.dirname(parent) : group;
    if (!file || !inside(real(file), real(root))) {
      throw new CliError("outside_group", `${field} must sit inside ${field === "handoff" ? "the project folder" : "the group folder"}`);
    }
    if (!fs.existsSync(file)) throw new CliError("missing_file", `${file} does not exist`);
    const done = field === "handoff" && Boolean(args.done);
    if (task[field] === file && task.done_claimed === done) return { changed: false, task };
    task[field] = file;
    if (field === "handoff") task.done_claimed = done;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

// Keeps one slim line per finished task in state; the full record goes to
// archive/tasks/<id>.json. Live tasks that depend on it still see Completed.
function close(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireManager(state, actor);
    const task = taskOf(state, args.task);
    if (task.closed) return { changed: false, task };
    if (task.state !== "Completed") throw new CliError("not_completed", `close needs Completed; ${task.id} is ${task.state}`);
    const archive = path.join(paths.runtime(group), "archive", "tasks", `${task.id}.json`);
    writeJson(archive, { ...task, closed_at: now(), closed_by: actor });
    const slim = {
      id: task.id,
      title: task.title,
      worker: task.worker,
      state: task.state,
      summary: task.summary,
      handoff: task.handoff,
      ledger: task.ledger,
      closed: true,
      closed_at: now(),
      archive,
      revision: task.revision + 1,
      updated: now(),
      updated_by: actor,
    };
    state.tasks[task.id] = slim;
    const others = Object.values(state.tasks).filter((t) => t.worker === task.worker && !t.closed);
    return { changed: true, task: slim, worker_done: others.length === 0 };
  }, after);
}

function ledgerStatus(file) {
  if (!file) return "";
  let text;
  try {
    text = fs.readFileSync(file, "utf8").slice(0, 8000);
  } catch {
    return "missing";
  }
  const m = text.match(/\*\*Status:\*\*\s*([^\n]+)/) || text.match(/^status:\s*([^\n]+)$/m);
  return m ? m[1].trim() : "";
}

function compactTask(state, task) {
  if (task.closed) return { id: task.id, worker: task.worker, state: task.state, closed: true, summary: task.summary, handoff: task.handoff };
  return {
    id: task.id,
    worker: task.worker,
    state: task.state,
    revision: task.revision,
    summary: task.summary,
    deps_open: openDeps(state, task),
    ledger_status: ledgerStatus(task.ledger),
    done_claimed: task.done_claimed,
    updated: task.updated,
  };
}

function compactMember(m) {
  return { id: m.id, role: m.role, session_state: m.session_state, window: m.window, session_id: m.session_id };
}

module.exports = {
  STATES,
  init,
  load,
  read,
  mutate,
  memberAdd,
  memberSet,
  register,
  update,
  retry,
  close,
  bindLedger,
  setPath,
  compactTask,
  compactMember,
  taskOf,
  isManager,
  requireActor,
  requireManager,
  openDeps,
  ledgerStatus,
  inside,
  real,
  list,
};
