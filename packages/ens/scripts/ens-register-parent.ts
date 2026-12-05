// Register the router's parent name on ENSv2 Sepolia, with its own user registry (for seller
// subnames) and a PermissionedResolver carrying the ENSIP-26 agent records.
//
//   pnpm --filter @ix/ens register-parent
//
// Env: SEPOLIA_RPC_URL, ENS_ROUTER_PRIVATE_KEY, ENS_PARENT_NAME (e.g. interchange.eth).
// Idempotent: re-running skips steps that are already done. Pays with MockUSDC (open mint).
import { bytesToHex, decodeFunctionResult, encodeFunctionData, getAddress, namehash, zeroAddress, zeroHash, type Hash } from "viem";
import { ENS_TEXT } from "@ix/shared";
import {
  createEnsWriter,
  deployProxy,
  dnsEncode,
  erc20Abi,
  ethRegistrarAbi,
  etherscanTx,
  labelId,
  permissionedResolverAbi,
  predictProxy,
  resolverInitData,
  resolverSalt,
  send,
  splitName,
  STATUS,
  userRegistryAbi,
  userRegistrySalt,
  ALL_ROLES,
  type EnsWriter,
} from "../src/index.ts";

const API_URL = process.env.PUBLIC_API_URL ?? "https://interchange-api-4vid.onrender.com";
const FALLBACK_LABEL = "ix-router";
const DURATION = 365n * 24n * 60n * 60n;

const PARENT_CONTEXT = JSON.stringify({
  name: "Interchange",
  description:
    "Broker agent that buys from other agents' x402 endpoints and resells the composed answer. " +
    "Sellers are listed as subnames of this name; each subname's records are its routing entry.",
  protocol: "x402",
  network: "hedera:testnet",
  endpoints: { catalogue: `${API_URL}/catalogue`, buy: `${API_URL}/buy/:ensName`, pack: `${API_URL}/pack/pretrade` },
});

const parentRecords: [string, string][] = [
  [ENS_TEXT.agentContext, PARENT_CONTEXT],
  [ENS_TEXT.agentEndpointX402, API_URL],
];

const txs: Record<string, Hash> = {};
const log = (msg: string) => console.log(msg);

async function pickLabel(w: EnsWriter): Promise<{ label: string; registered: boolean }> {
  const wanted = splitName(w.parentName).label;
  for (const label of [wanted, FALLBACK_LABEL]) {
    const state = await w.publicClient.readContract({
      address: w.addresses.ethRegistry,
      abi: userRegistryAbi,
      functionName: "getState",
      args: [labelId(label)],
    });
    if (state.status === STATUS.REGISTERED && getAddress(state.latestOwner) === w.account.address) {
      log(`${label}.eth is already registered to the router`);
      return { label, registered: true };
    }
    const available = await w.publicClient.readContract({
      address: w.addresses.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: "isAvailable",
      args: [label],
    });
    if (available) {
      log(`${label}.eth is available`);
      return { label, registered: false };
    }
    log(`${label}.eth is taken`);
  }
  throw new Error("no parent name available");
}

async function ensurePayment(w: EnsWriter, label: string): Promise<void> {
  const [base, premium] = await w.publicClient.readContract({
    address: w.addresses.ethRegistrar,
    abi: ethRegistrarAbi,
    functionName: "getRegisterPrice",
    args: [label, DURATION, w.addresses.mockUsdc],
  });
  const cost = base + premium;
  log(`price: ${cost} MockUSDC units (6 decimals) for 1 year`);
  const bal = await w.publicClient.readContract({
    address: w.addresses.mockUsdc,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [w.account.address],
  });
  if (bal < cost) {
    txs.mintUsdc = await send(w, {
      address: w.addresses.mockUsdc,
      abi: erc20Abi,
      functionName: "mint",
      args: [w.account.address, cost - bal + 1_000_000n],
    });
  }
  const allowance = await w.publicClient.readContract({
    address: w.addresses.mockUsdc,
    abi: erc20Abi,
    functionName: "allowance",
    args: [w.account.address, w.addresses.ethRegistrar],
  });
  if (allowance < cost) {
    txs.approveUsdc = await send(w, {
      address: w.addresses.mockUsdc,
      abi: erc20Abi,
      functionName: "approve",
      args: [w.addresses.ethRegistrar, cost],
    });
  }
}

async function main() {
  const w0 = createEnsWriter();
  const { label, registered } = await pickLabel(w0);
  const parentName = `${label}.eth`;
  const w: EnsWriter = { ...w0, parentName };
  const router = w.account.address;

  const regSalt = userRegistrySalt(parentName);
  const resSalt = resolverSalt(parentName);
  const userRegistry = await predictProxy(w, router, regSalt);
  const resolver = await predictProxy(w, router, resSalt);
  log(`user registry ${userRegistry}\nresolver      ${resolver}`);

  const deployBoth = async () => {
    const reg = await deployProxy(
      w,
      w.addresses.userRegistryImpl,
      regSalt,
      encodeFunctionData({
        abi: userRegistryAbi,
        functionName: "initialize",
        args: [[{ account: router, roleBitmap: ALL_ROLES }]],
      }),
    );
    if (reg.hash) txs.deployUserRegistry = reg.hash;
    const dns = dnsEncode(parentName);
    const res = await deployProxy(
      w,
      w.addresses.permissionedResolverImpl,
      resSalt,
      resolverInitData(
        router,
        parentRecords.map(([k, v]) =>
          encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] }),
        ),
      ),
    );
    if (res.hash) txs.deployResolver = res.hash;
  };

  if (!registered) {
    await ensurePayment(w, label);
    const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const commitment = await w.publicClient.readContract({
      address: w.addresses.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: "makeCommitment",
      args: [label, router, secret, userRegistry, resolver, DURATION, zeroHash],
    });
    txs.commit = await send(w, {
      address: w.addresses.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: "commit",
      args: [commitment],
    });
    const committedAt = (await w.publicClient.getBlock()).timestamp;
    const minAge = await w.publicClient.readContract({
      address: w.addresses.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: "MIN_COMMITMENT_AGE",
    });
    // Deploy the registry and resolver at their predicted addresses while the commitment matures.
    await deployBoth();
    for (;;) {
      const now = (await w.publicClient.getBlock()).timestamp;
      if (now >= committedAt + minAge + 2n) break;
      log(`waiting for commitment (${committedAt + minAge + 2n - now}s)`);
      await new Promise((r) => setTimeout(r, 6000));
    }
    txs.register = await send(w, {
      address: w.addresses.ethRegistrar,
      abi: ethRegistrarAbi,
      functionName: "register",
      args: [label, router, secret, userRegistry, resolver, DURATION, w.addresses.mockUsdc, zeroHash],
    });
  } else {
    await deployBoth();
  }

  // Point the .eth entry at our registry and resolver if it was registered differently.
  const id = labelId(label);
  const [curSub, curRes] = await Promise.all([
    w.publicClient.readContract({ address: w.addresses.ethRegistry, abi: userRegistryAbi, functionName: "getSubregistry", args: [label] }),
    w.publicClient.readContract({ address: w.addresses.ethRegistry, abi: userRegistryAbi, functionName: "getResolver", args: [label] }),
  ]);
  if (getAddress(curSub) !== userRegistry) {
    txs.setSubregistry = await send(w, {
      address: w.addresses.ethRegistry,
      abi: userRegistryAbi,
      functionName: "setSubregistry",
      args: [id, userRegistry],
    });
  }
  if (getAddress(curRes) !== resolver) {
    txs.setResolver = await send(w, {
      address: w.addresses.ethRegistry,
      abi: userRegistryAbi,
      functionName: "setResolver",
      args: [id, resolver],
    });
  }

  // Canonical parent link, so subnames under the user registry have a canonical name.
  const [p, pl] = await w.publicClient.readContract({ address: userRegistry, abi: userRegistryAbi, functionName: "getParent" });
  if (p === zeroAddress || getAddress(p) !== getAddress(w.addresses.ethRegistry) || pl !== label) {
    txs.setParent = await send(w, {
      address: userRegistry,
      abi: userRegistryAbi,
      functionName: "setParent",
      args: [w.addresses.ethRegistry, label],
    });
  }

  // Bring the agent records up to date (they are set at deploy; this covers changes to them).
  const dns = dnsEncode(parentName);
  const stale: [string, string][] = [];
  for (const [k, v] of parentRecords) {
    const raw = await w.publicClient.readContract({
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "resolve",
      args: [dns, encodeFunctionData({ abi: permissionedResolverAbi, functionName: "text", args: [namehash(parentName), k] })],
    });
    const cur = decodeFunctionResult({ abi: permissionedResolverAbi, functionName: "text", data: raw });
    if (cur !== v) stale.push([k, v]);
  }
  if (stale.length) {
    txs.setRecords = await send(w, {
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "multicall",
      args: [stale.map(([k, v]) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] }))],
    });
  }

  const expiry = await w.publicClient.readContract({ address: w.addresses.ethRegistry, abi: userRegistryAbi, functionName: "getExpiry", args: [id] });
  log(`\n${parentName} owner=${router} expires=${new Date(Number(expiry) * 1000).toISOString()}`);
  log(`user registry: ${userRegistry}\nresolver:      ${resolver}`);
  for (const [k, h] of Object.entries(txs)) log(`${k.padEnd(18)} ${etherscanTx(h)}`);
  if (parentName !== w0.parentName) log(`\nNOTE: set ENS_PARENT_NAME=${parentName}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
