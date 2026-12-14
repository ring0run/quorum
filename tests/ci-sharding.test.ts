import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { loadQuorumConfig } from "../src/config.js";

const dir = path.resolve("examples/ci-sharding");
const config = loadQuorumConfig(path.join(dir, "quorum.yaml"));
const seed = path.join(dir, "seed");

it("routes each CI task to exactly one seat with enough turns for the handoff", () => {
  assert.equal(config.workspace?.path, seed);
  assert.equal(config.seats.length, 6);
  const claimed = new Map<string, number>();
  for (const task of config.tasks) {
    const eligible = config.seats.filter(seat =>
      seat.claim_channel === task.channel &&
      seat.claim_labels.every(label => label === "step=" + task.labels?.step)
    );
    assert.equal(eligible.length, 1, task.key);
    const seat = eligible[0];
    claimed.set(seat.name, (claimed.get(seat.name) ?? 0) + 1);
  }
  for (const seat of config.seats) {
    const tasks = claimed.get(seat.name) ?? 0;
    assert.ok(tasks > 0, seat.name);
    const mentions = seat.name === "captain" ? 1 : 0;
    assert.ok(seat.max_turns >= tasks + mentions, seat.name);
  }
});

function check(file: string, input?: string) {
  return spawnSync(process.execPath, [path.join(seed, "check.mts"), file], {
    cwd: dir, encoding: "utf8", input,
  });
}

it("charges setup per runner and verifies the exported plan from stdin", () => {
  const baseline = check("seed/baseline.json");
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.deepEqual(JSON.parse(baseline.stdout), {
    loads: [166, 156, 143, 135], makespan: 166, lowerBound: 120, provenOptimal: false,
  });
  const replay = check("-", readFileSync(path.join(dir, "result.json"), "utf8"));
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), {
    loads: [120, 120, 120, 120], makespan: 120, lowerBound: 120, provenOptimal: true,
  });
});

it("rejects missing, repeated or invented suites and the wrong runner count", () => {
  const original: string[][] = JSON.parse(readFileSync(path.join(seed, "baseline.json"), "utf8"));
  for (const edit of [
    (p: string[][]) => p.pop(),
    (p: string[][]) => p[0].pop(),
    (p: string[][]) => p[0].push(p[2][0]),
    (p: string[][]) => p[0].push("unknown"),
  ]) {
    const plan = structuredClone(original);
    edit(plan);
    const out = check("-", JSON.stringify(plan));
    assert.equal(out.status, 1);
    assert.equal(out.stdout, "");
  }
});
