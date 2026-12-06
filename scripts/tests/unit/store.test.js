"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const h = require("./helpers");

const store = h.lib("store");
const faults = h.lib("faults");
const state = h.lib("state");

function lockDir(name) {
  const d = path.join(h.TMP, "locks", name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function owner(dir, name, text) {
  const l = path.join(dir, name);
  fs.mkdirSync(l, { recursive: true });
  if (text !== undefined) fs.writeFileSync(path.join(l, "owner"), text);
  return l;
}

function deadPid() {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

test("S05: a live owner is never evicted, however old its lock", () => {
  const d = lockDir("live");
  const l = owner(d, ".lock", `${process.ppid} sometoken ${Date.now() - 3600 * 1000}\n`);
  assert.equal(h.code(() => store.withLock(d, () => "ran", { timeoutMs: 200 })), "locked");
  assert.match(fs.readFileSync(path.join(l, "owner"), "utf8"), /sometoken/);
});

test("S05: a lock held by another live process times out with locked", async () => {
  const d = lockDir("child");
  const script = `const s=require(${JSON.stringify(path.join(h.LIB, "store.js"))});s.withLock(${JSON.stringify(d)},()=>{process.stdout.write("held\\n");s.sleepMs(1500)});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  assert.equal(h.code(() => store.withLock(d, () => 1, { timeoutMs: 150 })), "locked");
  await new Promise((resolve) => child.on("exit", resolve));
  assert.equal(store.withLock(d, () => "after"), "after");
});

test("S06: a dead owner's lock is reclaimed", () => {
  const d = lockDir("dead");
  owner(d, ".lock", `${deadPid()} deadtoken ${Date.now()}\n`);
  assert.equal(store.withLock(d, () => "ran", { timeoutMs: 1000 }), "ran");
  assert.ok(!fs.existsSync(path.join(d, ".lock")));
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.includes("stale")), []);
});

test("S06: a lock with no owner file is waited for while young, reclaimed when old", () => {
  const d = lockDir("empty");
  const l = owner(d, ".lock");
  assert.equal(h.code(() => store.withLock(d, () => 1, { timeoutMs: 120 })), "locked");
  const old = (Date.now() - 60000) / 1000;
  fs.utimesSync(l, old, old);
  assert.equal(store.withLock(d, () => "ran", { timeoutMs: 1000 }), "ran");
});

test("S06: a lock that changed owner during reclaim is put back", () => {
  const d = lockDir("race");
  const l = owner(d, ".lock", `${deadPid()} first ${Date.now()}\n`);
  // While we judge the dead owner, a live process takes over the lock.
  let swapped = false;
  const realRead = fs.readFileSync;
  fs.readFileSync = function (f, ...rest) {
    const out = realRead.call(fs, f, ...rest);
    if (!swapped && String(f) === path.join(l, "owner")) {
      swapped = true;
      fs.writeFileSync(path.join(l, "owner"), `${process.ppid} second ${Date.now()}\n`);
    }
    return out;
  };
  try {
    assert.equal(h.code(() => store.withLock(d, () => 1, { timeoutMs: 150 })), "locked");
  } finally {
    fs.readFileSync = realRead;
  }
  assert.match(fs.readFileSync(path.join(l, "owner"), "utf8"), /second/);
});

test("a nested take of the same lock fails instead of deadlocking", () => {
  const d = lockDir("nested");
  assert.equal(h.code(() => store.withLock(d, () => store.withLock(d, () => 1))), "lock_nested");
  assert.equal(store.withLock(d, () => "free again"), "free again");
});

test("release leaves a lock that now belongs to someone else", () => {
  const d = lockDir("stolen");
  store.withLock(d, () => {
    fs.writeFileSync(path.join(d, ".lock", "owner"), `${process.ppid} other ${Date.now()}\n`);
  });
  assert.ok(fs.existsSync(path.join(d, ".lock")));
  fs.rmSync(path.join(d, ".lock"), { recursive: true });
});

test("S07: a failure before rename leaves the old file whole and no temp", () => {
  const f = path.join(h.TMP, "atomic", "x.json");
  store.writeJson(f, { v: 1 });
  faults.arm("write.before_rename");
  try {
    assert.throws(() => store.writeJson(f, { v: 2 }));
  } finally {
    faults.disarm();
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { v: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(f)), ["x.json"]);
});

test("S07: a failure after rename leaves the new file whole", () => {
  const f = path.join(h.TMP, "atomic", "y.json");
  store.writeJson(f, { v: 1 });
  faults.arm("write.after_rename");
  try {
    assert.throws(() => store.writeJson(f, { v: 2 }));
  } finally {
    faults.disarm();
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { v: 2 });
  assert.equal(store.readJson(path.join(h.TMP, "atomic", "missing.json")), null);
  fs.writeFileSync(path.join(h.TMP, "atomic", "torn.json"), "{");
  assert.equal(h.code(() => store.readJson(path.join(h.TMP, "atomic", "torn.json"))), "corrupt_state");
});

for (const n of [20, 100]) {
  test(`S03: ${n} parallel state writers lose nothing and revisions only go up`, async () => {
    const g = h.group("par");
    state.memberAdd(g, "human", { id: "w1", cwd: h.TMP });
    const start = h.readState(g).revision;
    const procs = [];
    for (let i = 0; i < n; i++) {
      procs.push(new Promise((resolve) => {
        const c = spawn(process.execPath, [path.join(h.LIB, "cli.js"), "task", "register", "--group", g, "--task", `P${i}`, "--worker", "w1", "--as", "human"], { stdio: ["ignore", "pipe", "ignore"], env: process.env });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.on("exit", () => resolve({ i, json: JSON.parse(out.trim()) }));
      }));
    }
    const results = await Promise.all(procs);
    // On a loaded machine a writer may give up after the lock timeout. That
    // is a clean refusal; what must never happen is a lost or torn write.
    const ok = results.filter((r) => r.json.ok);
    for (const r of results.filter((x) => !x.json.ok)) assert.equal(r.json.error.code, "locked");
    assert.ok(ok.length >= n / 2, `only ${ok.length} of ${n} writers got the lock`);
    const s = h.readState(g);
    assert.equal(Object.keys(s.tasks).length, ok.length);
    assert.equal(s.revision, start + ok.length);
    for (const r of ok) assert.ok(s.tasks[`P${r.i}`]);
    const revs = ok.map((r) => r.json.task.revision);
    assert.ok(revs.every((x) => x === 1));
  });
}

test("S04: a stale expected revision changes nothing", () => {
  const g = h.group("stale");
  state.memberAdd(g, "human", { id: "w1", cwd: h.TMP });
  state.register(g, "human", { task: "T", worker: "w1" });
  const before = fs.readFileSync(path.join(h.runtime(g), "state.json"), "utf8");
  assert.equal(h.code(() => state.update(g, "w1", { task: "T", status: "Running", "expected-revision": "99" })), "stale_revision");
  assert.equal(fs.readFileSync(path.join(h.runtime(g), "state.json"), "utf8"), before);
});
