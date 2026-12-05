import { defineConfig } from "vite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const page = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const api = process.env.IX_API ?? "http://localhost:8787";

export default defineConfig({
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: Object.fromEntries(
        Object.entries({ board: "./index.html", pay: "./pay/index.html", integrate: "./integrate/index.html", sellers: "./sellers/index.html" })
          .map(([k, p]) => [k, page(p)] as const)
          .filter(([, p]) => existsSync(p)),
      ),
    },
  },
  // `pnpm --filter @ix/web dev` proxies the API so the pages work against a local server.
  server: {
    proxy: Object.fromEntries(["/catalogue", "/tape", "/ledger", "/buy", "/pack", "/.well-known", "/api", "/health", "/claim"].map((p) => [p, api])),
  },
});
