#!/usr/bin/env node
"use strict";

// Turns raw V8 coverage (NODE_V8_COVERAGE) from every Node process a test
// run started into line, branch and function percentages per file, then
// checks the thresholds. Same method as c8 / v8-to-istanbul: a branch is a
// block range below a function's own range, a function is a function range,
// and a line counts as run when the innermost range around its first
// character ran. Results from all processes are merged: covered anywhere is
// covered. Blank and comment-only lines are not counted.
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const [rawDir, libDir, outFile] = process.argv.slice(2);
if (!rawDir || !libDir) {
  console.error("usage: coverage-report.js <NODE_V8_COVERAGE dir> <agent-tmux-lib dir> [summary.json]");
  process.exit(2);
}
const lib = path.resolve(libDir);

const GROUPS = {
  new: { files: ["approvals.js", "outbox.js", "dashboard.js", "faults.js", "dashboard-ui/app.js"], lines: 90, branches: 85, functions: 90, each: true },
  changed: { files: ["messages.js", "state.js", "store.js", "hook.js", "view.js", "cli.js"], lines: 85, branches: 80, functions: 85, each: false },
  other: { files: ["recover.js", "checkpoint.js", "tmux.js", "close.js", "paths.js"] },
};

const byUrl = new Map();
for (const name of fs.readdirSync(rawDir)) {
  if (!name.endsWith(".json")) continue;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(rawDir, name), "utf8"));
  } catch {
    continue;
  }
  for (const script of data.result || []) {
    if (!script.url.startsWith(pathToFileURL(lib).href)) continue;
    if (!byUrl.has(script.url)) byUrl.set(script.url, []);
    byUrl.get(script.url).push(script.functions);
  }
}

// Count at an offset in one process: the innermost range that holds it.
function countAt(funcs, start, end) {
  let best = null;
  for (const f of funcs) {
    for (const r of f.ranges) {
      if (r.startOffset <= start && end <= r.endOffset && (!best || r.endOffset - r.startOffset <= best.endOffset - best.startOffset)) best = r;
    }
  }
  return best ? best.count : 0;
}

function analyse(rel) {
  const file = path.join(lib, rel);
  const src = fs.readFileSync(file, "utf8");
  const runs = byUrl.get(pathToFileURL(file).href) || [];
  const fnKeys = new Map();
  const brKeys = new Map();
  for (const funcs of runs) {
    for (const f of funcs) {
      const [head, ...blocks] = f.ranges;
      if (head.startOffset > 0 || head.endOffset < src.length) fnKeys.set(`${head.startOffset}-${head.endOffset}`, [head.startOffset, head.endOffset]);
      for (const b of blocks) brKeys.set(`${b.startOffset}-${b.endOffset}`, [b.startOffset, b.endOffset]);
    }
  }
  const covered = ([s, e]) => runs.some((funcs) => countAt(funcs, s, e) > 0);
  const fns = [...fnKeys.values()];
  const brs = [...brKeys.values()];
  const lineStats = { total: 0, hit: 0, missed: [] };
  let offset = 0;
  let inBlockComment = false;
  src.split("\n").forEach((line, i) => {
    const trimmed = line.trim();
    const lead = line.length - line.trimStart().length;
    const at = offset + lead;
    offset += line.length + 1;
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      return;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      return;
    }
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#!")) return;
    lineStats.total++;
    if (runs.length && covered([at, at + 1])) lineStats.hit++;
    else lineStats.missed.push(i + 1);
  });
  const fnHit = fns.filter(covered).length;
  const brHit = brs.filter(covered).length;
  const lineOf = (off) => src.slice(0, off).split("\n").length;
  const missedBranches = brs.filter((b) => !covered(b)).map(([s]) => `${lineOf(s)}: ${src.slice(s, s + 50).replace(/\s+/g, " ")}`);
  return {
    file: rel,
    loaded: runs.length > 0,
    lines: { total: lineStats.total, hit: lineStats.hit },
    branches: { total: brs.length, hit: brHit },
    functions: { total: fns.length + (runs.length ? 0 : 1), hit: fnHit },
    missed_lines: lineStats.missed,
    missed_branches: missedBranches,
  };
}

const pct = (x) => (x.total ? (100 * x.hit) / x.total : 100);
const sum = (rows, k) => rows.reduce((a, r) => ({ total: a.total + r[k].total, hit: a.hit + r[k].hit }), { total: 0, hit: 0 });
const fmt = (x) => `${pct(x).toFixed(1).padStart(5)}% (${x.hit}/${x.total})`;

let failed = false;
const report = { groups: {} };
const lines = [];
lines.push(`${"file".padEnd(24)} ${"lines".padEnd(20)} ${"branches".padEnd(20)} functions`);
for (const [name, g] of Object.entries(GROUPS)) {
  const rows = g.files.map(analyse);
  const agg = { lines: sum(rows, "lines"), branches: sum(rows, "branches"), functions: sum(rows, "functions") };
  const problems = [];
  const check = (label, stats) => {
    if (g.lines === undefined) return;
    for (const k of ["lines", "branches", "functions"]) {
      if (pct(stats[k]) < g[k]) problems.push(`${label} ${k} ${pct(stats[k]).toFixed(1)}% < ${g[k]}%`);
    }
  };
  for (const r of rows) {
    lines.push(`${r.file.padEnd(24)} ${fmt(r.lines).padEnd(20)} ${fmt(r.branches).padEnd(20)} ${fmt(r.functions)}`);
    if (g.each) check(r.file, r);
  }
  lines.push(`${`[${name}]`.padEnd(24)} ${fmt(agg.lines).padEnd(20)} ${fmt(agg.branches).padEnd(20)} ${fmt(agg.functions)}`);
  if (!g.each) check(`[${name}]`, agg);
  lines.push("");
  if (problems.length) failed = true;
  report.groups[name] = { thresholds: g.lines === undefined ? null : { lines: g.lines, branches: g.branches, functions: g.functions, per_file: g.each }, files: rows, aggregate: agg, problems };
}
const problems = Object.values(report.groups).flatMap((g) => g.problems);
lines.push(problems.length ? `FAIL\n  ${problems.join("\n  ")}` : "PASS: every threshold met");
console.log(lines.join("\n"));
if (outFile) fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
process.exit(failed ? 1 : 0);
