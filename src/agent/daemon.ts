import type { QuorumConfig, SeatConfig } from "../config.js";
import { piHttp2Extension } from "./pi.js";
import { buildSeatSystemPrompt } from "./prompts.js";

export interface SeatAgentRuntimeConfig {
  swarmName: string;
  seatName: string;
  role: string;
  harness: SeatConfig["harness"];
  model?: string;
  piProvider?: string;
  piBaseUrl?: string;
  boardUrl: string;
  gitUrl: string;
  boardToken: string;
  avatar: string;
  channels: string[];
  claimChannel?: string;
  claimLabels: string[];
  maxTurns: number;
  turnTimeoutSecs: number;
  minTurnIntervalSecs: number;
  systemPrompt: string;
  shellCmd?: string;
  verifierCmd?: string;
}

export function buildSeatRuntimeConfig(
  config: QuorumConfig,
  seat: SeatConfig,
  boardToken: string,
): SeatAgentRuntimeConfig {
  const port = config.board.port;
  const prov = seat.provider ? config.providers[seat.provider] : undefined;
  return {
    swarmName: config.name,
    seatName: seat.name,
    role: seat.role,
    harness: seat.harness,
    model: seat.model,
    piProvider: seat.harness === "pi" && prov ? prov.protocol : undefined,
    piBaseUrl: seat.harness === "pi" ? prov?.base_url : undefined,
    boardUrl: `http://board.internal:${port}/api/board`,
    gitUrl: `http://board.internal:${port}/git/workspace.git`,
    boardToken,
    avatar: seat.avatar,
    channels: seat.channels,
    claimChannel: seat.claim_channel,
    claimLabels: seat.claim_labels,
    maxTurns: seat.max_turns,
    turnTimeoutSecs: seat.turn_timeout_secs,
    minTurnIntervalSecs: seat.min_turn_interval_secs,
    systemPrompt: buildSeatSystemPrompt(
      config,
      seat,
      config.seats.map((s) => s.name),
    ),
    shellCmd: seat.shell_cmd,
    verifierCmd: config.workspace?.verifier_cmd,
  };
}

/**
 * Renders the self-contained ESM autonomous daemon (`/opt/quorum-agent/agent.mjs`) that runs
 * inside each agent microVM. It uses zero tokens while idle by blocking on `vb wait` and claims
 * ready tasks from `@vercel/board` with automatic lease renewal.
 */
export function renderAgentDaemonScript(): string {
  return `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";

const configPath = process.argv[2] || "/opt/quorum-agent/agent-config.json";
const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
const stateDir = "/var/lib/quorum-agent";
const workspaceDir = "/workspace";
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(workspaceDir, { recursive: true });

const baseEnv = {
  ...process.env,
  BOARD_URL: cfg.boardUrl,
  BOARD_TOKEN: cfg.boardToken,
  BOARD_PROFILE: cfg.seatName,
  QUORUM_SEAT: cfg.seatName,
  QUORUM_ROLE: cfg.role,
  QUORUM_SWARM: cfg.swarmName,
  QUORUM_GIT_URL: cfg.gitUrl,
};

// Pi resolves built-in model endpoints from models.json, even with OPENAI_BASE_URL set.
if (cfg.harness === "pi" && cfg.piProvider && cfg.piBaseUrl) {
  const http2 = baseEnv.QUORUM_PI_HTTP2 === "1";
  const agentDir = path.resolve(stateDir, http2 ? "pi-http2" : "pi");
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const providers = { [cfg.piProvider]: { baseUrl: cfg.piBaseUrl } };
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers }), { mode: 0o600 });
  if (http2) {
    const extensions = path.join(agentDir, "extensions");
    fs.mkdirSync(extensions, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(extensions, "gateway.js"), ${JSON.stringify(piHttp2Extension)}, { mode: 0o600 });
  }
  baseEnv.PI_CODING_AGENT_DIR = agentDir;
}

function log(event, fields = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), seat: cfg.seatName, event, ...fields });
  console.log(line);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || workspaceDir,
      env: opts.env || baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const maxBuf = 256 * 1024;
    child.stdout.on("data", (d) => {
      if (stdout.length < maxBuf) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < maxBuf) stderr += d.toString("utf8");
    });
    let timer = null;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }, opts.timeoutMs);
    }
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + "\\n" + err.message, timedOut });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

async function vb(args, timeoutMs = 60000) {
  return runCmd("vb", args, { timeoutMs });
}

async function waitForHub() {
  const healthUrl = new URL("/health", cfg.boardUrl).toString();
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        log("hub_connected", { healthUrl });
        return;
      }
    } catch {}
    await sleep(1000);
  }
  throw new Error("Timed out waiting for Quorum Hub at " + healthUrl);
}

function setupGit() {
  const origin = new URL(cfg.gitUrl).origin;
  execFileSync("git", ["config", "--global", "user.name", cfg.seatName], { stdio: "ignore" });
  execFileSync("git", ["config", "--global", "user.email", cfg.seatName + "@quorum.internal"], { stdio: "ignore" });
  execFileSync("git", ["config", "--global", "init.defaultBranch", "main"], { stdio: "ignore" });
  execFileSync("git", ["config", "--global", "--replace-all", "http." + origin + "/.extraHeader", "Authorization: Bearer " + cfg.boardToken], { stdio: "ignore" });
  execFileSync("git", ["config", "--global", "safe.directory", workspaceDir], { stdio: "ignore" });

  if (!fs.existsSync(path.join(workspaceDir, ".git"))) {
    let cloned = false;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        const res = execFileSync("bash", [
          "-lc",
          "rm -rf " + JSON.stringify(workspaceDir) + "/* " + JSON.stringify(workspaceDir) + "/.git 2>/dev/null || true; git clone " + JSON.stringify(cfg.gitUrl) + " " + JSON.stringify(workspaceDir)
        ], { encoding: "utf8" });
        log("workspace_git_ready", { attempt, detail: res.trim().slice(0, 200) });
        cloned = true;
        break;
      } catch (err) {
        log("workspace_git_retry", { attempt, error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        if (attempt < 5) {
          execFileSync("sleep", [String(attempt)]);
        }
      }
    }
    if (!cloned) {
      execFileSync("bash", [
        "-lc",
        "cd " + JSON.stringify(workspaceDir) + " && git init -b main && git remote add origin " + JSON.stringify(cfg.gitUrl)
      ], { encoding: "utf8" });
      log("workspace_git_fallback_init", {});
    }
  } else {
    try { execFileSync("git", ["-C", workspaceDir, "fetch", "--all", "--prune"], { stdio: "ignore" }); } catch {}
  }
}

function buildHarness(promptText) {
  if (cfg.harness === "claude") {
    const args = ["-p", promptText, "--dangerously-skip-permissions", "--output-format", "text"];
    if (cfg.model) args.push("--model", cfg.model);
    return { cmd: "claude", args };
  }
  if (cfg.harness === "codex") {
    const args = ["exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check"];
    if (cfg.model) args.push("-m", cfg.model);
    args.push(promptText);
    return { cmd: "codex", args };
  }
  if (cfg.harness === "pi") {
    const args = ["--no-session", "--offline", "-p", promptText];
    if (cfg.piProvider) args.push("--provider", cfg.piProvider);
    if (cfg.model) args.push("--model", cfg.model);
    return { cmd: "pi", args };
  }
  return { cmd: "bash", args: ["-lc", cfg.shellCmd || "echo 'no shell_cmd' && exit 1"] };
}

function truncateSummary(text, limit = 1600) {
  const clean = (text || "").trim();
  if (clean.length <= limit) return clean;
  return clean.slice(0, limit) + "\\n...(truncated)";
}

function tailSummary(text, limit = 1200) {
  const clean = (text || "").trim();
  if (clean.length <= limit) return clean;
  return "...(truncated)\\n" + clean.slice(-limit);
}

async function tryClaimReadyTask() {
  const targetChannel = cfg.claimChannel || "work";
  const args = ["tasks", "claim", "--ready", targetChannel, "--lease", "10m", "--json"];
  for (const label of (cfg.claimLabels || [])) {
    args.push("--label", label);
  }
  const res = await vb(args, 20000);
  if (res.code !== 0) {
    const out = (res.stdout || res.stderr || "").trim();
    if (out && !out.includes("nothing_ready")) {
      log("claim_error", { code: res.code, detail: out.slice(0, 300) });
    }
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const id = parsed?.task?.id || parsed?.id || parsed?.message?.id;
    if (id) return { id: String(id), raw: parsed };
  } catch {
    const m = /#?(\\d+)/.exec(res.stdout);
    if (m) return { id: m[1], raw: res.stdout };
  }
  return null;
}

async function runTaskTurn(taskId) {
  log("task_turn_start", { taskId });
  try { execFileSync("git", ["-C", workspaceDir, "fetch", "--all", "--prune"], { stdio: "ignore" }); } catch {}

  const threadRes = await vb(["read", taskId, "--json"], 20000);
  const threadContext = threadRes.code === 0 ? threadRes.stdout.slice(0, 12000) : "(could not read thread)";
  const recentRes = await vb(["read", "decisions", "--json"], 15000);
  const decisionsContext = recentRes.code === 0 ? recentRes.stdout.slice(0, 4000) : "";

  const turnPrompt = [
    cfg.systemPrompt,
    "",
    "## Active Claimed Task",
    "Task ID: " + taskId,
    "Thread JSON:",
    threadContext,
    decisionsContext ? ("\\nRecent #decisions JSON:\\n" + decisionsContext) : "",
    "",
    "Execute this task inside /workspace now. Use git branches on board.internal and vb CLI to communicate.",
    "When finished, summarize your exact branch/commit and verified test results in your final response.",
  ].join("\\n");

  // Background task lease renewer while harness runs.
  const renewTimer = setInterval(() => {
    vb(["tasks", "renew", taskId, "--lease", "10m"], 15000).catch(() => {});
  }, 120_000);

  const harness = buildHarness(turnPrompt);
  const env = { ...baseEnv, QUORUM_TASK_ID: taskId };
  const started = Date.now();
  const execRes = await runCmd(harness.cmd, harness.args, {
    cwd: workspaceDir,
    env,
    timeoutMs: (cfg.turnTimeoutSecs || 300) * 1000,
  });
  clearInterval(renewTimer);

  const elapsedMs = Date.now() - started;
  log("task_turn_done", { taskId, code: execRes.code, timedOut: execRes.timedOut, elapsedMs });

  if (!(await isTaskSettled(taskId))) {
    const ok = execRes.code === 0 && !execRes.timedOut;
    const output = execRes.stdout || execRes.stderr || ("exited " + execRes.code);
    const reason = execRes.timedOut ? "turn timed out after " + cfg.turnTimeoutSecs + "s" : "harness exited " + execRes.code;
    const summary = ok ? truncateSummary(output) : "Failed (" + reason + "):\\n" + tailSummary(execRes.stderr || output);
    // A model can start its answer with a Markdown list or a CLI flag.
    const reply = await vb(["reply", taskId, "--", summary], 20000);
    if (reply.code !== 0) log("task_reply_error", { taskId, code: reply.code });
    const action = ok ? "complete" : "fail";
    const result = ok ? truncateSummary(summary || "completed", 240) : reason;
    const res = await vb(["tasks", action, taskId, "--", result], 20000);
    if (res.code !== 0 && !(await isTaskSettled(taskId))) {
      log("task_settlement_retry", { taskId, action, code: res.code });
      const retry = await vb(["tasks", action, taskId, ok ? "completed" : reason], 20000);
      if (retry.code !== 0 && !(await isTaskSettled(taskId))) {
        throw new Error("Board could not " + action + " task #" + taskId + " (exit " + retry.code + ")");
      }
    }
  }
}

// The harness may have settled the task itself, or a response may have been lost.
async function isTaskSettled(taskId) {
  const res = await vb(["read", taskId, "--json"], 15000);
  if (res.code !== 0) return false;
  try {
    const data = JSON.parse(res.stdout);
    const state = data?.message?.task?.state || data?.task?.task?.state || data?.task?.state;
    return Boolean(state && state !== "claimed");
  } catch {
    return false;
  }
}

function parseBoardEventJson(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {}
    }
    return null;
  }
}

async function runMentionTurn(msg) {
  if (!msg) return false;
  const authorHandle = String(msg?.by?.profile || msg?.author?.name || msg?.author?.handle || "").toLowerCase();
  if (authorHandle === cfg.seatName.toLowerCase()) {
    return false; // Never self-trigger on our own posts.
  }
  const threadId = String(msg?.re || msg?.id || "");
  if (!threadId) return false;

  log("mention_turn_start", { threadId, from: authorHandle });
  try { execFileSync("git", ["-C", workspaceDir, "fetch", "--all", "--prune"], { stdio: "ignore" }); } catch {}

  const threadRes = await vb(["read", threadId, "--json"], 20000);
  const turnPrompt = [
    cfg.systemPrompt,
    "",
    "## You Were Mentioned in Thread #" + threadId,
    threadRes.code === 0 ? threadRes.stdout.slice(0, 12000) : JSON.stringify(msg),
    "",
    "Inspect the message carefully. Only reply if you have substantive evidence, code, verification output, or a concrete answer. Reply directly in thread " + threadId + " using \`vb reply " + threadId + " ...\`.",
  ].join("\\n");

  const harness = buildHarness(turnPrompt);
  const env = { ...baseEnv, QUORUM_THREAD_ID: threadId };
  const execRes = await runCmd(harness.cmd, harness.args, {
    cwd: workspaceDir,
    env,
    timeoutMs: (cfg.turnTimeoutSecs || 300) * 1000,
  });
  log("mention_turn_done", { threadId, code: execRes.code, timedOut: execRes.timedOut });
  if (execRes.code === 0 && execRes.stdout.trim()) {
    // A peer may have replied after us. Only count replies added during this turn.
    const before = parseBoardEventJson(threadRes.stdout)?.replies;
    const after = await vb(["read", threadId, "--json"], 15000);
    const replies = parseBoardEventJson(after.stdout)?.replies ?? [];
    const previous = new Set((before ?? []).map(r => r.id));
    const added = before ? replies.filter(r => !previous.has(r.id)) : replies.slice(-1);
    const alreadyReplied = added.some(r =>
      String(r.by?.profile || r.author?.name || r.author?.handle || "").toLowerCase() === cfg.seatName.toLowerCase()
    );
    if (!alreadyReplied) {
      await vb(["reply", threadId, "--", truncateSummary(execRes.stdout, 1600)], 20000);
    }
  }
  return true;
}

async function main() {
  log("agent_starting", { harness: cfg.harness, model: cfg.model || null, role: cfg.role });
  await waitForHub();
  setupGit();

  const bootedMarker = path.join(stateDir, "booted");
  const cursorFile = path.join(stateDir, "cursor");
  let lastSeenId = "";
  if (fs.existsSync(cursorFile)) {
    lastSeenId = fs.readFileSync(cursorFile, "utf8").trim();
  }
  if (!fs.existsSync(bootedMarker)) {
    const bootRes = await vb([
      "post",
      "general",
      "Seat " + cfg.seatName + " online (role=" + cfg.role + ", harness=" + cfg.harness + (cfg.model ? ", model=" + cfg.model : "") + "). Ready for tasks.",
      "--json",
    ], 20000);
    if (!lastSeenId && bootRes.code === 0) {
      try {
        const parsed = JSON.parse(bootRes.stdout);
        const bootId = String(parsed?.message?.id || parsed?.id || "");
        if (bootId) {
          lastSeenId = bootId;
          fs.writeFileSync(cursorFile, lastSeenId);
        }
      } catch {}
    }
    fs.writeFileSync(bootedMarker, new Date().toISOString());
  }

  let turns = 0;

  while (turns < (cfg.maxTurns || 24)) {
    // 1. Check ready tasks first (deterministic work queue).
    const claimed = await tryClaimReadyTask();
    if (claimed) {
      turns += 1;
      await runTaskTurn(claimed.id);
      if (cfg.minTurnIntervalSecs > 0) await sleep(cfg.minTurnIntervalSecs * 1000);
      continue;
    }

    // 2. For shell harness seats, wait briefly for tasks to become ready (needs dependencies).
    if (cfg.harness === "shell") {
      const waitChannel = cfg.claimChannel || "work";
      const waitArgs = ["wait", waitChannel, "--label", "board.task=ready", "--timeout", "15s", "--json"];
      await vb(waitArgs, 25000);
      await sleep(1000);
      continue;
    }

    // Let Board match the authenticated profile, including its resolved actor ID.
    const waitArgs = ["wait", "--mentions", "--timeout", "20s", "--json"];
    if (lastSeenId) waitArgs.push("--after", lastSeenId);
    const waitRes = await vb(waitArgs, 30000);
    if (waitRes.code === 0 && waitRes.stdout.trim()) {
      const ev = parseBoardEventJson(waitRes.stdout);
      const evId = String(ev?.event?.cursor || ev?.message?.id || ev?.id || "");
      if (!evId || evId === lastSeenId) {
        log("mention_cursor_stalled", { cursor: lastSeenId });
        await sleep(2000);
        continue;
      }
      lastSeenId = evId;
      fs.writeFileSync(cursorFile, lastSeenId);
      // Board includes the original mention on task lifecycle events. Advance
      // the cursor above, but spend a turn only on the actual post or reply.
      if (ev?.event?.type?.startsWith("task.")) continue;
      const ran = await runMentionTurn(ev?.event?.message ?? ev?.message ?? ev);
      if (ran) {
        turns += 1;
        if (cfg.minTurnIntervalSecs > 0) await sleep(cfg.minTurnIntervalSecs * 1000);
      }
    }
  }

  log("agent_max_turns_reached", { turns });
  await vb(["post", "general", "Seat " + cfg.seatName + " reached max_turns (" + turns + ") and is standing by."], 20000);
}

main().catch((err) => {
  log("agent_fatal", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
`;
}
