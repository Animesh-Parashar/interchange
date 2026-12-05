// Shared fixtures for router tests.
import type { Category, Seller } from "@ix/shared";
import type { CatalogueEntry } from "./catalogue.ts";
import { teamOf } from "./team.ts";

export const USDC = "0.0.429274";

export function entry(
  label: string,
  category: Category,
  over: Partial<Seller> & { team?: string; probes?: number; success?: number; lastOk?: string | null } = {},
): CatalogueEntry {
  const { team, probes = 10, success = 1, lastOk = "2026-12-05T12:00:00.000Z", ...rest } = over;
  const seller: Seller = {
    ens: `${label}.interchange.eth`,
    name: label,
    endpoint: `https://${label}.example.com/x`,
    method: "GET",
    price: "1000000",
    asset: "HBAR",
    payTo: "0.0.100",
    category,
    reliability: { probes, success, lastOk, consecutiveFails: 0 },
    status: "live",
    own: false,
    ...rest,
  };
  return {
    label,
    team: team ?? teamOf(seller),
    seller,
    listedCategory: category,
    categorySource: "listing",
    source: { kind: "ens", resolver: "0x0", readAt: "2026-12-05T12:00:00.000Z" },
  };
}
