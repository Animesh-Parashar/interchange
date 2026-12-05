// Edit a seller-editable text record on your own subname, directly on Sepolia, with your own key.
//
//   SELLER_KEY_FILE=/path/outside/repo/seller.env SEPOLIA_RPC_URL=https://... \
//     pnpm --filter @ix/ens seller-edit --ens my-seller.interchange.eth --key ix.price --value 2000000
//
// Run `claim` first: the claim grants your key ROLE_SET_TEXT on the seller-editable keys of your
// own resolver. The key's EVM address needs a little Sepolia ETH for gas.
// Router-only keys (ix.probes, ix.success, ix.last-ok) are refused on-chain; pass --send-anyway to
// send such a write regardless and get the reverted transaction on Etherscan.
import { parseArgs } from "node:util";
import {
  BaseError,
  ContractFunctionRevertedError,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  http,
  type Hex,
} from "viem";
import { sepolia } from "viem/chains";
import { SELLER_EDITABLE_TEXT } from "@ix/shared";
import {
  consentKey,
  createEnsReader,
  dnsEncode,
  etherscanTx,
  keyResource,
  permissionedResolverAbi,
  readSellerRecords,
  registryResolver,
  RESOLVER_ROLES,
  splitName,
} from "../src/index.ts";
import { loadSellerKey } from "./seller-key.ts";

const { values: args } = parseArgs({
  options: {
    ens: { type: "string" },
    key: { type: "string" },
    value: { type: "string" },
    "key-file": { type: "string" },
    "send-anyway": { type: "boolean", default: false },
  },
});

async function main() {
  const ens = args.ens?.toLowerCase();
  const key = args.key;
  const value = args.value;
  if (!ens || !key || value === undefined) throw new Error("usage: --ens <name> --key <text key> --value <value>");
  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
  const seller = consentKey(loadSellerKey(args["key-file"]).privateKey).account;
  const r = createEnsReader({ rpcUrl, parentName: splitName(ens).parent });
  const pc = r.publicClient;

  const resolver = await registryResolver(r, ens);
  if (!resolver) throw new Error(`${ens} is not registered with a resolver`);
  const allowed = await pc.readContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "hasRoles",
    args: [keyResource(key), RESOLVER_ROLES.SET_TEXT, seller.address],
  });
  const balance = await pc.getBalance({ address: seller.address });
  console.log(`${ens} resolver ${resolver}`);
  console.log(`seller ${seller.address}, ${formatEther(balance)} Sepolia ETH, may set ${key}: ${allowed}`);
  if (!(SELLER_EDITABLE_TEXT as readonly string[]).includes(key)) console.log(`${key} is not a seller-editable key`);

  const dns = dnsEncode(ens);
  const wallet = createWalletClient({ account: seller, chain: sepolia, transport: http(rpcUrl) });
  let request;
  try {
    ({ request } = await pc.simulateContract({
      account: seller,
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "setText",
      args: [dns, key, value],
    }));
  } catch (e) {
    const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
    if (!(revert instanceof ContractFunctionRevertedError)) throw e;
    console.log(`setText ${key} rejected: ${revert.data?.errorName ?? revert.shortMessage}(${(revert.data?.args ?? []).join(", ")})`);
    if (!args["send-anyway"]) process.exit(1);
    const hash = await wallet.sendTransaction({
      to: resolver,
      data: encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, key, value] }),
      gas: 120_000n,
    });
    const receipt = await pc.waitForTransactionReceipt({ hash: hash as Hex });
    console.log(`sent anyway: ${receipt.status}  ${etherscanTx(hash)}`);
    return;
  }
  const hash = await wallet.writeContract(request);
  const receipt = await pc.waitForTransactionReceipt({ hash });
  console.log(`setText ${key}=${value}: ${receipt.status}  ${etherscanTx(hash)}`);
  // Read it back the way the router does: through the Universal Resolver.
  const { records } = await readSellerRecords(r, ens);
  const now = (records.text as Record<string, string>)[key];
  if (now !== undefined) console.log(`resolved now: ${key}=${now}`);
}

main().catch((e) => {
  console.error(e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : e);
  process.exit(1);
});
