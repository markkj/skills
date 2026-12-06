import type { Engine, Register } from "claude-code";

type Row = { session?: string; task_id?: string; action?: string };

let task = "";
let action = "";
let configDir: string | undefined;

// Same folder hooks/record-turn.js writes to.
async function findConfig($: Engine) {
  const own = await $.env.get("MARKKJ_CONFIG_DIR");
  if (own) return own;
  const xdg = await $.env.get("XDG_CONFIG_HOME");
  if (xdg) return `${xdg}/markkj-skills`;
  const home = await $.env.get("HOME");
  return home ? `${home}/.config/markkj-skills` : "";
}

// The ledger is the one source of task and action, so the band and the
// report never disagree. It holds this session's state as of its last turn.
async function refresh($: Engine) {
  if (configDir === undefined) configDir = await findConfig($);
  if (!configDir) return;
  const session = await $.session.id();
  let text: unknown;
  try {
    text = await $.fs.read(`${configDir}/usage.jsonl`);
  } catch {
    return;
  }
  if (typeof text !== "string") return;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(session)) continue;
    try {
      const row = JSON.parse(lines[i]) as Row;
      if (row.session !== session) continue;
      task = row.task_id ?? "";
      action = row.action ?? "";
      return;
    } catch {
      continue;
    }
  }
}

// `open` on macOS, `xdg-open` on Linux. A terminal link is not enough:
// VS Code's terminal does not open file:// links.
async function openFile($: Engine, path: string) {
  for (const cmd of ["open", "xdg-open"]) {
    try {
      const { exitCode } = await $.process.run([cmd, path]);
      if (exitCode === 0) return;
    } catch {
      // Not on this system; try the next one.
    }
  }
  $.ui.toast(`Could not open ${path}`);
}

async function openReport($: Engine) {
  if (configDir === undefined) configDir = await findConfig($);
  const path = configDir ? `${configDir}/report.html` : "";
  if (!path || !(await $.fs.exists(path))) {
    $.ui.toast("No report yet. Finish a turn first.");
    return;
  }
  await openFile($, path);
}

type Group = { dir: string; member: string; bin: string };
type ViewResult = { ok?: boolean; path?: string; url?: string; count?: number; error?: { code?: string; message?: string; path?: string } };

// agent-tmux sets these on every window it opens. Outside a group they are
// unset and the status button stays hidden.
async function findGroup($: Engine): Promise<Group | null> {
  const dir = await $.env.get("AGENT_TMUX_GROUP");
  if (!dir) return null;
  return { dir, member: (await $.env.get("AGENT_TMUX_ID")) || "", bin: (await $.env.get("AGENT_TMUX_BIN")) || "" };
}

async function runCli($: Engine, group: Group, args: string[]): Promise<{ result: ViewResult | null; why: string }> {
  const argv = [group.bin, ...args, "--group", group.dir, ...(group.member ? ["--member", group.member] : [])];
  let out: { exitCode: number; stdout: string; stderr: string };
  try {
    out = await $.process.run(argv);
  } catch {
    return { result: null, why: `could not run ${group.bin}` };
  }
  try {
    return { result: JSON.parse(out.stdout.trim().split("\n").pop() || "") as ViewResult, why: "" };
  } catch {
    const why = (out.stderr || "").split("\n")[0];
    return { result: null, why: `agent-tmux exited ${out.exitCode}${why ? `: ${why}` : ""}` };
  }
}

// Opens the live dashboard: a local server for this group that shows state
// and lets the human decide pending approvals. If it cannot start, the
// read-only page opens instead and says so. No prompt, no model call.
async function openDashboard($: Engine, group: Group) {
  if (!group.bin) {
    $.ui.toast("Agent status: agent-tmux CLI not found (AGENT_TMUX_BIN unset)");
    return;
  }
  const { result, why } = await runCli($, group, ["dashboard", "--no-open"]);
  if (result && result.ok && result.url) {
    await openFile($, result.url);
    return;
  }
  const err = (result && result.error) || {};
  $.ui.toast(`Live dashboard unavailable (${err.code || why || "error"}); opening the read-only page`);
  await openStatus($, group);
}

// Runs the read-only `agent-tmux view`; no prompt, no model call.
async function openStatus($: Engine, group: Group) {
  if (!group.bin) {
    $.ui.toast("Agent status: agent-tmux CLI not found (AGENT_TMUX_BIN unset)");
    return;
  }
  const argv = [group.bin, "view", "--group", group.dir, ...(group.member ? ["--member", group.member] : [])];
  let out: { exitCode: number; stdout: string; stderr: string };
  try {
    out = await $.process.run(argv);
  } catch {
    $.ui.toast(`Agent status: could not run ${group.bin}`);
    return;
  }
  let result: ViewResult;
  try {
    result = JSON.parse(out.stdout.trim().split("\n").pop() || "") as ViewResult;
  } catch {
    const why = (out.stderr || "").split("\n")[0];
    $.ui.toast(`Agent status: agent-tmux exited ${out.exitCode}${why ? `: ${why}` : ""}`);
    return;
  }
  if (result.ok && result.path) {
    await openFile($, result.path);
    return;
  }
  const err = result.error || {};
  $.ui.toast(`Agent status: ${err.code || "error"}: ${err.message || "unknown"}`);
  if (err.path) await openFile($, err.path);
}

// The number of pending approvals, read once per turn boundary. It may be a
// turn old; the dashboard is the live view.
let approvalsWaiting = 0;
let group: Group | null | undefined;

async function groupNow($: Engine): Promise<Group | null> {
  if (group === undefined) group = await findGroup($).catch(() => null);
  return group;
}

async function countApprovals($: Engine, group: Group | null | undefined) {
  if (!group || !group.bin) return;
  const argv = [group.bin, "approval", "list", "--pending", "--group", group.dir];
  try {
    const out = await $.process.run(argv);
    const r = JSON.parse(out.stdout.trim().split("\n").pop() || "") as ViewResult;
    if (r.ok && typeof r.count === "number") approvalsWaiting = r.count;
  } catch {
    // Keep the last count.
  }
}

export const register: Register = (on, options) => {
  const tracking = (options as { track_turns?: boolean }).track_turns !== false;
  let loaded = false;

  // The Stop hook writes the row after the turn ends, so read again when the
  // next prompt starts as well.
  on("turn.complete", async ($, event, next) => {
    const result = await next(event);
    if (tracking) await refresh($).catch(() => undefined);
    await countApprovals($, await groupNow($)).catch(() => undefined);
    return result;
  }).catch((_$, event, next) => next(event));

  on("prompt.submit", async ($, event, next) => {
    if (tracking) await refresh($).catch(() => undefined);
    await countApprovals($, await groupNow($)).catch(() => undefined);
    return next(event);
  }).catch((_$, event, next) => next(event));

  on("ui.render", { component: "AbovePrompt" }, async ($, event, next) => {
    const below = await next(event).catch(() => undefined);
    const g = await groupNow($);
    if (!tracking && !g) return below;
    if (tracking && !loaded) {
      loaded = true;
      await refresh($).catch(() => undefined);
    }
    const { Box, Text, Button } = $.ui.resolve(event);
    const where = [task || "no task", action || "other"].join(" · ");
    const mine = (
      <Box>
        <Text>markkj · {tracking ? `${where} · ` : ""}</Text>
        {tracking && <Button key="open-report" label="open report" onPress={() => openReport($)} />}
        {tracking && g && <Text> </Text>}
        {g && <Button key="open-agent-status" label="open agent status" onPress={() => openDashboard($, g)} />}
        {g && <Text> </Text>}
        {g && <Button key="open-static-status" label="static view" onPress={() => openStatus($, g)} />}
        {g && approvalsWaiting > 0 && <Text>{` · ${approvalsWaiting} approval${approvalsWaiting === 1 ? "" : "s"}`}</Text>}
      </Box>
    );
    if (!below) return mine;
    return (
      <Box>
        {mine}
        {below}
      </Box>
    );
  }).catch((_$, event, next) => next(event));
};
