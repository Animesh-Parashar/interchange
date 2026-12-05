import { serve } from "@hono/node-server";
import { createApp, loadSeed } from "./app.ts";
import type { TapeEntry } from "@ix/shared";

const tape: TapeEntry[] = [];
const app = createApp({ sellers: loadSeed, tape: () => tape });
const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`interchange api on :${port}`));
