// On-chain reads and the swap itself: Chainlink HBAR/USD on Hedera, a SaucerSwap V2 quote taken by
// simulating the exact swap from our own address, and the swap through the V2 router.
import { ContractExecuteTransaction, ContractId, Hbar, Status, type Client } from "@hashgraph/sdk";
import { decodeFunctionResult, encodeFunctionData, encodePacked, parseAbi, type Hex } from "viem";
import { MIRROR } from "@ix/shared";

/** Hedera testnet ids. Tokens are pinned by id; only 0.0.429274 counts as USDC. */
export const TESTNET = {
  whbar: "0.0.15058",
  usdc: "0.0.429274",
  /** SaucerSwap V2 SwapRouter. */
  router: "0.0.1414040",
  /** SaucerSwap V2 WHBAR/USDC (0.0.429274) pool, 0.15% fee tier: the only fee tier with a pool. */
  pool: "0.0.11736691",
  poolFee: 1500,
  /** Chainlink HBAR/USD proxy on Hedera testnet (8 decimals), from Chainlink's feed directory. */
  chainlinkHbarUsd: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a",
} as const;

export const longZero = (id: string): Hex => `0x${BigInt(id.split(".")[2]!).toString(16).padStart(40, "0")}` as Hex;

const ROUTER_ABI = parseAbi([
  "struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }",
  "function exactInput(ExactInputParams params) payable returns (uint256 amountOut)",
]);
const AGGREGATOR_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

export interface SwapParams {
  /** tinybar */
  amountIn: bigint;
  /** USDC base units (6 decimals) */
  minOut: bigint;
  /** EVM address that receives the USDC: our account. */
  recipient: Hex;
  /** unix seconds */
  deadline: number;
}

/** Calldata for HBAR -> USDC through the 0.15% pool. The router wraps the HBAR sent with the call. */
export function swapCalldata(p: SwapParams): Hex {
  const path = encodePacked(["address", "uint24", "address"], [longZero(TESTNET.whbar), TESTNET.poolFee, longZero(TESTNET.usdc)]);
  return encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "exactInput",
    args: [{ path, recipient: p.recipient, deadline: BigInt(p.deadline), amountIn: p.amountIn, amountOutMinimum: p.minOut }],
  });
}

export interface OraclePrice {
  price: number;
  /** 8 decimals */
  answer: bigint;
  updatedAt: number;
  ageSec: number;
}

export interface PoolQuote {
  amountOut: bigint;
  /** Gas the swap used in the simulation. */
  gas?: number;
}

export interface ChainReader {
  chainlink(): Promise<OraclePrice>;
  /** Output of the exact swap, simulated from `recipient` against the latest state. Throws if the swap would revert. */
  quote(p: SwapParams): Promise<PoolQuote>;
}

/** Reads through the mirror node's free `contracts/call` (eth_call semantics; value in tinybar). */
export function mirrorChain(opts: { baseUrl?: string; fetch?: typeof fetch; now?: () => Date } = {}): ChainReader {
  const base = (opts.baseUrl ?? process.env.MIRROR_URL ?? MIRROR.testnet).replace(/\/$/, "");
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? (() => new Date());
  const call = async (body: Record<string, unknown>): Promise<Hex> => {
    const res = await f(`${base}/api/v1/contracts/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ block: "latest", ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await res.json().catch(() => ({}))) as { result?: Hex; _status?: { messages?: { message?: string; detail?: string; data?: string }[] } };
    if (!res.ok || !j.result) {
      const m = j._status?.messages?.[0];
      throw new Error(`contract call failed (${res.status}): ${[m?.message, m?.detail].filter(Boolean).join(": ") || "no result"}`);
    }
    return j.result;
  };
  return {
    async chainlink() {
      const data = encodeFunctionData({ abi: AGGREGATOR_ABI, functionName: "latestRoundData" });
      const r = await call({ to: TESTNET.chainlinkHbarUsd, data, estimate: false });
      const [, answer, , updatedAt] = decodeFunctionResult({ abi: AGGREGATOR_ABI, functionName: "latestRoundData", data: r });
      if (answer <= 0n) throw new Error("Chainlink HBAR/USD answered a non-positive price");
      const at = Number(updatedAt);
      return { price: Number(answer) / 1e8, answer, updatedAt: at, ageSec: Math.floor(now().getTime() / 1000) - at };
    },
    async quote(p) {
      const data = swapCalldata(p);
      const tx = { from: p.recipient, to: longZero(TESTNET.router), data, value: Number(p.amountIn), gas: 1_000_000 };
      const out = await call({ ...tx, estimate: false });
      const amountOut = decodeFunctionResult({ abi: ROUTER_ABI, functionName: "exactInput", data: out });
      const gas = await call({ ...tx, estimate: true }).then((g) => Number(BigInt(g)), () => undefined);
      return { amountOut, gas };
    },
  };
}

export interface SwapResult {
  ok: boolean;
  txId: string;
  status: string;
  amountOut?: bigint;
  consensusTimestamp?: string;
  error?: string;
}

export interface SwapExecutor {
  swap(p: SwapParams & { gas: number }): Promise<SwapResult>;
}

/** Sends the swap with the Hedera SDK from the operator account: exact HBAR in, USDC out to `recipient`. */
export function sdkSwapExecutor(client: Client): SwapExecutor {
  return {
    async swap(p) {
      const tx = await new ContractExecuteTransaction()
        .setContractId(ContractId.fromString(TESTNET.router))
        .setGas(p.gas)
        .setPayableAmount(Hbar.fromTinybars(p.amountIn.toString()))
        .setFunctionParameters(Buffer.from(swapCalldata(p).slice(2), "hex"))
        .execute(client);
      const txId = tx.transactionId.toString();
      try {
        const record = await tx.getRecord(client);
        const ok = record.receipt.status === Status.Success;
        const raw = record.contractFunctionResult?.bytes;
        const amountOut =
          ok && raw?.length
            ? decodeFunctionResult({ abi: ROUTER_ABI, functionName: "exactInput", data: `0x${Buffer.from(raw).toString("hex")}` })
            : undefined;
        const ts = record.consensusTimestamp;
        return {
          ok,
          txId,
          status: record.receipt.status.toString(),
          amountOut,
          consensusTimestamp: `${ts.seconds.toString()}.${String(ts.nanos.toNumber()).padStart(9, "0")}`,
        };
      } catch (e) {
        const status = (e as { status?: { toString(): string } }).status?.toString() ?? "UNKNOWN";
        return { ok: false, txId, status, error: e instanceof Error ? e.message : String(e) };
      }
    },
  };
}
