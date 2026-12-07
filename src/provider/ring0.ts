import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Ring0Client, type CreateStackServiceSpec } from "@ring0/sdk";

import {
  buildBoardLockedPolicy,
  buildSeatSecurity,
  type QuorumConfig,
  type SeatConfig,
} from "../config.js";
import { renderHubEntrypointScript } from "../hub/bundle.js";
import type { HubSeatIdentity } from "../hub/server.js";
import { buildSeatRuntimeConfig, renderAgentDaemonScript } from "../agent/daemon.js";
import type { PreparedSnapshotState, QuorumSwarmState, SwarmSeatState } from "../state.js";
import type { PrepareSnapshotOptions, StackProvider, StackReceiptSummary } from "./types.js";

export interface Ring0Credentials {
  apiKey: string;
  apiUrl: string;
  edgeUrl: string;
}

export function resolveRing0Credentials(): Ring0Credentials {
  let apiKey = (process.env.RING0_API_KEY || "").trim();
  let apiUrl = (process.env.RING0_API_URL || "https://api.ring0.run").trim();
  const edgeUrl = (process.env.RING0_EDGE_URL || "https://on.ring0.run").trim();

  if (!apiKey) {
    const credPath = path.join(os.homedir(), ".config", "ring0", "credentials.json");
    if (fs.existsSync(credPath)) {
      const parsed = JSON.parse(fs.readFileSync(credPath, "utf8")) as Record<string, unknown>;
      const normalized = apiUrl.replace(/\/+$/, "");
      const profiles =
        parsed.profiles && typeof parsed.profiles === "object"
          ? (parsed.profiles as Record<string, Record<string, unknown>>)
          : null;
      const profile =
        profiles?.[normalized] ??
        profiles?.[apiUrl] ??
        (profiles ? Object.values(profiles)[0] : null);
      apiKey = String(profile?.api_key || parsed.api_key || parsed.apiKey || "").trim();
      if (!process.env.RING0_API_URL && profiles && !profiles[normalized]) {
        const firstUrl = Object.keys(profiles)[0];
        if (firstUrl) apiUrl = firstUrl;
      } else if (
        !process.env.RING0_API_URL &&
        typeof parsed.api_url === "string" &&
        parsed.api_url.trim()
      ) {
        apiUrl = parsed.api_url.trim();
      }
    }
  }
  if (!apiKey) {
    throw new Error(
      "No Ring0 API key found. Set RING0_API_KEY or run `ring0 auth login` first.",
    );
  }
  return { apiKey, apiUrl, edgeUrl };
}

function randomToken(): string {
  return `qrm_${crypto.randomBytes(24).toString("hex")}`;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\"'\"'")}'`;
}

/**
 * Ensures Node >= 22.18.0 is available in the guest VM (required by @vercel/board@0.65.0).
 * No-ops in <100ms when the image already has Node >= 22.18.
 */
const ENSURE_NODE_22_18_SCRIPT = `
set -euo pipefail
NEED_UPGRADE=1
if command -v node >/dev/null 2>&1; then
  VER=$(node -p 'process.versions.node')
  MAJ=$(echo "$VER" | cut -d. -f1)
  MIN=$(echo "$VER" | cut -d. -f2)
  if [ "$MAJ" -gt 22 ] || { [ "$MAJ" -eq 22 ] && [ "$MIN" -ge 18 ]; }; then
    NEED_UPGRADE=0
  fi
fi
if [ "$NEED_UPGRADE" -eq 1 ]; then
  NODE_VER="v22.22.0"
  ARCH=$(uname -m)
  case "$ARCH" in
    x86_64) NARCH="x64" ;;
    aarch64|arm64) NARCH="arm64" ;;
    *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
  esac
  curl -fsSL "https://nodejs.org/dist/\${NODE_VER}/node-\${NODE_VER}-linux-\${NARCH}.tar.xz" -o /tmp/node.tar.xz
  tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
  rm -f /tmp/node.tar.xz
fi
node -v
`.trim();

function harnessInstallScript(harness: SeatConfig["harness"]): string {
  switch (harness) {
    case "claude":
      return `
if ! command -v claude >/dev/null 2>&1; then
  curl -fsSL https://claude.ai/install.sh | bash
  ln -sf /root/.local/bin/claude /usr/local/bin/claude
fi
claude --version || true
`.trim();
    case "codex":
      return `
if ! command -v codex >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund @openai/codex
fi
codex --version || true
`.trim();
    case "pi":
      return `
if ! command -v pi >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent
fi
pi --version || true
`.trim();
    case "shell":
      return "true";
  }
}

function packWorkspaceTarGz(localDir: string): Buffer {
  const abs = path.resolve(localDir);
  if (!fs.existsSync(abs)) {
    throw new Error(`workspace.path does not exist: ${abs}`);
  }
  return execFileSync(
    "tar",
    [
      "-czf",
      "-",
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=target",
      "--exclude=.quorum",
      "--exclude=.board",
      "--exclude=.env",
      "--exclude=.env.*",
      "-C",
      abs,
      ".",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
}

export class Ring0StackProvider implements StackProvider {
  readonly kind = "ring0";
  readonly client: Ring0Client;

  constructor(client?: Ring0Client) {
    if (client) {
      this.client = client;
    } else {
      const creds = resolveRing0Credentials();
      this.client = new Ring0Client({
        apiKey: creds.apiKey,
        apiUrl: creds.apiUrl,
        edgeUrl: creds.edgeUrl,
        timeoutMs: 240_000,
      });
    }
  }

  private async mustExec(
    sandboxId: string,
    cmd: string,
    timeoutSecs = 240,
    label?: string,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const res = await this.client.exec(sandboxId, cmd, { timeout_secs: timeoutSecs });
    if (res.exit_code !== 0) {
      const detail = (res.stderr || res.stdout || "").trim().slice(0, 1200);
      throw new Error(
        `Command failed on ${label || sandboxId} (exit ${res.exit_code}): ${detail}`,
      );
    }
    return { exitCode: res.exit_code, stdout: res.stdout, stderr: res.stderr };
  }

  async prepareSnapshot(opts?: PrepareSnapshotOptions): Promise<PreparedSnapshotState> {
    const log = opts?.log ?? ((m: string) => console.error(`[quorum] ${m}`));
    const harnesses = (opts?.harnesses && opts.harnesses.length > 0
      ? opts.harnesses
      : (["claude", "codex", "pi"] as const)
    ).filter((h) => h !== "shell");
    const uniqueHarnesses = Array.from(new Set(harnesses));

    log(`Creating zero-secret builder VM (harnesses: ${uniqueHarnesses.join(", ") || "none"})...`);
    const builder = await this.client.createSandbox({
      name: `quorum-prepare-${Date.now().toString(36)}`,
      size: "small",
      region: opts?.region,
      hard_ttl_secs: 900,
      network_policy: { outbound: "open" },
    });

    try {
      log(`Installing Node 22 + @vercel/board@0.65.0 + agent harnesses inside ${builder.id}...`);
      const harnessBlocks = uniqueHarnesses.map((h) => harnessInstallScript(h)).join("\n");
      const prepScript = [
        ENSURE_NODE_22_18_SCRIPT,
        "mkdir -p /opt/quorum-hub",
        "if [ ! -d /opt/quorum-hub/node_modules/@vercel/board ]; then",
        "  npm --prefix /opt/quorum-hub install --no-audit --no-fund @vercel/board@0.65.0",
        "fi",
        "ln -sf /opt/quorum-hub/node_modules/.bin/vb /usr/local/bin/vb",
        harnessBlocks,
        "rm -rf /root/.npm /tmp/* /root/.bash_history /root/.claude /root/.codex /root/.pi",
        "sync",
      ]
        .filter(Boolean)
        .join("\n");

      const res = await this.mustExec(builder.id, prepScript, 300, "prepareSnapshot");
      if (res.stdout.trim()) {
        log(`Installed runtimes:\n${res.stdout.trim().split("\n").slice(-6).join("\n")}`);
      }

      log(`Stopping ${builder.id} and saving zero-secret snapshot...`);
      const stopped = await this.client.stopSandbox(builder.id, { take_final_snapshot: true });
      const snapshotId = stopped.snapshot_id?.trim();
      if (!snapshotId) {
        throw new Error("Ring0 stopSandbox(take_final_snapshot=true) did not return a snapshot_id");
      }
      log(`Saved zero-secret Quorum snapshot: ${snapshotId}`);
      return {
        snapshotId,
        region: opts?.region,
        harnesses: uniqueHarnesses,
        createdAt: new Date().toISOString(),
      };
    } finally {
      await this.client.destroySandbox(builder.id).catch(() => undefined);
    }
  }

  async up(
    config: QuorumConfig,
    opts?: { configPath?: string; log?: (msg: string) => void },
  ): Promise<QuorumSwarmState> {
    const log = opts?.log ?? ((m: string) => console.error(`[quorum] ${m}`));

    const adminToken = randomToken();
    const seatTokens = new Map<string, string>();
    const hubSeats: HubSeatIdentity[] = [
      { name: "human", avatar: "fx", role: "orchestrator", token: adminToken, isAdmin: true },
    ];

    const seatSecurities = new Map<string, ReturnType<typeof buildSeatSecurity>>();
    const services: CreateStackServiceSpec[] = [
      {
        name: "board",
        size: config.board.size,
        region: config.region,
        from_snapshot: config.board.from_snapshot,
        // Phase 1: open outbound strictly for package installation (zero secrets exist in VM).
        network_policy: { outbound: "open", inbound: "ring0-only" },
      },
    ];

    for (const seat of config.seats) {
      const tok = randomToken();
      seatTokens.set(seat.name, tok);
      hubSeats.push({
        name: seat.name,
        avatar: seat.avatar,
        role: seat.role,
        token: tok,
      });
      const sec = buildSeatSecurity(seat, config.providers);
      seatSecurities.set(seat.name, sec);
      services.push({
        name: seat.name,
        size: seat.size,
        region: config.region,
        from_snapshot: seat.from_snapshot,
        env: sec.env,
        // Phase 1: open outbound for CLI install with only placeholder tokens (zero real secrets).
        network_policy: { outbound: "open", inbound: "ring0-only" },
      });
    }

    log(`Creating Ring0 stack '${config.name}' (${services.length} microVMs on isolated L3 VLAN)...`);
    const stackView = await this.client.createStack({
      name: config.name,
      services,
    });

    const boardMember = stackView.members.find((m) => m.service_name === "board");
    if (!boardMember) {
      throw new Error("Stack creation succeeded without a 'board' service member");
    }
    const boardSbxId = boardMember.sandbox_id;
    const seatMembers = config.seats.map((seat) => {
      const m = stackView.members.find((x) => x.service_name === seat.name);
      if (!m) throw new Error(`Stack missing member for seat '${seat.name}'`);
      return { seat, member: m };
    });

    try {
      log(
        `Stack ${stackView.stack.id} online (VLAN ${stackView.vlan?.slug ?? "stack"}). Bootstrapping Phase 1 (zero secrets in VMs)...`,
      );

      // Phase 1a: Bootstrap board VM and all seat VMs in parallel.
      const boardPort = config.board.port;
      const boardUrl = `http://board.internal:${boardPort}/api/board`;

      const bootstrapBoard = async () => {
        await this.mustExec(boardSbxId, ENSURE_NODE_22_18_SCRIPT, 180, "board:node");
        await this.mustExec(
          boardSbxId,
          `
set -euo pipefail
mkdir -p /opt/quorum-hub /var/lib/quorum/board /var/lib/quorum/git
if [ ! -d /opt/quorum-hub/node_modules/@vercel/board ]; then
  cd /opt/quorum-hub
  [ -f package.json ] || npm init -y >/dev/null
  npm install --no-audit --no-fund @vercel/board@0.65.0
fi
if ! command -v vb >/dev/null 2>&1; then
  ln -sf /opt/quorum-hub/node_modules/.bin/vb /usr/local/bin/vb
fi
`.trim(),
          240,
          "board:install-vercel-board",
        );

        const hubConfigJson = JSON.stringify(
          {
            swarmName: config.name,
            host: "0.0.0.0",
            port: boardPort,
            boardUrl,
            dataDir: "/var/lib/quorum",
            channels: config.board.channels,
            seats: hubSeats,
          },
          null,
          2,
        );
        await this.client.writeFile(boardSbxId, "/opt/quorum-hub/hub-config.json", hubConfigJson, {
          mode: 0o600,
        });
        await this.client.writeFile(
          boardSbxId,
          "/opt/quorum-hub/hub.mjs",
          renderHubEntrypointScript(),
          { mode: 0o755 },
        );

        // Install and start Quorum Hub as a real systemd service (survives exec exit + disk_only forks).
        const hubService = `[Unit]
Description=Quorum Hub (@vercel/board + Inspector + Git HTTP)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/quorum-hub
Environment=HOME=/root
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.local/bin
ExecStart=/usr/local/bin/node /opt/quorum-hub/hub.mjs /opt/quorum-hub/hub-config.json
Restart=on-failure
RestartSec=2
StandardOutput=append:/var/log/quorum-hub.log
StandardError=append:/var/log/quorum-hub.log

[Install]
WantedBy=multi-user.target
`;
        await this.client.writeFile(boardSbxId, "/etc/systemd/system/quorum-hub.service", hubService, {
          mode: 0o644,
        });
        await this.mustExec(
          boardSbxId,
          `
set -euo pipefail
NODE_BIN=$(command -v node)
sed -i "s|^ExecStart=.*|ExecStart=\${NODE_BIN} /opt/quorum-hub/hub.mjs /opt/quorum-hub/hub-config.json|" /etc/systemd/system/quorum-hub.service
systemctl daemon-reload
systemctl enable quorum-hub.service >/dev/null 2>&1 || true
systemctl restart quorum-hub.service
for i in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:${boardPort}/health >/dev/null 2>&1; then
    exit 0
  fi
  sleep 0.5
done
systemctl status quorum-hub.service --no-pager >&2 || true
cat /var/log/quorum-hub.log >&2 || true
exit 1
`.trim(),
          60,
          "board:start-hub",
        );

        // Seed bare git workspace.git on board VM (before Phase 2 outbound lockdown).
        const branch = config.workspace?.branch || "main";
        if (config.workspace?.path) {
          log(`Seeding private git repo on board.internal from ${config.workspace.path}...`);
          const tarBuf = packWorkspaceTarGz(config.workspace.path);
          await this.client.writeFile(boardSbxId, "/tmp/quorum-seed.tar.gz", tarBuf, { mode: 0o600 });
          await this.mustExec(
            boardSbxId,
            `
set -euo pipefail
rm -rf /tmp/quorum-seed-work && mkdir -p /tmp/quorum-seed-work
tar -xzf /tmp/quorum-seed.tar.gz -C /tmp/quorum-seed-work
rm -f /tmp/quorum-seed.tar.gz
cd /tmp/quorum-seed-work
git init -b ${shellQuote(branch)}
git config user.name quorum
git config user.email quorum@quorum.internal
git add -A
git commit --allow-empty -m "Seed workspace for Quorum swarm ${config.name}"
git remote add origin /var/lib/quorum/git/workspace.git
git push -u origin ${shellQuote(branch)}
rm -rf /tmp/quorum-seed-work
`.trim(),
            120,
            "board:seed-local-workspace",
          );
        } else if (config.workspace?.repo) {
          log(`Cloning ${config.workspace.repo} into board.internal/git/workspace.git...`);
          await this.mustExec(
            boardSbxId,
            `
set -euo pipefail
rm -rf /tmp/quorum-seed-work
git clone --depth 1 ${shellQuote(config.workspace.repo)} /tmp/quorum-seed-work
cd /tmp/quorum-seed-work
git remote add quorum /var/lib/quorum/git/workspace.git
git push quorum HEAD:refs/heads/${shellQuote(branch)}
rm -rf /tmp/quorum-seed-work
`.trim(),
            180,
            "board:seed-remote-repo",
          );
        } else {
          await this.mustExec(
            boardSbxId,
            `
set -euo pipefail
rm -rf /tmp/quorum-seed-work && mkdir -p /tmp/quorum-seed-work
cd /tmp/quorum-seed-work
git init -b ${shellQuote(branch)}
git config user.name quorum
git config user.email quorum@quorum.internal
cat > README.md <<'MD'
# Quorum Workspace: ${config.name}

## Objective
${config.objective}
MD
git add README.md
git commit -m "Initialize Quorum workspace"
git remote add origin /var/lib/quorum/git/workspace.git
git push -u origin ${shellQuote(branch)}
rm -rf /tmp/quorum-seed-work
`.trim(),
            60,
            "board:seed-default-workspace",
          );
        }
      };

      const bootstrapSeat = async ({ seat, member }: { seat: SeatConfig; member: (typeof stackView.members)[number] }) => {
        const sbxId = member.sandbox_id;
        await this.mustExec(sbxId, ENSURE_NODE_22_18_SCRIPT, 180, `${seat.name}:node`);
        await this.mustExec(
          sbxId,
          `
set -euo pipefail
mkdir -p /opt/quorum-agent /var/lib/quorum-agent /workspace
if ! command -v vb >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund @vercel/board@0.65.0
fi
${harnessInstallScript(seat.harness)}
`.trim(),
          240,
          `${seat.name}:install-tools`,
        );

        const runtimeCfg = buildSeatRuntimeConfig(config, seat, seatTokens.get(seat.name)!);
        await this.client.writeFile(
          sbxId,
          "/opt/quorum-agent/agent-config.json",
          JSON.stringify(runtimeCfg, null, 2),
          { mode: 0o600 },
        );
        await this.client.writeFile(
          sbxId,
          "/opt/quorum-agent/agent.mjs",
          renderAgentDaemonScript(),
          { mode: 0o755 },
        );

        // Configure Codex CLI custom provider over HTTPS Responses API (disabling WebSockets
        // for compatibility with custom load balancers and Safe YOLO TLS proxies).
        if (seat.harness === "codex" && seat.provider) {
          const prov = config.providers[seat.provider];
          const reasoningEffort = seat.env?.CODEX_REASONING_EFFORT || "medium";
          const codexToml = [
            `model_provider = "quorum"`,
            `model_reasoning_effort = ${JSON.stringify(reasoningEffort)}`,
            ``,
            `[model_providers.quorum]`,
            `name = "Quorum Provider (${seat.provider})"`,
            `base_url = ${JSON.stringify(prov.base_url)}`,
            `env_key = "OPENAI_API_KEY"`,
            `wire_api = "responses"`,
            `supports_websockets = false`,
            ``,
          ].join("\n");
          await this.mustExec(sbxId, "mkdir -p /root/.codex", 20, `${seat.name}:codex-dir`);
          await this.client.writeFile(sbxId, "/root/.codex/config.toml", codexToml, {
            mode: 0o600,
          });
        }
      };

      await Promise.all([bootstrapBoard(), ...seatMembers.map(bootstrapSeat)]);

      // Phase 2: Hot-lock Safe YOLO egress on EVERY VM before seeding tasks or starting agents!
      log("Phase 2: Locking board VM to outbound=deny and enforcing per-seat Safe YOLO policies...");
      await Promise.all([
        this.client.updateNetworkPolicy(boardSbxId, buildBoardLockedPolicy(config.board)),
        ...seatMembers.map(({ seat, member }) =>
          this.client.updateNetworkPolicy(member.sandbox_id, seatSecurities.get(seat.name)!.networkPolicy),
        ),
      ]);

      // Seed swarm objective and initial task DAG onto @vercel/board using the orchestrator token.
      log("Seeding @vercel/board objective and task DAG...");
      const localBoardUrl = `http://127.0.0.1:${boardPort}/api/board`;
      const vbPrefix = `BOARD_URL=${shellQuote(localBoardUrl)} BOARD_TOKEN=${shellQuote(adminToken)} BOARD_PROFILE=human vb`;
      const headerMsg = [
        `Swarm **${config.name}** initialized (${config.seats.length} seats + air-gapped board.internal).`,
        "",
        `**Objective:** ${config.objective}`,
        "",
        `**Seats:** ${config.seats.map((s) => `${s.name} (${s.role}/${s.harness}${s.model ? `:${s.model}` : ""})`).join(", ")}`,
      ].join("\n");
      await this.mustExec(
        boardSbxId,
        `${vbPrefix} post general ${shellQuote(headerMsg)}`,
        30,
        "board:post-objective",
      );

      // Seed tasks with cross-channel key -> taskId dependency resolution.
      const keyToId = new Map<string, string>();
      for (const task of config.tasks) {
        const channel = task.channel || "work";
        const parts = [`${vbPrefix} tasks create ${shellQuote(channel)} ${shellQuote(task.text)} --json`];
        if (task.labels) {
          for (const [k, v] of Object.entries(task.labels)) {
            parts.push(`--label ${shellQuote(`${k}=${v}`)}`);
          }
        }
        if (task.needs) {
          for (const dep of task.needs) {
            const resolved = keyToId.get(dep) ?? dep;
            parts.push(`--needs ${shellQuote(resolved)}`);
          }
        }
        const out = await this.mustExec(boardSbxId, parts.join(" "), 30, `board:task:${task.key || channel}`);
        let createdId = "";
        try {
          const parsed = JSON.parse(out.stdout) as {
            id?: string | number;
            task?: { id?: string | number };
            message?: { id?: string | number };
          };
          createdId = String(parsed.task?.id ?? parsed.id ?? parsed.message?.id ?? "");
        } catch {
          const m = /(\d+)/.exec(out.stdout);
          if (m) createdId = m[1];
        }
        if (task.key && createdId) {
          keyToId.set(task.key, createdId);
        }
        if (task.for && createdId) {
          await this.mustExec(
            boardSbxId,
            `${vbPrefix} tasks assign ${shellQuote(createdId)} ${shellQuote(task.for)}`,
            20,
            `board:assign:${createdId}`,
          );
        }
      }

      // Start autonomous seat daemons via systemd across all agent VMs.
      log("Starting autonomous seat daemons across the stack...");
      await Promise.all(
        seatMembers.map(async ({ seat, member }) => {
          const sec = seatSecurities.get(seat.name)!;
          const envFileContent = Object.entries(sec.env)
            .map(([k, v]) => `${k}=${v}`)
            .join("\n") + "\n";
          await this.client.writeFile(
            member.sandbox_id,
            "/opt/quorum-agent/seat.env",
            envFileContent,
            { mode: 0o600 },
          );
          const agentService = `[Unit]
Description=Quorum Agent Seat (${seat.name})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/workspace
EnvironmentFile=-/opt/quorum-agent/seat.env
Environment=HOME=/root
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.local/bin
Environment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
Environment=SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
Environment=REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
Environment=AWS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
Environment=GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt
ExecStart=/usr/local/bin/node /opt/quorum-agent/agent.mjs /opt/quorum-agent/agent-config.json
Restart=on-failure
RestartSec=3
StandardOutput=append:/var/log/quorum-agent.log
StandardError=append:/var/log/quorum-agent.log

[Install]
WantedBy=multi-user.target
`;
          await this.client.writeFile(
            member.sandbox_id,
            "/etc/systemd/system/quorum-agent.service",
            agentService,
            { mode: 0o644 },
          );
          await this.mustExec(
            member.sandbox_id,
            `
set -euo pipefail
NODE_BIN=$(command -v node)
sed -i "s|^ExecStart=.*|ExecStart=\${NODE_BIN} /opt/quorum-agent/agent.mjs /opt/quorum-agent/agent-config.json|" /etc/systemd/system/quorum-agent.service
systemctl daemon-reload
systemctl enable quorum-agent.service >/dev/null 2>&1 || true
systemctl restart quorum-agent.service
sleep 2
if ! systemctl is-active --quiet quorum-agent.service; then
  systemctl status quorum-agent.service --no-pager >&2 || true
  cat /var/log/quorum-agent.log >&2 || true
  exit 1
fi
`.trim(),
            60,
            `${seat.name}:start-daemon`,
          );
        }),
      );

      const preview = await this.client.createPreviewToken(boardSbxId, {
        port: boardPort,
        ttl_secs: 86400,
      });
      const inspectPreviewUrl = `${this.client.previewUrl(boardSbxId, boardPort, preview.token)}&path=/inspect`;
      const cleanInspectUrl = `https://${boardSbxId}-${boardPort}.on.ring0.run/inspect?_token=${encodeURIComponent(preview.token)}`;

      const seatsState: SwarmSeatState[] = seatMembers.map(({ seat, member }) => ({
        name: seat.name,
        role: seat.role,
        harness: seat.harness,
        model: seat.model,
        sandboxId: member.sandbox_id,
        internalHostname: member.internal_hostname,
        vlanIp: member.sandbox?.vlan_ip ?? null,
        boardToken: seatTokens.get(seat.name)!,
      }));

      return {
        name: config.name,
        stackId: stackView.stack.id,
        vlanSlug: stackView.vlan?.slug,
        boardSandboxId: boardSbxId,
        boardPort,
        adminToken,
        inspectPreviewUrl: cleanInspectUrl || inspectPreviewUrl,
        inspectPreviewExpiresAt: new Date(preview.expires_at_unix * 1000).toISOString(),
        seats: seatsState,
        createdAt: new Date().toISOString(),
        configPath: opts?.configPath,
      };
    } catch (err) {
      log(`Bootstrap failed (${err instanceof Error ? err.message : String(err)}); rolling back stack ${stackView.stack.id}...`);
      await this.client.deleteStack(stackView.stack.id).catch(() => {});
      throw err;
    }
  }

  async refreshPreviewUrl(state: QuorumSwarmState, ttlSecs = 86400): Promise<string> {
    const preview = await this.client.createPreviewToken(state.boardSandboxId, {
      port: state.boardPort,
      ttl_secs: ttlSecs,
    });
    return `https://${state.boardSandboxId}-${state.boardPort}.on.ring0.run/inspect?_token=${encodeURIComponent(preview.token)}`;
  }

  async status(state: QuorumSwarmState): Promise<Record<string, unknown>> {
    const stack = await this.client.getStack(state.stackId);
    let hubStatus: unknown = null;
    try {
      const res = await this.client.exec(
        state.boardSandboxId,
        `curl -fsS -H ${shellQuote(`Authorization: Bearer ${state.adminToken}`)} http://127.0.0.1:${state.boardPort}/api/quorum/status`,
        { timeout_secs: 20 },
      );
      if (res.exit_code === 0) {
        hubStatus = JSON.parse(res.stdout);
      }
    } catch {
      hubStatus = null;
    }
    return {
      swarm: state.name,
      stack_id: state.stackId,
      parent_swarm: state.parentSwarm ?? null,
      inspect_url: state.inspectPreviewUrl,
      vlan: stack.vlan ?? null,
      members: stack.members,
      hub: hubStatus,
    };
  }

  async fork(
    state: QuorumSwarmState,
    newName: string,
    mode: "live_ram_and_disk" | "disk_only" = "live_ram_and_disk",
  ): Promise<QuorumSwarmState> {
    const forked = await this.client.forkStack(state.stackId, { name: newName, mode });
    const boardMember = forked.members.find((m) => m.service_name === "board");
    if (!boardMember) {
      throw new Error("Forked stack missing 'board' member");
    }
    const preview = await this.client.createPreviewToken(boardMember.sandbox_id, {
      port: state.boardPort,
      ttl_secs: 86400,
    });
    const inspectUrl = `https://${boardMember.sandbox_id}-${state.boardPort}.on.ring0.run/inspect?_token=${encodeURIComponent(preview.token)}`;

    const newSeats: SwarmSeatState[] = state.seats.map((oldSeat) => {
      const m = forked.members.find((x) => x.service_name === oldSeat.name);
      if (!m) throw new Error(`Forked stack missing member for seat '${oldSeat.name}'`);
      return {
        ...oldSeat,
        sandboxId: m.sandbox_id,
        internalHostname: m.internal_hostname,
        vlanIp: m.sandbox?.vlan_ip ?? null,
      };
    });

    return {
      name: newName,
      stackId: forked.stack.id,
      vlanSlug: forked.vlan?.slug,
      parentSwarm: state.name,
      boardSandboxId: boardMember.sandbox_id,
      boardPort: state.boardPort,
      adminToken: state.adminToken,
      inspectPreviewUrl: inspectUrl,
      inspectPreviewExpiresAt: new Date(preview.expires_at_unix * 1000).toISOString(),
      seats: newSeats,
      createdAt: new Date().toISOString(),
      configPath: state.configPath,
    };
  }

  async sleep(state: QuorumSwarmState): Promise<void> {
    await this.client.hibernateStack(state.stackId);
  }

  async wake(state: QuorumSwarmState): Promise<void> {
    await this.client.wakeStack(state.stackId);
  }

  async execOnBoard(
    state: QuorumSwarmState,
    cmd: string,
    timeoutSecs = 60,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const res = await this.client.exec(state.boardSandboxId, cmd, { timeout_secs: timeoutSecs });
    return { exitCode: res.exit_code, stdout: res.stdout, stderr: res.stderr };
  }

  async execOnSeat(
    state: QuorumSwarmState,
    seatName: string,
    cmd: string,
    timeoutSecs = 60,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const seat = state.seats.find((s) => s.name === seatName);
    if (!seat) {
      throw new Error(
        `Unknown seat '${seatName}'. Available: ${state.seats.map((s) => s.name).join(", ")}`,
      );
    }
    const res = await this.client.exec(seat.sandboxId, cmd, { timeout_secs: timeoutSecs });
    return { exitCode: res.exit_code, stdout: res.stdout, stderr: res.stderr };
  }

  async verifyReceipts(state: QuorumSwarmState): Promise<StackReceiptSummary[]> {
    const targets: Array<{ name: string; sandboxId: string }> = [
      { name: "board", sandboxId: state.boardSandboxId },
      ...state.seats.map((s) => ({ name: s.name, sandboxId: s.sandboxId })),
    ];

    return Promise.all(
      targets.map(async (t) => {
        const rcpt = await this.client.issueSandboxReceipt(t.sandboxId);
        const verified = await this.client.verifyReceiptEnvelope(rcpt.envelope);
        const egress = verified.receipt?.egress;
        const observed = (egress?.observed_domains ?? []).map((d) => d.domain).filter(Boolean);
        const blocked = (egress?.blocked_domains ?? []).map((d) => d.domain).filter(Boolean);
        return {
          seatName: t.name,
          sandboxId: t.sandboxId,
          receiptId: rcpt.id,
          verified: verified.valid,
          keyId: rcpt.key_id,
          outboundMode: String(egress?.outbound_mode ?? "unknown"),
          observedDomains: observed,
          blockedDomains: blocked,
        };
      }),
    );
  }

  async down(state: QuorumSwarmState): Promise<void> {
    await this.client.deleteStack(state.stackId);
  }
}
