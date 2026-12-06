"use strict";

// Failure paths and rarely taken branches of the approval, outbox and
// dashboard modules, each with an explicit assertion.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const cp = require("child_process");
const h = require("./helpers");

const state = h.lib("state");
const approvals = h.lib("approvals");
const outbox = h.lib("outbox");
const messages = h.lib("messages");
const faults = h.lib("faults");
const dashboard = h.lib("dashboard");

function get(port, route, headers, method = "GET", body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode, json: d ? JSON.parse(d) : null }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("faults: arm, hit, disarm one or all", () => {
  let seen = null;
  faults.arm("a", (info) => (seen = info));
  faults.arm("b");
  faults.hit("a", 1);
  assert.equal(seen, 1);
  faults.disarm("b");
  faults.hit("b");
  faults.disarm();
  faults.hit("a", 2);
  assert.equal(seen, 1);
});

test("approvals: missing args, root outside groups/, unreadable files and short reads", () => {
  const { g, brief } = h.tree("e1");
  assert.equal(h.code(() => approvals.request(g, "A1", { task: "TA1", "gate-key": "x", artifact: brief })), "bad_kind");
  assert.equal(h.code(() => approvals.request(g, "A1", { task: "TA1", kind: "child-start", artifact: brief })), "bad_args");
  assert.equal(h.code(() => approvals.decide(g, "human", { id: "x" })), "bad_args");
  assert.equal(h.code(() => approvals.request(g, "A", { task: "TA", kind: "artifact-confirm", "gate-key": "x", artifact: "/etc/hosts" })), "bad_artifact");
  // A group that is not under groups/ uses the group itself as the root.
  const flat = path.join(h.TMP, "flat-group");
  state.init(flat, { project: "p", cwd: h.TMP });
  state.memberAdd(flat, "human", { id: "w", cwd: h.TMP });
  state.register(flat, "human", { task: "T", worker: "w" });
  fs.writeFileSync(path.join(flat, "plan.md"), "plan\n");
  assert.equal(approvals.request(flat, "w", { task: "T", kind: "artifact-confirm", "gate-key": "x", artifact: path.join(flat, "plan.md") }).changed, true);
  fs.writeFileSync(path.join(h.TMP, "proj", "beside.md"), "x");
  assert.equal(h.code(() => approvals.request(flat, "w", { task: "T", kind: "artifact-confirm", "gate-key": "y", artifact: path.join(h.TMP, "proj", "beside.md") })), "bad_artifact");
  // A file that cannot be opened.
  const locked = path.join(g, "workers", "locked.md");
  fs.writeFileSync(locked, "x");
  fs.chmodSync(locked, 0);
  try {
    if (process.getuid && process.getuid() !== 0) assert.equal(h.code(() => approvals.request(g, "A", { task: "TA", kind: "artifact-confirm", "gate-key": "x", artifact: locked })), "bad_artifact");
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  // A file that shrinks while read stops at what was there.
  const realRead = fs.readSync;
  // Only the artifact reader passes a position; readFileSync does not.
  fs.readSync = (...args) => (args.length === 5 ? 0 : realRead.apply(fs, args));
  try {
    const r = approvals.request(g, "A", { task: "TA", kind: "artifact-confirm", "gate-key": "short", artifact: brief });
    assert.equal(r.approval.artifact.size, 0);
  } finally {
    fs.readSync = realRead;
  }
  // A child task with no brief recorded.
  const s = h.readState(g);
  s.tasks.TA1.brief = "";
  h.writeState(g, s);
  assert.equal(h.code(() => approvals.request(g, "A1", { task: "TA1", kind: "child-start", "gate-key": "x", artifact: brief })), "bad_artifact");
});

test("approvals: a closed task, a changed owner or gate, and a consumed gate under a new artifact", () => {
  const t = h.tree("e2");
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: t.brief }).approval;
  const s = h.readState(t.g);
  s.tasks.TA1.gate_version = 5;
  h.writeState(t.g, s);
  assert.equal(h.code(() => approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "x" })), "stale_approval");
  s.tasks.TA1.gate_version = 0;
  s.tasks.TA1.worker = "B";
  h.writeState(t.g, s);
  assert.equal(h.code(() => approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "x" })), "stale_approval");
  s.tasks.TA1.worker = "A1";
  s.tasks.TA1.state = "Dropped";
  h.writeState(t.g, s);
  assert.equal(h.code(() => approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "x" })), "stale_approval");
  s.tasks.TA1.closed = true;
  h.writeState(t.g, s);
  assert.equal(h.code(() => approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:2", artifact: t.brief })), "bad_transition");
  s.tasks.TA1.closed = false;
  s.tasks.TA1.state = "WaitingForHuman";
  h.writeState(t.g, s);
  approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "ok" });
  fs.appendFileSync(t.brief, "edit\n");
  assert.equal(h.code(() => approvals.consume(t.g, "A1", { id: r.id, "gate-key": "cs:1", "expected-version": "2" })), "artifact_changed");
  fs.writeFileSync(t.brief, "# brief A1\n");
  approvals.consume(t.g, "A1", { id: r.id, "gate-key": "cs:1", "expected-version": "2" });
  fs.writeFileSync(t.brief, "# brief A1 v2\n");
  const again = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: t.brief }).approval;
  assert.notEqual(again.id, r.id);
  assert.equal(h.readState(t.g).approvals[r.id].status, "consumed", "a used grant keeps its history");
  // An invalidated record is reported as stale even without a reason.
  const s2 = h.readState(t.g);
  s2.approvals[again.id].status = "invalidated";
  h.writeState(t.g, s2);
  assert.equal(h.code(() => approvals.decide(t.g, "human", { id: again.id, decision: "reject", "expected-version": "1", key: "z" })), "stale_approval");
  assert.equal(h.code(() => approvals.consume(t.g, "A1", { id: again.id, "expected-version": "1" })), "stale_approval");
});

test("approvals: notices skip a noticed version, fall back to the group session and never throw", () => {
  const t = h.tree("e3");
  const tmux = h.lib("tmux");
  const orig = tmux.notifySession;
  const sessions = [];
  tmux.notifySession = (sess) => (sessions.push(sess), 0);
  try {
    const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: t.brief });
    assert.equal(r.notice, 0);
    assert.match(sessions[0], /^agent-e3/);
    assert.equal(h.readState(t.g).approvals[r.approval.id].noticed_version, 1);
    const s = h.readState(t.g);
    delete s.approvals[r.approval.id].noticed_version;
    h.writeState(t.g, s);
    // A racing notice finds it already marked.
    tmux.notifySession = () => {
      const st = h.readState(t.g);
      st.approvals[r.approval.id].noticed_version = 1;
      h.writeState(t.g, st);
      return 1;
    };
    assert.equal(approvals.notice(t.g, r.approval), 1);
    tmux.notifySession = () => {
      throw new Error("tmux gone");
    };
    const s3 = h.readState(t.g);
    delete s3.approvals[r.approval.id].noticed_version;
    h.writeState(t.g, s3);
    assert.equal(approvals.notice(t.g, r.approval), 0);
    assert.equal(approvals.notice(t.g, { id: "apr-gone" }), 0);
  } finally {
    tmux.notifySession = orig;
  }
});

test("approvals: sorting ties and missing tasks, preview problems", () => {
  const s = {
    tasks: { T1: { priority: "1" }, T2: { priority: "1" } },
    approvals: {
      "apr-b": { id: "apr-b", task_id: "T1", status: "pending", created_at: "2026-01-01", artifact: { path: "/x/b.md" } },
      "apr-a": { id: "apr-a", task_id: "T2", status: "pending", created_at: "2026-01-01", artifact: { path: "/x/a.md" } },
      "apr-c": { id: "apr-c", task_id: "T1", status: "pending", created_at: "2025-01-01", artifact: { path: "/x/c.md" } },
      "apr-d": { id: "apr-d", task_id: "GONE", status: "pending", created_at: "2024-01-01", artifact: { path: "/x/d.md" } },
    },
  };
  assert.deepEqual(approvals.sortedRecords(s, { pending: true }).map((r) => r.id), ["apr-c", "apr-a", "apr-b", "apr-d"]);
  assert.equal(approvals.compactRecord(s, s.approvals["apr-d"]).priority, "");
  const t = h.tree("e4");
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: t.brief }).approval;
  fs.rmSync(t.brief);
  const p = approvals.preview(t.g, h.readState(t.g), r.id);
  assert.equal(p.problem, "unreadable");
  assert.equal(p.matches, false);
  fs.writeFileSync(t.brief, Buffer.from([0, 1]));
  assert.equal(approvals.preview(t.g, h.readState(t.g), r.id).problem, "binary");
  // An error that is not one of ours is passed on, not hidden as a problem.
  fs.writeFileSync(t.brief, "# brief A1\n");
  const st = h.readState(t.g);
  const realFstat = fs.fstatSync;
  fs.fstatSync = () => {
    throw new TypeError("boom");
  };
  try {
    assert.throws(() => approvals.preview(t.g, st, r.id), /boom/);
  } finally {
    fs.fstatSync = realFstat;
  }
});

test("outbox: ties sort by id, a thrown send keeps the event, a broken read is rethrown", () => {
  const { g } = h.tree("e5");
  const s = h.readState(g);
  const at = "2026-01-01T00:00:00.000Z";
  s.outbox = {
    "b:1": { id: "b:1", key: "b:1", from: "system", to: "A", type: "note", body: "b", created_at: at, attempts: 0 },
    "a:1": { id: "a:1", key: "a:1", from: "system", to: "A", type: "note", body: "a", created_at: at, attempts: 0 },
    "c:0": { id: "c:0", key: "c:0", from: "system", to: "A", type: "note", body: "c", created_at: "2025-01-01T00:00:00.000Z", attempts: 0 },
  };
  h.writeState(g, s);
  const realSend = messages.send;
  const order = [];
  messages.send = (gg, from, args) => {
    order.push(args.key);
    if (args.key === "b:1") throw new RangeError("disk full");
    return realSend(gg, from, args);
  };
  try {
    const r = outbox.drain(g);
    assert.deepEqual(order, ["c:0", "a:1", "b:1"]);
    assert.equal(r.failed, 1);
    assert.equal(h.readState(g).outbox["b:1"].last_error, "disk full");
  } finally {
    messages.send = realSend;
  }
  // An event replaced between send and mark is left for the next drain.
  faults.arm("outbox.after_send", () => {
    const st = h.readState(g);
    st.outbox["b:1"].created_at = "2027-01-01T00:00:00.000Z";
    h.writeState(g, st);
  });
  try {
    outbox.drain(g);
  } finally {
    faults.disarm();
  }
  assert.ok(h.readState(g).outbox["b:1"]);
  const realRead = state.read;
  state.read = () => {
    throw new Error("EIO");
  };
  try {
    assert.throws(() => outbox.drain(g), /EIO/);
  } finally {
    state.read = realRead;
  }
});

test("dashboard: wrong methods, missing content type, legacy state, drain and internal failures", async () => {
  const t = h.tree("e6");
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: t.brief }).approval;
  const d = dashboard.create(t.g);
  const { port } = await d.listen();
  const auth = { Authorization: `Bearer ${d.token}` };
  try {
    assert.equal(d.port, port);
    for (const route of ["/api/health", "/api/snapshot", `/api/approvals/${r.id}`]) assert.equal((await get(port, route, auth, "POST")).status, 405);
    const noType = await get(port, `/api/approvals/${r.id}/decision`, { ...auth, Origin: `http://127.0.0.1:${port}` }, "POST", "{}");
    assert.equal(noType.status, 422);
    const realDrain = outbox.drain;
    outbox.drain = () => {
      throw new Error("tmux down");
    };
    try {
      const ok = await get(port, `/api/approvals/${r.id}/decision`, { ...auth, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json; charset=utf-8" }, "POST", JSON.stringify({ decision: "approve", expectedVersion: 1, artifactSha256: r.artifact.sha256, key: "edge-key-1" }));
      assert.equal(ok.status, 200);
      assert.equal(ok.json.outbox, null);
      assert.equal(Object.keys(h.readState(t.g).outbox).length, 1, "the event waits for the next drain");
    } finally {
      outbox.drain = realDrain;
    }
    const realPreview = approvals.preview;
    approvals.preview = () => {
      throw new Error("secret /Users/x/path");
    };
    try {
      const bad = await get(port, `/api/approvals/${r.id}`, auth);
      assert.equal(bad.status, 500);
      assert.equal(bad.json.error.message, "Internal error.");
    } finally {
      approvals.preview = realPreview;
    }
    const s = h.readState(t.g);
    delete s.approvals;
    h.writeState(t.g, s);
    assert.equal((await get(port, `/api/approvals/${r.id}`, auth)).status, 404);
    const locked = h.lib("store");
    const realLock = locked.withLock;
    void realLock;
  } finally {
    await d.close();
  }
});

test("dashboard launch: opens the URL with argv, and reports a server that never starts", () => {
  const t = h.tree("e7");
  const realSpawn = cp.spawn;
  const opened = [];
  const children = [];
  cp.spawn = (cmd, args, opts) => {
    if (cmd === "open" || cmd === "xdg-open") {
      opened.push([cmd, args]);
      const fake = new (require("events").EventEmitter)();
      fake.unref = () => undefined;
      return fake;
    }
    const c = realSpawn(cmd, args, opts);
    children.push(c);
    return c;
  };
  try {
    const r = dashboard.launch(t.g, {});
    assert.equal(r.opened, true);
    assert.equal(opened.length, 1);
    assert.equal(opened[0][1][0], r.url, "the URL is one argv item, no shell");
    process.kill(r.pid, "SIGTERM");
    cp.spawn = (cmd, args, opts) => realSpawn(process.execPath, ["-e", ""], opts);
    const t0 = Date.now();
    assert.equal(h.code(() => dashboard.launch(t.g, { "no-open": true })), "dashboard_start_failed");
    assert.ok(Date.now() - t0 >= 4900);
  } finally {
    cp.spawn = realSpawn;
  }
});

test("dashboard --serve without a descriptor runs until SIGTERM; a second signal and a foreign descriptor are safe", async () => {
  const t = h.tree("e8");
  const c = cp.spawn(process.execPath, [path.join(h.LIB, "cli.js"), "dashboard", "--serve", "--group", t.g], { env: process.env, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 400));
  c.kill("SIGTERM");
  c.kill("SIGTERM");
  const code = await new Promise((r) => c.on("exit", (x) => r(x)));
  assert.equal(code, 0);
  // A descriptor that no longer parses is left alone at exit.
  const dir = dashboard.dashDir(t.g);
  fs.mkdirSync(dir, { recursive: true });
  const desc = path.join(dir, "mine.json");
  const c2 = cp.spawn(process.execPath, [path.join(h.LIB, "cli.js"), "dashboard", "--serve", "--group", t.g, "--descriptor", desc, "--member", "A"], { env: process.env, stdio: "ignore" });
  for (let i = 0; i < 100 && !fs.existsSync(desc); i++) await new Promise((r) => setTimeout(r, 50));
  fs.writeFileSync(desc, "{not json");
  c2.kill("SIGTERM");
  await new Promise((r) => c2.on("exit", r));
  assert.ok(fs.existsSync(desc));
});
