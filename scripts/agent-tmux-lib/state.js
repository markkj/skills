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
  Ready: ["Running", "Pending", "Blocked", "WaitingForHuman"],
  Running: ["Running", "WaitingForHuman", "Blocked", "Completed", "Failed"],
  WaitingForHuman: ["Ready", "Running", "Blocked", "Failed"],
  Blocked: ["Ready", "Pending", "Failed"],
  RecoveryPending: ["Ready", "Running", "WaitingForHuman", "Blocked", "Completed", "Failed"],
  Failed: [],
  Completed: [],
  Dropped: [],
};
const STATES = Object.keys(NEXT);
const SESSION_STATES = ["idle", "busy", "unavailable", "starting", "retired"];
const ROLES = ["manager", "worker", "setup"];
// Recipient aliases, so they can never be member ids.
const RESERVED_IDS = new Set(["parent", "manager"]);
const DEFAULT_LIMITS = { depth: 3, members: 8, children: 4 };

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
function mutate(group, actor, key, fn, after, { keyScope = "" } = {}) {
  if (key && keyScope) key = `${keyScope}:${key}`;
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
  return TRUSTED.has(actor) || Boolean(actor && actor === state.manager);
}

// Groups made before child Workers have no parent field: every member then
// belongs to the root Manager.
function parentOf(state, id) {
  const m = state.members[id];
  if (!m || id === state.manager) return "";
  return m.parent || state.manager;
}

function depthOf(state, id) {
  let depth = 0;
  for (let cur = id; cur && cur !== state.manager && depth <= 64; cur = parentOf(state, cur)) depth++;
  return depth;
}

function parentWorker(state, task) {
  return task.parent_task && state.tasks[task.parent_task] ? state.tasks[task.parent_task].worker : state.manager;
}

function isDirectParent(state, actor, task) {
  return Boolean(task.parent_task) && parentWorker(state, task) === actor;
}

function canDirect(state, actor, task) {
  return isManager(state, actor) || isDirectParent(state, actor, task);
}

function childTasks(state, id) {
  return Object.values(state.tasks).filter((t) => t.parent_task === id);
}

function descendantTasks(state, id) {
  const out = [];
  for (const c of childTasks(state, id)) out.push(c, ...descendantTasks(state, c.id));
  return out;
}

function ancestorTasks(state, id) {
  const out = [];
  for (let t = state.tasks[id]; t && t.parent_task && out.length < 64; t = state.tasks[t.parent_task]) out.push(t.parent_task);
  return out;
}

function limitsOf(state) {
  return { ...DEFAULT_LIMITS, ...((state.group && state.group.limits) || {}) };
}

function liveMembers(state) {
  return Object.values(state.members).filter((m) => m.session_state !== "retired");
}

// Group size and per-parent child count, for a new or reopened child.
function checkRoom(state, parent, reopening) {
  const lim = limitsOf(state);
  if (liveMembers(state).length + 1 > lim.members) throw new CliError("limit_members", `the group already has ${lim.members} live members`, { limit: lim.members });
  const kids = liveMembers(state).filter((m) => m.id !== reopening && parentOf(state, m.id) === parent);
  if (kids.length + 1 > lim.children) throw new CliError("limit_children", `${parent} already has ${lim.children} live children`, { limit: lim.children });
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
    if (RESERVED_IDS.has(id)) throw new CliError("reserved_id", `${id} is a recipient name`);
    const role = args.role || "worker";
    if (!ROLES.includes(role) || role === "manager") throw new CliError("bad_role", "role must be worker or setup");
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
    if (args["session-state"] === "retired") {
      const below = Object.values(state.tasks).filter((t) => t.worker === member.id).flatMap((t) => descendantTasks(state, t.id)).filter((t) => !t.closed);
      if (below.length) throw new CliError("descendants_open", `${member.id} still has open child tasks: ${below.map((t) => t.id).join(", ")}`);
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
    if (parentOf(state, worker.id) !== state.manager) {
      throw new CliError("not_top_level_member", `${worker.id} is ${parentOf(state, worker.id)}'s child; its parent gives it work`);
    }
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

function childCreate(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    if (TRUSTED.has(actor)) throw new CliError("not_member", "a child is created by its parent worker");
    if (state.members[actor].role !== "worker") throw new CliError("not_worker", "only a worker creates children");
    const parentTask = taskOf(state, args["parent-task"]);
    if (parentTask.worker !== actor) throw new CliError("not_owner", `${actor} does not own ${parentTask.id}`);
    if (parentTask.closed || parentTask.state !== "Running") {
      throw new CliError("parent_not_running", `${parentTask.id} is ${parentTask.state}; create children while it is Running`);
    }
    const id = args.id;
    if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) throw new CliError("bad_id", "member id must be letters, digits, _ . -");
    if (RESERVED_IDS.has(id)) throw new CliError("reserved_id", `${id} is a recipient name`);
    if ((args.role || "worker") !== "worker") throw new CliError("bad_role", "a child is always a worker");
    if (state.members[id]) throw new CliError("member_exists", `member ${id} already exists`);
    const taskId = args.task;
    if (!taskId || !/^[A-Za-z0-9_.-]+$/.test(taskId)) throw new CliError("bad_task_id", "task id must be letters, digits, _ . -");
    if (state.tasks[taskId]) throw new CliError("exists", `task ${taskId} is already registered`);
    const lim = limitsOf(state);
    if (depthOf(state, actor) + 1 > lim.depth) throw new CliError("limit_depth", `children may go ${lim.depth} levels below the manager`, { limit: lim.depth });
    checkRoom(state, actor, "");
    const openKids = childTasks(state, parentTask.id).filter((t) => !t.closed);
    if (openKids.length + 1 > lim.children) throw new CliError("limit_child_tasks", `${parentTask.id} already has ${lim.children} open child tasks`, { limit: lim.children });
    const deps = list(args["depends-on"]);
    const above = new Set([parentTask.id, ...ancestorTasks(state, parentTask.id)]);
    for (const d of deps) {
      if (!state.tasks[d]) throw new CliError("unknown_task", `dependency ${d} is not registered`);
      if (above.has(d)) throw new CliError("dependency_on_ancestor", `${d} is above this task; it would wait forever`);
    }
    const expected = path.join(state.group.path, "workers", `${id}-brief.md`);
    const brief = args.brief ? path.resolve(args.brief) : "";
    if (real(brief) !== real(expected) || !fs.existsSync(brief)) throw new CliError("bad_brief_path", `the brief must exist at ${expected}`);
    const cwd = args.cwd ? path.resolve(args.cwd) : state.members[actor].cwd;
    if (!cwd || !fs.existsSync(cwd)) throw new CliError("missing_cwd", `working folder ${cwd || "(none)"} does not exist`);
    const skills = list(args.skills);
    state.members[id] = { id, role: "worker", parent: actor, cwd, session_id: "", window: "", session_state: "unavailable", skills, added: now() };
    const task = {
      id: taskId,
      title: args.title || "",
      worker: id,
      parent_task: parentTask.id,
      approval: null,
      project: parentTask.project || state.group.project || "",
      work_id: args["work-id"] || parentTask.work_id || "",
      priority: args.priority || "",
      depends_on: deps,
      execution: { mode: args.mode || (skills.length ? "specified" : "auto"), skills, instructions: args.instructions || "" },
      state: "Pending",
      summary: "",
      ledger: "",
      handoff: "",
      brief,
      done_claimed: false,
      revision: 1,
      created: now(),
      updated: now(),
      updated_by: actor,
    };
    task.state = openDeps(state, task).length ? "Pending" : "Ready";
    state.tasks[taskId] = task;
    return { changed: true, member: state.members[id], task };
  }, after, { keyScope: actor });
}

// A parent bringing back a retired child takes a slot again. The check and
// the claim happen under the group lock, so a racing child create sees it.
function reserveReopen(group, actor, id) {
  return mutate(group, actor, "", (state) => {
    const m = state.members[id];
    if (!m || m.session_state !== "retired") return { changed: false };
    checkRoom(state, parentOf(state, id), id);
    m.session_state = "starting";
    m.state_at = now();
    return { changed: true, member: m };
  });
}

function limitsSet(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireManager(state, actor);
    const next = limitsOf(state);
    for (const k of Object.keys(DEFAULT_LIMITS)) {
      if (args[k] === undefined) continue;
      const n = Number(args[k]);
      if (!Number.isInteger(n) || n < 1) throw new CliError("bad_limit", `${k} must be a whole number of at least 1`);
      next[k] = n;
    }
    const before = JSON.stringify(limitsOf(state));
    state.group.limits = next;
    return { changed: before !== JSON.stringify(next), limits: next };
  }, after);
}

function update(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    const parentCompletes = isDirectParent(state, actor, task) && args.status === "Completed";
    if (actor !== task.worker && !isManager(state, actor) && !parentCompletes) throw new CliError("not_owner", `${actor} does not own ${task.id}`);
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
    if (to === "Running" && task.state !== "Running" && task.parent_task && !task.approval) {
      throw new CliError("approval_required", `${task.id} needs a human approval first: the human says yes in ${task.worker}'s window, then task approve --as human`);
    }
    if (to === "Completed") {
      if (!isManager(state, actor) && !parentCompletes) throw new CliError("manager_only", "only the manager marks a task Completed");
      const unfinished = childTasks(state, task.id).filter((c) => c.state !== "Completed" && c.state !== "Dropped").map((c) => c.id);
      if (unfinished.length) throw new CliError("children_open", `child tasks not done: ${unfinished.join(", ")}`, { open: unfinished });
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
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    requireDirect(state, actor, task);
    if (!["Failed", "Blocked", "RecoveryPending"].includes(task.state)) {
      throw new CliError("bad_transition", `retry works on Failed, Blocked or RecoveryPending, not ${task.state}`);
    }
    task.state = openDeps(state, task).length ? "Pending" : "Ready";
    task.done_claimed = false;
    if (task.parent_task) task.approval = null;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

// Top-level tasks keep the old manager_only answer; a child task names the owner.
function requireDirect(state, actor, task) {
  if (canDirect(state, actor, task)) return;
  if (!task.parent_task) throw new CliError("manager_only", `${actor} is not the manager`);
  throw new CliError("not_owner", `only ${parentWorker(state, task)} or the manager directs ${task.id}`);
}

const APPROVABLE = ["Pending", "Ready", "WaitingForHuman", "RecoveryPending"];

// The record guards against mistakes and shows who approved; it cannot prove
// a person typed it, the same as every human gate.
function approve(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    if (actor !== "human") throw new CliError("human_only", "only a human approves a child task: run task approve --as human after the human says yes");
    const task = taskOf(state, args.task);
    if (!task.parent_task) throw new CliError("not_child_task", `${task.id} is a top-level task; the manager asks the human for it`);
    if (task.closed || !APPROVABLE.includes(task.state)) throw new CliError("bad_transition", `${task.id} is ${task.state}`);
    if (task.approval) return { changed: false, task };
    task.approval = { by: actor, at: now() };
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
    if (field === "brief") {
      if (!canDirect(state, actor, task)) {
        if (!task.parent_task) throw new CliError("not_owner", `${actor} cannot set the ${field} of ${task.id}`);
        throw new CliError("not_owner", `only ${parentWorker(state, task)} or the manager briefs ${task.id}`);
      }
    } else if (actor !== task.worker && !isManager(state, actor)) {
      throw new CliError("not_owner", `${actor} cannot set the ${field} of ${task.id}`);
    }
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
    // A brief may be edited in place, so any brief call on an approved child
    // takes the approval back: the human must see the new work first.
    const rebrief = field === "brief" && task.parent_task && task.approval;
    if (task[field] === file && task.done_claimed === done && !rebrief) return { changed: false, task };
    task[field] = file;
    if (rebrief) {
      task.approval = null;
      if (task.state === "Running") task.state = "WaitingForHuman";
    }
    if (field === "handoff") task.done_claimed = done;
    touch(task, actor);
    return { changed: true, task };
  }, after);
}

// Keeps one slim line per finished task in state; the full record goes to
// archive/tasks/<id>.json. Live tasks that depend on it still see Completed.
function close(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    requireDirect(state, actor, task);
    if (task.closed) return { changed: false, task };
    const below = descendantTasks(state, task.id).filter((t) => !t.closed).map((t) => t.id);
    if (below.length) throw new CliError("descendants_open", `close the child tasks first: ${below.join(", ")}`, { open: below });
    if (task.state !== "Completed") throw new CliError("not_completed", `close needs Completed; ${task.id} is ${task.state}`);
    const slim = archiveTask(group, state, task, actor);
    const others = Object.values(state.tasks).filter((t) => t.worker === task.worker && !t.closed);
    return { changed: true, task: slim, worker_done: others.length === 0 };
  }, after);
}

// Closes a task as not done. Its open subtree goes with it, deepest first,
// so nothing is left waiting on a parent that will never finish.
function drop(group, actor, args, after) {
  return mutate(group, actor, args.key, (state) => {
    requireActor(state, actor);
    const task = taskOf(state, args.task);
    requireDirect(state, actor, task);
    if (task.closed || task.state === "Completed") throw new CliError("bad_transition", `${task.id} is ${task.closed ? "closed" : "Completed"}`);
    if (task.state === "Running" && !isManager(state, actor)) throw new CliError("task_running", `${task.id} is Running; its worker must stop it first`);
    const below = descendantTasks(state, task.id).filter((t) => !t.closed);
    const running = below.filter((t) => t.state === "Running").map((t) => t.id);
    if (running.length) throw new CliError("descendant_running", `still running below ${task.id}: ${running.join(", ")}`, { running });
    const order = [...below].reverse().concat(task);
    const reason = String(args.reason || "").slice(0, 500);
    const dropped = [];
    const closed = [];
    for (const t of order) {
      // Finished work stays Completed, so tasks in other branches that
      // depend on it are not stuck.
      if (t.state === "Completed") {
        archiveTask(group, state, t, actor);
        closed.push(t.id);
        continue;
      }
      t.state = "Dropped";
      t.drop_reason = reason;
      archiveTask(group, state, t, actor);
      dropped.push(t.id);
    }
    const workers = [...new Set(order.map((t) => t.worker))];
    const done = workers.filter((w) => !Object.values(state.tasks).some((t) => t.worker === w && !t.closed));
    return { changed: true, dropped, closed, workers_done: done };
  }, after);
}

function archiveTask(group, state, task, actor) {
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
      parent_task: task.parent_task || "",
      approval: task.approval || null,
      drop_reason: task.drop_reason || "",
      closed: true,
      closed_at: now(),
      archive,
      revision: task.revision + 1,
      updated: now(),
      updated_by: actor,
    };
    state.tasks[task.id] = slim;
    return slim;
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
  if (task.closed) return { id: task.id, worker: task.worker, state: task.state, closed: true, summary: task.summary, handoff: task.handoff, parent_task: task.parent_task || "", approval: task.approval || null, drop_reason: task.drop_reason || "" };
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

function compactMember(state, m) {
  return { id: m.id, role: m.role, session_state: m.session_state, window: m.window, session_id: m.session_id, parent: parentOf(state, m.id), depth: depthOf(state, m.id), tasks: Object.values(state.tasks).filter((t) => t.worker === m.id && !t.closed).map((t) => t.id) };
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
  parentOf,
  depthOf,
  parentWorker,
  isDirectParent,
  canDirect,
  childTasks,
  descendantTasks,
  ancestorTasks,
  limitsOf,
  checkRoom,
  childCreate,
  approve,
  drop,
  limitsSet,
  reserveReopen,
  requireActor,
  requireManager,
  openDeps,
  ledgerStatus,
  inside,
  real,
  list,
};
