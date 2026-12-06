"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const h = require("./helpers");

const state = h.lib("state");
const messages = h.lib("messages");
const faults = h.lib("faults");

function mdir(g) {
  return path.join(h.runtime(g), "messages");
}

function members(name, ids) {
  const g = h.group(name);
  for (const id of ids) state.memberAdd(g, "human", { id, cwd: h.TMP });
  return g;
}

function withEnv(vars, fn) {
  const old = {};
  for (const [k, v] of Object.entries(vars)) {
    old[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function sendAck(g, to, body, key, at) {
  const r = messages.send(g, "manager", { to, type: "note", body, key });
  if (at) {
    const f = path.join(mdir(g), `${r.message.id}.json`);
    const m = JSON.parse(fs.readFileSync(f, "utf8"));
    m.created = at;
    fs.writeFileSync(f, JSON.stringify(m));
  }
  return { id: r.message.id, ack: messages.ack(g, to, { "message-id": r.message.id }) };
}

test("M01: direct sends to a peer, a child and a parent reach only that inbox", () => {
  const { g } = h.tree("m01");
  messages.send(g, "A", { to: "B", type: "question", body: "peer" });
  messages.send(g, "A", { to: "A1", type: "note", body: "to child" });
  messages.send(g, "A1", { to: "parent", type: "blocked", body: "to parent" });
  messages.send(g, "A", { to: "parent", type: "note", body: "top-level parent is the manager" });
  const box = (who) => messages.inbox(g, who, {}).messages.map((m) => m.body);
  assert.deepEqual(box("B"), ["peer"]);
  assert.deepEqual(box("A1"), ["to child"]);
  assert.deepEqual(box("A"), ["to parent"]);
  assert.deepEqual(box("manager"), ["top-level parent is the manager"]);
  assert.equal(h.code(() => messages.send(g, "A", { to: "ghost", type: "note", body: "x" })), "unknown_member");
  assert.equal(h.code(() => messages.send(g, "A", { to: "B", type: "Bad Type", body: "x" })), "bad_type");
  assert.equal(h.code(() => messages.send(g, "A", { to: "B", type: "note" })), "empty_message");
  assert.equal(h.code(() => messages.send(g, "A", { to: "B", type: "note", body: "x".repeat(2001) })), "body_too_long");
  assert.equal(h.code(() => messages.send(g, "A", { to: "B", type: "note", body: "x", task: "NOPE" })), "unknown_task");
  assert.equal(messages.inbox(g, "", { for: "B", pending: true, compact: true }).messages[0].body, "peer");
  assert.equal(h.code(() => messages.inbox(g, "", {})), "no_actor");
});

test("M06: an ack that stopped after the archive write is finished before delivery", () => {
  const g = members("m06", ["w1"]);
  const r = messages.send(g, "manager", { to: "w1", type: "note", body: "b", key: "k6" });
  faults.arm("ack.after_archive");
  try {
    assert.throws(() => messages.ack(g, "w1", { "message-id": r.message.id }));
  } finally {
    faults.disarm();
  }
  assert.ok(fs.existsSync(path.join(mdir(g), `${r.message.id}.json`)), "the live file is still there");
  const fixed = messages.repair(g);
  assert.deepEqual(fixed, [r.message.id]);
  assert.ok(!fs.existsSync(path.join(mdir(g), `${r.message.id}.json`)));
  assert.ok(fs.existsSync(path.join(mdir(g), "dedup", `${r.message.id}.json`)));
  assert.equal(messages.send(g, "manager", { to: "w1", type: "note", body: "b", key: "k6" }).repeated, true);
  assert.equal(messages.inbox(g, "w1", {}).messages.length, 0);
});

test("M07: an ack that stopped after the tombstone is finished and dedup kept", () => {
  const g = members("m07", ["w1"]);
  const r = messages.send(g, "manager", { to: "w1", type: "note", body: "b", key: "k7" });
  faults.arm("ack.after_tombstone");
  try {
    assert.throws(() => messages.ack(g, "w1", { "message-id": r.message.id }));
  } finally {
    faults.disarm();
  }
  // Lose the archive copy too: the tombstone alone must still win.
  fs.rmSync(path.join(mdir(g), "archive", `${r.message.id}.json`));
  assert.equal(messages.deliverAll(g).results.length, 0, "repair runs before the queue is read");
  assert.ok(!fs.existsSync(path.join(mdir(g), `${r.message.id}.json`)));
  assert.equal(messages.send(g, "manager", { to: "w1", type: "note", body: "b", key: "k7" }).repeated, true);
  assert.equal(messages.ack(g, "w1", { "message-id": r.message.id }).repeated, true);
});

test("M08: with N=30, only the newest 30 acknowledged messages stay; live ones are kept", () => {
  const g = members("m08", ["w1"]);
  const ids = [];
  for (let i = 0; i < 35; i++) ids.push(sendAck(g, "w1", `m${i}`, `k${i}`).id);
  const live = messages.send(g, "manager", { to: "w1", type: "note", body: "still pending" });
  const archived = fs.readdirSync(path.join(mdir(g), "archive"));
  assert.equal(archived.length, 30);
  for (const id of ids.slice(0, 5)) assert.ok(!archived.includes(`${id}.json`));
  for (const id of ids.slice(5)) assert.ok(archived.includes(`${id}.json`));
  assert.ok(fs.existsSync(path.join(mdir(g), `${live.message.id}.json`)));
  assert.equal(fs.readdirSync(path.join(mdir(g), "dedup")).length, 35);
  assert.equal(messages.stats(g).tombstones, 35);
});

test("M09: N=0 and N=1, equal times break ties by id, and bad config is refused before pruning", () => {
  const g = members("m09", ["w1"]);
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "0" }, () => {
    const a = sendAck(g, "w1", "zero", "z0");
    assert.equal(a.ack.pruned, 1);
    assert.deepEqual(fs.readdirSync(path.join(mdir(g), "archive")), []);
  });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(sendAck(g, "w1", `t${i}`, `t${i}`).id);
  const same = "2026-01-01T00:00:00.000Z";
  for (const id of ids) {
    const f = path.join(mdir(g), "archive", `${id}.json`);
    const m = JSON.parse(fs.readFileSync(f, "utf8"));
    m.acked_at = same;
    fs.writeFileSync(f, JSON.stringify(m));
  }
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "1" }, () => {
    const dry = messages.prune(g, { "dry-run": true });
    assert.equal(dry.removed, 2);
    assert.equal(fs.readdirSync(path.join(mdir(g), "archive")).length, 3, "dry run removes nothing");
    const r = messages.prune(g, {});
    assert.equal(r.removed, 2);
  });
  assert.deepEqual(fs.readdirSync(path.join(mdir(g), "archive")), [`${[...ids].sort()[0]}.json`]);
  for (const bad of ["-1", "1.5", "abc", "100001", " 3", "1e3"]) {
    withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: bad }, () => {
      assert.equal(h.code(() => messages.prune(g, {})), "bad_config");
      const live = messages.send(g, "manager", { to: "w1", type: "note", body: `cfg ${bad}` });
      assert.equal(h.code(() => messages.ack(g, "w1", { "message-id": live.message.id })), "bad_config");
      assert.ok(fs.existsSync(path.join(mdir(g), `${live.message.id}.json`)), "nothing changed on a config error");
      messages.change(g, live.message.id, (x) => void (x.status = "acknowledged"));
      fs.rmSync(path.join(mdir(g), `${live.message.id}.json`));
    });
  }
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "100000" }, () => assert.equal(messages.archiveMax(), 100000));
});

test("M10: old archived keyed messages get tombstones before the first prune", () => {
  const g = members("m10", ["w1"]);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(sendAck(g, "w1", `old${i}`, `old${i}`).id);
  // An archive from before tombstones existed.
  fs.rmSync(path.join(mdir(g), "dedup"), { recursive: true });
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "1" }, () => {
    const r = messages.prune(g, {});
    assert.equal(r.tombstones_written, 4);
    assert.equal(r.removed, 3);
    assert.equal(messages.prune(g, {}).tombstones_written, 0, "backfill is idempotent");
  });
  for (let i = 0; i < 4; i++) {
    const again = messages.send(g, "manager", { to: "w1", type: "note", body: `old${i}`, key: `old${i}` });
    assert.equal(again.repeated, true);
    assert.equal(again.changed, false);
  }
  assert.equal(messages.inbox(g, "w1", {}).messages.length, 0);
});

test("M11: a reused key with a different body or sender is a conflict", () => {
  const g = members("m11", ["w1", "w2"]);
  messages.send(g, "manager", { to: "w1", type: "note", body: "one", key: "same" });
  assert.equal(h.code(() => messages.send(g, "manager", { to: "w1", type: "note", body: "two", key: "same" })), "idempotency_conflict");
  assert.equal(h.code(() => messages.send(g, "w2", { to: "w1", type: "note", body: "one", key: "same" })), "idempotency_conflict");
  assert.equal(messages.send(g, "manager", { to: "w1", type: "note", body: "one", key: "same" }).repeated, true);
  assert.equal(messages.inbox(g, "w1", {}).messages.length, 1);
});

test("M12: repeat acks change nothing and broadcast keys stay per recipient", () => {
  const g = members("m12", ["w1", "w2", "w3"]);
  const b1 = messages.broadcast(g, "manager", { to: "w1,w2,w2", type: "setup-ready", body: "tool", key: "bk" });
  assert.deepEqual(b1.messages.map((m) => m.to), ["w1", "w2"]);
  const b2 = messages.broadcast(g, "manager", { to: "w1,w2", type: "setup-ready", body: "tool", key: "bk" });
  assert.equal(b2.changed, false);
  for (const m of b1.messages) {
    assert.equal(messages.ack(g, m.to, { "message-id": m.id }).changed, true);
    assert.equal(messages.ack(g, m.to, { "message-id": m.id }).repeated, true);
  }
  assert.equal(h.code(() => messages.ack(g, "w3", { "message-id": b1.messages[0].id })), "not_recipient");
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "0" }, () => messages.prune(g, {}));
  assert.equal(messages.ack(g, "w1", { "message-id": b1.messages[0].id }).message.pruned, true);
  assert.equal(h.code(() => messages.ack(g, "w3", { "message-id": b1.messages[0].id })), "not_recipient");
  assert.equal(messages.broadcast(g, "manager", { to: "w1,w2", type: "setup-ready", body: "tool", key: "bk" }).changed, false);
  const all = messages.broadcast(g, "w1", { type: "note", body: "hi all" });
  assert.deepEqual(all.messages.map((m) => m.to).sort(), ["manager", "w2", "w3"]);
  // An unkeyed message may be forgotten after pruning; it is never replayed.
  const u = sendAck(g, "w2", "unkeyed", "");
  withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "0" }, () => messages.prune(g, {}));
  assert.equal(h.code(() => messages.ack(g, "w2", { "message-id": u.id })), "unknown_message");
});

test("M13: corrupt, symlinked and unknown archive files are reported, not pruned", () => {
  const g = members("m13", ["w1"]);
  sendAck(g, "w1", "real", "real");
  const ad = path.join(mdir(g), "archive");
  fs.writeFileSync(path.join(ad, "torn.json"), "{");
  fs.writeFileSync(path.join(ad, "pending.json"), JSON.stringify({ id: "pending", status: "pending" }));
  fs.writeFileSync(path.join(h.TMP, "target.json"), JSON.stringify({ id: "link", status: "acknowledged", acked_at: "2026-01-01T00:00:00Z" }));
  fs.symlinkSync(path.join(h.TMP, "target.json"), path.join(ad, "link.json"));
  fs.writeFileSync(path.join(ad, "notes.txt"), "keep me");
  const r = withEnv({ AGENT_TMUX_ARCHIVE_MAX_MESSAGES: "0" }, () => messages.prune(g, {}));
  assert.equal(r.removed, 1);
  assert.deepEqual(r.skipped.map((x) => x.file).sort(), ["link.json", "pending.json", "torn.json"]);
  assert.deepEqual(fs.readdirSync(ad).sort(), ["link.json", "notes.txt", "pending.json", "torn.json"]);
  assert.ok(fs.existsSync(path.join(h.TMP, "target.json")));
  // A symlinked live message is not followed.
  fs.symlinkSync(path.join(h.TMP, "target.json"), path.join(mdir(g), "kevil.json"));
  assert.equal(h.code(() => messages.ack(g, "w1", { "message-id": "kevil" })), "bad_message_file");
  assert.equal(h.code(() => messages.ack(g, "w1", { "message-id": "../x" })), "bad_message_id");
  // Explicit recovery quarantines a torn live file instead of deleting it.
  fs.writeFileSync(path.join(mdir(g), "mtorn.json"), "{");
  assert.deepEqual(messages.quarantine(g, true).sort(), ["kevil.json", "mtorn.json"]);
  assert.ok(fs.existsSync(path.join(mdir(g), "mtorn.json")), "dry run moves nothing");
  messages.quarantine(g, false);
  assert.ok(!fs.existsSync(path.join(mdir(g), "mtorn.json")));
  assert.equal(fs.readdirSync(path.join(mdir(g), "quarantine")).length, 2);
});

test("ARCHIVE_DAYS is ignored with a single warning", () => {
  const g = members("days", ["w1"]);
  withEnv({ AGENT_TMUX_ARCHIVE_DAYS: "7" }, () => {
    const a = sendAck(g, "w1", "a", "a");
    assert.equal(a.ack.warnings.length, 1);
    const b = sendAck(g, "w1", "b", "b");
    assert.deepEqual(b.ack.warnings, []);
  });
});

test("M14: a big queue is injected in bounded chunks and nothing is lost", () => {
  const g = members("m14", ["w1"]);
  for (let i = 0; i < 14; i++) messages.send(g, "manager", { to: "w1", type: "note", body: `n${String(i).padStart(2, "0")} ${"é".repeat(400)}` });
  const first = messages.takeForPrompt(g, "w1");
  assert.ok(Buffer.byteLength(first, "utf8") <= 12000, `${Buffer.byteLength(first)} bytes`);
  const shown1 = first.match(/body: "n\d\d/g).map((x) => x.slice(-2));
  assert.ok(shown1.length > 0 && shown1.length <= 10);
  assert.deepEqual(shown1, shown1.slice().sort(), "oldest first");
  assert.match(first, /more message\(s\) wait/);
  let seen = shown1.length;
  for (let round = 0; round < 5 && seen < 14; round++) {
    const next = messages.takeForPrompt(g, "w1");
    const shown = (next.match(/body: "n\d\d/g) || []).length;
    assert.ok(shown > 0);
    seen += shown;
  }
  assert.equal(seen, 14);
  assert.equal(messages.takeForPrompt(g, "w1"), "", "shown messages are not injected again");
  // Ten small messages max per prompt.
  for (let i = 0; i < 12; i++) messages.send(g, "manager", { to: "w1", type: "note", body: `s${i}` });
  assert.equal((messages.takeForPrompt(g, "w1").match(/^- /gm) || []).length, 10);
  // One message bigger than the budget comes as a pointer with its id.
  withEnv({ AGENT_TMUX_CONTEXT_MAX_BYTES: "900" }, () => {
    messages.takeForPrompt(g, "w1");
    const big = messages.send(g, "manager", { to: "w1", type: "note", body: "x".repeat(1500) });
    const out = messages.takeForPrompt(g, "w1");
    assert.match(out, new RegExp(big.message.id));
    assert.match(out, /too long for this prompt/);
    assert.ok(Buffer.byteLength(out) <= 900 + 200);
  });
  assert.equal(messages.inbox(g, "w1", {}).messages.length, 27, "every message is still in the inbox until acked");
});

test("M15: outside a group the hooks change nothing and add no context", () => {
  const hook = h.lib("hook");
  const before = h.listing(h.TMP);
  const realRead = fs.readFileSync;
  fs.readFileSync = (f, ...rest) => (f === 0 ? "{}" : realRead.call(fs, f, ...rest));
  try {
    assert.deepEqual(hook.run("prompt", {}), { text: "" });
    assert.deepEqual(hook.run("stop", {}), { text: "" });
  } finally {
    fs.readFileSync = realRead;
  }
  assert.equal(h.listing(h.TMP), before);
});
