// Discovery document served at /.well-known/x402.
import { PAYMENT_IDENTIFIER } from "@x402/extensions/payment-identifier";
import type { PaidRouteInfo, Paywall } from "./paywall.ts";

export interface Discovery {
  version: 1;
  x402Version: 2;
  /** Absolute URLs of paid resources (path templates keep their :params). */
  resources: string[];
  network: string;
  scheme: "exact";
  payTo: string;
  facilitators: string[];
  extensions: string[];
  routes: (PaidRouteInfo & { url: string; pricing: "dynamic" })[];
}

export function discovery(paywall: Paywall, baseUrl: string): Discovery {
  const base = baseUrl.replace(/\/+$/, "");
  const routes = paywall.listRoutes().map((r) => ({ ...r, url: base + r.path, pricing: "dynamic" as const }));
  return {
    version: 1,
    x402Version: 2,
    resources: routes.map((r) => r.url),
    network: paywall.network,
    scheme: "exact",
    payTo: paywall.payTo,
    facilitators: paywall.facilitatorUrls,
    extensions: [PAYMENT_IDENTIFIER],
    routes,
  };
}
