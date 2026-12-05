// Enhanced Access Control demo: a seller key may edit its own price on its subname,
// but its attempt to edit the router-only reliability record is rejected on-chain.
//
//   ENS_DEMO_SELLER_KEY_FILE=/path/outside/repo/demo-seller.env pnpm --filter @ix/ens eac-demo
//
// The seller key is generated on first run and stored in that file (never in the repo).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  http,
  parseEther,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ENS_TEXT } from "@ix/shared";
import {
  createEnsWriter,
  createSellerResolver,
  createSellerSubname,
  dnsEncode,
  etherscanTx,
  getSubnameState,
  grantSellerRoles,
  keyResource,
  permissionedResolverAbi,
  RESOLVER_ROLES,
} from "../src/index.ts";

const LABEL = process.env.ENS_DEMO_LABEL ?? "demo-seller";
const API_URL = process.env.PUBLIC_API_URL ?? "https://interchange-api-4vid.onrender.com";

function loadOrCreateKey(file: string): Hex {
  if (existsSync(file)) {
    const m = /^DEMO_SELLER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})$/m.exec(readFileSync(file, "utf8"));
    if (!m) throw new Error(`no DEMO_SELLER_PRIVATE_KEY in ${file}`);
    return m[1] as Hex;
  }
  const key = generatePrivateKey();
  writeFileSync(file, `DEMO_SELLER_PRIVATE_KEY=${key}\n`, { mode: 0o600 });
  return key;
}

async function main() {
  const keyFile = process.env.ENS_DEMO_SELLER_KEY_FILE;
  if (!keyFile) throw new Error("set ENS_DEMO_SELLER_KEY_FILE to a path outside the repository");
  const w = createEnsWriter();
  const seller = privateKeyToAccount(loadOrCreateKey(keyFile));
  const sellerWallet = createWalletClient({ account: seller, chain: sepolia, transport: http(process.env.SEPOLIA_RPC_URL) });
  const pc = w.publicClient;
  const name = `${LABEL}.${w.parentName}`;
  const out: Record<string, string> = {};
  console.log(`seller key ${seller.address}`);

  // 1. Gas for the seller.
  if ((await pc.getBalance({ address: seller.address })) < parseEther("0.002")) {
    const hash = await w.walletClient.sendTransaction({ to: seller.address, value: parseEther("0.005") });
    await pc.waitForTransactionReceipt({ hash });
    out.fundSeller = hash;
  }

  // 2. A subname for the demo seller, then key-scoped grants (no registry roles, no reliability keys).
  const created = await createSellerSubname(w, LABEL, {
    name: "EAC demo seller",
    endpoint: `${API_URL}/catalogue`,
    method: "GET",
    price: "1000",
    asset: "HBAR",
    payTo: process.env.HEDERA_ACCOUNT_ID ?? "0.0.0",
    category: "other",
  });
  for (const [k, h] of Object.entries(created.txs)) out[k] = h;
  const { resolver } = await getSubnameState(w, LABEL);
  const canPrice = (await pc.readContract({ address: resolver, abi: permissionedResolverAbi, functionName: "hasRoles", args: [keyResource(ENS_TEXT.price), RESOLVER_ROLES.SET_TEXT, seller.address] }));
  if (!canPrice) out.grantSellerRoles = await grantSellerRoles(w, LABEL, seller.address);
  const canSuccess = await pc.readContract({ address: resolver, abi: permissionedResolverAbi, functionName: "hasRoles", args: [keyResource(ENS_TEXT.success), RESOLVER_ROLES.SET_TEXT, seller.address] });
  console.log(`${name} resolver ${resolver}`);
  console.log(`seller may set ix.price: true, ix.success: ${canSuccess}`);

  const dns = dnsEncode(name);
  const newPrice = String(1000 + Math.floor(Date.now() / 1000) % 1000);

  // 3a. Allowed: seller edits its own price.
  const { request } = await pc.simulateContract({
    account: seller,
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "setText",
    args: [dns, ENS_TEXT.price, newPrice],
  });
  out.sellerSetPrice = await sellerWallet.writeContract(request);
  const okReceipt = await pc.waitForTransactionReceipt({ hash: out.sellerSetPrice as Hex });
  console.log(`(a) seller setText ix.price=${newPrice}: ${okReceipt.status}`);

  // 3b. Rejected: seller tries to inflate its reliability score.
  try {
    await pc.simulateContract({
      account: seller,
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "setText",
      args: [dns, ENS_TEXT.success, "1"],
    });
    throw new Error("expected the reliability write to revert");
  } catch (e) {
    const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (!(revert instanceof ContractFunctionRevertedError) || revert.data?.errorName !== "EACUnauthorizedAccountRoles") throw e;
    const [resource, roles, account] = revert.data.args as [bigint, bigint, string];
    console.log(`(b) simulate setText ix.success: reverts EACUnauthorizedAccountRoles(`);
    console.log(`      resource=${resource === keyResource(ENS_TEXT.success) ? 'keccak256("ix.success")' : resource}, roles=${roles} (ROLE_SET_TEXT), account=${account})`);
  }
  // Send it anyway (fixed gas, no estimate) so the rejection is visible as a failed transaction.
  out.sellerSetSuccessRejected = await sellerWallet.sendTransaction({
    to: resolver,
    data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, ENS_TEXT.success, "1"] }),
    gas: 120_000n,
  });
  const bad = await pc.waitForTransactionReceipt({ hash: out.sellerSetSuccessRejected as Hex });
  console.log(`    sent anyway: ${bad.status}`);

  // 4. The router reads the new price through the Universal Resolver.
  const got = await createSellerResolver(w, { ttlMs: 0 }).resolveSeller(name);
  console.log(`resolveSeller(${name}).price = ${got?.price} reliability.success = ${got?.reliability.success}`);
  console.log(`seller balance ${formatEther(await pc.getBalance({ address: seller.address }))} ETH`);
  for (const [k, h] of Object.entries(out)) console.log(`${k.padEnd(26)} ${etherscanTx(h)}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
