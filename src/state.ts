import fs from "node:fs";
import path from "node:path";

export interface SwarmSeatState {
  name: string;
  role: string;
  harness: string;
  model?: string;
  sandboxId: string;
  internalHostname: string;
  vlanIp?: string | null;
  boardToken: string;
}

export interface QuorumSwarmState {
  name: string;
  stackId: string;
  vlanSlug?: string;
  parentSwarm?: string;
  boardSandboxId: string;
  boardPort: number;
  adminToken: string;
  inspectPreviewUrl: string;
  inspectPreviewExpiresAt?: string;
  seats: SwarmSeatState[];
  createdAt: string;
  configPath?: string;
}

export function stateDirPath(cwd = process.cwd()): string {
  const override = (process.env.QUORUM_STATE_DIR || "").trim();
  if (override) return path.resolve(override);
  return path.join(cwd, ".quorum");
}

export function stateFilePath(name: string, cwd = process.cwd()): string {
  return path.join(stateDirPath(cwd), `${name}.json`);
}

export function saveSwarmState(state: QuorumSwarmState, cwd = process.cwd()): string {
  const dir = stateDirPath(cwd);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = stateFilePath(state.name, cwd);
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return filePath;
}

export function loadSwarmState(name?: string, cwd = process.cwd()): QuorumSwarmState {
  const dir = stateDirPath(cwd);
  if (name) {
    const filePath = stateFilePath(name, cwd);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Swarm state not found for '${name}' (${filePath})`);
    }
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as QuorumSwarmState;
  }
  if (!fs.existsSync(dir)) {
    throw new Error("No active Quorum swarms found in .quorum/. Run `quorum up` first.");
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    throw new Error("No active Quorum swarms found in .quorum/. Run `quorum up` first.");
  }
  if (files.length > 1) {
    const names = files.map((f) => f.replace(/\.json$/, "")).join(", ");
    throw new Error(`Multiple Quorum swarms exist (${names}); pass a swarm name explicitly.`);
  }
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8")) as QuorumSwarmState;
}

export function listSwarmStates(cwd = process.cwd()): QuorumSwarmState[] {
  const dir = stateDirPath(cwd);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as QuorumSwarmState);
}

export interface PreparedSnapshotState {
  snapshotId: string;
  region?: string;
  harnesses: string[];
  createdAt: string;
}

export function preparedSnapshotPath(cwd = process.cwd()): string {
  return path.join(stateDirPath(cwd), "cache", "snapshot.json");
}

export function savePreparedSnapshot(
  snap: PreparedSnapshotState,
  cwd = process.cwd(),
): string {
  const filePath = preparedSnapshotPath(cwd);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(snap, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return filePath;
}

export function loadPreparedSnapshot(cwd = process.cwd()): PreparedSnapshotState | null {
  const filePath = preparedSnapshotPath(cwd);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as PreparedSnapshotState;
    return parsed && typeof parsed.snapshotId === "string" && parsed.snapshotId.trim()
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function deleteSwarmState(name: string, cwd = process.cwd()): void {
  const filePath = stateFilePath(name, cwd);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}
