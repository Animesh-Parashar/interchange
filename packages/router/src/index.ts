// Router: catalogue, probes, categorisation, selection, pricing and the composed pre-trade pack.
export { Catalogue, type CatalogueEntry, type CatalogueOptions, type ListingSource } from "./catalogue.ts";
export { ProbeBook, successRate, type ProbeRecord, type PaidProbe } from "./book.ts";
export { createProber, unpaidCheck, deliverySchema, recordValues, type CheckResult, type ProberOptions, type ProbeRunSummary } from "./probe.ts";
export {
  categorise,
  groqClassifier,
  inputHash,
  loadCategories,
  parseVerdict,
  saveCategories,
  CategoryVerdict,
  type CategoryCache,
  type CategoryInput,
  type Classifier,
} from "./categorise.ts";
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
export {
  PACK_CATEGORIES,
  PREFER_BONUS,
  PackError,
  composePack,
  planPack,
  type ComposeOptions,
  type PackCategory,
  type PackFailure,
  type PackPart,
  type PackPlan,
  type PackResult,
  type PlanResult,
} from "./pack.ts";
export { mirrorTreasury, staticTreasury, type Balances, type Treasury } from "./balance.ts";
export { makeDecision, emitDecision, type DecisionSink } from "./decisions.ts";
export { requestFor, swapIntent, minUsdcOut, type RequestContext } from "./inputs.ts";
export { teamOf } from "./team.ts";
