import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildBoardLockedPolicy,
  buildSeatSecurity,
  parseQuorumConfigText,
  providerPlaceholder,
  renderTemplateYaml,
} from "../src/config.js";
import { buildHarnessInvocation, buildSeatSystemPrompt } from "../src/agent/prompts.js";
import { formatWatchSummary } from "../src/orchestrator.js";
import {
  listSwarmStates,
  loadPreparedSnapshot,
  savePreparedSnapshot,
} from "../src/state.js";

describe("Quorum config and Safe YOLO policy builder", () => {
  it("parses all built-in templates cleanly (math-lab, code-council, optimizer-swarm, smoke)", () => {
    for (const tpl of ["math-lab", "code-council", "optimizer-swarm", "smoke"] as const) {
      const cfg = parseQuorumConfigText(renderTemplateYaml(tpl));
      assert.ok(cfg.name.length > 0);
      assert.ok(cfg.seats.length >= 2);
      assert.ok(cfg.tasks.length >= 2);
    }
  });

  it("expands seat count/replicas into zero-padded peer seats and enforces 31-seat max", () => {
    const cfg = parseQuorumConfigText(renderTemplateYaml("optimizer-swarm"));
    assert.equal(cfg.seats.length, 20);
    assert.equal(cfg.seats[0].name, "architect");
    assert.equal(cfg.seats[1].name, "worker-01");
    assert.equal(cfg.seats[18].name, "worker-18");
    assert.equal(cfg.seats[19].name, "verifier");

    assert.throws(
      () =>
        parseQuorumConfigText(`
name: too-big
objective: overflow test
seats:
  - name: w
    count: 32
    harness: shell
`),
      /count must be an integer between 1 and 31/i,
    );

    assert.throws(
      () =>
        parseQuorumConfigText(`
name: total-overflow
objective: overflow test
seats:
  - name: a
    count: 20
    harness: shell
  - name: b
    count: 12
    harness: shell
`),
      /exceeds 31 agent VMs/i,
    );
  });

  it("isolates cached prepared snapshots from swarm state files and formats watch summaries", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "quorum-state-test-"));
    const prev = process.env.QUORUM_STATE_DIR;
    process.env.QUORUM_STATE_DIR = tmp;
    try {
      savePreparedSnapshot({
        snapshotId: "ring0/user-snapshots/test@stop-123",
        region: "us-east",
        harnesses: ["claude", "codex", "pi"],
        createdAt: "2026-12-07T00:00:00Z",
      });
      const loaded = loadPreparedSnapshot();
      assert.equal(loaded?.snapshotId, "ring0/user-snapshots/test@stop-123");
      assert.deepEqual(listSwarmStates(), []);
    } finally {
      if (prev === undefined) delete process.env.QUORUM_STATE_DIR;
      else process.env.QUORUM_STATE_DIR = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const summary = formatWatchSummary({
      swarm: "demo",
      stack_id: "stk-123",
      inspect_url: "https://example.on.ring0.run/inspect",
      members: [
        { internal_hostname: "board.internal", sandbox: { state: "running", cost_usd: 0.01 } },
        { internal_hostname: "w-01.internal", sandbox: { state: "hibernated", cost_usd: 0.02 } },
      ],
      hub: {
        branches: [{ name: "main" }, { name: "seat/w-01/solve" }],
        tasks: [
          {
            message: {
              id: "1",
              text: "Solve problem",
              labels: { step: "solve" },
              task: { state: "completed", result: "score=70" },
            },
          },
        ],
      },
    });
    assert.equal(summary.allDone, true);
    assert.equal(summary.branchCount, 2);
    assert.match(summary.text, /1 running, 1 hibernated/);
    assert.match(summary.text, /\$0\.0300/);
    assert.match(summary.text, /score=70/);
  });

  it("math-lab default template fits inside Indie (3 VMs, 4 vCPU, 8 GiB)", () => {
    const cfg = parseQuorumConfigText(renderTemplateYaml("math-lab"));
    const vcpus: Record<string, number> = { micro: 1, small: 2, default: 4, large: 8, xlarge: 16 };
    const totalVms = 1 + cfg.seats.length;
    const totalVcpus = vcpus[cfg.board.size] + cfg.seats.reduce((sum, s) => sum + vcpus[s.size], 0);
    assert.equal(totalVms, 3);
    assert.equal(totalVcpus, 4);
  });

  it("builds host-enforced Safe YOLO policies for custom load balancer + budget caps", () => {
    const cfg = parseQuorumConfigText(`
name: lb-council
objective: Solve hard math problem via load balancer
providers:
  lb:
    protocol: anthropic
    base_url: https://lb.example.internal/anthropic
    secret_name: QUORUM_LB_KEY
    budget:
      max_requests: 80
      window_secs: 3600
  lb-codex:
    protocol: openai
    base_url: https://lb.example.internal/v1
    secret_name: QUORUM_LB_KEY
    budget:
      max_requests: 100
      window_secs: 3600
seats:
  - name: claude-1
    role: proposer
    harness: claude
    model: claude-opus-4-6
    provider: lb
    size: small
  - name: codex-1
    role: verifier
    harness: codex
    model: gpt-5.3-codex
    provider: lb-codex
    size: small
`);

    const cSec = buildSeatSecurity(cfg.seats[0], cfg.providers);
    assert.equal(cSec.networkPolicy.outbound, "allow");
    assert.deepEqual(cSec.networkPolicy.allow_domains, ["lb.example.internal"]);
    assert.equal(cSec.networkPolicy.credentials?.length, 2);
    assert.equal(cSec.networkPolicy.credentials?.[0].secret_ref, "secret:QUORUM_LB_KEY");
    assert.equal(cSec.networkPolicy.credentials?.[0].placeholder, providerPlaceholder("lb"));
    assert.equal(cSec.networkPolicy.budgets?.[0].max_requests, 80);
    assert.equal(cSec.env.ANTHROPIC_BASE_URL, "https://lb.example.internal/anthropic");
    assert.equal(cSec.env.ANTHROPIC_API_KEY, providerPlaceholder("lb"));

    const xSec = buildSeatSecurity(cfg.seats[1], cfg.providers);
    assert.deepEqual(xSec.networkPolicy.allow_domains, ["lb.example.internal"]);
    assert.equal(xSec.networkPolicy.credentials?.length, 1);
    assert.equal(xSec.networkPolicy.credentials?.[0].header_name, "Authorization");
    assert.equal(xSec.env.OPENAI_BASE_URL, "https://lb.example.internal/v1");
    assert.equal(xSec.env.OPENAI_API_KEY, providerPlaceholder("lb-codex"));

    const boardPol = buildBoardLockedPolicy(cfg.board);
    assert.equal(boardPol.outbound, "deny");
    assert.deepEqual(boardPol.allow_domains, []);
  });

  it("rejects duplicate or reserved 'board' seat names", () => {
    assert.throws(
      () =>
        parseQuorumConfigText(`
name: bad
objective: test
seats:
  - name: board
    harness: shell
`),
      /reserved/i,
    );
  });

  it("builds role prompts and CLI invocations for claude, codex, pi, and shell", () => {
    const cfg = parseQuorumConfigText(renderTemplateYaml("math-lab"));
    const prompt = buildSeatSystemPrompt(
      cfg,
      cfg.seats[0],
      cfg.seats.map((s) => s.name),
    );
    assert.match(prompt, /@math-lab\/codex-1/);
    assert.match(prompt, /VERDICT: APPROVE/);

    const claudeInv = buildHarnessInvocation({ harness: "claude", model: "opus" }, "hello");
    assert.equal(claudeInv.command, "claude");
    assert.ok(claudeInv.args.includes("--model"));
    assert.ok(claudeInv.args.includes("opus"));

    const codexInv = buildHarnessInvocation({ harness: "codex", model: "gpt-5.3-codex" }, "hello");
    assert.equal(codexInv.command, "codex");
    assert.equal(codexInv.args[0], "exec");
    assert.ok(codexInv.args.includes("-m"));

    const piInv = buildHarnessInvocation({ harness: "pi", model: "claude-opus-4-6" }, "hello");
    assert.equal(piInv.command, "pi");
    assert.ok(piInv.args.includes("-p"));
  });

  it("validates every bundled examples/*/quorum.yaml file", () => {
    const examplesDir = path.resolve(process.cwd(), "examples");
    const dirs = fs
      .readdirSync(examplesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    assert.deepEqual(dirs, ["20-agent-optimizer", "ci-sharding", "code-council", "math-lab", "smoke"]);
    for (const dir of dirs) {
      const yamlPath = path.join(examplesDir, dir, "quorum.yaml");
      const cfg = parseQuorumConfigText(fs.readFileSync(yamlPath, "utf8"), path.dirname(yamlPath));
      assert.ok(cfg.seats.length >= 2, `${dir} should define at least 2 seats`);
      assert.ok(cfg.tasks.length >= 2, `${dir} should define at least 2 tasks`);
    }
    const opt = parseQuorumConfigText(
      fs.readFileSync(path.join(examplesDir, "20-agent-optimizer", "quorum.yaml"), "utf8"),
    );
    assert.equal(opt.seats.length, 20);
    assert.equal(opt.tasks.length, 20);
  });
});
