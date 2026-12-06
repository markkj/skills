"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const faults = require("./faults");

class CliError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra || {};
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// A lock is a directory (mkdir is atomic on local disks) holding an owner
// file: "<pid> <token> <ms>". A live owner is never evicted, however long it
// holds the lock; the caller waits and then fails with `locked`. A dead
// owner's lock is taken over only after the same owner line is read twice,
// and the lock is moved aside before it is deleted, so a newer owner is put
// back rather than removed. A reused pid reads as alive and is waited for.
// Release removes the lock only while it still carries this holder's token.
const held = new Map();

function readOwner(lock) {
  try {
    const text = fs.readFileSync(path.join(lock, "owner"), "utf8");
    const [pid, token, at] = text.trim().split(" ");
    return { text, pid: Number(pid), token: token || "", at: Number(at) || 0 };
  } catch {
    return null;
  }
}

function reclaim(dir, lock, seen) {
  const now2 = readOwner(lock);
  if ((now2 ? now2.text : null) !== (seen ? seen.text : null)) return;
  const aside = path.join(dir, `${path.basename(lock)}.stale-${crypto.randomBytes(6).toString("hex")}`);
  try {
    fs.renameSync(lock, aside);
  } catch {
    return;
  }
  const moved = readOwner(aside);
  if ((moved ? moved.text : null) === (seen ? seen.text : null)) {
    fs.rmSync(aside, { recursive: true, force: true });
    return;
  }
  // Another process took the lock between the check and the move: give it back.
  try {
    fs.renameSync(aside, lock);
  } catch {
    fs.rmSync(aside, { recursive: true, force: true });
  }
}

function acquire(dir, name, timeoutMs) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, name);
  if (held.has(lock)) throw new CliError("lock_nested", `${name} is already held by this process`);
  const token = crypto.randomBytes(12).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let wait = 5;
  for (;;) {
    let made = false;
    try {
      fs.mkdirSync(lock);
      made = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    if (made) {
      try {
        fs.writeFileSync(path.join(lock, "owner"), `${process.pid} ${token} ${Date.now()}\n`);
      } catch (err) {
        fs.rmSync(lock, { recursive: true, force: true });
        throw err;
      }
      held.set(lock, token);
      return { lock, token };
    }
    const owner = readOwner(lock);
    if (owner && owner.pid && !pidAlive(owner.pid)) {
      reclaim(dir, lock, owner);
      continue;
    }
    if (!owner) {
      // The owner file is written right after mkdir. Give that writer time
      // before judging the lock abandoned.
      let age = 0;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch {
        continue;
      }
      if (age > 10000) {
        reclaim(dir, lock, null);
        continue;
      }
    }
    if (Date.now() > deadline) throw new CliError("locked", `group is locked: ${lock}`, owner ? { owner_pid: owner.pid } : {});
    sleepMs(wait);
    wait = Math.min(wait * 2, 100);
  }
}

function release({ lock, token }) {
  held.delete(lock);
  const owner = readOwner(lock);
  if (!owner || owner.token !== token) return;
  const aside = `${lock}.rel-${token}`;
  try {
    fs.renameSync(lock, aside);
    fs.rmSync(aside, { recursive: true, force: true });
  } catch {
    // Already moved by a reclaim that judged this process dead.
  }
}

function withLock(dir, fn, { timeoutMs = 10000, name = ".lock" } = {}) {
  const h = acquire(dir, name, timeoutMs);
  try {
    return fn();
  } finally {
    release(h);
  }
}

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Some file systems refuse fsync on a directory; the rename is still atomic.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The temp name is random and created exclusively, so two writers never
// share one. A failure before the rename leaves the old file whole.
function writeAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let renamed = false;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    faults.hit("write.before_rename", { file });
    fs.renameSync(tmp, file);
    renamed = true;
    faults.hit("write.after_rename", { file });
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
  fsyncDir(dir);
}

function writeJson(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file, code = "corrupt_state") {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError(code, `cannot parse ${file}; it was left as it is`);
  }
}

function now() {
  return new Date().toISOString();
}

module.exports = { CliError, withLock, writeAtomic, writeJson, readJson, now, sleepMs, pidAlive };
