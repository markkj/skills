"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const h = require("./helpers");

const ui = require(path.join(h.LIB, "dashboard-ui", "app.js"));

// Just enough DOM for the app: elements with children, text, attributes and
// click listeners. innerHTML is a trap: any use fails the test.
class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this._text = "";
    this.hidden = false;
    this.disabled = false;
    this.className = "";
    this.value = "";
  }
  appendChild(c) {
    this.children.push(c);
    c.parent = this;
    return c;
  }
  removeChild(c) {
    this.children = this.children.filter((x) => x !== c);
  }
  get firstChild() {
    return this.children[0] || null;
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  addEventListener(ev, fn) {
    (this.listeners[ev] = this.listeners[ev] || []).push(fn);
  }
  click() {
    for (const fn of this.listeners.click || []) fn();
  }
  set textContent(v) {
    this.children = [];
    this._text = v;
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set innerHTML(v) {
    throw new Error("innerHTML used");
  }
  find(pred) {
    if (pred(this)) return this;
    for (const c of this.children) {
      const f = c.find(pred);
      if (f) return f;
    }
    return null;
  }
  all(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.all(pred, out);
    return out;
  }
}

function makeDoc() {
  const ids = {};
  for (const id of ["title", "refresh", "stale", "banner", "summary", "approvals", "detail", "attention", "tree", "tasks"]) ids[id] = new Node("div");
  return { createElement: (t) => new Node(t), getElementById: (id) => ids[id], ids };
}

const SNAP = {
  ok: true,
  header: { group: "g", project: "p" },
  counts: { "active-members": 2, "live-tasks": 2, blocked: 0, "pending-approvals": 1, actionable: 1, "unacked-messages": 0 },
  members: [
    { id: "manager", role: "manager", parent: "", depth: 0, session_state: "idle", tasks: [] },
    { id: "A1", role: "worker", parent: "ghost", depth: 2, session_state: "idle", tasks: ["TA1"] },
  ],
  tasks: [{ id: "TA1", title: "<b>bold</b>", worker: "nobody", parent_task: "TA", deps_open: [], state: "WaitingForHuman", ledger_status: "", approval: "not yet", summary: "" }],
  attention: [{ key: "k", text: "<script>x</script>" }],
  approvals: [{ id: "apr-1", task_id: "TA1", owner: "A1", kind: "child-start", gate_key: "cs:1", version: 1, created_at: "t" }],
};
const PREVIEW = { ok: true, approval: { id: "apr-1", task_id: "TA1", owner: "A1", kind: "child-start", gate_key: "cs:1", status: "pending", version: 1, created_at: "t", summary: "<img onerror=x>", artifact: { name: "A1-brief.md", sha256: "a".repeat(64), size: 3 } }, preview: "<script>alert(1)</script>", current_sha256: "a".repeat(64), matches: true };

function harness(responder) {
  const doc = makeDoc();
  const timers = [];
  const calls = [];
  let pending = 0;
  let maxPending = 0;
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    pending++;
    maxPending = Math.max(maxPending, pending);
    try {
      const [status, body] = await responder(url, opts, calls.length);
      return { status, ok: status >= 200 && status < 300, json: async () => body };
    } finally {
      pending--;
    }
  };
  let forgot = false;
  const app = ui.App({
    doc,
    token: "T".repeat(43),
    fetchFn,
    timers: { set: (fn, ms) => (timers.push({ fn, ms }), timers.length), clear: (id) => (timers[id - 1] = null) },
    now: () => 1700000000000,
    cryptoObj: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
    forget: () => (forgot = true),
  });
  return { doc, app, timers, calls, get maxPending() {
    return maxPending;
  }, get forgot() {
    return forgot;
  } };
}

const liveTimers = (t) => t.timers.filter(Boolean);

test("backoff runs 2, 4, 8, 16, 30 seconds and back to 2 on success", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(ui.nextDelay), [2000, 2000, 4000, 8000, 16000, 30000, 30000]);
});

test("the token comes from the fragment, is removed from history and kept per tab", () => {
  const store = new Map();
  const st = { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) || null };
  let replaced = null;
  const hist = { replaceState: (a, b, url) => (replaced = url) };
  const tok = "A".repeat(43);
  assert.equal(ui.takeToken({ hash: `#token=${tok}`, pathname: "/" }, hist, st), tok);
  assert.equal(replaced, "/");
  assert.equal(ui.takeToken({ hash: "", pathname: "/" }, hist, st), tok);
  assert.equal(ui.takeToken({ hash: "#token=short", pathname: "/" }, { replaceState() {} }, { getItem: () => null }), "");
  assert.equal(ui.takeToken({ hash: "", pathname: "/" }, hist, { getItem: () => { throw new Error("blocked"); } }), "");
});

test("U06: all server text lands as text; the hierarchy shows missing parents and workers", async () => {
  const t = harness(async () => [200, SNAP]);
  await t.app.refresh();
  const text = (id) => t.doc.ids[id].textContent;
  assert.match(text("attention"), /<script>x<\/script>/);
  assert.match(text("tasks"), /<b>bold<\/b>/);
  assert.match(text("tasks"), /nobody \(missing\)/);
  assert.match(text("tree"), /ghost \(missing\)/);
  assert.match(text("summary"), /Approvals waiting/);
  assert.equal(t.doc.ids.stale.hidden, true);
  assert.match(t.calls[0].opts.headers.Authorization, /^Bearer T+$/);
  assert.equal(liveTimers(t)[0].ms, 2000);
});

test("U08: polling never overlaps, stops when hidden, backs off on errors and marks the view stale", async () => {
  let fail = false;
  let release;
  const t = harness(async () => {
    if (fail) return [500, { ok: false, error: { code: "internal" } }];
    await new Promise((r) => (release = r));
    return [200, SNAP];
  });
  const p1 = t.app.refresh();
  const p2 = t.app.refresh();
  release();
  await Promise.all([p1, p2]);
  assert.equal(t.calls.length, 1, "a second refresh while one is in flight does nothing");
  assert.equal(t.maxPending, 1);
  fail = true;
  await t.app.refresh();
  await t.app.refresh();
  assert.equal(t.doc.ids.stale.hidden, false);
  assert.match(t.doc.ids.banner.textContent, /last good view/);
  assert.match(t.doc.ids.tasks.textContent, /TA1/, "the last good view stays on screen");
  assert.equal(liveTimers(t).pop().ms, 4000);
  t.app.visibility(false);
  assert.equal(liveTimers(t).length, 0, "hidden: no timer");
  const before = t.calls.length;
  await t.app.refresh();
  assert.equal(t.calls.length, before, "hidden: no request");
  fail = false;
  t.app.visibility(true);
  await new Promise((r) => setImmediate(r));
  release && release();
  await new Promise((r) => setImmediate(r));
  assert.ok(t.calls.length > before, "visible again: refresh at once");
});

test("an expired token stops polling and says how to reopen", async () => {
  const t = harness(async () => [401, { ok: false }]);
  await t.app.refresh();
  assert.equal(t.forgot, true);
  assert.match(t.doc.ids.banner.textContent, /expired/);
  assert.equal(liveTimers(t).length, 0);
});

test("U07: approve needs a pick, a confirm click, and a conflict forces a fresh look", async () => {
  let decision = 0;
  const t = harness(async (url, opts) => {
    if (url === "/api/snapshot") return [200, SNAP];
    if (url === "/api/approvals/apr-1") return [200, decision ? { ...PREVIEW, approval: { ...PREVIEW.approval, version: 2 } } : PREVIEW];
    decision++;
    if (decision === 1) return [409, { ok: false, error: { code: "stale_approval" } }];
    return [200, { ok: true, approval: { id: "apr-1", status: "approved", version: 3 } }];
  });
  await t.app.refresh();
  const item = t.doc.ids.approvals.find((n) => n.attrs["data-approval"] === "apr-1");
  item.click();
  await new Promise((r) => setImmediate(r));
  const detail = t.doc.ids.detail;
  assert.equal(detail.hidden, false);
  const pre = detail.find((n) => n.tag === "pre");
  assert.equal(pre.textContent, "<script>alert(1)</script>");
  const btn = (label) => detail.find((n) => n.tag === "button" && n.textContent === label);
  assert.ok(btn("Approve…"));
  assert.equal(t.calls.filter((c) => c.opts && c.opts.method === "POST").length, 0, "picking decides nothing");
  btn("Approve…").click();
  assert.ok(btn("Confirm approve"));
  assert.ok(btn("Cancel"));
  btn("Confirm approve").click();
  await new Promise((r) => setTimeout(r, 10));
  const post = t.calls.find((c) => c.opts && c.opts.method === "POST");
  const body = JSON.parse(post.opts.body);
  assert.deepEqual(Object.keys(body).sort(), ["artifactSha256", "decision", "expectedVersion", "key"]);
  assert.equal(body.expectedVersion, 1);
  assert.equal(post.opts.headers["Content-Type"], "application/json");
  assert.match(detail.textContent, /changed since you opened it/);
  assert.ok(btn("Approve…"), "after a conflict the human must click again");
  btn("Approve…").click();
  btn("Confirm approve").click();
  await new Promise((r) => setTimeout(r, 10));
  const posts = t.calls.filter((c) => c.opts && c.opts.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(JSON.parse(posts[1].opts.body).expectedVersion, 2, "the second try uses the fresh version");
  assert.match(detail.textContent, /Done: approved/);
});

test("reject sends its reason; a changed artifact cannot be approved; buttons lock while sending", async () => {
  let release;
  const t = harness(async (url) => {
    if (url === "/api/snapshot") return [200, SNAP];
    if (url === "/api/approvals/apr-1") return [200, PREVIEW];
    await new Promise((r) => (release = r));
    return [200, { ok: true, approval: { id: "apr-1", status: "rejected", version: 2 } }];
  });
  await t.app.refresh();
  await t.app.pick("apr-1");
  const detail = t.doc.ids.detail;
  const btn = (label) => detail.find((n) => n.tag === "button" && n.textContent === label);
  btn("Reject…").click();
  detail.find((n) => n.tag === "textarea").value = "needs a smaller scope";
  btn("Confirm reject").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(btn("Confirm reject").disabled, true);
  assert.equal(btn("Cancel").disabled, true);
  const second = t.app.decide("reject", "again");
  await second;
  assert.equal(t.calls.filter((c) => c.opts && c.opts.method === "POST").length, 1, "no second send while one is in flight");
  release();
  await new Promise((r) => setTimeout(r, 10));
  const body = JSON.parse(t.calls.find((c) => c.opts && c.opts.method === "POST").opts.body);
  assert.equal(body.reason, "needs a smaller scope");
  assert.equal(body.decision, "reject");

  const t2 = harness(async (url) => (url === "/api/snapshot" ? [200, SNAP] : [200, { ...PREVIEW, matches: false }]));
  await t2.app.refresh();
  await t2.app.pick("apr-1");
  const approve = t2.doc.ids.detail.find((n) => n.tag === "button" && n.textContent === "Approve…");
  assert.equal(approve.disabled, true);
  assert.match(t2.doc.ids.detail.textContent, /no longer matches/);
});

test("a failed preview or a server error shows a message and decides nothing", async () => {
  const t = harness(async (url, opts) => {
    if (url === "/api/snapshot") return [200, SNAP];
    if (!opts.method) return [404, { ok: false, error: { message: "No such approval." } }];
    return [422, { ok: false, error: { message: "bad" } }];
  });
  await t.app.refresh();
  await t.app.pick("apr-1");
  assert.match(t.doc.ids.detail.textContent, /Could not load it: No such approval/);
  const t2 = harness(async (url, opts) => {
    if (url === "/api/snapshot") return [200, SNAP];
    if (!opts.method) return [200, PREVIEW];
    return [422, { ok: false, error: { message: "bad field" } }];
  });
  await t2.app.refresh();
  await t2.app.pick("apr-1");
  t2.app.arm("approve");
  await t2.app.decide("approve", "");
  assert.match(t2.doc.ids.detail.textContent, /Not done: bad field/);
});

test("boot wires the page to window: token, visibility and fetch, or a no-token banner", async () => {
  const listeners = {};
  const doc = makeDoc();
  doc.visibilityState = "visible";
  doc.addEventListener = (ev, fn) => (listeners[ev] = fn);
  const store = new Map();
  const calls = [];
  const timers = [];
  const win = {
    document: doc,
    location: { hash: `#token=${"Z".repeat(43)}`, pathname: "/" },
    history: { replaceState() {} },
    sessionStorage: { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) || null, removeItem: (k) => store.delete(k) },
    fetch: async (u, o) => (calls.push([u, o]), { status: 401, ok: false, json: async () => ({}) }),
    setTimeout: (fn, ms) => timers.push(ms),
    clearTimeout() {},
    addEventListener: (ev, fn) => (listeners[`win:${ev}`] = fn),
    crypto: { getRandomValues: (a) => a.fill(7) },
  };
  const app = ui.boot(win);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls[0][0], "/api/snapshot");
  assert.equal(store.size, 0, "a 401 forgets the stored token");
  doc.visibilityState = "hidden";
  listeners.visibilitychange();
  assert.equal(app.state.visible, false);
  listeners["win:pagehide"]();
  const bad = { ...win, sessionStorage: { setItem() {}, getItem: () => null, removeItem() { throw new Error("x"); } }, location: { hash: "", pathname: "/" } };
  const doc2 = makeDoc();
  ui.boot({ ...bad, document: doc2 });
  assert.match(doc2.ids.banner.textContent, /No access token/);
  // Private mode: storage throws, the token still works from memory.
  const doc3 = makeDoc();
  doc3.addEventListener = () => undefined;
  doc3.visibilityState = "visible";
  const private3 = { ...win, document: doc3, sessionStorage: { setItem() { throw new Error("quota"); }, getItem: () => null, removeItem() { throw new Error("x"); } }, location: { hash: `#token=${"Q".repeat(43)}`, pathname: "/" } };
  ui.boot(private3);
  await new Promise((r) => setTimeout(r, 5));
});

test("empty lists, retired members, unassigned tasks, a vanished selection and a key without randomUUID", async () => {
  const empty = { ...SNAP, members: [{ id: "old", role: "worker", parent: "", depth: 1, session_state: "retired", tasks: [] }], tasks: [{ id: "T9", worker: "" }], attention: [], approvals: [] };
  let snap = SNAP;
  const t = harness(async (url, opts) => {
    if (url === "/api/snapshot") return [200, snap];
    if (!opts.method) return [200, PREVIEW];
    throw new Error("network down");
  });
  t.app.render();
  await t.app.refresh();
  await t.app.pick("apr-1");
  snap = empty;
  await t.app.refresh();
  assert.equal(t.doc.ids.detail.hidden, true, "a decided approval leaves the panel");
  assert.match(t.doc.ids.attention.textContent, /Nothing needs attention/);
  assert.match(t.doc.ids.approvals.textContent, /No approvals waiting/);
  assert.match(t.doc.ids.tasks.textContent, /unassigned/);
  assert.equal(t.doc.ids.tree.find((n) => n.tag === "tr" && n.className === "retired") !== null, true);
  const none = harness(async () => [200, { ...SNAP, tasks: [], members: [] }]);
  await none.app.refresh();
  assert.match(none.doc.ids.tasks.textContent, /None\./);
  // A failed send shows the error; the random key falls back to getRandomValues.
  snap = SNAP;
  const t2 = harness(async (url, opts) => {
    if (url === "/api/snapshot") return [500, { ok: false }];
    if (!opts.method) return [200, PREVIEW];
    throw new Error("network down");
  });
  await t2.app.refresh();
  assert.match(t2.doc.ids.banner.textContent, /HTTP 500/);
  t2.app.state.snap = SNAP;
  await t2.app.pick("apr-1");
  await t2.app.decide("approve", "");
  assert.match(t2.doc.ids.detail.textContent, /Not done: network down/);
  const doc = makeDoc();
  const app = ui.App({ doc, token: "x", fetchFn: async () => ({ status: 409, ok: false, json: async () => ({ ok: false }) }), timers: { set: () => 1, clear() {} }, now: () => 0, cryptoObj: { getRandomValues: (a) => a.fill(1) }, forget() {} });
  app.state.snap = SNAP;
  app.state.selected = "apr-1";
  app.state.detail = PREVIEW;
  await app.decide("approve", "");
  assert.match(doc.ids.detail.textContent, /Loading|changed since/);
  await app.decide("approve", "");
  app.state.detail = null;
  await app.decide("approve", "");
});
