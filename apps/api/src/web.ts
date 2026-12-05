import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json",
};

/** The built web front end (apps/web/dist), unless WEB_DIST points elsewhere. */
export const defaultWebDist = () => process.env.WEB_DIST ?? fileURLToPath(new URL("../../web/dist/", import.meta.url));

/**
 * Serves the static board, pay and integrator pages. `/pay` and `/pay/` map to `pay/index.html`.
 * Returns undefined for paths that are not files of the build, so the app can answer 404.
 */
export function webHandler(dist = defaultWebDist()): ((c: Context) => Promise<Response | undefined>) | undefined {
  const root = resolve(dist);
  if (!existsSync(join(root, "index.html"))) return undefined;

  const fileFor = async (pathname: string): Promise<string | undefined> => {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return undefined;
    }
    const candidates = rel.endsWith("/") ? [rel + "index.html"] : [rel, rel + "/index.html"];
    for (const cand of candidates) {
      const full = resolve(root, "." + cand);
      if (full !== root && !full.startsWith(root + sep)) continue;
      const s = await stat(full).catch(() => undefined);
      if (s?.isFile()) return full;
    }
    return undefined;
  };

  return async (c) => {
    const file = await fileFor(new URL(c.req.url).pathname);
    if (!file) return undefined;
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const immutable = file.includes(`${sep}assets${sep}`);
    return new Response(await readFile(file), {
      headers: {
        "content-type": type,
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  };
}
