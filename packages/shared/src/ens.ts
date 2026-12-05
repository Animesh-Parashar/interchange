// ENS records on each seller subname.
// Text records use setText + ROLE_SET_TEXT; data records (ENSIP-24) use setData + ROLE_SET_DATA.
// One PermissionedResolver per seller: the deployed resolver scopes roles per key, not per name.

export const ENS_TEXT = {
  agentContext: "agent-context", // ENSIP-26
  agentEndpointX402: "agent-endpoint[x402]", // ENSIP-26
  // seller-editable after claim
  category: "ix.category",
  price: "ix.price",
  hederaAccount: "ix.hedera-account",
  // router-only (never granted to a seller)
  probes: "ix.probes",
  success: "ix.success",
  lastOk: "ix.last-ok",
} as const;

export const ENS_DATA = {
  /** ENSIP-28: abi.encode(address) of the seller's key-derived EVM alias (not the long-zero form). */
  accountsHedera: "accounts[296]",
  /** ENSIP-28 proof: key is accounts[296][<lowercase address>], value abi.encode(uint256 expiresAt, bytes sig). */
  accountsHederaProof: (addr: string) => `accounts[296][${addr.toLowerCase()}]`,
  /** ENSIP-31 */
  paymentPreference: "payment-preference",
} as const;

/** ENSIP-25 key on the router name. */
export const ensip25Key = (erc7930Registry: string, agentId: string) =>
  `agent-registration[${erc7930Registry}][${agentId}]`;

/** ENSIP-28 consent: EIP-712 domain chainId is where the records live (Sepolia); 296 is accountChainId. */
export const ENSIP28_DOMAIN_CHAIN_ID = 11155111;
export const HEDERA_TESTNET_CHAIN_ID = 296;

export const SELLER_EDITABLE_TEXT = [
  ENS_TEXT.agentEndpointX402,
  ENS_TEXT.agentContext,
  ENS_TEXT.category,
  ENS_TEXT.price,
  ENS_TEXT.hederaAccount,
] as const;
export const SELLER_EDITABLE_DATA = [ENS_DATA.accountsHedera, ENS_DATA.paymentPreference] as const;
export const ROUTER_ONLY_TEXT = [ENS_TEXT.probes, ENS_TEXT.success, ENS_TEXT.lastOk] as const;

/** ENSv2 Sepolia deployment (contracts-v2 07e55a05). */
export const ENSV2_SEPOLIA = {
  rootRegistry: "0xb458d6a3a77919449d03e7a6903c26827c1ec43f",
  ethRegistry: "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4",
  ethRegistrar: "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3",
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991",
  userRegistryImpl: "0x0822d199699f0a9D378617817a1439663234a126",
  permissionedResolverImpl: "0x115eb53F0c60696633855F90b138178Fb40b2b2C",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
  mockUsdc: "0x240b0316Df57887DBBE58b586508b19e633a14aa",
} as const;
