"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const h = require("./helpers");

const state = h.lib("state");
const messages = h.lib("messages");
const tmux = h.lib("tmux");
const faults = h.lib("faults");
const approvals = h.lib("approvals");
const outbox = h.lib("outbox");

// A fake pane per member: what tmux would report, and what was typed.
function fakeTmux() {
  const panes = {};
  const typed = [];
  const notices = [];
  const orig = { paneInfo: tmux.paneInfo, inputState: tmux.inputState, sendLine: tmux.sendLine, notify: tmux.notify, notifySession: tmux.notifySession };
  tmux.paneInfo = (id) => {
    const p = panes[id];
    if (!p) return { alive: false, reason: "pane_gone" };
    return { alive: !p.dead, pane_id: id, viewers: p.viewers || 0, in_mode: Boolean(p.copy), start: p.start, window_id: "@1", session: "s", window: "w", reason: p.dead ? "pane_dead" : "" };
  };
  tmux.inputState = (id) => (panes[id] ? panes[id].input || "empty" : "unknown");
  tmux.sendLine = (id, text) => {
    const p = panes[id];
    if (p.failLiteral) return { ok: false, stage: "literal", error: "boom" };
    typed.push({ id, text });
    if (p.failEnter) return { ok: false, stage: "enter", error: "enter lost" };
    return { ok: true };
  };
  tmux.notify = (id, text) => {
    notices.push({ id, text });
    return 1;
  };
  tmux.notifySession = (session, text) => {
    notices.push({ session, text });
    return 1;
  };
  return { panes, typed, notices, restore: () => Object.assign(tmux, orig) };
}

function ready(name, ids) {
  const g = h.group(name);
  const fake = fakeTmux();
  for (const id of ids) {
    state.memberAdd(g, "human", { id, cwd: h.TMP });
    fake.panes[`%${id}`] = { start: `claude --session-id L-${id}` };
    state.memberSet(g, "human", { id, "pane-id": `%${id}`, "launch-id": `L-${id}`, "session-state": "idle" });
  }
  return { g, fake };
}

const statusOf = (g, id) => JSON.parse(fs.readFileSync(path.join(h.runtime(g), "messages", `${id}.json`), "utf8"));

test("M03: an idle empty pane gets the pointer line and Enter", () => {
  const { g, fake } = ready("m03", ["w1"]);
  try {
    const r = messages.send(g, "manager", { to: "w1", type: "note", body: "hello" });
    assert.equal(r.delivery.delivered, 1);
    assert.equal(fake.typed.length, 1);
    assert.match(fake.typed[0].text, /1 new message\(s\) for w1 \(note\)/);
    assert.doesNotMatch(fake.typed[0].text, /hello/, "the body never goes through keystrokes");
    const m = statusOf(g, r.message.id);
    assert.equal(m.status, "input-sent");
    assert.equal(m.via, "tmux");
    assert.equal(h.readState(g).members.w1.session_state, "busy");
  } finally {
    fake.restore();
  }
});

test("M02: busy, typed, watched, copy-mode, unknown or foreign panes get nothing typed", () => {
  const cases = [
    ["busy", (p, g) => state.memberSet(g, "human", { id: "w1", "session-state": "busy" }), "session_busy"],
    ["typed", (p) => (p.input = "typed"), "input_not_empty"],
    ["unknown box", (p) => (p.input = "unknown"), "input_unknown"],
    ["watched", (p) => (p.viewers = 1), "human_watching"],
    ["copy mode", (p) => (p.copy = true), "pane_in_copy_mode"],
    ["other process", (p) => (p.start = "vim"), "pane_identity_mismatch"],
    ["dead", (p) => (p.dead = true), "pane_dead"],
  ];
  for (const [label, setup, reason] of cases) {
    const { g, fake } = ready(`m02-${label.replace(/ /g, "")}`, ["w1"]);
    try {
      setup(fake.panes["%w1"], g);
      const r = messages.send(g, "manager", { to: "w1", type: "note", body: label });
      assert.equal(r.delivery.reason, reason, label);
      assert.equal(fake.typed.length, 0, label);
      assert.equal(statusOf(g, r.message.id).status, "pending", label);
      if (label === "watched") {
        assert.equal(fake.notices.length, 1);
        messages.deliverFor(g, "w1");
        assert.equal(fake.notices.length, 1, "one notice per message");
      }
    } finally {
      fake.restore();
    }
  }
});

test("M02: the pane is checked again right before typing", () => {
  const { g, fake } = ready("m02b", ["w1"]);
  try {
    state.memberSet(g, "human", { id: "w1", "session-state": "busy" });
    const r = messages.send(g, "manager", { to: "w1", type: "note", body: "x" });
    state.memberSet(g, "human", { id: "w1", "session-state": "idle" });
    // The human starts typing between the claim and the send.
    let calls = 0;
    const inner = tmux.inputState;
    tmux.inputState = (id) => (++calls >= 2 ? "typed" : inner(id));
    const d = messages.deliverFor(g, "w1");
    assert.equal(d.reason, "input_not_empty");
    assert.equal(fake.typed.length, 0);
    assert.equal(statusOf(g, r.message.id).status, "pending");
  } finally {
    fake.restore();
  }
});

test("M04: a prompt hook racing a send shows the content once and is not demoted", () => {
  const { g, fake } = ready("m04", ["w1"]);
  try {
    state.memberSet(g, "human", { id: "w1", "session-state": "busy" });
    const r = messages.send(g, "manager", { to: "w1", type: "note", body: "race" });
    state.memberSet(g, "human", { id: "w1", "session-state": "idle" });
    let ctx = "";
    faults.arm("deliver.before_send", () => {
      // The human submits a prompt in the pane at this exact moment.
      messages.change(g, r.message.id, (x) => {
        x.status = "pending";
      });
      ctx = messages.takeForPrompt(g, "w1");
    });
    fake.panes["%w1"].failLiteral = true;
    try {
      messages.deliverFor(g, "w1");
    } finally {
      faults.disarm();
    }
    assert.match(ctx, /race/);
    const m = statusOf(g, r.message.id);
    assert.equal(m.status, "input-sent", "a failed send must not demote a shown message");
    assert.ok(m.context_shown);
    assert.equal(messages.takeForPrompt(g, "w1"), "", "shown once");
    // A message the prompt already took is not claimed by delivery.
    const r2 = messages.send(g, "manager", { to: "w1", type: "note", body: "second" });
    assert.equal(statusOf(g, r2.message.id).status, "pending");
    messages.takeForPrompt(g, "w1");
    fake.panes["%w1"].failLiteral = false;
    state.memberSet(g, "human", { id: "w1", "session-state": "idle" });
    assert.equal(messages.deliverFor(g, "w1").reason, "nothing_queued");
  } finally {
    fake.restore();
  }
});

test("M05: Enter failing after the text went in is left uncertain, never resent", () => {
  const { g, fake } = ready("m05", ["w1"]);
  try {
    fake.panes["%w1"].failEnter = true;
    const r = messages.send(g, "manager", { to: "w1", type: "note", body: "x" });
    assert.equal(r.delivery.reason, "send_uncertain");
    const m = statusOf(g, r.message.id);
    assert.equal(m.status, "sending");
    assert.match(m.last_reason, /enter_failed/);
    fake.panes["%w1"].failEnter = false;
    state.memberSet(g, "human", { id: "w1", "session-state": "idle" });
    messages.deliverAll(g);
    assert.equal(fake.typed.length, 1, "no blind resend");
    const rec = h.lib("recover").recover(g, "human", { "dry-run": true });
    assert.equal(rec.uncertain_messages[0].id, r.message.id);
    // A literal failure is safe to retry later: back to pending.
    fake.panes["%w1"].failLiteral = true;
    const r2 = messages.send(g, "manager", { to: "w1", type: "note", body: "y" });
    assert.equal(r2.delivery.reason, "send_failed");
    assert.equal(statusOf(g, r2.message.id).status, "pending");
    assert.equal(h.readState(g).members.w1.session_state, "unavailable");
  } finally {
    fake.restore();
  }
});

test("N01: a new pending approval gives one attention row and at most one notice per version", () => {
  const { g, brief } = h.tree("n01");
  const fake = fakeTmux();
  try {
    const r = approvals.request(g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: brief });
    assert.equal(r.notice, 1);
    approvals.request(g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: brief, key: "again" });
    assert.equal(approvals.notice(g, r.approval), 0);
    assert.equal(fake.notices.length, 1);
    const snap = h.lib("view").snapshot(g, "");
    assert.equal(snap.attention.filter((a) => a.key.startsWith("approval-request:")).length, 1);
    assert.equal(snap.counts["pending-approvals"], 1);
    approvals.decide(g, "human", { id: r.approval.id, decision: "reject", "expected-version": "1", key: "rj" });
    assert.equal(h.lib("view").snapshot(g, "").attention.filter((a) => a.key.startsWith("approval-request:")).length, 0);
  } finally {
    fake.restore();
  }
});

test("N02: a decision is sent to the owner only, never to the Manager", () => {
  const { g, brief } = h.tree("n02");
  const r = approvals.request(g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: brief }).approval;
  approvals.decide(g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "ok" });
  outbox.drain(g);
  const all = messages.all(g);
  assert.deepEqual(all.map((m) => m.to), ["A1"]);
  assert.equal(all.filter((m) => m.to === "manager").length, 0);
});

test("N03: a critical shared blocker still goes to the Manager", () => {
  const { g } = h.tree("n03");
  messages.send(g, "A1", { to: "manager", type: "blocked", task: "TA1", body: "the shared API contract is broken" });
  messages.send(g, "A", { to: "parent", type: "decision-proposed", task: "TA", body: "change the shared schema" });
  assert.deepEqual(messages.inbox(g, "manager", {}).messages.map((m) => m.type), ["blocked", "decision-proposed"]);
});

test("N04 and P2: with 50 workers, routine child and approval events reach the Manager zero times", () => {
  const g = h.group("fifty");
  state.limitsSet(g, "human", { members: "200", children: "60", depth: "3" });
  state.memberAdd(g, "human", { id: "P", cwd: h.TMP });
  state.register(g, "human", { task: "TP", worker: "P" });
  state.update(g, "P", { task: "TP", status: "Running" });
  for (let i = 0; i < 50; i++) {
    const b = h.brief(g, `c${i}`);
    h.cli(["child", "create", "--group", g, "--id", `c${i}`, "--task", `T${i}`, "--parent-task", "TP", "--brief", b, "--as", "P"]);
    const r = approvals.request(g, `c${i}`, { task: `T${i}`, kind: "child-start", "gate-key": `cs:${i}`, artifact: b }).approval;
    approvals.decide(g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: `d${i}` });
  }
  outbox.drain(g, { max: 100 });
  const s = h.readState(g);
  assert.equal(Object.keys(s.tasks).length, 51);
  assert.equal(messages.inbox(g, "manager", {}).messages.length, 0, "no routine Manager notifications");
  assert.equal(messages.inbox(g, "P", {}).messages.length, 0, "the parent is not told either");
  assert.equal(messages.all(g).filter((m) => m.type === "approval-decision").length, 50);
  // A child's completion goes to its direct parent; the top level to the Manager.
  state.update(g, "c0", { task: "T0", status: "Running" });
  const ho = path.join(g, "workers", "c0-handoff.md");
  fs.writeFileSync(ho, "# done\n");
  h.cli(["task", "handoff", "--group", g, "--task", "T0", "--artifact", ho, "--done", "--as", "c0"]);
  assert.deepEqual(messages.inbox(g, "P", {}).messages.map((m) => m.type), ["task-done"]);
  assert.equal(messages.inbox(g, "manager", {}).messages.length, 0);
  // The compact view grows with live tasks only.
  const before = JSON.stringify(h.cli(["status", "--compact", "--group", g]).json).length;
  for (let i = 1; i < 10; i++) {
    const t = `T${i}`;
    state.drop(g, "P", { task: t, reason: "trim" });
  }
  const after = JSON.stringify(h.cli(["status", "--compact", "--group", g]).json).length;
  assert.ok(after < before, `${after} < ${before}`);
  // An explicit request still reaches the Manager.
  const b = h.brief(g, "cx");
  const r = h.cli(["child", "create", "--group", g, "--id", "cx", "--task", "TX", "--parent-task", "TP", "--brief", b, "--notify-manager", "--as", "P"]);
  assert.equal(r.json.notified, true);
  assert.deepEqual(messages.inbox(g, "manager", {}).messages.map((m) => m.type), ["child-started"]);
});

test("hook prompt sends committed outbox events and injects the owner's messages", () => {
  const { g, brief } = h.tree("hookp");
  const r = approvals.request(g, "A1", { task: "TA1", kind: "child-start", "gate-key": "cs:1", artifact: brief }).approval;
  approvals.decide(g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "ok" });
  const hook = h.lib("hook");
  const realRead = fs.readFileSync;
  fs.readFileSync = (f, ...rest) => (f === 0 ? '{"session_id":"S1"}' : realRead.call(fs, f, ...rest));
  process.env.AGENT_TMUX_GROUP = g;
  process.env.AGENT_TMUX_ID = "A1";
  try {
    const out = hook.run("prompt", {});
    assert.match(out.text, /approval-decision/);
    assert.match(out.text, /not the approval/);
    assert.deepEqual(h.readState(g).outbox, {});
    assert.equal(h.readState(g).members.A1.session_id, "S1");
    assert.equal(h.readState(g).members.A1.session_state, "busy");
    // The approval itself is unchanged by the hook.
    assert.equal(h.readState(g).approvals[r.id].status, "approved");
    // An I/O error fails open: the turn goes on, the error is logged.
    const s = h.readState(g);
    fs.writeFileSync(path.join(h.runtime(g), "state.json"), "{torn");
    assert.deepEqual(hook.run("prompt", {}), { text: "" });
    assert.match(fs.readFileSync(path.join(h.runtime(g), "hook-errors.log"), "utf8"), /prompt/);
    h.writeState(g, s);
    assert.deepEqual(hook.run("other", {}), { text: "" });
  } finally {
    fs.readFileSync = realRead;
    delete process.env.AGENT_TMUX_GROUP;
    delete process.env.AGENT_TMUX_ID;
  }
});
