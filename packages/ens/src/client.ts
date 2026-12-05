// Sepolia clients and the router account, configured from the environment.
import {
  createPublicClient,
  createWalletClient,
  http,
  type Account,
  type Address,
  type Chain,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ENSV2_SEPOLIA } from "@ix/shared";

export type EnsAddresses = {
  ethRegistry: Address;
  ethRegistrar: Address;
  verifiableFactory: Address;
  userRegistryImpl: Address;
  permissionedResolverImpl: Address;
  universalResolver: Address;
  mockUsdc: Address;
};

export type EnsReader = {
  publicClient: PublicClient<Transport, Chain>;
  addresses: EnsAddresses;
  /** e.g. "interchange.eth" */
  parentName: string;
};

export type EnsWriter = EnsReader & {
  walletClient: WalletClient<Transport, Chain, Account>;
  account: Account;
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

export const defaultAddresses = (): EnsAddresses => ({ ...ENSV2_SEPOLIA }) as EnsAddresses;

export function createEnsReader(opts: { rpcUrl?: string; parentName?: string } = {}): EnsReader {
  const rpcUrl = opts.rpcUrl ?? requireEnv("SEPOLIA_RPC_URL");
  const publicClient = createPublicClient({
    chain: sepolia,
    transport: http(rpcUrl, { batch: true }),
    batch: { multicall: true },
  }) as PublicClient<Transport, Chain>;
  return {
    publicClient,
    addresses: defaultAddresses(),
    parentName: opts.parentName ?? requireEnv("ENS_PARENT_NAME"),
  };
}

export function createEnsWriter(
  opts: { rpcUrl?: string; parentName?: string; privateKey?: `0x${string}` } = {},
): EnsWriter {
  const reader = createEnsReader(opts);
  const account = privateKeyToAccount(
    opts.privateKey ?? (requireEnv("ENS_ROUTER_PRIVATE_KEY") as `0x${string}`),
  );
  const walletClient = createWalletClient({
    account,
    chain: sepolia,
    transport: http(opts.rpcUrl ?? requireEnv("SEPOLIA_RPC_URL")),
  });
  return { ...reader, walletClient, account };
}

export const etherscanTx = (hash: string) => `https://sepolia.etherscan.io/tx/${hash}`;
export const etherscanAddress = (addr: string) => `https://sepolia.etherscan.io/address/${addr}`;
