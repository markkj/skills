#!/usr/bin/env node
"use strict";

const path = require("path");
const { CliError } = require("./store");
const state = require("./state");
const checkpoint = require("./checkpoint");

const BOOLEAN = new Set(["done", "dry-run", "compact", "pending", "json", "all", "no-open", "clean"]);

function parse(argv) {
  const words = [];
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      words.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (BOOLEAN.has(a.slice(2))) {
      args[a.slice(2)] = true;
    } else {
      if (i + 1 >= argv.length) throw new CliError("bad_args", `${a} needs a value`);
      args[a.slice(2)] = argv[++i];
    }
  }
  return { words, args };
}

const USAGE = `agent-tmux <command> [--group <path>] [--as <member>]

  init --project <name> [--manager-id manager] [--cwd <dir>]
  member add --id <id> [--role worker|setup] [--cwd <dir>] [--skills a,b]
  member set --id <id> [--session-state idle|busy|unavailable] [--session-id] [--window] [--cwd]
  task register --task <id> --worker <id> [--title] [--depends-on a,b] [--skills a,b] [--mode] [--instructions] [--priority] [--work-id]
  task bind-ledger --task <id> --path <task-*.md>
  task update --task <id> --status <state> [--summary] [--expected-revision N]
  task retry --task <id>
  task drop --task <id> --reason <text>  close a task as not done, with its open child tasks
  task approve --task <id> --as human   record that the human said yes to a child task, in the child's window
  task close --task <id>          archive a Completed task; retire its worker when it has no live task
  task brief --task <id> --artifact <file>
  task handoff --task <id> --artifact <file> [--done]
  task get --task <id>
  status [--compact] [--all]      closed tasks are hidden unless --all
  child create --id <member> --task <id> --parent-task <your task> --brief <group>/workers/<member>-brief.md
               [--title] [--skills a,b] [--mode] [--instructions] [--priority] [--depends-on a,b] [--cwd]
                                  start a child worker on part of your Running task (checks the limits)
  limits set [--depth N] [--members N] [--children N]
  view [--member <id>] [--out <file>]
                                  write a read-only HTML status page; changes no group file
  start [--no-open]               open or recover the group's tmux windows
  start --adopt-session <id> [--wait-pid <pid>]
                                  move a running Claude conversation into the Manager window
  open --id <member>              open one member's window
  recover [--dry-run]
  checkpoint [--clean]
  send --to <id|parent|manager> --type <type> [--task] [--reply-to <message-id>] [--body | --artifact]
  broadcast --to <a,b|all> --type <type> [--task] [--body | --artifact]
  ack --message-id <id>
  inbox [--for <id>] [--pending] [--compact]
  deliver [--for <id>]            try to deliver queued messages now
  hook stop|prompt|session-start  (called by plugin hooks)

Every mutation accepts --key <id> so a retried call is not applied twice.
Group defaults to $AGENT_TMUX_GROUP; actor defaults to $AGENT_TMUX_ID.`;

function main(argv) {
  const { words, args } = parse(argv);
  const [cmd, sub] = words;
  if (!cmd || cmd === "help" || args.help) return { usage: USAGE };
  if (cmd === "hook") return require("./hook").run(sub, args);

  const groupArg = args.group || process.env.AGENT_TMUX_GROUP;
  if (!groupArg) throw new CliError("no_group", "give --group <path> or set AGENT_TMUX_GROUP");
  const group = path.resolve(groupArg);
  const actor = args.as || process.env.AGENT_TMUX_ID || "";
  const after = (s) => checkpoint.write(group, s);

  switch (cmd) {
    case "init":
      return state.init(group, { project: args.project, managerId: args["manager-id"], cwd: args.cwd, actor });
    case "member":
      if (sub === "add") return state.memberAdd(group, actor, args, after);
      if (sub === "set") return state.memberSet(group, actor, args, after);
      break;
    case "task":
      switch (sub) {
        case "register":
          return state.register(group, actor, args, after);
        case "bind-ledger":
          return state.bindLedger(group, actor, args, after);
        case "update":
          return state.update(group, actor, args, after);
        case "retry":
          return state.retry(group, actor, args, after);
        case "drop":
          return require("./close").drop(group, actor, args, after);
        case "approve":
          return state.approve(group, actor, args, after);
        case "close":
          return require("./close").close(group, actor, args, after);
        case "brief":
          return state.setPath(group, actor, args, "brief", after);
        case "handoff": {
          const result = state.setPath(group, actor, args, "handoff", after);
          // A finished handoff tells the manager without a human relay.
          if (args.done && result.changed) {
            const s = state.read(group);
            require("./messages").send(group, actor, {
              to: state.parentWorker(s, s.tasks[args.task]),
              type: "task-done",
              task: args.task,
              artifact: result.task.handoff,
              key: `done-${args.task}-${result.task.revision}`,
            });
          }
          return result;
        }
        case "get": {
          const s = state.read(group);
          return { changed: false, task: state.taskOf(s, args.task) };
        }
        default:
          break;
      }
      break;
    case "child":
      if (sub === "create") {
        const r = state.childCreate(group, actor, args, after);
        // Sent on a repeat too, so a send lost after create is retried; the key dedupes it.
        const s = state.read(group);
        require("./messages").send(group, "system", { to: s.manager, type: "child-started", task: r.task.id, body: `${actor} started ${r.member.id} on ${r.task.id}`, key: `child-started-${r.task.id}` });
        return r;
      }
      break;
    case "limits":
      if (sub === "set") return state.limitsSet(group, actor, args, after);
      break;
    case "view":
      return require("./view").run(group, args);
    case "status": {
      const s = state.read(group);
      const pending = checkpoint.pendingMessages(group);
      const tasks = Object.values(s.tasks);
      return {
        changed: false,
        revision: s.revision,
        group: s.group.name,
        runtime: require("./paths").runtime(group),
        tasks: tasks.filter((t) => args.all || !t.closed).map((t) => state.compactTask(s, t)),
        done: tasks.filter((t) => t.closed).length,
        members: Object.values(s.members).map((m) => state.compactMember(s, m)),
        limits: state.limitsOf(s),
        pending_messages: pending.length,
      };
    }
    case "start":
      return require("./recover").start(group, actor, args);
    case "open":
      return require("./recover").open(group, actor, args);
    case "recover":
      return require("./recover").recover(group, actor, args);
    case "checkpoint": {
      const s = state.read(group);
      const m = checkpoint.write(group, s, { clean_shutdown: Boolean(args.clean) });
      return { changed: true, revision: s.revision, written: m.written };
    }
    case "send":
      return require("./messages").send(group, actor, args);
    case "broadcast":
      return require("./messages").broadcast(group, actor, args);
    case "ack":
      return require("./messages").ack(group, actor, args);
    case "inbox":
      return require("./messages").inbox(group, actor, args);
    case "deliver":
      return require("./messages").deliverAll(group, args.for);
    default:
      break;
  }
  throw new CliError("bad_command", `unknown command: ${words.join(" ")}\n\n${USAGE}`);
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

try {
  const result = main(process.argv.slice(2));
  if (result && result.usage) {
    process.stdout.write(`${result.usage}\n`);
  } else if (result && result.text !== undefined) {
    process.stdout.write(result.text);
  } else {
    output({ ok: true, ...result });
  }
} catch (err) {
  if (err instanceof CliError) {
    output({ ok: false, error: { code: err.code, message: err.message, ...err.extra } });
    process.exit(1);
  }
  output({ ok: false, error: { code: "internal", message: String(err && err.stack ? err.stack : err) } });
  process.exit(2);
}
