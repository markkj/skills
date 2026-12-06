"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const h = require("./helpers");

const approvals = h.lib("approvals");
const dashboard = h.lib("dashboard");

function call(port, { method = "GET", route = "/", headers = {}, body, rawHost } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers: { Host: rawHost || `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (d) => (data += d));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function setup(name) {
  const t = h.tree(name);
  const r = approvals.request(t.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "child-start:TA1:1", artifact: t.brief, summary: "<img src=x onerror=alert(1)>" }).approval;
  const d = dashboard.create(t.g, { member: "manager" });
  const { port, url } = await d.listen();
  const auth = { Authorization: `Bearer ${d.token}` };
  const post = (id, payload, extra) => call(port, { method: "POST", route: `/api/approvals/${id}/decision`, headers: { ...auth, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json", ...(extra || {}) }, body: typeof payload === "string" ? payload : JSON.stringify(payload) });
  return { ...t, r, d, port, url, auth, post };
}

const good = (r, extra) => ({ decision: "approve", expectedVersion: r.version, artifactSha256: r.artifact.sha256, key: "key-12345678", ...extra });

test("U01: the server binds 127.0.0.1 on a free port; its URL carries the token only in the fragment", async () => {
  const s = await setup("u01");
  try {
    assert.equal(s.d.server.address().address, "127.0.0.1");
    assert.ok(s.port > 0);
    const u = new URL(s.url);
    assert.equal(u.search, "");
    assert.match(u.hash, /^#token=[A-Za-z0-9_-]{43}$/);
    const shell = await call(s.port, { route: "/" });
    assert.equal(shell.status, 200);
    assert.doesNotMatch(shell.text, /TA1|A1-brief|manager/, "the shell carries no group data");
    for (const k of ["content-security-policy", "x-content-type-options", "cache-control", "referrer-policy"]) assert.ok(shell.headers[k], k);
    assert.match(shell.headers["content-security-policy"], /default-src 'none'; script-src 'self'/);
    assert.equal(shell.headers["access-control-allow-origin"], undefined);
    assert.equal((await call(s.port, { route: "/assets/app.js" })).status, 200);
    assert.equal((await call(s.port, { route: "/assets/app.css", method: "HEAD" })).status, 200);
    assert.equal((await call(s.port, { route: "/", method: "POST" })).status, 405);
  } finally {
    await s.d.close();
  }
});

test("U02: no token or a wrong token gets 401 and no data", async () => {
  const s = await setup("u02");
  try {
    for (const headers of [{}, { Authorization: "Bearer nope" }, { Authorization: s.d.token }, { Authorization: `Bearer ${s.d.token}x` }]) {
      for (const route of ["/api/snapshot", "/api/health", `/api/approvals/${s.r.id}`]) {
        const res = await call(s.port, { route, headers });
        assert.equal(res.status, 401, `${route} ${JSON.stringify(headers)}`);
        assert.doesNotMatch(res.text, /TA1|A1/);
      }
    }
    const ok = await call(s.port, { route: "/api/health", headers: s.auth });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
  } finally {
    await s.d.close();
  }
});

test("U03: a wrong Host or Origin, or a cross-site POST, is refused and decides nothing", async () => {
  const s = await setup("u03");
  try {
    assert.equal((await call(s.port, { route: "/api/snapshot", headers: s.auth, rawHost: `localhost:${s.port}` })).status, 403);
    assert.equal((await call(s.port, { route: "/", rawHost: "evil.example" })).status, 403);
    for (const origin of [undefined, "http://evil.example", `http://localhost:${s.port}`, "null"]) {
      const headers = { ...s.auth, "Content-Type": "application/json" };
      if (origin) headers.Origin = origin;
      const res = await call(s.port, { method: "POST", route: `/api/approvals/${s.r.id}/decision`, headers, body: JSON.stringify(good(s.r)) });
      assert.equal(res.status, 403, String(origin));
    }
    // A form post from another site has neither the token nor JSON.
    const form = await call(s.port, { method: "POST", route: `/api/approvals/${s.r.id}/decision`, headers: { Origin: "http://evil.example", "Content-Type": "application/x-www-form-urlencoded" }, body: "decision=approve" });
    assert.equal(form.status, 401);
    assert.equal(h.readState(s.g).approvals[s.r.id].status, "pending");
  } finally {
    await s.d.close();
  }
});

test("U04: malformed, oversized, or extra-field bodies are refused without a change", async () => {
  const s = await setup("u04");
  try {
    const cases = [
      ["{", 422],
      [JSON.stringify([1]), 422],
      [JSON.stringify({ ...good(s.r), actor: "human" }), 422],
      [JSON.stringify({ ...good(s.r), group: "/other" }), 422],
      [JSON.stringify({ ...good(s.r), decision: "maybe" }), 422],
      [JSON.stringify({ ...good(s.r), expectedVersion: "1" }), 422],
      [JSON.stringify({ ...good(s.r), artifactSha256: "abc" }), 422],
      [JSON.stringify({ ...good(s.r), key: "short" }), 422],
      [JSON.stringify({ ...good(s.r), reason: "x".repeat(1001) }), 422],
      [JSON.stringify({ ...good(s.r), reason: "x".repeat(17000) }), 413],
    ];
    for (const [body, status] of cases) {
      const res = await s.post(s.r.id, body);
      assert.equal(res.status, status, body.slice(0, 60));
    }
    assert.equal((await s.post(s.r.id, good(s.r), { "Content-Type": "text/plain" })).status, 422);
    assert.equal((await call(s.port, { route: "/api/snapshot?group=/etc", headers: s.auth })).status, 422);
    assert.equal(h.readState(s.g).approvals[s.r.id].status, "pending");
    assert.deepEqual(h.readState(s.g).outbox, {});
  } finally {
    await s.d.close();
  }
});

test("U05: GET on the decision route, unknown paths and symlinked artifacts change or reveal nothing", async () => {
  const s = await setup("u05");
  try {
    assert.equal((await call(s.port, { route: `/api/approvals/${s.r.id}/decision`, headers: s.auth })).status, 405);
    for (const route of ["/etc/passwd", "/assets/../state.json", "/assets/%2e%2e/cli.js", "/api/approvals/..%2F..%2Fstate", "/api/approvals/apr-x", "/api/nope", "/assets/dashboard.js"]) {
      const res = await call(s.port, { route, headers: s.auth });
      assert.ok([404, 403].includes(res.status), `${route} -> ${res.status}`);
      assert.doesNotMatch(res.text, /root:|"approvals"/);
    }
    assert.equal(h.readState(s.g).approvals[s.r.id].status, "pending");
    // An artifact swapped for a symlink to a file outside the group is not served.
    fs.writeFileSync(path.join(h.TMP, "secret.txt"), "TOP-SECRET");
    fs.rmSync(s.brief);
    fs.symlinkSync(path.join(h.TMP, "secret.txt"), s.brief);
    const res = await call(s.port, { route: `/api/approvals/${s.r.id}`, headers: s.auth });
    assert.equal(res.status, 200);
    assert.equal(res.json.preview, "");
    assert.equal(res.json.matches, false);
    assert.doesNotMatch(res.text, /TOP-SECRET/);
    assert.doesNotMatch(res.text, new RegExp(h.TMP.replace(/[/.]/g, "\\$&")), "no absolute path in the preview");
    const dec = await s.post(s.r.id, good(s.r));
    assert.equal(dec.status, 409);
    assert.doesNotMatch(dec.text, /\/private|\/tmp|\/Users/);
  } finally {
    await s.d.close();
  }
});

test("U06: script text in data comes back as plain JSON data under a strict CSP", async () => {
  const s = await setup("u06");
  try {
    fs.writeFileSync(s.brief, "<script>alert(1)</script>\n");
    const snap = await call(s.port, { route: "/api/snapshot", headers: s.auth });
    assert.equal(snap.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(snap.json.approvals[0].summary, "<img src=x onerror=alert(1)>");
    const p = await call(s.port, { route: `/api/approvals/${s.r.id}`, headers: s.auth });
    assert.equal(p.json.preview, "<script>alert(1)</script>\n");
    assert.match(p.headers["content-security-policy"], /script-src 'self'/);
    const app = fs.readFileSync(path.join(h.LIB, "dashboard-ui", "app.js"), "utf8");
    assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    const html = fs.readFileSync(path.join(h.LIB, "dashboard-ui", "index.html"), "utf8");
    assert.doesNotMatch(html, /<script>|style=|https?:\/\//);
  } finally {
    await s.d.close();
  }
});

test("U07: a stale approve after another client decided gets 409; a fresh one succeeds once", async () => {
  const s = await setup("u07");
  try {
    const snap = await call(s.port, { route: "/api/snapshot", headers: s.auth });
    assert.equal(snap.json.counts["pending-approvals"], 1);
    const preview = await call(s.port, { route: `/api/approvals/${s.r.id}`, headers: s.auth });
    assert.equal(preview.json.matches, true);
    assert.equal(preview.json.current_sha256, s.r.artifact.sha256);
    assert.match(preview.json.preview, /brief A1/);
    // Another client rejects first.
    const first = await s.post(s.r.id, good(s.r, { decision: "reject", key: "client-two-1" }));
    assert.equal(first.status, 200);
    assert.equal(first.json.approval.status, "rejected");
    assert.equal(first.json.outbox.sent, 1);
    const stale = await s.post(s.r.id, good(s.r));
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.code, "approval_conflict");
    // Same decision replayed by key: same result, no second outbox event.
    const replay = await s.post(s.r.id, good(s.r, { decision: "reject", key: "client-two-1" }));
    assert.equal(replay.status, 200);
    assert.equal(replay.json.repeated, true);
    const msgs = h.lib("messages").all(s.g).filter((m) => m.type === "approval-decision");
    assert.equal(msgs.length, 1);
    // A request edited after the human looked is a conflict too.
    const r2 = approvals.request(s.g, "A1", { task: "TA1", kind: "child-start", "gate-key": "child-start:TA1:2", artifact: s.brief }).approval;
    fs.appendFileSync(s.brief, "changed\n");
    const changed = await s.post(r2.id, good(r2, { key: "client-one-2" }));
    assert.equal(changed.status, 409);
    assert.equal(changed.json.error.code, "artifact_changed");
    assert.equal((await s.post("apr-00000000-0000-0000-0000-000000000000", good(r2))).status, 404);
  } finally {
    await s.d.close();
  }
});

test("U10: idle timeout closes the server; SIGTERM ends the process and removes its own descriptor", async () => {
  const t = h.tree("u10");
  let reason = "";
  const d = dashboard.create(t.g, { idleMs: 80, onIdle: (r) => (reason = r) });
  await d.listen();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(reason, "idle");
  await d.close();
  const hard = dashboard.create(t.g, { idleMs: 10000, hardMs: 60, onIdle: (r) => (reason = r) });
  await hard.listen();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(reason, "hard_cap");
  await hard.close();

  const launched = h.cli(["dashboard", "--group", t.g, "--no-open", "--member", "manager"]);
  assert.equal(launched.json.ok, true, launched.stdout);
  assert.equal(launched.json.opened, false);
  const dir = dashboard.dashDir(t.g);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.equal((fs.statSync(path.join(dir, files[0])).mode & 0o777).toString(8), "600");
  assert.equal((fs.statSync(dir).mode & 0o777).toString(8), "700");
  const u = new URL(launched.json.url);
  const res = await call(Number(u.port), { route: "/api/health", headers: { Authorization: `Bearer ${u.hash.slice("#token=".length)}` } });
  assert.equal(res.status, 200);
  process.kill(launched.json.pid, "SIGTERM");
  for (let i = 0; i < 50 && fs.readdirSync(dir).length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(dir), []);
  await new Promise((resolve) => {
    const sock = net.connect(Number(u.port), "127.0.0.1");
    sock.on("error", () => resolve());
    sock.on("connect", () => {
      sock.destroy();
      assert.fail("server still listening");
    });
  });
  assert.equal(h.cli(["dashboard", "--group", t.g, "--serve", "--descriptor", path.join(h.TMP, "x.json")]).json.error.code, "bad_args");
  assert.equal(h.cli(["dashboard", "--group", t.g, "--bogus", "1"]).json.error.code, "bad_args");
});

test("U11: no group means no dashboard process and no hook work", () => {
  const r = h.cli(["dashboard"], { AGENT_TMUX_GROUP: "" });
  assert.equal(r.json.error.code, "no_group");
  const missing = h.cli(["dashboard", "--group", path.join(h.TMP, "nothing-here"), "--no-open"]);
  assert.equal(missing.json.ok, false);
  assert.ok(!fs.existsSync(path.join(h.lib("paths").runtime(path.join(h.TMP, "nothing-here")), "dashboard")));
  const tsx = fs.readFileSync(path.resolve(h.LIB, "..", "..", "hooks", "band", "register.tsx"), "utf8");
  assert.match(tsx, /if \(!dir\) return null;/, "the band hides the buttons outside a group");
  assert.match(tsx, /"dashboard", "--no-open"/);
  assert.match(tsx, /static view/);
  assert.doesNotMatch(tsx, /ui\.render[\s\S]*approval", "list/, "no CLI spawn per render");
});

test("a server that cannot read state answers with a redacted error", async () => {
  const s = await setup("redact");
  try {
    fs.writeFileSync(path.join(h.runtime(s.g), "state.json"), "{torn");
    const res = await call(s.port, { route: "/api/snapshot", headers: s.auth });
    assert.equal(res.status, 500);
    assert.equal(res.json.error.code, "corrupt_state");
    assert.doesNotMatch(res.text, /\//);
  } finally {
    await s.d.close();
  }
  assert.deepEqual(dashboard.validDecision(null), "body must be a JSON object");
});
