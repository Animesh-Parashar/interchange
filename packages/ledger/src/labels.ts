// Payer labels: who paid us. Own-test wallets are never revenue; arranged buyers are shown apart.
import type { PayerLabel } from "@ix/shared";

const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;

/** "0.0.1, 0x.. # comment" -> ["0.0.1", "0x.."] */
export function parseAccountList(v?: string): string[] {
  return (v ?? "")
    .replace(/\s+#.*$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Resolves an EVM address to its Hedera account id (null when the mirror node does not know it). */
export type EvmResolver = (evm: string) => Promise<string | null>;

export interface Labeller {
  /** Label for a payer given as an account id or EVM address. Unknown payers are outside. */
  labelFor(payer: string): PayerLabel;
  /** Resolves configured EVM addresses to account ids. Safe to call more than once. */
  ready(): Promise<void>;
  /** Account ids (and addresses) labelled own-test, after resolution. */
  ownTest(): string[];
}

export function createLabeller(opts: {
  ownTest: string[];
  arranged: string[];
  resolveEvm?: EvmResolver;
}): Labeller {
  const sets: Record<"own-test" | "arranged", Set<string>> = {
    "own-test": new Set(opts.ownTest.map(norm)),
    arranged: new Set(opts.arranged.map(norm)),
  };
  let resolving: Promise<void> | null = null;

  const ready = () =>
    (resolving ??= (async () => {
      if (!opts.resolveEvm) return;
      for (const [, set] of Object.entries(sets)) {
        for (const entry of [...set]) {
          if (!EVM.test(entry)) continue;
          try {
            const id = await opts.resolveEvm(entry);
            if (id && ACCOUNT_ID.test(id)) set.add(id);
          } catch {
            // Unresolvable addresses still match by address.
          }
        }
      }
    })());

  return {
    labelFor(payer) {
      const p = norm(payer);
      if (sets["own-test"].has(p)) return "own-test";
      if (sets.arranged.has(p)) return "arranged";
      return "outside";
    },
    ready,
    ownTest: () => [...sets["own-test"]],
  };
}

function norm(s: string): string {
  const t = s.trim();
  return EVM.test(t) ? t.toLowerCase() : t;
}

export function labellerFromEnv(resolveEvm?: EvmResolver, env = process.env): Labeller {
  return createLabeller({
    ownTest: parseAccountList(env.OWN_TEST_ACCOUNTS),
    arranged: parseAccountList(env.ARRANGED_ACCOUNTS),
    resolveEvm,
  });
}
