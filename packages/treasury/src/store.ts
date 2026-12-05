// Treasury state that must survive restarts: HBAR swapped per UTC day and swaps waiting for approval.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PendingSwap {
  id: string;
  createdAt: string;
  /** tinybar */
  amountIn: string;
  model: string;
  modelReason: string;
  /** HCS sequence number of the PENDING decision. */
  decisionSeq?: number;
  status: "PENDING" | "APPROVED" | "SWAPPED" | "HELD" | "DENIED" | "FAILED" | "EXPIRED";
  closedAt?: string;
  note?: string;
}

export interface TreasuryState {
  /** UTC day -> tinybar swapped */
  days: Record<string, string>;
  pending: Record<string, PendingSwap>;
}

export interface TreasuryStore {
  load(): TreasuryState;
  save(s: TreasuryState): void;
}

const empty = (): TreasuryState => ({ days: {}, pending: {} });

export function memoryStore(initial: TreasuryState = empty()): TreasuryStore {
  let s = structuredClone(initial);
  return { load: () => structuredClone(s), save: (n) => void (s = structuredClone(n)) };
}

export function fileStore(path: string): TreasuryStore {
  return {
    load() {
      if (!existsSync(path)) return empty();
      const j = JSON.parse(readFileSync(path, "utf8")) as Partial<TreasuryState>;
      return { days: j.days ?? {}, pending: j.pending ?? {} };
    },
    save(s) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(s, null, 2) + "\n");
    },
  };
}

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export function swappedOn(s: TreasuryState, day: string): bigint {
  return BigInt(s.days[day] ?? "0");
}
