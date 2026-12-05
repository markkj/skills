"use strict";

const fs = require("fs");
const path = require("path");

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

// mkdir is atomic on local disks, so the lock is a directory. A lock whose
// owner process is gone is taken over; a live owner is waited for.
function withLock(dir, fn, { timeoutMs = 10000, name = ".lock" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, name);
  const owner = path.join(lock, "owner");
  const deadline = Date.now() + timeoutMs;
  let wait = 5;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(owner, `${process.pid} ${Date.now()}\n`);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const [pid, at] = fs.readFileSync(owner, "utf8").trim().split(" ").map(Number);
        stale = !pidAlive(pid) || Date.now() - at > 60000;
      } catch {
        // The owner file is written right after mkdir; give it a moment.
        try {
          stale = Date.now() - fs.statSync(lock).mtimeMs > 2000;
        } catch {
          continue;
        }
      }
      if (stale) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new CliError("locked", `group is locked: ${lock}`);
      sleepMs(wait);
      wait = Math.min(wait * 2, 100);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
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

function writeAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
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

module.exports = { CliError, withLock, writeAtomic, writeJson, readJson, now, sleepMs };
