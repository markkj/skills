"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");
const cp = require("child_process");
const { CliError, writeAtomic, readJson, sleepMs, pidAlive, now } = require("./store");
const paths = require("./paths");

// A local page for one group. It binds 127.0.0.1 on a free port, serves a
// fixed shell and three assets, and answers a short list of API routes with
// a bearer token that exists only in this process and in the URL fragment
// handed to the opener. It never runs a shell or forwards CLI flags, and the
// only change it can make is a human decision on a pending approval, through
// the same checks as the CLI. Same-user code can read the token from the
// process or the descriptor; that is the documented limit of this design.

const IDLE_MS = 15 * 60 * 1000;
const HARD_MS = 8 * 3600 * 1000;
const MAX_BODY = 16 * 1024;
const START_WAIT_MS = 5000;
const UI = path.join(__dirname, "dashboard-ui");
const ASSETS = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/assets/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/assets/app.css": ["app.css", "text/css; charset=utf-8"],
};
const HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const DECISION_FIELDS = new Set(["decision", "expectedVersion", "artifactSha256", "reason", "key"]);
const HTTP_CODES = {
  unknown_approval: 404,
  stale_approval: 409,
  approval_conflict: 409,
  artifact_changed: 409,
  bad_transition: 409,
  approval_required: 409,
  human_only: 403,
  not_owner: 403,
  bad_args: 422,
  locked: 503,
};
const MESSAGES = {
  unknown_approval: "No such approval.",
  stale_approval: "This approval changed or is no longer current. Review the latest version.",
  approval_conflict: "Someone already decided this approval differently.",
  artifact_changed: "The artifact changed since it was requested. The owner must ask again.",
  bad_transition: "This approval cannot be decided now.",
  approval_required: "This approval is not approved.",
  locked: "The group is busy. Try again.",
};

function dashDir(group) {
  return path.join(paths.runtime(group), "dashboard");
}

function digest(text) {
  return crypto.createHash("sha256").update(String(text)).digest();
}

function loadAssets() {
  const out = {};
  for (const [route, [file, type]] of Object.entries(ASSETS)) out[route] = { body: fs.readFileSync(path.join(UI, file)), type };
  return out;
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { ...HEADERS, "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message: message || code } });
}

function snapshotFor(group, member) {
  const view = require("./view");
  const snap = view.snapshot(group, member);
  return {
    ok: true,
    header: { ...snap.header, path: undefined },
    counts: { ...snap.counts, actionable: snap.attention.length },
    members: snap.members,
    tasks: snap.tasks,
    closed: snap.closed.length,
    attention: snap.attention,
    approvals: snap.approvals,
    per_recipient: snap.per_recipient,
  };
}

function previewFor(group, id) {
  const view = require("./view");
  const approvals = require("./approvals");
  const s = view.readState(group, paths.runtime(group));
  s.approvals = s.approvals && typeof s.approvals === "object" ? s.approvals : {};
  const p = approvals.preview(group, s, id);
  return { ok: true, ...p };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        over = true;
        return;
      }
      if (!over) chunks.push(c);
    });
    req.on("end", () => (over ? reject(new CliError("too_large", "body too large")) : resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

function validDecision(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "body must be a JSON object";
  for (const k of Object.keys(body)) if (!DECISION_FIELDS.has(k)) return `unknown field ${k}`;
  if (body.decision !== "approve" && body.decision !== "reject") return "decision must be approve or reject";
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) return "expectedVersion must be a whole number";
  if (typeof body.artifactSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.artifactSha256)) return "artifactSha256 must be 64 hex characters";
  if (typeof body.key !== "string" || !/^[A-Za-z0-9_.:-]{8,100}$/.test(body.key)) return "key must be 8-100 letters, digits, _ . : -";
  if (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1000)) return "reason must be text up to 1000 characters";
  return "";
}

// Builds the server without starting the process lifecycle, so tests can
// run it in process with short timers.
function create(group, { member = "", token, idleMs = IDLE_MS, hardMs = HARD_MS, onIdle } = {}) {
  const secret = token || crypto.randomBytes(32).toString("base64url");
  const want = digest(`Bearer ${secret}`);
  const assets = loadAssets();
  let port = 0;
  let idleTimer = null;
  const approvals = require("./approvals");
  const outbox = require("./outbox");

  const bump = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => onIdle && onIdle("idle"), idleMs);
  };

  async function handle(req, res) {
    const origin = `http://127.0.0.1:${port}`;
    if (req.headers.host !== `127.0.0.1:${port}`) return fail(res, 403, "bad_host", "Wrong host.");
    const url = new URL(req.url, origin);
    const route = url.pathname;
    if (assets[route]) {
      if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "method_not_allowed");
      const a = assets[route];
      res.writeHead(200, { ...HEADERS, "Content-Type": a.type, "Content-Length": a.body.length });
      return res.end(req.method === "HEAD" ? undefined : a.body);
    }
    if (!route.startsWith("/api/")) return fail(res, 404, "not_found");
    if (url.search) return fail(res, 422, "no_query", "API routes take no query.");
    const auth = req.headers.authorization || "";
    if (!crypto.timingSafeEqual(digest(auth), want)) return fail(res, 401, "unauthenticated", "Open the dashboard again from agent status.");
    bump();
    if (route === "/api/health") {
      if (req.method !== "GET") return fail(res, 405, "method_not_allowed");
      return sendJson(res, 200, { ok: true, group: path.basename(group), now: now() });
    }
    if (route === "/api/snapshot") {
      if (req.method !== "GET") return fail(res, 405, "method_not_allowed");
      return sendJson(res, 200, snapshotFor(group, member));
    }
    const m = route.match(/^\/api\/approvals\/([^/]+)(\/decision)?$/);
    if (!m || !approvals.validId(m[1])) return fail(res, 404, "not_found");
    if (!m[2]) {
      if (req.method !== "GET") return fail(res, 405, "method_not_allowed");
      return sendJson(res, 200, previewFor(group, m[1]));
    }
    if (req.method !== "POST") return fail(res, 405, "method_not_allowed", "Decisions are POST only.");
    if (req.headers.origin !== origin) return fail(res, 403, "bad_origin", "Cross-origin requests are refused.");
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || "")) return fail(res, 422, "bad_content_type", "Send application/json.");
    let text;
    try {
      text = await readBody(req, MAX_BODY);
    } catch {
      return fail(res, 413, "too_large", `Body over ${MAX_BODY} bytes.`);
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return fail(res, 422, "bad_json", "Body is not JSON.");
    }
    const problem = validDecision(body);
    if (problem) return fail(res, 422, "bad_request", problem);
    const r = approvals.decide(group, "human", {
      id: m[1],
      decision: body.decision,
      "expected-version": String(body.expectedVersion),
      "artifact-sha256": body.artifactSha256,
      reason: body.reason,
      key: `dashboard:${body.key}`,
      source: "dashboard",
    }, (st) => require("./checkpoint").write(group, st));
    let delivery = null;
    try {
      delivery = outbox.drain(group);
    } catch {
      // The event stays in the outbox; start, deliver and hooks retry it.
    }
    const rec = r.approval;
    return sendJson(res, 200, { ok: true, changed: Boolean(r.changed), repeated: Boolean(r.repeated), approval: { id: rec.id, status: rec.status, version: rec.version, decision: rec.decision }, outbox: delivery });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err instanceof CliError) {
        const status = HTTP_CODES[err.code] || 500;
        return fail(res, status, err.code, MESSAGES[err.code] || "The request could not be completed.");
      }
      return fail(res, 500, "internal", "Internal error.");
    });
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  const hard = setTimeout(() => onIdle && onIdle("hard_cap"), hardMs);
  hard.unref();

  function listen() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        port = server.address().port;
        bump();
        resolve({ port, url: `http://127.0.0.1:${port}/#token=${secret}` });
      });
    });
  }

  function close() {
    clearTimeout(hard);
    if (idleTimer) clearTimeout(idleTimer);
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  return { server, listen, close, token: secret, get port() {
    return port;
  } };
}

// The --serve process: one server, its descriptor, and its own exit.
function serve(group, args) {
  const descriptor = args.descriptor ? path.resolve(String(args.descriptor)) : "";
  if (descriptor && path.dirname(descriptor) !== dashDir(group)) throw new CliError("bad_args", "the descriptor belongs in the group's dashboard folder");
  let stopping = false;
  let d;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try {
      const cur = descriptor && readJson(descriptor, "corrupt_descriptor");
      if (cur && cur.pid === process.pid) fs.rmSync(descriptor, { force: true });
    } catch {
      // Not ours or already gone.
    }
    d.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  d = create(group, { member: args.member || "", onIdle: stop });
  d.listen().then(({ port, url }) => {
    if (descriptor) {
      fs.mkdirSync(path.dirname(descriptor), { recursive: true, mode: 0o700 });
      writeAtomic(descriptor, `${JSON.stringify({ pid: process.pid, port, url, started: now() })}\n`);
    }
  }, () => process.exit(1));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return { text: "" };
}

function opener() {
  return process.platform === "darwin" ? "open" : "xdg-open";
}

// Starts a detached server for this group and waits for its descriptor.
// Nothing here runs during ordinary prompts or hooks.
function launch(group, args) {
  require("./view").readState(group, paths.runtime(group));
  const dir = dashDir(group);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const descriptor = path.join(dir, `${crypto.randomBytes(8).toString("hex")}.json`);
  const argv = [path.join(__dirname, "cli.js"), "dashboard", "--serve", "--group", group, "--descriptor", descriptor];
  if (args.member) argv.push("--member", String(args.member));
  const child = cp.spawn(process.execPath, argv, { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  const deadline = Date.now() + START_WAIT_MS;
  let info = null;
  while (Date.now() < deadline) {
    try {
      info = readJson(descriptor, "corrupt_descriptor");
    } catch {
      info = null;
    }
    if (info && info.url) break;
    sleepMs(50);
  }
  if (!info || !info.url) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    throw new CliError("dashboard_start_failed", "the dashboard did not start within 5 seconds; use the static view instead");
  }
  let opened = false;
  if (!args["no-open"]) {
    const o = cp.spawn(opener(), [info.url], { detached: true, stdio: "ignore" });
    o.on("error", () => undefined);
    o.unref();
    opened = true;
  }
  return { changed: false, url: info.url, pid: info.pid, opened, alive: pidAlive(info.pid) };
}

module.exports = { create, serve, launch, validDecision, dashDir, HEADERS, MAX_BODY };
