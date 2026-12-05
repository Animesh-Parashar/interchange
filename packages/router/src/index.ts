// Router: catalogue, probes, categorisation, selection, pricing and the composed pre-trade pack.
export { Catalogue, type CatalogueEntry, type CatalogueOptions, type ListingSource } from "./catalogue.ts";
export { ProbeBook, successRate, type ProbeRecord, type PaidProbe } from "./book.ts";
export {
  WEIGHTS,
  FRESHNESS_HALF_LIFE_H,
  selectCategory,
  pickDistinctTeams,
  reliabilityTerm,
  freshnessTerm,
  usdcToTinybar,
  routeDecision,
  toCandidate,
  type CategorySelection,
  type Scored,
  type SelectContext,
} from "./select.ts";
export { marginBps, marginParamsFromEnv, quoteOrder, OrderRate, type MarginParams, type MarginInput, type Quote } from "./pricing.ts";
export { mirrorTreasury, staticTreasury, type Balances, type Treasury } from "./balance.ts";
export { makeDecision, emitDecision, type DecisionSink } from "./decisions.ts";
export { teamOf } from "./team.ts";
