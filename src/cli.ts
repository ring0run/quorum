#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { renderTemplateYaml, type QuorumTemplateName, type SeatHarness } from "./config.js";
import { QuorumOrchestrator } from "./orchestrator.js";
import { listSwarmStates } from "./state.js";

function usage(): void {
  console.log(`quorum - Multi-model AI agent swarms on @vercel/board + isolated Ring0 microVM stacks

Usage:
  quorum init [--template math-lab|code-council|optimizer-swarm|smoke] [--out quorum.yaml]
  quorum prepare [--harnesses claude,codex,pi] [--region us-east] [--json]
  quorum up [-f quorum.yaml] [--no-cache] [--json]
  quorum list [--json]
  quorum status [name] [--json]
  quorum watch [name] [--interval 3] [--once] [--until-done]
  quorum read [name] <channel|thread-id>
  quorum post [name] <channel> <message> [--as <profile>] [--reply <id>]
  quorum task [name] <channel> <text> [--label k=v]... [--needs <id>]... [--for <seat>]
  quorum reopen [name] <task-id>
  quorum logs [name] <seat|board> [--lines 80]
  quorum fork [name] --as <new-name> [--mode live|disk] [--json]
  quorum sleep [name]
  quorum wake [name]
  quorum receipts [name] [--json]
  quorum export [name] --branch <branch> [--out ./quorum-export]
  quorum down [name]

Global options:
  --state-dir <dir>   Directory for swarm state files (default: ./.quorum or $QUORUM_STATE_DIR)
  --json              Machine-readable JSON output
`);
}

function takeFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  args.splice(idx, 2);
  return val;
}

function takeFlags(args: string[], flag: string): string[] {
  const out: string[] = [];
  while (true) {
    const v = takeFlag(args, flag);
    if (v === undefined) break;
    out.push(v);
  }
  return out;
}

function takeBool(args: string[], flag: string): boolean {
  const idx = args.indexOf(flag);
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    usage();
    return;
  }

  const jsonOut = takeBool(args, "--json");
  const stateDirFlag = takeFlag(args, "--state-dir");
  if (stateDirFlag) {
    process.env.QUORUM_STATE_DIR = path.resolve(stateDirFlag);
  }

  if (cmd === "init") {
    const template = (takeFlag(args, "--template") || "math-lab") as QuorumTemplateName;
    const validTemplates = new Set<QuorumTemplateName>([
      "math-lab",
      "code-council",
      "optimizer-swarm",
      "smoke",
    ]);
    if (!validTemplates.has(template)) {
      throw new Error(
        `Unknown template '${template}'. Expected one of: math-lab, code-council, optimizer-swarm, smoke`,
      );
    }
    const outFile = takeFlag(args, "--out") || "quorum.yaml";
    const abs = path.resolve(outFile);
    if (fs.existsSync(abs) && !takeBool(args, "--force")) {
      throw new Error(`${outFile} already exists (pass --force to overwrite)`);
    }
    fs.writeFileSync(abs, renderTemplateYaml(template), "utf8");
    console.log(`Created ${outFile} from template '${template}'.`);
    return;
  }

  if (cmd === "list") {
    const states = listSwarmStates();
    if (jsonOut) {
      console.log(JSON.stringify(states, null, 2));
      return;
    }
    if (states.length === 0) {
      console.log("No active Quorum swarms in .quorum/.");
      return;
    }
    for (const s of states) {
      console.log(
        `${s.name}  stack=${s.stackId}  seats=${s.seats.map((x) => x.name).join(",")}  inspect=${s.inspectPreviewUrl}`,
      );
    }
    return;
  }

  const orch = new QuorumOrchestrator();

  if (cmd === "prepare") {
    const region = takeFlag(args, "--region");
    const rawHarnesses = takeFlag(args, "--harnesses");
    const harnesses = rawHarnesses
      ? (rawHarnesses
          .split(",")
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean) as SeatHarness[])
      : undefined;
    const snap = await orch.prepare({ region, harnesses });
    if (jsonOut) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    console.log(`\nPrepared zero-secret Quorum snapshot:`);
    console.log(`  Snapshot ID:  ${snap.snapshotId}`);
    console.log(`  Harnesses:    ${snap.harnesses.join(", ")}`);
    console.log(`  Cached at:    .quorum/cache/snapshot.json (used automatically by \`quorum up\`)`);
    return;
  }

  if (cmd === "up") {
    const noCache = takeBool(args, "--no-cache");
    const file = takeFlag(args, "-f") || takeFlag(args, "--file") || args[0] || "quorum.yaml";
    const state = await orch.up(file, undefined, { useCachedSnapshot: !noCache });
    if (jsonOut) {
      console.log(JSON.stringify(state, null, 2));
      return;
    }
    console.log(`\nQuorum swarm '${state.name}' is LIVE`);
    console.log(`  Stack ID:       ${state.stackId}`);
    console.log(`  Board VM:       ${state.boardSandboxId} (board.internal:${state.boardPort}, outbound=deny)`);
    console.log(`  Seats:          ${state.seats.map((s) => `${s.name} (${s.sandboxId})`).join(", ")}`);
    console.log(`  Inspector UI:   ${state.inspectPreviewUrl}`);
    return;
  }

  if (cmd === "status") {
    const name = args[0];
    const st = await orch.status(name);
    console.log(JSON.stringify(st, null, 2));
    return;
  }

  if (cmd === "watch") {
    const intervalSecs = Number(takeFlag(args, "--interval") || "3");
    const once = takeBool(args, "--once");
    const untilDone = takeBool(args, "--until-done");
    const name = args[0];
    const ac = new AbortController();
    const onSig = () => ac.abort();
    process.on("SIGINT", onSig);
    process.on("SIGTERM", onSig);
    try {
      await orch.watch(name, {
        intervalSecs,
        once,
        untilDone,
        signal: ac.signal,
        onUpdate: (summary) => {
          if (process.stdout.isTTY && !once) {
            process.stdout.write("\x1b[2J\x1b[H");
          }
          console.log(`[${new Date().toISOString()}]\n${summary.text}\n`);
        },
      });
    } finally {
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
    }
    return;
  }

  if (cmd === "read") {
    const [a, b] = args;
    const name = b ? a : undefined;
    const target = b || a || "general";
    console.log(await orch.readChannel(name, target));
    return;
  }

  if (cmd === "post") {
    const asProfile = takeFlag(args, "--as");
    const replyTo = takeFlag(args, "--reply");
    let name: string | undefined;
    let channel: string;
    let message: string;
    if (replyTo) {
      if (args.length >= 3) {
        [name, , message] = args;
      } else if (args.length === 2) {
        [name, message] = args;
      } else {
        message = args[0] || "";
      }
      channel = "general";
    } else if (args.length >= 3) {
      [name, channel, message] = args;
    } else {
      [channel, message] = args;
    }
    if (!message) throw new Error("Message text is required");
    const out = await orch.post({ name, channel, message, asProfile, replyTo });
    console.log(out);
    return;
  }

  if (cmd === "task") {
    const labels = takeFlags(args, "--label");
    const needs = takeFlags(args, "--needs");
    const assignTo = takeFlag(args, "--for");
    let name: string | undefined;
    let channel: string;
    let text: string;
    if (args.length >= 3) {
      [name, channel, text] = args;
    } else {
      [channel, text] = args;
    }
    if (!channel || !text) throw new Error("Usage: quorum task [name] <channel> <text>");
    const id = await orch.createTask({ name, channel, text, labels, needs, assignTo });
    console.log(id);
    return;
  }

  if (cmd === "reopen") {
    const [a, b] = args;
    const name = b ? a : undefined;
    const taskId = b || a;
    if (!taskId) throw new Error("Usage: quorum reopen [name] <task-id>");
    console.log(await orch.reopenTask(name, taskId));
    return;
  }

  if (cmd === "logs") {
    const lines = Number(takeFlag(args, "--lines") || "80");
    const [a, b] = args;
    const name = b ? a : undefined;
    const seat = b || a;
    if (!seat) throw new Error("Usage: quorum logs [name] <seat|board>");
    console.log(await orch.logs(name, seat, lines));
    return;
  }

  if (cmd === "fork") {
    const newName = takeFlag(args, "--as");
    const rawMode = (takeFlag(args, "--mode") || "live").toLowerCase();
    const mode = rawMode === "disk" ? "disk_only" : "live_ram_and_disk";
    if (!newName) throw new Error("Usage: quorum fork [name] --as <new-name> [--mode live|disk]");
    const forked = await orch.fork(args[0], newName, mode);
    if (jsonOut) {
      console.log(JSON.stringify(forked, null, 2));
      return;
    }
    console.log(`Forked swarm '${forked.parentSwarm}' -> '${forked.name}'`);
    console.log(`  Child Stack:    ${forked.stackId}`);
    console.log(`  Child Board:    ${forked.boardSandboxId}`);
    console.log(`  Inspector UI:   ${forked.inspectPreviewUrl}`);
    return;
  }

  if (cmd === "sleep") {
    const state = await orch.sleep(args[0]);
    console.log(`Swarm '${state.name}' (${state.stackId}) hibernated (RAM and workspaces preserved).`);
    return;
  }

  if (cmd === "wake") {
    const state = await orch.wake(args[0]);
    console.log(`Swarm '${state.name}' (${state.stackId}) woke cleanly.`);
    console.log(`  Inspector UI:   ${state.inspectPreviewUrl}`);
    return;
  }

  if (cmd === "receipts") {
    const rcpts = await orch.receipts(args[0]);
    if (jsonOut) {
      console.log(JSON.stringify(rcpts, null, 2));
      return;
    }
    for (const r of rcpts) {
      console.log(
        `${r.seatName.padEnd(18)} ${r.verified ? "VERIFIED" : "INVALID "}  outbound=${r.outboundMode.padEnd(5)}  observed=[${r.observedDomains.join(",")}]  blocked=[${r.blockedDomains.join(",")}]  receipt=${r.receiptId}`,
      );
    }
    return;
  }

  if (cmd === "export") {
    const branch = takeFlag(args, "--branch");
    const outDir = takeFlag(args, "--out") || "./quorum-export";
    if (!branch) throw new Error("Usage: quorum export [name] --branch <branch> [--out <dir>]");
    const res = await orch.exportBranch({ name: args[0], branch, outDir });
    console.log(`Exported branch '${res.branch}' and ${res.receipts.length} verified receipts to ${res.outDir}`);
    return;
  }

  if (cmd === "down") {
    const state = await orch.down(args[0]);
    console.log(`Destroyed Quorum swarm '${state.name}' (${state.stackId}).`);
    return;
  }

  throw new Error(`Unknown command '${cmd}'. Run \`quorum --help\`.`);
}

main().catch((err) => {
  console.error(`quorum error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
