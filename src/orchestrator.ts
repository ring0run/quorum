import fs from "node:fs";
import path from "node:path";
import { loadQuorumConfig, type QuorumConfig } from "./config.js";
import { Ring0StackProvider } from "./provider/ring0.js";
import type {
  PrepareSnapshotOptions,
  StackProvider,
  StackReceiptSummary,
} from "./provider/types.js";
import {
  deleteSwarmState,
  loadPreparedSnapshot,
  loadSwarmState,
  savePreparedSnapshot,
  saveSwarmState,
  type PreparedSnapshotState,
  type QuorumSwarmState,
} from "./state.js";

export interface WatchStatusSummary {
  text: string;
  allDone: boolean;
  taskCounts: Record<string, number>;
  branchCount: number;
}

export function formatWatchSummary(raw: Record<string, unknown>): WatchStatusSummary {
  const swarm = String(raw.swarm ?? "swarm");
  const stackId = String(raw.stack_id ?? "");
  const inspectUrl = String(raw.inspect_url ?? "");
  const members = Array.isArray(raw.members)
    ? (raw.members as Array<{ internal_hostname?: string; sandbox?: { state?: string; cost_usd?: number } }>)
    : [];
  const running = members.filter((m) => m.sandbox?.state === "running").length;
  const hibernated = members.filter((m) => m.sandbox?.state === "hibernated").length;
  const totalUsd = members.reduce((sum, m) => sum + Number(m.sandbox?.cost_usd ?? 0), 0);

  const hub = (raw.hub && typeof raw.hub === "object" ? raw.hub : {}) as {
    tasks?: Array<{
      message?: {
        id?: string;
        text?: string;
        labels?: Record<string, string>;
        task?: {
          state?: string;
          result?: string | null;
          reason?: string | null;
          claim?: { actor?: string; by?: string } | null;
        };
      };
    }>;
    branches?: Array<{ name?: string; sha?: string }>;
  };

  const tasks = Array.isArray(hub.tasks) ? hub.tasks : [];
  const branches = Array.isArray(hub.branches) ? hub.branches : [];
  const taskCounts: Record<string, number> = {};
  const lines: string[] = [
    `Quorum '${swarm}' (${stackId}) | VMs: ${running} running, ${hibernated} hibernated / ${members.length} total | Compute: $${totalUsd.toFixed(4)} | Branches: ${branches.length}`,
  ];
  if (inspectUrl) {
    lines.push(`Inspector: ${inspectUrl}`);
  }
  lines.push("");

  for (const row of tasks) {
    const m = row.message;
    if (!m) continue;
    const st = String(m.task?.state ?? "unknown");
    taskCounts[st] = (taskCounts[st] ?? 0) + 1;
    const id = String(m.id ?? "?").padStart(2, " ");
    const step = String(m.labels?.step ?? "-").padEnd(6, " ");
    const claimActor = String(m.task?.claim?.actor ?? m.task?.claim?.by ?? "");
    const seat = claimActor.includes("+") ? claimActor.split("+").pop() || "" : "";
    const detailRaw = String(m.task?.result ?? m.task?.reason ?? m.text ?? "").split("\n")[0] || "";
    const detail = detailRaw.length > 78 ? `${detailRaw.slice(0, 75)}...` : detailRaw;
    lines.push(`  #${id} [${st.padEnd(9, " ")}] (${step}) ${seat.padEnd(16, " ")} ${detail}`);
  }

  const countSummary = Object.entries(taskCounts)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (countSummary) {
    lines.push("");
    lines.push(`Tasks: ${countSummary}`);
  }
  if (branches.length > 0) {
    const names = branches.map((b) => b.name).filter(Boolean).slice(0, 12);
    const suffix = branches.length > 12 ? ` (+${branches.length - 12} more)` : "";
    lines.push(`Git:   ${names.join(", ")}${suffix}`);
  }

  const terminalStates = new Set(["completed", "failed", "canceled", "cancelled"]);
  const allDone =
    tasks.length > 0 &&
    tasks.every((row) => terminalStates.has(String(row.message?.task?.state ?? "")));

  return { text: lines.join("\n"), allDone, taskCounts, branchCount: branches.length };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

export class QuorumOrchestrator {
  readonly provider: StackProvider;
  readonly cwd: string;

  constructor(opts?: { provider?: StackProvider; cwd?: string }) {
    this.provider = opts?.provider ?? new Ring0StackProvider();
    this.cwd = opts?.cwd ?? process.cwd();
  }

  async prepare(opts?: PrepareSnapshotOptions): Promise<PreparedSnapshotState> {
    if (!this.provider.prepareSnapshot) {
      throw new Error(`Provider '${this.provider.kind}' does not support prepareSnapshot()`);
    }
    const snap = await this.provider.prepareSnapshot(opts);
    savePreparedSnapshot(snap, this.cwd);
    return snap;
  }

  async up(
    configOrPath: string | QuorumConfig,
    log?: (msg: string) => void,
    opts?: { useCachedSnapshot?: boolean },
  ): Promise<QuorumSwarmState> {
    const rawConfig =
      typeof configOrPath === "string" ? loadQuorumConfig(configOrPath) : configOrPath;
    const useCache =
      opts?.useCachedSnapshot !== false && process.env.QUORUM_NO_SNAPSHOT_CACHE !== "1";
    const cached = useCache ? loadPreparedSnapshot(this.cwd) : null;
    const cacheApplies =
      cached &&
      (!rawConfig.region || !cached.region || rawConfig.region === cached.region);

    const config: QuorumConfig = cacheApplies
      ? {
          ...rawConfig,
          board: {
            ...rawConfig.board,
            from_snapshot: rawConfig.board.from_snapshot || cached.snapshotId,
          },
          seats: rawConfig.seats.map((s) => ({
            ...s,
            from_snapshot: s.from_snapshot || cached.snapshotId,
          })),
        }
      : rawConfig;

    if (cacheApplies && log) {
      log(`Using prepared zero-secret snapshot: ${cached.snapshotId}`);
    }

    const state = await this.provider.up(config, {
      configPath: typeof configOrPath === "string" ? path.resolve(configOrPath) : undefined,
      log,
    });
    saveSwarmState(state, this.cwd);
    return state;
  }

  async status(name?: string): Promise<Record<string, unknown>> {
    const state = loadSwarmState(name, this.cwd);
    return this.provider.status(state);
  }

  async watch(
    name: string | undefined,
    opts?: {
      intervalSecs?: number;
      once?: boolean;
      untilDone?: boolean;
      onUpdate?: (summary: WatchStatusSummary, raw: Record<string, unknown>) => void;
      signal?: AbortSignal;
    },
  ): Promise<WatchStatusSummary> {
    const intervalMs = Math.max(1, Number(opts?.intervalSecs ?? 3)) * 1000;
    let lastRendered = "";
    while (true) {
      const raw = await this.status(name);
      const summary = formatWatchSummary(raw);
      if (summary.text !== lastRendered) {
        lastRendered = summary.text;
        opts?.onUpdate?.(summary, raw);
      }
      if (opts?.once || (opts?.untilDone && summary.allDone) || opts?.signal?.aborted) {
        return summary;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        opts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (opts?.signal?.aborted) {
        return summary;
      }
    }
  }

  async post(
    opts: { name?: string; channel: string; message: string; asProfile?: string; replyTo?: string },
  ): Promise<string> {
    const state = loadSwarmState(opts.name, this.cwd);
    const url = `http://board.internal:${state.boardPort}/api/board`;
    const profile = opts.asProfile || "human";
    const env = `BOARD_URL=${shellQuote(url)} BOARD_TOKEN=${shellQuote(state.adminToken)} BOARD_PROFILE=${shellQuote(profile)}`;
    const cmd = opts.replyTo
      ? `${env} vb reply ${shellQuote(opts.replyTo)} ${shellQuote(opts.message)}`
      : `${env} vb post ${shellQuote(opts.channel)} ${shellQuote(opts.message)}`;
    const res = await this.provider.execOnBoard(state, cmd, 30);
    if (res.exitCode !== 0) {
      throw new Error(`vb post failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  }

  async createTask(opts: {
    name?: string;
    channel: string;
    text: string;
    labels?: string[];
    needs?: string[];
    assignTo?: string;
  }): Promise<string> {
    const state = loadSwarmState(opts.name, this.cwd);
    const url = `http://board.internal:${state.boardPort}/api/board`;
    const env = `BOARD_URL=${shellQuote(url)} BOARD_TOKEN=${shellQuote(state.adminToken)} BOARD_PROFILE=human`;
    const parts = [`${env} vb tasks create ${shellQuote(opts.channel)} ${shellQuote(opts.text)}`];
    for (const label of opts.labels ?? []) parts.push(`--label ${shellQuote(label)}`);
    for (const dep of opts.needs ?? []) parts.push(`--needs ${shellQuote(dep)}`);
    const res = await this.provider.execOnBoard(state, parts.join(" "), 30);
    if (res.exitCode !== 0) {
      throw new Error(`vb tasks create failed: ${res.stderr || res.stdout}`);
    }
    const taskId = res.stdout.trim();
    if (opts.assignTo && taskId) {
      await this.provider.execOnBoard(
        state,
        `${env} vb tasks assign ${shellQuote(taskId)} ${shellQuote(opts.assignTo)}`,
        20,
      );
    }
    return taskId;
  }

  async readChannel(name: string | undefined, channelOrId: string): Promise<string> {
    const state = loadSwarmState(name, this.cwd);
    const url = `http://board.internal:${state.boardPort}/api/board`;
    const env = `BOARD_URL=${shellQuote(url)} BOARD_TOKEN=${shellQuote(state.adminToken)} BOARD_PROFILE=human`;
    const res = await this.provider.execOnBoard(
      state,
      `${env} vb read ${shellQuote(channelOrId)}`,
      30,
    );
    if (res.exitCode !== 0) {
      throw new Error(`vb read failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout;
  }

  async reopenTask(name: string | undefined, taskId: string): Promise<string> {
    const state = loadSwarmState(name, this.cwd);
    const url = `http://board.internal:${state.boardPort}/api/board`;
    const env = `BOARD_URL=${shellQuote(url)} BOARD_TOKEN=${shellQuote(state.adminToken)} BOARD_PROFILE=human`;
    const res = await this.provider.execOnBoard(
      state,
      `${env} vb tasks reopen ${shellQuote(taskId)}`,
      20,
    );
    if (res.exitCode !== 0) {
      throw new Error(`vb tasks reopen failed: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim();
  }

  async fork(
    name: string | undefined,
    newName: string,
    mode: "live_ram_and_disk" | "disk_only" = "live_ram_and_disk",
  ): Promise<QuorumSwarmState> {
    const state = loadSwarmState(name, this.cwd);
    const forked = await this.provider.fork(state, newName, mode);
    saveSwarmState(forked, this.cwd);
    return forked;
  }

  async sleep(name?: string): Promise<QuorumSwarmState> {
    const state = loadSwarmState(name, this.cwd);
    await this.provider.sleep(state);
    return state;
  }

  async wake(name?: string): Promise<QuorumSwarmState> {
    const state = loadSwarmState(name, this.cwd);
    await this.provider.wake(state);
    state.inspectPreviewUrl = await this.provider.refreshPreviewUrl(state);
    saveSwarmState(state, this.cwd);
    return state;
  }

  async logs(name: string | undefined, seatName: string, lines = 80): Promise<string> {
    const state = loadSwarmState(name, this.cwd);
    if (seatName === "board") {
      const res = await this.provider.execOnBoard(
        state,
        `tail -n ${Math.max(1, lines)} /var/log/quorum-hub.log 2>&1 || true`,
        20,
      );
      return res.stdout;
    }
    const res = await this.provider.execOnSeat(
      state,
      seatName,
      `tail -n ${Math.max(1, lines)} /var/log/quorum-agent.log 2>&1 || true`,
      20,
    );
    return res.stdout;
  }

  async exportBranch(opts: {
    name?: string;
    branch: string;
    outDir: string;
  }): Promise<{ branch: string; outDir: string; receipts: StackReceiptSummary[] }> {
    const state = loadSwarmState(opts.name, this.cwd);
    const absOut = path.resolve(this.cwd, opts.outDir);
    fs.mkdirSync(absOut, { recursive: true });

    const archiveCmd = `git -C /var/lib/quorum/git/workspace.git archive --format=tar.gz ${shellQuote(opts.branch)} | base64 -w0`;
    const res = await this.provider.execOnBoard(state, archiveCmd, 60);
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      throw new Error(`Failed to export branch '${opts.branch}': ${res.stderr || "empty archive"}`);
    }
    const tarGz = Buffer.from(res.stdout.trim(), "base64");
    const tarPath = path.join(absOut, `${opts.branch.replace(/[^a-zA-Z0-9._-]+/g, "_")}.tar.gz`);
    fs.writeFileSync(tarPath, tarGz);

    const receipts = await this.provider.verifyReceipts(state);
    fs.writeFileSync(
      path.join(absOut, "receipts.json"),
      JSON.stringify(receipts, null, 2) + "\n",
    );
    return { branch: opts.branch, outDir: absOut, receipts };
  }

  async receipts(name?: string): Promise<StackReceiptSummary[]> {
    const state = loadSwarmState(name, this.cwd);
    return this.provider.verifyReceipts(state);
  }

  async down(name?: string): Promise<QuorumSwarmState> {
    const state = loadSwarmState(name, this.cwd);
    await this.provider.down(state);
    deleteSwarmState(state.name, this.cwd);
    return state;
  }
}
