"use strict";

const { CliError } = require("./store");
const state = require("./state");
const faults = require("./faults");

const BATCH = 20;

// Sends what a committed state change promised to send. The event and the
// change that made it were written together; here the message is created
// with the event's stable key, then the event is removed, each step under its
// own lock and never with the state lock held during the send. A crash
// before the send leaves the event to retry; a crash after it makes the
// retry a keyed repeat, so at most one message exists.
function drain(group, { max = BATCH } = {}) {
  let s;
  try {
    s = state.read(group);
  } catch (err) {
    if (err instanceof CliError) return { sent: 0, failed: 0, left: 0, error: err.code };
    throw err;
  }
  const events = Object.values(s.outbox).sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1));
  const batch = events.slice(0, max);
  let sent = 0;
  let failed = 0;
  const messages = require("./messages");
  for (const ev of batch) {
    let ok = false;
    let error = "";
    try {
      const r = messages.send(group, ev.from, { to: ev.to, type: ev.type, task: ev.task || undefined, body: ev.body || undefined, artifact: ev.artifact || undefined, key: ev.key });
      ok = Boolean(r && r.message);
    } catch (err) {
      error = err instanceof CliError ? err.code : String(err && err.message ? err.message : err).slice(0, 200);
    }
    faults.hit("outbox.after_send", { id: ev.id, ok });
    state.mutate(group, "system", "", (st) => {
      const cur = st.outbox && st.outbox[ev.id];
      if (!cur || cur.created_at !== ev.created_at) return { changed: false };
      if (ok) delete st.outbox[ev.id];
      else {
        cur.attempts = (cur.attempts || 0) + 1;
        cur.last_error = error;
      }
      return { changed: true };
    });
    if (ok) sent++;
    else failed++;
  }
  return { sent, failed, left: events.length - sent };
}

function pending(s) {
  return Object.values(s.outbox).map((e) => ({ id: e.id, to: e.to, type: e.type, task: e.task || "", attempts: e.attempts || 0, last_error: e.last_error || "" }));
}

module.exports = { drain, pending, BATCH };
