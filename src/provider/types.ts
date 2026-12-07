import type { QuorumConfig, SeatHarness } from "../config.js";
import type { PreparedSnapshotState, QuorumSwarmState } from "../state.js";

export interface PrepareSnapshotOptions {
  region?: string;
  harnesses?: SeatHarness[];
  log?: (msg: string) => void;
}

export interface StackReceiptSummary {
  seatName: string;
  sandboxId: string;
  receiptId: string;
  verified: boolean;
  keyId: string;
  outboundMode: string;
  observedDomains: string[];
  blockedDomains: string[];
}

export interface StackProvider {
  readonly kind: string;
  prepareSnapshot?(opts?: PrepareSnapshotOptions): Promise<PreparedSnapshotState>;
  up(config: QuorumConfig, opts?: { configPath?: string; log?: (msg: string) => void }): Promise<QuorumSwarmState>;
  status(state: QuorumSwarmState): Promise<Record<string, unknown>>;
  refreshPreviewUrl(state: QuorumSwarmState, ttlSecs?: number): Promise<string>;
  fork(state: QuorumSwarmState, newName: string, mode?: "live_ram_and_disk" | "disk_only"): Promise<QuorumSwarmState>;
  sleep(state: QuorumSwarmState): Promise<void>;
  wake(state: QuorumSwarmState): Promise<void>;
  execOnBoard(state: QuorumSwarmState, cmd: string, timeoutSecs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  execOnSeat(state: QuorumSwarmState, seatName: string, cmd: string, timeoutSecs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  verifyReceipts(state: QuorumSwarmState): Promise<StackReceiptSummary[]>;
  down(state: QuorumSwarmState): Promise<void>;
}
