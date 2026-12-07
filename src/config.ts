import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { BudgetRule, CredentialRule, NetworkPolicy, SandboxSize } from "@ring0/sdk";

export type ProviderProtocol = "anthropic" | "openai" | "openrouter";
export type SeatHarness = "claude" | "codex" | "pi" | "shell";
export type SeatRole = "proposer" | "solver" | "verifier" | "critic" | "synthesizer" | "custom";
export type SeatAvatar = "claude" | "codex" | "pi" | "grok" | "fx";

export interface ProviderBudgetConfig {
  max_requests: number;
  window_secs: number;
  path_prefix?: string;
}

export interface ProviderConfig {
  protocol: ProviderProtocol;
  base_url: string;
  /** Ring0 org vault secret name (never enters guest RAM; injected on host). */
  secret_name?: string;
  /** Optional custom HTTP header(s) for secret injection. Defaults by protocol. */
  headers?: string[];
  /** Optional host-enforced 429 sliding-window request cap. */
  budget?: ProviderBudgetConfig;
}

export interface SeatConfig {
  name: string;
  role: SeatRole;
  harness: SeatHarness;
  model?: string;
  provider?: string;
  size: SandboxSize;
  avatar: SeatAvatar;
  from_snapshot?: string;
  channels: string[];
  claim_channel?: string;
  claim_labels: string[];
  max_turns: number;
  turn_timeout_secs: number;
  min_turn_interval_secs: number;
  allow_domains: string[];
  prompt?: string;
  shell_cmd?: string;
  env?: Record<string, string>;
}

export interface TaskSeedConfig {
  key?: string;
  channel?: string;
  text: string;
  labels?: Record<string, string>;
  needs?: string[];
  for?: string;
}

export interface WorkspaceConfig {
  /** Local directory whose tracked/working files will be seeded into board.internal/git/workspace.git. */
  path?: string;
  /** Optional remote git URL cloned during bootstrap if path is not specified. */
  repo?: string;
  /** Default branch name (default: main). */
  branch?: string;
  /** Optional deterministic verification command (e.g., pytest, cargo test, python3 verify.py). */
  verifier_cmd?: string;
}

export interface BoardConfig {
  size: SandboxSize;
  port: number;
  from_snapshot?: string;
  channels: string[];
  /** Default false so board is locked to outbound: deny after bootstrap. */
  allow_outbound_after_boot?: boolean;
}

export interface QuorumConfig {
  name: string;
  objective: string;
  region?: string;
  workspace?: WorkspaceConfig;
  board: BoardConfig;
  providers: Record<string, ProviderConfig>;
  seats: SeatConfig[];
  tasks: TaskSeedConfig[];
}

const VALID_SIZES = new Set<SandboxSize>(["micro", "small", "default", "large", "xlarge"]);
const VALID_HARNESSES = new Set<SeatHarness>(["claude", "codex", "pi", "shell"]);
const VALID_ROLES = new Set<SeatRole>([
  "proposer",
  "solver",
  "verifier",
  "critic",
  "synthesizer",
  "custom",
]);
const VALID_AVATARS = new Set<SeatAvatar>(["claude", "codex", "pi", "grok", "fx"]);
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

export function defaultAvatarForHarness(harness: SeatHarness): SeatAvatar {
  switch (harness) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "pi":
      return "pi";
    default:
      return "fx";
  }
}

export function extractHostname(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Provider base_url must use http(s): ${rawUrl}`);
  }
  return parsed.hostname.toLowerCase();
}

export function providerPlaceholder(providerName: string): string {
  const safe = providerName.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return `ring0_ph_quorum_${safe}`;
}

export function parseQuorumConfigText(raw: string, baseDir?: string): QuorumConfig {
  const doc = YAML.parse(raw) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") {
    throw new Error("quorum.yaml must parse to a YAML object");
  }

  const name = String(doc.name ?? "").trim().toLowerCase();
  if (!name || !LABEL_RE.test(name)) {
    throw new Error("name must be a lowercase DNS label (a-z, 0-9, '-', 1-32 chars)");
  }

  const objective = String(doc.objective ?? "").trim();
  if (!objective) {
    throw new Error("objective is required");
  }

  const rawBoard = (doc.board && typeof doc.board === "object"
    ? (doc.board as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const boardSize = String(rawBoard.size ?? "micro") as SandboxSize;
  if (!VALID_SIZES.has(boardSize)) {
    throw new Error(`Invalid board.size '${boardSize}'`);
  }
  const boardPort = Number(rawBoard.port ?? 4100);
  if (!Number.isInteger(boardPort) || boardPort < 1024 || boardPort > 65535) {
    throw new Error(`Invalid board.port '${boardPort}' (must be 1024-65535)`);
  }
  const boardChannels = Array.isArray(rawBoard.channels)
    ? rawBoard.channels.map((c) => String(c).trim()).filter(Boolean)
    : ["general", "plan", "work", "verify", "decisions"];

  const board: BoardConfig = {
    size: boardSize,
    port: boardPort,
    from_snapshot: rawBoard.from_snapshot ? String(rawBoard.from_snapshot).trim() : undefined,
    channels: boardChannels.length > 0 ? boardChannels : ["general", "work", "verify"],
    allow_outbound_after_boot: Boolean(rawBoard.allow_outbound_after_boot ?? false),
  };

  const providers: Record<string, ProviderConfig> = {};
  if (doc.providers && typeof doc.providers === "object") {
    for (const [key, val] of Object.entries(doc.providers as Record<string, unknown>)) {
      if (!val || typeof val !== "object") {
        throw new Error(`Provider '${key}' must be an object`);
      }
      const p = val as Record<string, unknown>;
      const protocol = String(p.protocol ?? "anthropic").toLowerCase() as ProviderProtocol;
      if (protocol !== "anthropic" && protocol !== "openai" && protocol !== "openrouter") {
        throw new Error(`Provider '${key}' protocol must be 'anthropic', 'openai', or 'openrouter'`);
      }
      const base_url = String(p.base_url ?? "").trim().replace(/\/+$/, "");
      if (!base_url) {
        throw new Error(`Provider '${key}' requires base_url`);
      }
      extractHostname(base_url);
      let budget: ProviderBudgetConfig | undefined;
      if (p.budget && typeof p.budget === "object") {
        const b = p.budget as Record<string, unknown>;
        const max_requests = Number(b.max_requests ?? 0);
        const window_secs = Number(b.window_secs ?? 3600);
        if (!Number.isFinite(max_requests) || max_requests <= 0) {
          throw new Error(`Provider '${key}' budget.max_requests must be > 0`);
        }
        if (!Number.isFinite(window_secs) || window_secs <= 0) {
          throw new Error(`Provider '${key}' budget.window_secs must be > 0`);
        }
        budget = {
          max_requests: Math.floor(max_requests),
          window_secs: Math.floor(window_secs),
          path_prefix: b.path_prefix ? String(b.path_prefix).trim() : undefined,
        };
      }
      const headers = Array.isArray(p.headers)
        ? p.headers.map((h) => String(h).trim()).filter(Boolean)
        : undefined;
      providers[key] = {
        protocol,
        base_url,
        secret_name: p.secret_name ? String(p.secret_name).trim() : undefined,
        headers,
        budget,
      };
    }
  }

  if (!Array.isArray(doc.seats) || doc.seats.length === 0) {
    throw new Error("seats must contain at least 1 agent seat");
  }

  const seenSeats = new Set<string>(["board"]);
  const seats: SeatConfig[] = [];
  for (let idx = 0; idx < doc.seats.length; idx += 1) {
    const item = doc.seats[idx];
    if (!item || typeof item !== "object") {
      throw new Error(`seats[${idx}] must be an object`);
    }
    const s = item as Record<string, unknown>;
    const baseName = String(s.name ?? "").trim().toLowerCase();
    if (!baseName || !LABEL_RE.test(baseName)) {
      throw new Error(`seats[${idx}].name '${baseName}' must be a valid DNS label (1-32 chars)`);
    }

    const rawCount = s.count ?? s.replicas ?? 1;
    const count = Number(rawCount);
    if (!Number.isInteger(count) || count < 1 || count > 31) {
      throw new Error(`Seat '${baseName}' count must be an integer between 1 and 31`);
    }

    const harness = String(s.harness ?? "claude").toLowerCase() as SeatHarness;
    if (!VALID_HARNESSES.has(harness)) {
      throw new Error(`Seat '${baseName}' has unsupported harness '${harness}'`);
    }
    const role = String(s.role ?? "solver").toLowerCase() as SeatRole;
    if (!VALID_ROLES.has(role)) {
      throw new Error(`Seat '${baseName}' has unsupported role '${role}'`);
    }
    const size = String(s.size ?? "small") as SandboxSize;
    if (!VALID_SIZES.has(size)) {
      throw new Error(`Seat '${baseName}' has unsupported size '${size}'`);
    }
    const avatar = String(s.avatar ?? defaultAvatarForHarness(harness)).toLowerCase() as SeatAvatar;
    if (!VALID_AVATARS.has(avatar)) {
      throw new Error(`Seat '${baseName}' has unsupported avatar '${avatar}'`);
    }
    const provider = s.provider ? String(s.provider).trim() : undefined;
    if (harness !== "shell") {
      if (!provider) {
        throw new Error(`Seat '${baseName}' (${harness}) must reference a provider`);
      }
      if (!providers[provider]) {
        throw new Error(`Seat '${baseName}' references unknown provider '${provider}'`);
      }
    } else if (provider && !providers[provider]) {
      throw new Error(`Seat '${baseName}' references unknown provider '${provider}'`);
    }

    const channels = Array.isArray(s.channels)
      ? s.channels.map((c) => String(c).trim()).filter(Boolean)
      : ["general", "plan", "work", "verify"];
    const claim_labels = Array.isArray(s.claim_labels)
      ? s.claim_labels.map((l) => String(l).trim()).filter(Boolean)
      : [];
    const allow_domains = Array.isArray(s.allow_domains)
      ? s.allow_domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
      : [];
    const env: Record<string, string> = {};
    if (s.env && typeof s.env === "object") {
      for (const [k, v] of Object.entries(s.env as Record<string, unknown>)) {
        env[k] = String(v);
      }
    }

    const padWidth = Math.max(2, String(count).length);
    for (let replica = 1; replica <= count; replica += 1) {
      const seatName =
        count === 1 ? baseName : `${baseName}-${String(replica).padStart(padWidth, "0")}`;
      if (!LABEL_RE.test(seatName)) {
        throw new Error(`Expanded seat name '${seatName}' must be a valid DNS label (1-32 chars)`);
      }
      if (seenSeats.has(seatName)) {
        throw new Error(`Duplicate or reserved seat name '${seatName}' ('board' is reserved)`);
      }
      seenSeats.add(seatName);
      seats.push({
        name: seatName,
        role,
        harness,
        model: s.model ? String(s.model).trim() : undefined,
        provider,
        size,
        avatar,
        from_snapshot: s.from_snapshot ? String(s.from_snapshot).trim() : undefined,
        channels: [...channels],
        claim_channel: s.claim_channel ? String(s.claim_channel).trim() : undefined,
        claim_labels: [...claim_labels],
        max_turns: Math.max(1, Number(s.max_turns ?? 24)),
        turn_timeout_secs: Math.max(30, Number(s.turn_timeout_secs ?? 480)),
        min_turn_interval_secs: Math.max(0, Number(s.min_turn_interval_secs ?? 2)),
        allow_domains: [...allow_domains],
        prompt: s.prompt ? String(s.prompt).trim() : undefined,
        shell_cmd: s.shell_cmd ? String(s.shell_cmd).trim() : undefined,
        env: Object.keys(env).length > 0 ? { ...env } : undefined,
      });
    }
  }

  if (seats.length > 31) {
    throw new Error(
      `Expanded seat count (${seats.length}) exceeds 31 agent VMs (+ 1 board VM = 32 max stack services)`,
    );
  }

  let workspace: WorkspaceConfig | undefined;
  if (doc.workspace && typeof doc.workspace === "object") {
    const w = doc.workspace as Record<string, unknown>;
    const rawPath = w.path ? String(w.path).trim() : undefined;
    workspace = {
      path: rawPath && baseDir ? path.resolve(baseDir, rawPath) : rawPath,
      repo: w.repo ? String(w.repo).trim() : undefined,
      branch: w.branch ? String(w.branch).trim() : "main",
      verifier_cmd: w.verifier_cmd ? String(w.verifier_cmd).trim() : undefined,
    };
  }

  const tasks: TaskSeedConfig[] = Array.isArray(doc.tasks)
    ? doc.tasks.map((t, idx) => {
        if (!t || typeof t !== "object") {
          throw new Error(`tasks[${idx}] must be an object`);
        }
        const row = t as Record<string, unknown>;
        const text = String(row.text ?? "").trim();
        if (!text) {
          throw new Error(`tasks[${idx}].text is required`);
        }
        const labels: Record<string, string> = {};
        if (row.labels && typeof row.labels === "object") {
          for (const [k, v] of Object.entries(row.labels as Record<string, unknown>)) {
            labels[k] = String(v);
          }
        }
        return {
          key: row.key ? String(row.key).trim() : undefined,
          channel: row.channel ? String(row.channel).trim() : "work",
          text,
          labels: Object.keys(labels).length > 0 ? labels : undefined,
          needs: Array.isArray(row.needs) ? row.needs.map((n) => String(n).trim()).filter(Boolean) : undefined,
          for: row.for ? String(row.for).trim().toLowerCase() : undefined,
        };
      })
    : [];

  return {
    name,
    objective,
    region: doc.region ? String(doc.region).trim() : undefined,
    workspace,
    board,
    providers,
    seats,
    tasks,
  };
}

export function loadQuorumConfig(configPath: string): QuorumConfig {
  const abs = path.resolve(configPath);
  const raw = fs.readFileSync(abs, "utf8");
  return parseQuorumConfigText(raw, path.dirname(abs));
}

export interface BuiltSeatSecurity {
  networkPolicy: NetworkPolicy;
  env: Record<string, string>;
}

/**
 * Builds the locked-down Phase 2 Safe YOLO network policy and placeholder env vars for a seat VM.
 * Real provider/load-balancer API keys stay strictly in the Ring0 org secrets vault and are
 * swapped outside KVM only on outbound TLS requests to the provider's exact hostname.
 */
export function buildSeatSecurity(
  seat: SeatConfig,
  providers: Record<string, ProviderConfig>,
): BuiltSeatSecurity {
  const allowSet = new Set<string>(seat.allow_domains);
  const credentials: CredentialRule[] = [];
  const budgets: BudgetRule[] = [];
  const env: Record<string, string> = { ...(seat.env ?? {}) };

  if (seat.provider) {
    const prov = providers[seat.provider];
    const host = extractHostname(prov.base_url);
    allowSet.add(host);

    const placeholder = providerPlaceholder(seat.provider);
    if (prov.secret_name) {
      const headers =
        prov.headers && prov.headers.length > 0
          ? prov.headers
          : prov.protocol === "anthropic"
            ? ["x-api-key", "Authorization"]
            : ["Authorization"];
      for (const headerName of headers) {
        credentials.push({
          domain: host,
          header_name: headerName,
          placeholder,
          secret_ref: `secret:${prov.secret_name}`,
        });
      }
    }

    if (prov.budget) {
      budgets.push({
        id: `quorum-${seat.name}-${seat.provider}`,
        domain: host,
        path_prefix: prov.budget.path_prefix,
        max_requests: prov.budget.max_requests,
        window_secs: prov.budget.window_secs,
      });
    }

    // Wire standard CLI base URLs and placeholder tokens so real keys never touch guest RAM.
    const keyVal = prov.secret_name ? placeholder : "";
    if (prov.protocol === "anthropic") {
      env.ANTHROPIC_BASE_URL = prov.base_url;
      if (keyVal) {
        const customHeaders = prov.headers && prov.headers.length > 0 ? prov.headers : null;
        const usesXApiKey = !customHeaders || customHeaders.some((h) => h.toLowerCase() === "x-api-key");
        if (usesXApiKey) {
          env.ANTHROPIC_API_KEY = keyVal;
        } else {
          env.ANTHROPIC_AUTH_TOKEN = keyVal;
        }
      }
    } else if (prov.protocol === "openrouter") {
      env.OPENAI_BASE_URL = prov.base_url;
      if (keyVal) {
        env.OPENROUTER_API_KEY = keyVal;
        env.OPENAI_API_KEY = keyVal;
      }
    } else {
      env.OPENAI_BASE_URL = prov.base_url;
      if (keyVal) {
        env.OPENAI_API_KEY = keyVal;
      }
    }
  }

  // Claude Code refuses --dangerously-skip-permissions as root unless IS_SANDBOX=1 is set,
  // and disabling non-essential telemetry avoids blocked-domain timeouts under Safe YOLO.
  if (seat.harness === "claude") {
    env.IS_SANDBOX = env.IS_SANDBOX ?? "1";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC =
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? "1";
    env.DISABLE_AUTOUPDATER = env.DISABLE_AUTOUPDATER ?? "1";
    env.DISABLE_TELEMETRY = env.DISABLE_TELEMETRY ?? "1";
    env.DISABLE_ERROR_REPORTING = env.DISABLE_ERROR_REPORTING ?? "1";
  }

  // Pi CLI offline/no-telemetry flags keep startup instant under strict Safe YOLO allowlists.
  if (seat.harness === "pi") {
    env.PI_OFFLINE = env.PI_OFFLINE ?? "1";
    env.PI_TELEMETRY = env.PI_TELEMETRY ?? "0";
  }

  const allow_domains = Array.from(allowSet);
  const networkPolicy: NetworkPolicy =
    allow_domains.length === 0
      ? {
          outbound: "deny",
          inbound: "ring0-only",
          allow_domains: [],
        }
      : {
          outbound: "allow",
          inbound: "ring0-only",
          allow_domains,
          credentials: credentials.length > 0 ? credentials : undefined,
          budgets: budgets.length > 0 ? budgets : undefined,
        };

  return { networkPolicy, env };
}

export function buildBoardLockedPolicy(board: BoardConfig): NetworkPolicy {
  return {
    outbound: board.allow_outbound_after_boot ? "open" : "deny",
    inbound: "ring0-only",
    allow_domains: [],
  };
}

export type QuorumTemplateName = "math-lab" | "code-council" | "optimizer-swarm" | "smoke";

export function renderTemplateYaml(template: QuorumTemplateName): string {
  if (template === "smoke") {
    return `name: quorum-smoke
objective: >-
  Verify lateral multi-VM coordination over @vercel/board on a Ring0 Stack private L3 VLAN
  with an air-gapped board VM, git branch exchange, and deterministic verification.

board:
  size: micro
  port: 4100
  channels: [general, work, verify, decisions]

providers: {}

seats:
  - name: solver-1
    role: solver
    harness: shell
    size: micro
    avatar: claude
    channels: [general, work, verify]
    claim_channel: work
    claim_labels: [step=solve]
    max_turns: 4
    turn_timeout_secs: 60
    shell_cmd: |
      set -euo pipefail
      git checkout -B "seat/solver-1/task-\${QUORUM_TASK_ID}"
      cat > /workspace/solution.py <<'PY'
      def fibonacci(n: int) -> int:
          a, b = 0, 1
          for _ in range(n):
              a, b = b, a + b
          return a
      PY
      git add solution.py
      git commit -m "Add fibonacci implementation for task \${QUORUM_TASK_ID}"
      git push -u origin HEAD
      vb reply "\${QUORUM_TASK_ID}" "Pushed branch seat/solver-1/task-\${QUORUM_TASK_ID} with solution.py"

  - name: verifier-1
    role: verifier
    harness: shell
    size: micro
    avatar: codex
    channels: [general, work, verify, decisions]
    claim_channel: verify
    claim_labels: [step=verify]
    max_turns: 4
    turn_timeout_secs: 60
    shell_cmd: |
      set -euo pipefail
      git fetch --all --prune
      BRANCH=$(git branch -r --list 'origin/seat/solver-1/*' | head -n 1 | tr -d ' ')
      test -n "$BRANCH"
      git checkout -B verify-run "$BRANCH"
      python3 -c 'import solution; assert [solution.fibonacci(i) for i in range(8)] == [0,1,1,2,3,5,8,13]; print("ALL_ASSERTIONS_PASS")'
      vb post decisions "VERDICT: APPROVE $BRANCH -- deterministic python3 test suite passed."
      vb reply "\${QUORUM_TASK_ID}" "Verified $BRANCH in isolated KVM kernel: ALL_ASSERTIONS_PASS"

tasks:
  - key: solve-fib
    channel: work
    text: "Implement fibonacci(n) in /workspace/solution.py and push your branch to board.internal."
    labels: { step: solve }
  - key: verify-fib
    channel: verify
    text: "Fetch solver-1's branch from board.internal, run deterministic tests, and post VERDICT in #decisions."
    labels: { step: verify }
    needs: [solve-fib]
`;
  }

  if (template === "optimizer-swarm") {
    return `name: optimizer-swarm
objective: >-
  Run a 20-agent heterogeneous optimization swarm: one frontier Architect designs deterministic
  benchmarks and an exact validator, 18 parallel low-cost Pi workers compete across algorithmic
  lanes with dynamic work-stealing, and one frontier Verifier independently validates every branch,
  merges the winners, and publishes the leaderboard in #decisions.

board:
  size: small
  port: 4100
  channels: [general, plan, work, verify, decisions]

providers:
  anthropic:
    protocol: anthropic
    base_url: https://api.anthropic.com
    secret_name: ANTHROPIC_API_KEY
    budget:
      max_requests: 150
      window_secs: 3600
  openrouter:
    protocol: openrouter
    base_url: https://openrouter.ai/api/v1
    secret_name: OPENROUTER_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600

seats:
  - name: architect
    role: proposer
    harness: claude
    model: claude-opus-4-6
    provider: anthropic
    size: small
    avatar: claude
    channels: [general, plan, work, verify, decisions]
    claim_channel: plan
    claim_labels: [step=plan]
    max_turns: 8
    turn_timeout_secs: 480

  - name: worker
    count: 18
    role: solver
    harness: pi
    model: deepseek/deepseek-v4.1-flash-1017
    provider: openrouter
    size: micro
    avatar: pi
    channels: [general, plan, work, verify, decisions]
    claim_channel: work
    claim_labels: [step=solve]
    max_turns: 4
    turn_timeout_secs: 600

  - name: verifier
    role: synthesizer
    harness: claude
    model: claude-opus-4-6
    provider: anthropic
    size: small
    avatar: claude
    channels: [general, plan, work, verify, decisions]
    claim_channel: verify
    claim_labels: [step=verify]
    max_turns: 8
    turn_timeout_secs: 600

tasks:
  - key: suite
    channel: plan
    text: "Create deterministic benchmark instances and an exact bench.py validator in /workspace; push seat/architect/suite."
    labels: { step: plan }
  - key: lane-1
    channel: work
    text: "Fetch seat/architect/suite, implement an independent pure-stdlib solver, verify with bench.py, and push your branch."
    labels: { step: solve }
    needs: [suite]
  - key: lane-2
    channel: work
    text: "Fetch seat/architect/suite, implement an alternative heuristic solver, verify with bench.py, and push your branch."
    labels: { step: solve }
    needs: [suite]
  - key: verify
    channel: verify
    text: "Independently benchmark all pushed solver branches, merge the winning suite, and post VERDICT: APPROVE in #decisions."
    labels: { step: verify }
    needs: [lane-1, lane-2]
`;
  }

  if (template === "code-council") {
    return `name: code-council
objective: >-
  Collaborate across Claude and Codex microVMs to design, implement, and adversarially verify
  the task in /workspace. Exchange code exclusively through board.internal's private git server.

workspace:
  path: .
  branch: main
  verifier_cmd: "npm test"

board:
  size: micro
  port: 4100
  channels: [general, plan, work, verify, decisions]

providers:
  anthropic:
    protocol: anthropic
    base_url: https://api.anthropic.com
    secret_name: ANTHROPIC_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600
  openai:
    protocol: openai
    base_url: https://api.openai.com/v1
    secret_name: OPENAI_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600

seats:
  - name: claude-architect
    role: proposer
    harness: claude
    model: claude-opus-4-6
    provider: anthropic
    size: small
    avatar: claude
    channels: [general, plan, work, verify, decisions]
    claim_channel: plan
    claim_labels: [step=plan]
    max_turns: 20

  - name: codex-solver
    role: solver
    harness: codex
    model: gpt-5.3-codex
    provider: openai
    size: small
    avatar: codex
    channels: [general, plan, work, verify]
    claim_channel: work
    claim_labels: [step=implement]
    max_turns: 20

  - name: claude-verifier
    role: verifier
    harness: claude
    model: claude-opus-4-6
    provider: anthropic
    size: small
    avatar: claude
    channels: [general, work, verify, decisions]
    claim_channel: verify
    claim_labels: [step=verify]
    max_turns: 20

tasks:
  - key: design
    channel: plan
    text: "Inspect /workspace, propose a crisp implementation plan, and define concrete edge-case tests."
    labels: { step: plan }
  - key: implement
    channel: work
    text: "Implement the agreed plan on a git branch, push to board.internal, and report test results."
    labels: { step: implement }
    needs: [design]
  - key: verify
    channel: verify
    text: "Adversarially test the pushed branch in your isolated VM, write regression tests, and post VERDICT in #decisions."
    labels: { step: verify }
    needs: [implement]
`;
  }

  // Default: math-lab (3 VMs: board micro + claude micro + codex small = 4 vCPU / 8 GiB -> fits Ring0 Free tier!)
  return `name: math-lab
objective: >-
  Find and rigorously verify a fast, exact solution to the problem in /workspace.
  Every claim must be backed by executable verification in an isolated microVM.

board:
  size: micro
  port: 4100
  channels: [general, plan, work, verify, decisions]

providers:
  anthropic:
    protocol: anthropic
    base_url: https://api.anthropic.com
    secret_name: ANTHROPIC_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600
  openai:
    protocol: openai
    base_url: https://api.openai.com/v1
    secret_name: OPENAI_API_KEY
    budget:
      max_requests: 120
      window_secs: 3600

seats:
  - name: claude-1
    role: proposer
    harness: claude
    model: claude-opus-4-6
    provider: anthropic
    size: micro
    avatar: claude
    channels: [general, plan, work, verify, decisions]
    claim_channel: work
    claim_labels: [step=solve]
    max_turns: 20

  - name: codex-1
    role: verifier
    harness: codex
    model: gpt-5.3-codex
    provider: openai
    size: small
    avatar: codex
    channels: [general, plan, work, verify, decisions]
    claim_channel: verify
    claim_labels: [step=verify]
    max_turns: 20

tasks:
  - key: solve
    channel: work
    text: "Formulate the proof/algorithm, implement a verifier script in /workspace, and push your branch to board.internal."
    labels: { step: solve }
  - key: verify
    channel: verify
    text: "Independently test and attempt to falsify the pushed solution in your own VM; post VERDICT: APPROVE or counterexample in #decisions."
    labels: { step: verify }
    needs: [solve]
`;
}
