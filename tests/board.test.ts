import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { it } from "node:test";
import { piHttp2Extension } from "../src/agent/pi.js";
import { buildSeatRuntimeConfig, renderAgentDaemonScript } from "../src/agent/daemon.js";
import { parseQuorumConfigText } from "../src/config.js";
import { startQuorumHub } from "../src/hub/server.js";
import { boardVersion, installBoard } from "../src/provider/board.js";

const exec = promisify(execFile);
const vb = path.resolve("node_modules/.bin/vb");

it("refreshes stale Board snapshots and reuses the matching CLI without npm", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quorum-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "hub/node_modules/.bin/vb");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "#!/bin/sh\necho 0.65.0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "npm"), `#!/bin/sh
set -eu
echo "$@" >> installs
rm hub/node_modules/.bin/vb
ln -s "$REAL_VB" hub/node_modules/.bin/vb
`, { mode: 0o755 });
  const script = installBoard.replaceAll("/opt/quorum-hub", "./hub")
    .replaceAll("/usr/local/bin/vb", "./vb");
  const run = () => exec("bash", ["-euc", script], {
    cwd: dir, env: { PATH: dir + path.delimiter + process.env.PATH, REAL_VB: vb },
  });
  assert.equal((await exec(vb, ["--version"])).stdout.trim(), boardVersion);
  await run();
  await run();
  const installs = fs.readFileSync(path.join(dir, "installs"), "utf8").trim().split("\n");
  assert.equal(installs.length, 1);
  assert.ok(installs[0].endsWith("@vercel/board@" + boardVersion));
});

it("routes a four-seat review without spending mention turns on task transitions", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quorum-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const roles = ["lead", "build", "test", "review"];
  const hub = await startQuorumHub({
    swarmName: "lab", host: "127.0.0.1", port: 0, dataDir: dir, enableGit: false,
    seats: ["human", ...roles].map(name => ({
      name, role: "solver", avatar: "codex", token: "token-" + name, isAdmin: name === "human",
    })),
  });
  t.after(() => hub.close());
  // All harnesses are local stand-ins. Board and the daemon are real.
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  fs.symlinkSync(vb, path.join(dir, "vb"));
  fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "codex"), `#!/bin/sh
set -eu
case "$QUORUM_SEAT" in
  lead)
    if [ -f returned ]; then
      echo revised
    else
      echo yes > returned
      vb reply "$QUORUM_THREAD_ID" "draft @lab/build" >/dev/null
      # A peer posts before the lead harness exits. Its stdout is a duplicate.
      while :; do
        case "$(vb read "$QUORUM_THREAD_ID" --json)" in
          *implementation*) break ;;
        esac
      done
      echo "duplicate draft"
    fi ;;
  build) echo "implementation @lab/test" ;;
  review) echo "revise @lab/lead" ;;
esac
`, { mode: 0o755 });
  const piConfig = parseQuorumConfigText(`
name: lab
objective: Review the evidence.
providers:
  gateway:
    protocol: openai
    base_url: https://gateway.example.test/proxy/v1/
    secret_name: TEST_VAULT_KEY
seats:
  - { name: test, harness: pi, provider: gateway, model: test-model, max_turns: 1 }
`);
  fs.writeFileSync(path.join(dir, "pi"), `#!/usr/bin/env node
const fs = require("node:fs");
const assert = require("node:assert/strict");
const file = process.env.PI_CODING_AGENT_DIR + "/models.json";
assert.equal(fs.statSync(file).mode & 0o777, 0o600);
assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
  providers: { openai: { baseUrl: "https://gateway.example.test/proxy/v1" } }
});
assert.deepEqual(process.argv.slice(-4), ["--provider", "openai", "--model", "test-model"]);
console.log("counterexample @lab/review");
`, { mode: 0o755 });
  const env = { HOME: dir, PATH: dir, BOARD_URL: hub.boardUrl, BOARD_TOKEN: "token-human", BOARD_PROFILE: "human" };
  const send = async (...args: string[]) => (await exec(vb, args, { env, cwd: dir, timeout: 10000 })).stdout.trim();
  const listening = new Set<string>();
  const ready = new Promise<void>((resolve) => {
    hub.server.on("request", req => {
      if (req.url?.startsWith("/api/board/events?")) {
        listening.add(String(req.headers.authorization));
        if (listening.size === roles.length) resolve();
      }
    });
  });
  const controller = new AbortController();
  const workers = roles.map(async (name) => {
    const seat = path.join(dir, name);
    fs.mkdirSync(path.join(seat, "repo/.git"), { recursive: true });
    const script = renderAgentDaemonScript()
      .replace('"/var/lib/quorum-agent"', '"./state"')
      .replace('"/workspace"', '"./repo"');
    fs.writeFileSync(path.join(seat, "agent.mjs"), script);
    fs.writeFileSync(path.join(seat, "config.json"), JSON.stringify({
      swarmName: "lab", seatName: name, role: "solver", harness: "codex",
      ...(name === "test" ? buildSeatRuntimeConfig(piConfig, piConfig.seats[0], "token-test") : {}),
      gitUrl: hub.gitUrl, boardUrl: hub.boardUrl, boardToken: "token-" + name, systemPrompt: "Review the evidence.",
      maxTurns: name === "lead" ? 2 : 1, turnTimeoutSecs: 10,
    }));
    return exec(process.execPath, ["agent.mjs", "config.json"], {
      cwd: seat, env: { ...env, QUORUM_PI_HTTP2: "1" }, timeout: 30000, signal: controller.signal,
    });
  });
  try {
    const finished = Promise.all(workers);
    await Promise.race([ready, finished, delay(10000, null, { ref: false })]);
    assert.equal(listening.size, roles.length, "All seats should be waiting for Board events");
    await send("post", "general", "Unrelated evidence");
    const { message } = JSON.parse(await send("post", "general", "Question for @lab/lead", "--json"));
    // Board repeats the original mention on task.created and task.claimed.
    // The lead needs its second turn for the reviewer's distinct reply.
    await send("tasks", "create", message.id);
    await send("tasks", "claim", message.id);
    await finished;
    const thread = JSON.parse(await send("read", message.id, "--json"));
    assert.deepEqual(thread.replies.map((r: { by: { profile: string } }) => r.by.profile), [...roles, "lead"]);
    assert.equal(thread.replies.at(-1).text, "revised");
    const extension = path.join(dir, "test/state/pi-http2/extensions/gateway.js");
    assert.equal(fs.readFileSync(extension, "utf8"), piHttp2Extension);
    assert.ok(!fs.existsSync(path.join(dir, "lead/state/pi-http2")));
  } finally {
    controller.abort();
    await Promise.allSettled(workers);
  }
});

it("accepts Markdown task results and retries a failed completion without rerunning the harness", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quorum-task-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hub = await startQuorumHub({
    swarmName: "lab", host: "127.0.0.1", port: 0, dataDir: dir, enableGit: false,
    channels: ["general", "work", "decisions"],
    seats: [
      { name: "human", role: "custom", avatar: "codex", token: "token-human", isAdmin: true },
      { name: "solver", role: "solver", avatar: "codex", token: "token-solver" },
    ],
  });
  t.after(() => hub.close());
  const env = {
    HOME: dir, PATH: path.dirname(vb) + path.delimiter + process.env.PATH,
    BOARD_URL: hub.boardUrl, BOARD_TOKEN: "token-human", BOARD_PROFILE: "human",
  };
  const send = async (...args: string[]) => (await exec(vb, args, { env, cwd: dir })).stdout.trim();
  const id = await send("tasks", "create", "work", "Compare plans");
  fs.mkdirSync(path.join(dir, "repo/.git"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agent.mjs"), renderAgentDaemonScript()
    .replace('"/var/lib/quorum-agent"', '"./state"')
    .replace('"/workspace"', '"./repo"'));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    swarmName: "lab", seatName: "solver", role: "solver", harness: "shell",
    gitUrl: hub.gitUrl, boardUrl: hub.boardUrl, boardToken: "token-solver",
    shellCmd: "echo '- measured 120 seconds'", maxTurns: 1, turnTimeoutSecs: 10,
  }));
  await exec(process.execPath, ["agent.mjs", "config.json"], { cwd: dir, env, timeout: 20000 });
  const thread = JSON.parse(await send("read", id, "--json"));
  assert.equal(thread.message.task.state, "completed");
  assert.equal(thread.message.task.result, "- measured 120 seconds");
  assert.equal(thread.replies[0].text, "- measured 120 seconds");

  // Drop one completion before it reaches Board. The retry should settle the
  // existing claim without another model turn or a duplicate reply.
  const next = await send("tasks", "create", "work", "Verify plan");
  fs.writeFileSync(path.join(dir, "vb"), `#!/bin/sh
if [ "$1 $2" = "tasks complete" ] && [ ! -f dropped ]; then
  echo yes > dropped
  exit 1
fi
exec "$REAL_VB" "$@"
`, { mode: 0o755 });
  const { stdout } = await exec(process.execPath, ["agent.mjs", "config.json"], {
    cwd: dir, timeout: 20000, env: { ...env, PATH: dir + path.delimiter + env.PATH, REAL_VB: vb },
  });
  const retried = JSON.parse(await send("read", next, "--json"));
  assert.equal(retried.message.task.state, "completed");
  assert.equal(retried.replies.length, 1);
  assert.match(stdout, /task_settlement_retry/);
  assert.equal(stdout.match(/task_turn_start/g)?.length, 1);
});
