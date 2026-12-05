// @x402/hedera encodes the signed transfer with Node's Buffer.
import { Buffer } from "buffer";

const g = globalThis as { Buffer?: unknown; global?: unknown };
g.Buffer ??= Buffer;
g.global ??= globalThis;
