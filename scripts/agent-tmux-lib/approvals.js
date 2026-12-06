"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { CliError, now } = require("./store");
const state = require("./state");

// Structured human approvals. Records live in state.json beside the tasks, so
// a request and its task's WaitingForHuman, or a decision and its outbox
// event, are committed together. A record is bound to its owner, task, gate,
// gate version and the SHA-256 of the artifact's bytes. Nothing here reads
// message bodies: a message can point at a record, never stand in for one.
//
// pending  -> approved | rejected | invalidated
// approved -> consumed | invalidated
// rejected, invalidated, consumed are final.
//
// "human" is a trusted-local convention, as in task approve: same-user code
// can run the CLI as human too. The record shows who said what; it is not
// proof that a person was present.

const KINDS = ["child-start", "artifact-confirm"];
const MAX_SUMMARY = 500;
const MAX_REASON = 1000;
const MAX_ARTIFACT = 256 * 1024;
const ID_RE = /^apr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GATE_RE = /^[A-Za-z0-9_.:/-]{1,200}$/;
const FINAL_TASK_STATES = ["Completed", "Dropped", "Failed"];

function validId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

function artifactRoot(group, kind) {
  if (kind === "child-start") return group;
  const parent = path.dirname(group);
  return path.basename(parent) === "groups" ? path.dirname(parent) : group;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// Reads the artifact once and returns its bytes with their digest. Only a
// regular text file whose real path sits inside the allowed root passes.
function readArtifact(group, file, kind) {
  if (!file || file === true) throw new CliError("bad_artifact", "give --artifact <file>");
  let real;
  try {
    real = fs.realpathSync(path.resolve(String(file)));
  } catch {
    throw new CliError("bad_artifact", "the artifact does not exist");
  }
  const root = state.real(artifactRoot(group, kind));
  if (!state.inside(real, root)) throw new CliError("bad_artifact", `the artifact must sit inside ${kind === "child-start" ? "the group folder" : "the project folder"}`);
  let fd;
  try {
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new CliError("bad_artifact", "the artifact cannot be opened");
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new CliError("bad_artifact", "the artifact is not a regular file");
    if (st.size > MAX_ARTIFACT) {
      throw new CliError("bad_artifact", `the artifact is over ${MAX_ARTIFACT / 1024} KiB; ask the human in the owner's window instead`, { reason: "too_large" });
    }
    const bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, bytes, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    const data = bytes.subarray(0, off);
    if (data.includes(0) || !Buffer.from(data.toString("utf8"), "utf8").equals(data)) {
      throw new CliError("bad_artifact", "the artifact is not a text file; ask the human in the owner's window instead", { reason: "binary" });
    }
    return { path: real, bytes: data, sha256: sha256(data), size: data.length };
  } finally {
    fs.closeSync(fd);
  }
}

function currentDigest(file) {
  try {
    return state.sha256File(file);
  } catch {
    return "";
  }
}

function recordOf(s, id) {
  if (!validId(id)) throw new CliError("unknown_approval", `no approval ${id}`);
  const rec = s.approvals[id];
  if (!rec) throw new CliError("unknown_approval", `no approval ${id}`);
  return rec;
}

function liveTaskFor(s, rec) {
  const task = s.tasks[rec.task_id];
  if (!task || task.closed || FINAL_TASK_STATES.includes(task.state)) throw new CliError("stale_approval", `task ${rec.task_id} is no longer live`);
  if (task.worker !== rec.owner || !s.members[rec.owner]) throw new CliError("stale_approval", `${rec.owner} no longer owns ${rec.task_id}`);
  if ((task.gate_version || 0) !== (rec.gate_version || 0)) throw new CliError("stale_approval", `task ${rec.task_id} changed after this request`);
  return task;
}

function checkVersion(rec, expected) {
  if (expected === undefined || expected === true || !/^\d+$/.test(String(expected))) {
    throw new CliError("bad_args", "give --expected-version N from approval get");
  }
  if (Number(expected) !== rec.version) throw new CliError("stale_approval", `approval ${rec.id} is at version ${rec.version}`, { version: rec.version });
}

function touch(task, actor) {
  task.revision += 1;
  task.updated = now();
  task.updated_by = actor;
}

const TO_WAITING = ["Ready", "Running", "RecoveryPending"];

function request(group, actor, args, after) {
  const kind = String(args.kind || "");
  if (!KINDS.includes(kind)) throw new CliError("bad_kind", `kind must be one of ${KINDS.join(", ")}`);
  const gateKey = String(args["gate-key"] || "");
  if (!GATE_RE.test(gateKey)) throw new CliError("bad_args", "give --gate-key: letters, digits and _ . : / - only, at most 200");
  const summary = args.summary === undefined || args.summary === true ? "" : String(args.summary);
  if (summary.length > MAX_SUMMARY) throw new CliError("bad_args", `summary is over ${MAX_SUMMARY} characters`);
  const result = state.mutate(group, actor, args.key, (s) => {
    state.requireActor(s, actor);
    const task = state.taskOf(s, args.task);
    if (task.closed || FINAL_TASK_STATES.includes(task.state)) throw new CliError("bad_transition", `${task.id} is ${task.closed ? "closed" : task.state}`);
    if (kind === "child-start" && !task.parent_task) throw new CliError("bad_kind", `${task.id} is a top-level task; child-start is for child tasks`);
    const byParent = kind === "child-start" && state.isDirectParent(s, actor, task);
    if (actor !== task.worker && !byParent) throw new CliError("not_owner", `${actor} cannot ask for approval on ${task.id}`);
    const art = readArtifact(group, args.artifact, kind);
    if (kind === "child-start" && (!task.brief || state.real(task.brief) !== art.path)) {
      throw new CliError("bad_artifact", `a child-start approval covers the task's brief at ${task.brief || "(none)"}`);
    }
    const gv = task.gate_version || 0;
    for (const old of Object.values(s.approvals)) {
      if (old.task_id !== task.id || old.gate_key !== gateKey || (old.gate_version || 0) !== gv) continue;
      if (!["pending", "approved", "consumed"].includes(old.status)) continue;
      if (old.artifact.sha256 === art.sha256) return { changed: false, repeated: true, approval: old };
      if (old.status === "consumed") continue;
      old.status = "invalidated";
      old.version += 1;
      old.invalidated_at = now();
      old.invalidation_reason = "superseded";
    }
    const rec = {
      id: `apr-${crypto.randomUUID()}`,
      task_id: task.id,
      owner: task.worker,
      requested_by: actor,
      kind,
      gate_key: gateKey,
      gate_version: gv,
      request_revision: task.revision,
      artifact: { path: art.path, sha256: art.sha256, size: art.size },
      summary,
      status: "pending",
      version: 1,
      created_at: now(),
      decision: null,
      consumed_at: null,
    };
    s.approvals[rec.id] = rec;
    if (TO_WAITING.includes(task.state) && state.NEXT[task.state].includes("WaitingForHuman")) {
      task.state = "WaitingForHuman";
      touch(task, actor);
    }
    return { changed: true, approval: rec, task_state: task.state };
  }, after, { keyScope: `approval-request:${actor}` });
  if (result.changed) result.notice = notice(group, result.approval);
  return result;
}

// One short tmux notice per new record version, to whoever is looking at
// the group's session. Best effort: no client means the dashboard and status
// show it instead.
function notice(group, rec) {
  try {
    const s = state.read(group);
    const cur = s.approvals[rec.id];
    if (!cur || cur.status !== "pending" || cur.noticed_version === cur.version) return 0;
    const owner = s.members[cur.owner] || {};
    const session = owner.tmux_session || `agent-${String(s.group.name).replace(/[^A-Za-z0-9_-]/g, "-")}`;
    const shown = require("./tmux").notifySession(session, `agent-tmux: ${cur.task_id} needs your approval (${cur.kind}). Open agent status to review it.`);
    state.mutate(group, "system", "", (st) => {
      const r = st.approvals[rec.id];
      if (!r || r.noticed_version === r.version) return { changed: false };
      r.noticed_version = r.version;
      return { changed: true };
    });
    return shown;
  } catch {
    return 0;
  }
}

function decide(group, actor, args, after) {
  const action = String(args.decision || "");
  if (action !== "approve" && action !== "reject") throw new CliError("bad_args", "--decision must be approve or reject");
  const reason = args.reason === undefined || args.reason === true ? "" : String(args.reason);
  if (reason.length > MAX_REASON) throw new CliError("bad_args", `reason is over ${MAX_REASON} characters`);
  const source = args.source === "dashboard" ? "dashboard" : "direct";
  return state.mutate(group, actor, args.key, (s) => {
    if (actor !== "human") throw new CliError("human_only", "only a human decides an approval: run it --as human after the human said so");
    const rec = recordOf(s, args.id);
    if (rec.decision) {
      if (rec.decision.action === action) return { changed: false, repeated: true, approval: rec };
      throw new CliError("approval_conflict", `approval ${rec.id} was already ${rec.status}`, { status: rec.status, version: rec.version });
    }
    // Every other final status carries a decision, handled above.
    if (rec.status === "invalidated") throw new CliError("stale_approval", `approval ${rec.id} was invalidated (${rec.invalidation_reason})`, { version: rec.version });
    checkVersion(rec, args["expected-version"]);
    const task = liveTaskFor(s, rec);
    const seen = args["artifact-sha256"];
    if (seen !== undefined && seen !== rec.artifact.sha256) throw new CliError("artifact_changed", "the artifact you saw is not the one requested");
    if (action === "approve" && currentDigest(rec.artifact.path) !== rec.artifact.sha256) {
      throw new CliError("artifact_changed", "the artifact changed or is gone since the request; the owner must ask again");
    }
    const at = now();
    rec.status = action === "approve" ? "approved" : "rejected";
    rec.version += 1;
    rec.decision = { by: "human", action, at, reason, source };
    if (action === "approve" && rec.kind === "child-start") {
      task.approval = { by: "human", at, approval_id: rec.id, sha256: rec.artifact.sha256, source };
      touch(task, "human");
    }
    state.queueEvent(s, {
      id: `approval:${rec.id}:${rec.version}:${action}`,
      key: `approval:${rec.id}:${rec.version}:${action}`,
      from: "system",
      to: rec.owner,
      type: "approval-decision",
      task: rec.task_id,
      body: `approval ${rec.id} for gate ${rec.gate_key} is ${rec.status}. This message is not the approval: check it with approval get --id ${rec.id}${rec.status === "approved" ? ", then approval consume" : ""}.`,
    });
    return { changed: true, approval: rec };
  }, after, { keyScope: "approval-decide" });
}

function consume(group, actor, args, after) {
  return state.mutate(group, actor, args.key, (s) => {
    state.requireActor(s, actor);
    const rec = recordOf(s, args.id);
    if (actor !== rec.owner) throw new CliError("not_owner", `${actor} does not own approval ${rec.id}`);
    if (String(args["gate-key"] || "") !== rec.gate_key) throw new CliError("stale_approval", `approval ${rec.id} is for gate ${rec.gate_key}`);
    if (rec.status === "consumed") return { changed: false, repeated: true, receipt: rec.receipt };
    if (rec.status !== "approved") throw new CliError("approval_required", `approval ${rec.id} is ${rec.status}, not approved`, { status: rec.status });
    checkVersion(rec, args["expected-version"]);
    liveTaskFor(s, rec);
    if (currentDigest(rec.artifact.path) !== rec.artifact.sha256) throw new CliError("artifact_changed", "the artifact changed since it was approved; ask again");
    const at = now();
    rec.status = "consumed";
    rec.version += 1;
    rec.consumed_at = at;
    rec.receipt = { approval_id: rec.id, kind: rec.kind, task_id: rec.task_id, gate_key: rec.gate_key, sha256: rec.artifact.sha256, decided_at: rec.decision.at, consumed_at: at, version: rec.version };
    return { changed: true, receipt: rec.receipt };
  }, after, { keyScope: `approval-consume:${actor}` });
}

function priorityKey(p) {
  if (p === undefined || p === null || p === "") return [2, 0, ""];
  if (/^-?\d+(\.\d+)?$/.test(String(p))) return [0, Number(p), ""];
  return [1, 0, String(p)];
}

function compareApprovals(s) {
  return (a, b) => {
    const pa = priorityKey((s.tasks[a.task_id] || {}).priority);
    const pb = priorityKey((s.tasks[b.task_id] || {}).priority);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

function compactRecord(s, rec) {
  const task = s.tasks[rec.task_id] || {};
  return {
    id: rec.id,
    task_id: rec.task_id,
    owner: rec.owner,
    kind: rec.kind,
    gate_key: rec.gate_key,
    status: rec.status,
    version: rec.version,
    priority: task.priority || "",
    summary: rec.summary,
    artifact: { name: path.basename(rec.artifact.path), sha256: rec.artifact.sha256, size: rec.artifact.size },
    created_at: rec.created_at,
    decision: rec.decision,
  };
}

function sortedRecords(s, { pending, member } = {}) {
  let list = Object.values(s.approvals);
  if (pending) list = list.filter((a) => a.status === "pending");
  if (member) list = list.filter((a) => a.owner === member);
  return list.sort(compareApprovals(s));
}

function list(group, args) {
  const s = state.read(group);
  const records = sortedRecords(s, { pending: Boolean(args.pending), member: args.for });
  return { changed: false, count: records.length, approvals: records.map((r) => compactRecord(s, r)) };
}

function get(group, args) {
  const s = state.read(group);
  const rec = recordOf(s, args.id);
  const digest = currentDigest(rec.artifact.path);
  return { changed: false, approval: rec, artifact_current: { sha256: digest, matches: digest === rec.artifact.sha256 } };
}

// For the dashboard: the record and the artifact text, read once and hashed
// from the same bytes, so what the human reads is what the digest names.
function preview(group, s, id) {
  const rec = recordOf(s, id);
  let art = null;
  let problem = "";
  try {
    art = readArtifact(group, rec.artifact.path, rec.kind);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    problem = err.extra && err.extra.reason ? err.extra.reason : "unreadable";
  }
  return {
    approval: compactRecord(s, rec),
    preview: art ? art.bytes.toString("utf8") : "",
    current_sha256: art ? art.sha256 : "",
    matches: Boolean(art) && art.sha256 === rec.artifact.sha256,
    problem,
  };
}

module.exports = { KINDS, request, decide, consume, list, get, preview, readArtifact, sortedRecords, compactRecord, validId, MAX_ARTIFACT, notice };
