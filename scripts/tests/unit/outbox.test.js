"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const h = require("./helpers");

const state = h.lib("state");
const approvals = h.lib("approvals");
const messages = h.lib("messages");
const outbox = h.lib("outbox");
const faults = h.lib("faults");
const checkpoint = h.lib("checkpoint");
const closeMod = h.lib("close");

function approved(name) {
  const t = h.tree(name);
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "child-start:TA1:1", artifact: t.brief }).approval;
  const d = approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "d1" }, (s) => checkpoint.write(t.g, s));
  return { ...t, r, d };
}

const decisionMsgs = (g) => messages.all(g).filter((m) => m.type === "approval-decision");

test("A14: a crash after the decision and before the send is delivered by recovery", () => {
  const { g, r } = approved("a14");
  assert.equal(decisionMsgs(g).length, 0, "nothing sent yet");
  assert.equal(Object.keys(h.readState(g).outbox).length, 1);
  const out = outbox.drain(g);
  assert.equal(out.sent, 1);
  assert.deepEqual(h.readState(g).outbox, {});
  const m = decisionMsgs(g);
  assert.equal(m.length, 1);
  assert.equal(m[0].to, "A1");
  assert.match(m[0].body, new RegExp(r.id));
  assert.match(m[0].body, /not the approval/);
});

test("A15: a crash after the send and before the mark sends no duplicate", () => {
  const { g } = approved("a15");
  faults.arm("outbox.after_send");
  try {
    assert.throws(() => outbox.drain(g));
  } finally {
    faults.disarm();
  }
  assert.equal(Object.keys(h.readState(g).outbox).length, 1, "the event is still there");
  assert.equal(decisionMsgs(g).length, 1);
  const again = outbox.drain(g);
  assert.equal(again.sent, 1);
  assert.equal(decisionMsgs(g).length, 1, "the retry is a keyed repeat");
  assert.deepEqual(h.readState(g).outbox, {});
  assert.equal(outbox.drain(g).sent, 0);
});

test("a failed send keeps the event with its reason, bounded per drain", () => {
  const { g } = approved("fail");
  const s = h.readState(g);
  for (let i = 0; i < 25; i++) state.queueEvent(s, { id: `x:${i}`, key: `x:${i}`, from: "system", to: "nobody", type: "note", body: "b" });
  h.writeState(g, s);
  const r = outbox.drain(g);
  assert.equal(r.sent + r.failed, outbox.BATCH);
  const left = h.readState(g).outbox;
  const failed = Object.values(left).filter((e) => e.attempts > 0);
  assert.ok(failed.length >= 19);
  assert.equal(failed[0].last_error, "unknown_member");
  assert.ok(outbox.pending(h.readState(g)).length >= 25);
  assert.ok(h.lib("view").snapshot(g, "").attention.some((a) => a.key.startsWith("outbox:")));
  assert.equal(outbox.drain(path.join(h.TMP, "no-such-group")).error, "no_group");
});

test("handoff --done commits its notice with the change; a crash before send loses nothing", () => {
  const { g } = h.tree("done");
  const ho = path.join(g, "workers", "A-TA-handoff.md");
  fs.writeFileSync(ho, "# done\n");
  // The state change alone, as if the process died before its drain.
  state.setPath(g, "A", { task: "TA", artifact: ho, done: true }, "handoff");
  assert.equal(messages.all(g).length, 0);
  const rev = h.readState(g).tasks.TA.revision;
  assert.deepEqual(Object.keys(h.readState(g).outbox), [`done:TA:${rev}`]);
  // The next deliver (or start, or hook) sends it.
  assert.equal(messages.deliverAll(g).outbox.sent, 1);
  const sent = messages.all(g).filter((m) => m.type === "task-done" && m.to === "manager");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].key, `done-TA-${rev}`);
  // The CLI path sends at once and a repeat sends nothing more.
  const r = h.cli(["task", "handoff", "--group", g, "--task", "TA", "--artifact", ho, "--done", "--as", "A"]);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.changed, false);
  assert.equal(messages.all(g).filter((m) => m.type === "task-done").length, 1);
});

test("R02: a checkpoint carries approvals and the outbox; restoring keeps them without a bypass", () => {
  const { g, r } = approved("r02");
  const m = JSON.parse(fs.readFileSync(path.join(h.runtime(g), "checkpoint", "manifest.json"), "utf8"));
  assert.equal(m.approvals.find((a) => a.id === r.id).status, "approved");
  assert.equal(m.outbox.length, 1);
  fs.writeFileSync(path.join(h.runtime(g), "state.json"), "{torn");
  const rec = h.lib("recover").recover(g, "human", { "no-open": true });
  assert.equal(rec.state_restored, true);
  const s = h.readState(g);
  assert.equal(s.approvals[r.id].status, "approved");
  assert.equal(rec.outbox.sent, 1, "the restored outbox is delivered");
  assert.equal(decisionMsgs(g).length, 1);
  assert.equal(h.lib("recover").recover(g, "human", { "no-open": true }).outbox.sent, 0, "no duplicate on a second recovery");
  assert.equal(decisionMsgs(g).length, 1);
  assert.ok(fs.readdirSync(h.runtime(g)).some((n) => n.startsWith("state.corrupt-")));
});

test("R03: when the last good copy predates a decision, a new human approval is required", () => {
  const t = h.tree("r03");
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "child-start:TA1:1", artifact: t.brief }, (s) => checkpoint.write(t.g, s)).approval;
  approvals.decide(t.g, "human", { id: r.id, decision: "approve", "expected-version": "1", key: "d" });
  fs.writeFileSync(path.join(h.runtime(t.g), "state.json"), "not json");
  h.lib("recover").recover(t.g, "human", { "no-open": true });
  const s = h.readState(t.g);
  assert.equal(s.approvals[r.id].status, "pending");
  assert.equal(s.tasks.TA1.approval, null);
  assert.equal(h.code(() => state.update(t.g, "A1", { task: "TA1", status: "Running" })), "approval_required");
  const dry = h.lib("recover").recover(t.g, "human", { "dry-run": true });
  assert.equal(dry.pending_approvals[0].id, r.id);
});

test("R04: closing a task with an unsent notice keeps the notice until sent", () => {
  const { g } = h.tree("r04");
  state.approve(g, "human", { task: "TA1" });
  state.update(g, "A1", { task: "TA1", status: "Running" });
  const ho = path.join(g, "workers", "A1-TA1-handoff.md");
  fs.writeFileSync(ho, "# done\n");
  state.setPath(g, "A1", { task: "TA1", artifact: ho, done: true }, "handoff");
  state.update(g, "A", { task: "TA1", status: "Completed" });
  closeMod.close(g, "A", { task: "TA1" });
  const s = h.readState(g);
  assert.equal(s.tasks.TA1.closed, true);
  assert.equal(Object.keys(s.outbox).length, 1);
  assert.ok(fs.existsSync(path.join(h.runtime(g), "archive", "tasks", "TA1.json")));
  assert.equal(outbox.drain(g).sent, 1);
  assert.equal(messages.all(g).filter((m) => m.type === "task-done" && m.to === "A").length, 1);
});
