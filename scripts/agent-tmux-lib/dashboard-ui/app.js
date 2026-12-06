"use strict";

// Every value from the server is placed with textContent; no HTML, markdown
// or link from group data is ever parsed. The page polls only while visible,
// never two requests at once, and keeps the last good view on an error.
(function (root) {
  const BACKOFF = [2000, 4000, 8000, 16000, 30000];
  const TOKEN_KEY = "agent-tmux-dashboard-token";

  function nextDelay(errors) {
    if (!errors) return BACKOFF[0];
    return BACKOFF[Math.min(errors - 1, BACKOFF.length - 1)];
  }

  // Takes the token from #token=..., removes it from the address bar and
  // history, and keeps it in this tab's session storage for a reload.
  function takeToken(loc, hist, store) {
    const m = /(?:^#|&)token=([A-Za-z0-9_-]{20,})/.exec(loc.hash || "");
    if (m) {
      try {
        store.setItem(TOKEN_KEY, m[1]);
      } catch {
        // Private mode: the token lives in memory only.
      }
      hist.replaceState(null, "", loc.pathname);
      return m[1];
    }
    try {
      return store.getItem(TOKEN_KEY) || "";
    } catch {
      return "";
    }
  }

  function el(doc, tag, opts, kids) {
    const n = doc.createElement(tag);
    const o = opts || {};
    if (o.text !== undefined && o.text !== null) n.textContent = String(o.text);
    if (o.cls) n.className = o.cls;
    if (o.attrs) for (const [k, v] of Object.entries(o.attrs)) n.setAttribute(k, String(v));
    for (const k of kids || []) if (k) n.appendChild(k);
    return n;
  }

  function clear(n) {
    while (n.firstChild) n.removeChild(n.firstChild);
  }

  function shown(v) {
    if (v === undefined || v === null) return "unknown";
    if (Array.isArray(v)) return v.length ? v.join(", ") : "—";
    if (v === "") return "—";
    return String(v);
  }

  const COUNTS = [
    ["active-members", "Active members"],
    ["live-tasks", "Live tasks"],
    ["blocked", "Blocked"],
    ["pending-approvals", "Approvals waiting"],
    ["actionable", "Needs attention"],
    ["unacked-messages", "Messages not acked"],
  ];

  function renderSummary(doc, node, snap) {
    clear(node);
    for (const [k, label] of COUNTS) {
      node.appendChild(el(doc, "div", { attrs: { "data-count": k } }, [el(doc, "b", { text: shown(snap.counts[k]) }), el(doc, "span", { text: label })]));
    }
  }

  function renderList(doc, node, items, empty, textOf) {
    clear(node);
    if (!items.length) {
      node.appendChild(el(doc, "li", { cls: "empty", text: empty }));
      return;
    }
    for (const it of items) node.appendChild(el(doc, "li", { text: textOf(it) }));
  }

  function table(doc, cols, rows, rowClass) {
    if (!rows.length) return el(doc, "p", { cls: "empty", text: "None." });
    const head = el(doc, "tr", {}, cols.map(([label]) => el(doc, "th", { text: label })));
    const body = rows.map((r) => el(doc, "tr", { cls: rowClass ? rowClass(r) : "" }, cols.map(([, key, cls]) => el(doc, "td", { text: shown(typeof key === "function" ? key(r) : r[key]), cls: cls ? cls(r) : "" }))));
    return el(doc, "table", {}, [el(doc, "thead", {}, [head]), el(doc, "tbody", {}, body)]);
  }

  // Members come depth first from the server; a member whose parent is not
  // in the list is shown as such instead of being placed under a guess.
  function renderTree(doc, node, snap) {
    clear(node);
    const ids = new Set(snap.members.map((m) => m.id));
    node.appendChild(table(doc, [
      ["Member", (m) => `${m.depth > 0 ? "└ " : ""}${m.id}`, (m) => `depth-${Math.min(m.depth, 4)}`],
      ["Role", "role"],
      ["Parent", (m) => (m.parent && !ids.has(m.parent) ? `${m.parent} (missing)` : m.parent)],
      ["Session", "session_state"],
      ["Live tasks", "tasks"],
    ], snap.members, (m) => (m.session_state === "retired" ? "retired" : "")));
  }

  function renderTasks(doc, node, snap) {
    clear(node);
    const workers = new Set(snap.members.map((m) => m.id));
    node.appendChild(table(doc, [
      ["Task", "id"],
      ["Title", "title"],
      ["Priority", "priority"],
      ["Worker", (t) => (t.worker && !workers.has(t.worker) ? `${t.worker} (missing)` : t.worker || "unassigned")],
      ["Parent task", "parent_task"],
      ["Depends on", "deps_open"],
      ["Orchestration", "state"],
      ["Ledger", "ledger_status"],
      ["Approval", "approval"],
      ["Summary", "summary"],
    ], snap.tasks));
  }

  function renderApprovals(doc, node, list, selected, onPick) {
    clear(node);
    if (!list.length) {
      node.appendChild(el(doc, "li", { cls: "empty", text: "No approvals waiting." }));
      return;
    }
    for (const a of list) {
      const b = el(doc, "button", { attrs: { type: "button", "aria-pressed": a.id === selected ? "true" : "false", "data-approval": a.id } }, [
        el(doc, "b", { text: `${a.task_id} · ${a.kind}` }),
        el(doc, "br"),
        el(doc, "span", { cls: "note", text: `${a.owner} · ${a.gate_key} · ${a.created_at}` }),
      ]);
      b.addEventListener("click", () => onPick(a.id));
      node.appendChild(el(doc, "li", {}, [b]));
    }
  }

  function randomKey(cryptoObj) {
    if (cryptoObj && cryptoObj.randomUUID) return cryptoObj.randomUUID();
    const a = new Uint8Array(16);
    cryptoObj.getRandomValues(a);
    return Array.from(a, (x) => x.toString(16).padStart(2, "0")).join("");
  }

  // The whole page as one object, with its outside world passed in, so
  // tests can drive it with a fake document, clock and fetch.
  function App(env) {
    const { doc, fetchFn, timers, token, now, cryptoObj } = env;
    const $ = (id) => doc.getElementById(id);
    const s = { expired: false, snap: null, errors: 0, inFlight: false, timer: null, visible: true, selected: "", detail: null, pending: "", busy: false, message: "", last: 0 };

    function headers(json) {
      const h = { Authorization: `Bearer ${token}` };
      if (json) h["Content-Type"] = "application/json";
      return h;
    }

    function banner(text) {
      const b = $("banner");
      b.textContent = text || "";
      b.hidden = !text;
    }

    function stamp() {
      $("refresh").textContent = s.last ? `Last refresh ${new Date(s.last).toLocaleTimeString()}` : "Not loaded yet.";
      $("stale").hidden = !(s.errors > 0 && s.snap);
    }

    function render() {
      const snap = s.snap;
      if (!snap) return;
      $("title").textContent = `Agent dashboard · ${shown(snap.header.project)} / ${shown(snap.header.group)}`;
      renderSummary(doc, $("summary"), snap);
      renderApprovals(doc, $("approvals"), snap.approvals || [], s.selected, pick);
      renderList(doc, $("attention"), snap.attention || [], "Nothing needs attention.", (a) => a.text);
      renderTree(doc, $("tree"), snap);
      renderTasks(doc, $("tasks"), snap);
      renderDetail();
    }

    function schedule() {
      if (s.timer) timers.clear(s.timer);
      s.timer = null;
      if (!s.visible || s.expired) return;
      s.timer = timers.set(refresh, nextDelay(s.errors));
    }

    async function refresh() {
      if (s.inFlight || !s.visible || s.expired) return;
      s.inFlight = true;
      try {
        const r = await fetchFn("/api/snapshot", { headers: headers(false), cache: "no-store" });
        if (r.status === 401) {
          env.forget();
          s.expired = true;
          s.errors += 1;
          banner("This dashboard link has expired. Press open agent status again.");
          stamp();
          return;
        }
        const body = await r.json();
        if (!r.ok || !body.ok) throw new Error(body && body.error ? body.error.code : `HTTP ${r.status}`);
        s.snap = body;
        s.errors = 0;
        s.last = now();
        banner("");
        if (s.selected && !(body.approvals || []).some((a) => a.id === s.selected) && !s.message) {
          s.selected = "";
          s.detail = null;
        }
        render();
      } catch (err) {
        s.errors += 1;
        banner(`Could not refresh (${err && err.message ? err.message : "error"}). Showing the last good view.`);
      } finally {
        s.inFlight = false;
        stamp();
        schedule();
      }
    }

    async function loadDetail(id) {
      const r = await fetchFn(`/api/approvals/${encodeURIComponent(id)}`, { headers: headers(false), cache: "no-store" });
      const body = await r.json();
      if (!r.ok || !body.ok) throw new Error(body && body.error ? body.error.message : `HTTP ${r.status}`);
      return body;
    }

    async function pick(id) {
      s.selected = id;
      s.pending = "";
      s.message = "";
      s.detail = null;
      render();
      try {
        s.detail = await loadDetail(id);
      } catch (err) {
        s.message = `Could not load it: ${err.message}`;
      }
      render();
    }

    function renderDetail() {
      const node = $("detail");
      clear(node);
      node.hidden = !s.selected;
      if (!s.selected) return;
      if (s.message) node.appendChild(el(doc, "p", { cls: "warn", text: s.message, attrs: { role: "status" } }));
      const d = s.detail;
      if (!d) {
        node.appendChild(el(doc, "p", { cls: "note", text: "Loading…" }));
        return;
      }
      const a = d.approval;
      node.appendChild(el(doc, "h3", { text: `${a.task_id} · ${a.kind}` }));
      node.appendChild(el(doc, "p", { cls: "note", text: `Owner ${a.owner} · gate ${a.gate_key} · version ${a.version} · requested ${a.created_at}` }));
      if (a.summary) node.appendChild(el(doc, "p", { text: a.summary }));
      node.appendChild(el(doc, "p", { cls: "note" }, [el(doc, "span", { text: `${a.artifact.name} · SHA-256 ` }), el(doc, "code", { text: a.artifact.sha256 })]));
      if (!d.matches) node.appendChild(el(doc, "p", { cls: "warn", text: "The artifact on disk no longer matches this request. It cannot be approved; the owner must ask again." }));
      node.appendChild(el(doc, "pre", { text: d.preview }));
      const reason = el(doc, "textarea", { attrs: { id: "reason", maxlength: "1000", placeholder: "Reason (optional, shown to the owner)" } });
      const buttons = [];
      const busy = s.busy;
      if (a.status === "pending" && !s.pending) {
        buttons.push(button("Approve…", "primary", busy || !d.matches, () => arm("approve")));
        buttons.push(button("Reject…", "danger", busy, () => arm("reject")));
      } else if (a.status === "pending") {
        buttons.push(button(s.pending === "approve" ? "Confirm approve" : "Confirm reject", s.pending === "approve" ? "primary" : "danger", busy, () => decide(s.pending, reason.value)));
        buttons.push(button("Cancel", "", busy, () => arm("")));
      } else {
        buttons.push(el(doc, "span", { cls: "ok", text: `Decided: ${a.status}` }));
      }
      node.appendChild(reason);
      node.appendChild(el(doc, "div", { cls: "actions" }, buttons));
    }

    function button(label, cls, disabled, fn) {
      const b = el(doc, "button", { text: label, cls, attrs: { type: "button" } });
      b.disabled = Boolean(disabled);
      b.addEventListener("click", fn);
      return b;
    }

    function arm(action) {
      s.pending = action;
      s.message = "";
      renderDetail();
    }

    async function decide(action, reason) {
      if (s.busy || !s.detail) return;
      s.busy = true;
      renderDetail();
      const d = s.detail;
      const body = { decision: action, expectedVersion: d.approval.version, artifactSha256: d.current_sha256, key: randomKey(cryptoObj) };
      if (reason) body.reason = String(reason).slice(0, 1000);
      try {
        const r = await fetchFn(`/api/approvals/${encodeURIComponent(d.approval.id)}/decision`, { method: "POST", headers: headers(true), body: JSON.stringify(body) });
        const out = await r.json();
        if (r.status === 409) {
          s.pending = "";
          s.message = "This approval changed since you opened it. The latest version is shown; review it and choose again.";
          try {
            s.detail = await loadDetail(d.approval.id);
          } catch {
            s.detail = null;
          }
        } else if (!r.ok || !out.ok) {
          s.message = `Not done: ${out && out.error ? out.error.message : `HTTP ${r.status}`}`;
        } else {
          s.pending = "";
          s.detail = { ...d, approval: { ...d.approval, status: out.approval.status, version: out.approval.version } };
          s.message = `Done: ${out.approval.status}. The owner is told through the normal message path.`;
        }
      } catch (err) {
        s.message = `Not done: ${err.message}`;
      } finally {
        s.busy = false;
        renderDetail();
        refresh();
      }
    }

    function visibility(isVisible) {
      s.visible = isVisible;
      if (!isVisible) {
        if (s.timer) timers.clear(s.timer);
        s.timer = null;
        return;
      }
      refresh();
    }

    return { refresh, visibility, pick, decide, arm, state: s, render };
  }

  function boot(win) {
    const doc = win.document;
    const token = takeToken(win.location, win.history, win.sessionStorage);
    const app = App({
      doc,
      token,
      fetchFn: (u, o) => win.fetch(u, o),
      timers: { set: (fn, ms) => win.setTimeout(fn, ms), clear: (t) => win.clearTimeout(t) },
      now: () => Date.now(),
      cryptoObj: win.crypto,
      forget: () => {
        try {
          win.sessionStorage.removeItem(TOKEN_KEY);
        } catch {
          // Nothing stored.
        }
      },
    });
    if (!token) {
      doc.getElementById("banner").textContent = "No access token. Open this page from the open agent status button.";
      doc.getElementById("banner").hidden = false;
      return app;
    }
    doc.addEventListener("visibilitychange", () => app.visibility(doc.visibilityState === "visible"));
    win.addEventListener("pagehide", () => app.visibility(false));
    app.visibility(doc.visibilityState !== "hidden");
    return app;
  }

  const api = { nextDelay, takeToken, App, boot, BACKOFF, TOKEN_KEY };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else if (root && root.document) boot(root);
})(typeof window !== "undefined" ? window : null);
