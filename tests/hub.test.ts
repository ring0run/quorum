import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { startQuorumHub } from "../src/hub/server.js";

const execFileAsync = promisify(execFile);
const VB_BIN = path.resolve(process.cwd(), "node_modules", ".bin", "vb");

async function runVb(
  args: string[],
  env: { boardUrl: string; token: string; profile?: string },
): Promise<string> {
  const { stdout } = await execFileAsync(VB_BIN, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      BOARD_URL: env.boardUrl,
      BOARD_TOKEN: env.token,
      ...(env.profile ? { BOARD_PROFILE: env.profile } : {}),
    },
  });
  return stdout;
}

async function runGit(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { encoding: "utf8" });
  return stdout;
}

describe("Quorum Hub (@vercel/board + Inspector + anti-spoofing + bare Git HTTP)", () => {
  it("authenticates seats, pins profiles against spoofing, runs Task DAGs, serves Inspector, and supports Git clone/push", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quorum-hub-test-"));
    const adminToken = "qrm_admin_test_token_111111111111";
    const claudeToken = "qrm_claude_test_token_222222222222";
    const codexToken = "qrm_codex_test_token_333333333333";

    const hub = await startQuorumHub({
      swarmName: "unit-quorum",
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      channels: ["general", "work", "verify", "decisions"],
      seats: [
        { name: "human", avatar: "fx", role: "orchestrator", token: adminToken, isAdmin: true },
        { name: "claude-1", avatar: "claude", role: "solver", token: claudeToken },
        { name: "codex-1", avatar: "codex", role: "verifier", token: codexToken },
      ],
    });

    try {
      // 1. Health + root redirect + Inspector UI HTML render.
      const healthRes = await fetch(`http://127.0.0.1:${hub.port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; swarm: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.swarm, "unit-quorum");

      const inspectRes = await fetch(hub.inspectUrl);
      assert.equal(inspectRes.status, 200);
      const inspectHtml = await inspectRes.text();
      assert.match(inspectHtml, /<html|<!doctype html/i);

      // 2. Rejects unauthenticated board calls.
      const unauth = await fetch(`${hub.boardUrl}/me`);
      assert.equal(unauth.status, 401);

      // 3. Anti-spoofing: claude-1 trying `--as codex-1` is pinned back to `claude-1` by the Hub!
      const msgId = (
        await runVb(["post", "general", "Attempted spoof check", "--as", "codex-1"], {
          boardUrl: hub.boardUrl,
          token: claudeToken,
        })
      ).trim();
      assert.ok(msgId.length > 0);
      const readJson = JSON.parse(
        await runVb(["read", msgId, "--json"], { boardUrl: hub.boardUrl, token: adminToken }),
      ) as { message: { author: { handle?: string; profile?: string; name?: string }; actor?: string } };
      const authorBlob = JSON.stringify(readJson.message);
      assert.match(authorBlob, /claude-1/);
      assert.doesNotMatch(authorBlob, /codex-1/);

      // 4. Cross-channel Task DAG: solve in #work -> verify in #verify (--needs)
      const solveTaskId = (
        await runVb(
          ["tasks", "create", "work", "Solve fib", "--label", "step=solve"],
          { boardUrl: hub.boardUrl, token: adminToken, profile: "human" },
        )
      ).trim();
      const verifyTaskId = (
        await runVb(
          ["tasks", "create", "verify", "Verify fib", "--label", "step=verify", "--needs", solveTaskId],
          { boardUrl: hub.boardUrl, token: adminToken, profile: "human" },
        )
      ).trim();

      // Verify task is waiting; claude-1 claims solve task and completes it.
      const claimOut = await runVb(
        ["tasks", "claim", "--ready", "work", "--label", "step=solve", "--json"],
        { boardUrl: hub.boardUrl, token: claudeToken, profile: "claude-1" },
      );
      const claimed = JSON.parse(claimOut) as { task?: { id?: string }; id?: string };
      assert.equal(String(claimed.task?.id ?? claimed.id), solveTaskId);

      await runVb(["tasks", "complete", solveTaskId, "pushed branch seat/claude-1/fib"], {
        boardUrl: hub.boardUrl,
        token: claudeToken,
        profile: "claude-1",
      });

      // Completing solveTaskId automatically moves verifyTaskId from waiting -> ready for codex-1!
      const verifyClaimOut = await runVb(
        ["tasks", "claim", "--ready", "verify", "--label", "step=verify", "--json"],
        { boardUrl: hub.boardUrl, token: codexToken, profile: "codex-1" },
      );
      const verifyClaimed = JSON.parse(verifyClaimOut) as { task?: { id?: string }; id?: string };
      assert.equal(String(verifyClaimed.task?.id ?? verifyClaimed.id), verifyTaskId);

      // 5. Bare Git Smart HTTP: claude-1 clones, commits, pushes; codex-1 fetches it!
      const claudeWork = path.join(tmpDir, "claude-work");
      const codexWork = path.join(tmpDir, "codex-work");
      const origin = `http://127.0.0.1:${hub.port}`;
      await runGit(["-c", `http.${origin}/.extraHeader=Authorization: Bearer ${claudeToken}`, "clone", hub.gitUrl, claudeWork]);
      await runGit(["-C", claudeWork, "config", "user.name", "claude-1"]);
      await runGit(["-C", claudeWork, "config", "user.email", "claude-1@quorum.internal"]);
      fs.writeFileSync(path.join(claudeWork, "proof.txt"), "QED\n");
      await runGit(["-C", claudeWork, "checkout", "-b", "seat/claude-1/proof"]);
      await runGit(["-C", claudeWork, "add", "proof.txt"]);
      await runGit(["-C", claudeWork, "commit", "-m", "Add proof"]);
      await runGit(["-C", claudeWork, "-c", `http.${origin}/.extraHeader=Authorization: Bearer ${claudeToken}`, "push", "-u", "origin", "HEAD"]);

      await runGit(["-c", `http.${origin}/.extraHeader=Authorization: Bearer ${codexToken}`, "clone", "--branch", "seat/claude-1/proof", hub.gitUrl, codexWork]);
      assert.equal(fs.readFileSync(path.join(codexWork, "proof.txt"), "utf8"), "QED\n");

      // 5b. Many-branch bulk clone (25 refs) crosses git's 1 KB gzip threshold on upload-pack
      // and verifies HTTP_CONTENT_ENCODING forwarding to git-http-backend.
      for (let i = 1; i <= 24; i += 1) {
        const br = `seat/claude-1/lane-${String(i).padStart(2, "0")}`;
        await runGit(["-C", claudeWork, "checkout", "-B", br, "seat/claude-1/proof"]);
        fs.writeFileSync(path.join(claudeWork, `lane-${i}.txt`), `lane ${i}\n`);
        await runGit(["-C", claudeWork, "add", `lane-${i}.txt`]);
        await runGit(["-C", claudeWork, "commit", "-m", `Lane ${i}`]);
      }
      await runGit(["-C", claudeWork, "-c", `http.${origin}/.extraHeader=Authorization: Bearer ${claudeToken}`, "push", "origin", "--all"]);
      const bulkWork = path.join(tmpDir, "bulk-work");
      await runGit(["-c", `http.${origin}/.extraHeader=Authorization: Bearer ${codexToken}`, "clone", hub.gitUrl, bulkWork]);
      const remoteRefs = (await runGit(["-C", bulkWork, "branch", "-r"])).trim().split("\n");
      assert.ok(remoteRefs.length >= 25, `expected >= 25 remote refs, got ${remoteRefs.length}`);

      // 6. Status endpoint reports channels, tasks, and pushed git branches.
      const stRes = await fetch(`${origin}/api/quorum/status`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(stRes.status, 200);
      const stJson = (await stRes.json()) as {
        branches: Array<{ name: string }>;
        tasks: unknown[];
      };
      assert.ok(stJson.branches.some((b) => b.name === "seat/claude-1/proof"));
      assert.ok(stJson.tasks.length >= 2);
    } finally {
      await hub.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
