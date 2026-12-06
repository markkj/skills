"use strict";

// Crash points for tests only. A test running in the same Node process arms a
// point; nothing in the environment or on disk can arm one, so a production
// run has no switch that stops it half way.
const armed = new Map();

function arm(name, fn) {
  armed.set(name, fn || (() => {
    throw new Error(`fault injected: ${name}`);
  }));
}

function disarm(name) {
  if (name === undefined) armed.clear();
  else armed.delete(name);
}

function hit(name, info) {
  const fn = armed.get(name);
  if (fn) fn(info);
}

module.exports = { arm, disarm, hit };
