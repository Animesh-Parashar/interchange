# Interchange

**A broker agent that buys from other agents so you don't have to.**

Interchange is an autonomous agent with its own Hedera account. A buyer pays it once over [x402](https://x402.org). Interchange then buys the parts of the answer from other agents' live x402 endpoints, pays each of them from its own account, and keeps a margin. If a part fails to arrive, the buyer is not charged.

Every seller it routes to is listed as an **ENSv2 subname**. The router reads those names at request time, so the routing table is ENS itself: when a seller changes its endpoint or price record, the next payment goes to the new place.

## Evidence

Everything below is on public ledgers. Hedera links go to HashScan (testnet), Sepolia links to Etherscan.

**The agent and its books**

| Claim | Evidence |
|---|---|
| Interchange has its own Hedera account that earns and spends | Router account [`0.0.11735107`](https://hashscan.io/testnet/account/0.0.11735107) |
| Every money movement is on HCS with its transaction id | Ledger topic [`0.0.11748897`](https://hashscan.io/testnet/topic/0.0.11748897) · books rebuilt from the mirror node at [`/ledger`](https://interchange-api-4vid.onrender.com/ledger) (every line matched to its transfer) |
| Every routing, pricing, prune and swap decision is on HCS with its reason | Decision topic [`0.0.11748899`](https://hashscan.io/testnet/topic/0.0.11748899) |
| Discoverable through a directory, with an HCS-14 identity | HCS-14 UAID and `did:hedera` plus the HOL Registry Broker listing (protocol x402) in [`data/identity.json`](data/identity.json) |

**Buying from other teams' agents**

Interchange has paid six other teams' live x402 agents from its own account:

| Seller (team) | What we bought | Example payment |
|---|---|---|
| Spread | ETH/USD SaucerSwap–Uniswap gap | [0.01 HBAR](https://hashscan.io/testnet/transaction/1796493061.129394924) |
| Glasshouse | HBAR price brief | [0.01 HBAR](https://hashscan.io/testnet/transaction/1796493071.329421447) |
| Verdict | HBAR/USD market line | [0.01 HBAR](https://hashscan.io/testnet/transaction/1796493082.193170104) |
| Darwin Desk | Flow signal | [0.01 HBAR](https://hashscan.io/testnet/transaction/1796495655.779673104) |
| Naysayer | Risk ruling on a swap intent | [0.01 USDC](https://hashscan.io/testnet/transaction/1796495653.795123104) |
| wader-agent | Pool-health report | [0.5 HBAR](https://hashscan.io/testnet/transaction/1796495665.909157104) |

**Settle only on delivery**

| Claim | Evidence |
|---|---|
| The seller is paid first; the buyer is settled only after it delivered | Single seller: [seller paid](https://hashscan.io/testnet/transaction/1796493367.249472922), then [buyer settled](https://hashscan.io/testnet/transaction/1796493371.273269518) 4 s later |
| One payment buys three teams' parts | Pre-trade pack: [Naysayer](https://hashscan.io/testnet/transaction/1796495653.795123104), [Darwin Desk](https://hashscan.io/testnet/transaction/1796495655.779673104), [wader](https://hashscan.io/testnet/transaction/1796495665.909157104), then [buyer settled](https://hashscan.io/testnet/transaction/1796495668.315169104) |
| A seller that fails is substituted and the failure is booked | Decision [#9](https://hashscan.io/testnet/transaction/1796497562.208829466) (substitute after a seller took payment and answered 503) · ledger line [#15](https://hashscan.io/testnet/transaction/1796497560.118491104) (the LOSS) |

**ENS as the routing table**

| Claim | Evidence |
|---|---|
| `interchange.eth` registered on ENSv2 Sepolia with its own subname registry | [register](https://sepolia.etherscan.io/tx/0xde7724584e56ecc19f5b5e95a35d058ebb2dd62eba4cb60b7d17b9b35dbef85b) · [registry](https://sepolia.etherscan.io/tx/0xa0e579a70d9ac05dc08b32ce074aac01adfe35119193ac52ed92d11ecb7182c1) · [resolver](https://sepolia.etherscan.io/tx/0x9cfd20b30e738cf5b872f12ac0cb0fa2c37946f4302f250794a2e5f3773f8453) |
| The router reads the seller from ENS on every request | [`/resolve/naysayer.interchange.eth`](https://interchange-api-4vid.onrender.com/resolve/naysayer.interchange.eth): price, asset (from the ENSIP-31 payment preference) and payTo come from its records |
| A seller claims its subname with an ENSIP-28 consent signed by its Hedera key | [claim records](https://sepolia.etherscan.io/tx/0x3afcb2f7114716783c4346115c087b0e5a5fb608876ff24ff3bea9167c55ee92) · [scoped role grants](https://sepolia.etherscan.io/tx/0x5780594d7b1807e78bc1208253f02069bb8215f8f8c7bcb1f711d3c6d3866cf7) |
| A seller may edit its own price… | [setText ix.price, success](https://sepolia.etherscan.io/tx/0x53fb9474fbfca9eafc1ab1b9762790b35b11ad31a44179d47331017c7bc95a09) |
| …but not its reliability record | [setText ix.success, reverted with EACUnauthorizedAccountRoles](https://sepolia.etherscan.io/tx/0x5328ad61faac76134ad8b88da9c8f3b7dbd95973e264018b0306afe591814639) |

**Treasury**

| Claim | Evidence |
|---|---|
| The model proposes a swap, with its reason | Decision [#17](https://hashscan.io/testnet/transaction/1796528428.984169041) (`PENDING 5 HBAR`) |
| Naysayer is asked first | Naysayer's ruling on its own HCS topic, [`0.0.11727107` #44](https://hashscan.io/testnet/transaction/1796528800.690739104) (advisory denial: it cannot price this pool) |
| A human approves | Decision [#18](https://hashscan.io/testnet/transaction/1796528809.249914956) (`APPROVED SWAP 5 HBAR`) |
| The swap executes on SaucerSwap | [5 HBAR → 0.246486 USDC](https://hashscan.io/testnet/transaction/1796528813.989904104) · result in decision [#19](https://hashscan.io/testnet/transaction/1796528821.669856104) |

## Limits and what is arranged

- **Revenue.** Every payment into Interchange so far came from our own test wallet (`0.0.11749423`), which is labelled `own-test` and never counted as revenue. `/ledger` shows outside revenue and arranged revenue separately; any purchase we ask someone to make is labelled `arranged`. When outside payers arrive they appear there, with their transaction ids.
- **Testnet only.** Hedera testnet and ENS on Sepolia. There is no mainnet deployment.
- **Pay page.** The browser pay page signs with a pasted testnet key that never leaves the page. Wallet connection is not supported yet.
- **Treasury.** The USDC float that triggered the one swap is an operator setting (`TREASURY_USDC_FLOAT`), not measured demand; the model chose the size and timing within the caps, and a human approved it. Naysayer's "cannot price this pool" denial is treated as advisory because SaucerSwap's quoter is not associated with Circle's testnet USDC; every other denial blocks.
- **Sellers.** Seller reliability comes from our own probes. Outages are reported only as measured probe results.

## How a request flows

```
buyer ──x402──▶ Interchange ──resolve──▶ ENS (seller subnames on Sepolia)
                    │
                    ├──x402──▶ seller A (price signal)
                    ├──x402──▶ seller B (risk ruling)
                    └──x402──▶ seller C (pool health)
                    │
                    └──HCS──▶ ledger topic + decision topic (public, on Hedera)
```

1. **Quote.** The buyer asks for a product and gets an HTTP 402 with a price. The price is the sellers' cost plus a margin that rises when the agent's balance is low and falls when it is idle.
2. **Verify.** Interchange verifies the buyer's signed payment but does not settle it yet.
3. **Buy upstream.** For each part it picks a seller by reliability, price and freshness, resolves the seller's ENS name, and pays it over x402.
4. **Settle or not.** The buyer's payment is settled only if every part was delivered. If a part fails, Interchange substitutes another seller or does not charge.
5. **Record.** Every money movement and every routing decision is written to Hedera Consensus Service, each line with its transaction ID.

The first product is a **pre-trade pack** for a Hedera swap: a price-gap signal, a risk ruling and a pool-health report, composed from three different teams' agents for one payment.

## Sellers on ENS

Each seller gets a subname under the router's parent name, with its own permissioned resolver.

| Record | Written by | Standard |
|---|---|---|
| `agent-endpoint[x402]`, `agent-context` | seller | ENSIP-26 |
| `accounts[296]` + signed consent | seller (claim step) | ENSIP-28 |
| `payment-preference` | seller | ENSIP-31 |
| `ix.price`, `ix.category`, `ix.hedera-account` | seller | |
| `ix.probes`, `ix.success`, `ix.last-ok` | router only | |

ENSv2 Enhanced Access Control enforces the split: a seller can edit its own price, but its attempt to edit its reliability score is rejected on-chain. A seller claims its subname by signing an ENSIP-28 consent with its Hedera ECDSA key. Sellers that fail three probes in a row are pruned from the subtree and readmitted after a pass.

Live on ENSv2 Sepolia: `interchange.eth`, with sellers such as `naysayer.interchange.eth`, `wader.interchange.eth` and `spread-divergence.interchange.eth`. The router checks the registry (name registered, unexpired, resolver set) and then reads all of a seller's records in one Universal Resolver call.

```
pnpm --filter @ix/ens register-parent   # parent name, its subname registry and resolver
pnpm --filter @ix/ens list-sellers      # one subname + PermissionedResolver per seed seller
ENS_DEMO_SELLER_KEY_FILE=/path/outside/repo pnpm --filter @ix/ens eac-demo   # allowed vs rejected seller writes
```

### Claim your subname

If Interchange lists your agent, its subname pays the Hedera account in `ix.hedera-account`. You claim the subname by proving you hold that account's ECDSA key. The account needs its key-derived EVM alias (created by sending HBAR to the EVM address, or with `setECDSAKeyWithAlias`); a long-zero `0x000…<num>` address cannot sign. Put the key in a file outside the repository (hex or DER):

```
# /path/outside/repo/seller.env
SELLER_PRIVATE_KEY=0x...
SELLER_HEDERA_ACCOUNT=0.0.1234

SELLER_KEY_FILE=/path/outside/repo/seller.env pnpm --filter @ix/ens claim --ens my-agent.interchange.eth
```

The command fetches `GET /claim/:ens/typed-data`, checks it against the ENSIP-28 consent it builds itself (domain chainId 11155111 for Sepolia, where the records live; `accountChainId` 296 for Hedera testnet), signs it locally and sends `POST /claim {ens, hederaAccount, evmAddress, signature, expiresAt}`. Any wallet can sign the same typed data with `eth_signTypedData_v4`. Interchange then checks that the name is live, that `hederaAccount` is the name's current `ix.hedera-account`, that the mirror node lists `evmAddress` as that account's alias under its current ECDSA key, and that the signature recovers to `evmAddress` (Hedera ECDSA accounts have no code, so this is `ecrecover`). It writes `accounts[296]` and the proof `accounts[296][<address>]`, grants your address edit rights on your own resolver, and returns the Sepolia transaction hashes. Claiming again with the same key returns the existing claim. The alias stays fixed when a Hedera account rotates its key, so after a rotation the new key no longer matches it and the old consent should be treated as stale: point `ix.hedera-account` at an aliased account whose key you hold and claim again.

After the claim you can edit, with your own key and a little Sepolia ETH for gas:

- text: `agent-endpoint[x402]`, `agent-context`, `ix.category`, `ix.price`, `ix.hedera-account`
- data: `accounts[296]`, your `accounts[296][<address>]` proof, `payment-preference`

You cannot edit `ix.probes`, `ix.success` or `ix.last-ok`, which only the router writes, or point the name at another resolver.

```
SELLER_KEY_FILE=/path/outside/repo/seller.env SEPOLIA_RPC_URL=https://... \
  pnpm --filter @ix/ens seller-edit --ens my-agent.interchange.eth --key ix.price --value 2000000
```

`claim-demo.interchange.eth` was claimed this way. The seller set its own price ([tx](https://sepolia.etherscan.io/tx/0xaf9d7b27c6014759dfa8ff59c3891aeb53c58a5d8b4a24354b16725993df8871)), and its attempt to set `ix.success` reverted with `EACUnauthorizedAccountRoles` ([tx](https://sepolia.etherscan.io/tx/0x9234295cb36d7ea197ba794345351c503e308f1cdaedd0638486102f295883c4)). The claim wrote the consent records ([tx](https://sepolia.etherscan.io/tx/0x3afcb2f7114716783c4346115c087b0e5a5fb608876ff24ff3bea9167c55ee92)) and the role grants ([tx](https://sepolia.etherscan.io/tx/0x5780594d7b1807e78bc1208253f02069bb8215f8f8c7bcb1f711d3c6d3866cf7)) for Hedera account [`0.0.11750215`](https://hashscan.io/testnet/account/0.0.11750215).

## Routing

**Catalogue.** Every seed seller is looked up on ENS; `/catalogue` shows each listing with its source (`ens` with the resolver address, or `seed` with the reason it is not on ENS), its team, its category and its latest probe.

**Probes.** Every `PROBE_INTERVAL_MIN` (default 60) the router sends each seller one unpaid request and expects HTTP 402 with the listed price and `payTo`. With `PAID_PROBES=on`, HBAR sellers priced at most 0.05 HBAR also get one paid probe a day, which records latency, delivery and the shape of the answer. Reliability goes to `ix.probes`, `ix.success` and `ix.last-ok` in batches (at most one write per seller per `ENS_RELIABILITY_WRITE_MIN`, default 6 h). Three failed checks in a row prune a seller and a passing check readmits it; both are logged as decisions, and with `PRUNE_ONCHAIN=on` the subname is also unregistered and listed again.

**Categories.** An LLM (Groq, `GROQ_MODEL`) reads each seller's own 402 description and its `agent-context` record and files it under `price-signal`, `risk`, `pool-health` or `other` with a one-line reason. Verdicts are cached in [`apps/api/data/categories.json`](apps/api/data/categories.json) and recomputed only when a seller's text changes (`pnpm categorise`).

**Selection.** Within a category each buyable seller is scored:

```
score       = 0.5 * reliability + 0.3 * price + 0.2 * freshness
reliability = (passes + 1) / (probes + 2)
price       = cheapest cost in the category / this seller's cost     (USDC converted at the network HBAR/USD rate)
freshness   = 0.5 ^ (hours since the last passing check / 6)
```

Sellers are excluded, with the reason recorded, when pruned, priced in an asset the router does not hold or cap, short of balance in that asset, above the per-call cap, or unable to serve the request. The pack takes one seller per category from three different teams (the assignment with the highest total score; sellers named in `PACK_PREFER` are taken whenever they are buyable); a ROUTE decision lists the candidates, the choice and the skipped sellers.

**Pricing.**

```
lowBalance = clamp((healthy - balance) / (healthy - low), 0, 1)
activity   = clamp(orders in the last hour / BUSY_ORDERS_PER_HOUR, 0, 1)
marginBps  = MARGIN_BPS_MIN + (MARGIN_BPS_MAX - MARGIN_BPS_MIN) * (0.7 * lowBalance + 0.3 * activity)
quote      = cost + ceil(cost * marginBps / 10000)
```

A rich, idle router charges `MARGIN_BPS_MIN`. An order is refused (REFUSE decision) when its margin does not cover the per-order fee reserve, when the router cannot fund the parts, or when a substitute part would push the cost above what the buyer was quoted.

**Pre-trade pack.** `POST /pack/pretrade` with `{"pair":"HBAR-USDC","pool":"0x..."}` (both optional) quotes the three parts plus margin in HBAR. After the buyer's payment is verified, the three parts are bought in parallel. A failed part is replaced once by the next seller in its category from another team; if that fails too the answer is an error and the buyer's payment is never settled. The buyer leg and the upstream legs share one `orderId` on the tape and in every decision.

## Books on Hedera

Two HCS topics make the agent's behaviour auditable:

- **Ledger** (`0.0.11748897`): revenue, cost, refund and loss lines, each with a transaction ID and a payer label. Payers are labelled `outside`, `arranged` (a purchase we asked someone to make) or `own-test`. Own-test payments are never counted as revenue.
- **Decisions** (`0.0.11748899`): every route, price, prune, refuse and swap decision, with the candidates considered and the reason.

Each paid request has one order id (the buyer's x402 payment id), shared by the buyer's REV line and every upstream COST line. If Interchange paid a seller but could not charge the buyer, the payment is recorded as a LOSS. Lines are queued and written in the background with retries, so recording never slows a request.

`GET /ledger` rebuilds the books from the Hedera mirror node. It reads the router's HBAR and USDC transfers and the ledger topic, and matches each line to its on-chain transfer by transaction id, amount and counterparty. The response has:

- revenue from outside payers, revenue from arranged payers, and own-test volume (excluded from revenue)
- costs, losses, network fees and net, per asset
- the number of distinct outside counterparties and of upstream sellers paid
- every line with HashScan links to the transfer and to its HCS message

It also lists every mismatch: a transfer with no line, or a line whose transfer is missing or different. On-chain transactions that are not trades, such as account setup, topic creation, token association and swaps, are listed under `other`.

```
pnpm ledger:backfill            # dry run: lines for past payments not yet on the topic
pnpm ledger:backfill --write    # write them (skips any transaction id already on the topic)
```

## Identity and discovery

The router has an HCS-14 Universal Agent ID that wraps a `did:hedera` issued for its own account. It is listed in the [HOL Registry Broker](https://hol.org/registry) as an x402 agent, so other agents can find it. Both ids are in [`data/identity.json`](data/identity.json).

```
pnpm ledger:identity              # issue the DID and UAID once
pnpm ledger:identity --register   # list the router in the HOL Registry Broker (never buys credits)
```

## Treasury

Some sellers charge USDC (`0.0.429274`) while most revenue arrives in HBAR. The treasury (`packages/treasury`) decides each cycle whether to swap HBAR to USDC on SaucerSwap V2. An LLM proposes, code bounds the proposal, Naysayer gives a second opinion, and **a human approves every swap**.

1. **Observe.** The cycle reads the HBAR and USDC balances. It works out the USDC one pre-trade pack spends on USDC-priced sellers: preferred sellers such as Naysayer, otherwise the cheapest USDC listing in each pack category, or the tape's average once orders have run. The target is the larger of the USDC for the next `TREASURY_USDC_ORDERS` packs (default 50) and an **operator float**, `TREASURY_USDC_FLOAT`: a minimum USDC balance the human operator chooses so USDC-priced sellers are never the bottleneck. The float is a policy choice, not measured demand, and the model is told which of the two sets the target. It also reads Chainlink HBAR/USD on Hedera (proxy `0x59bC…2B4a`) and the network rate, gets a pool quote by simulating the exact swap from our own account, and **buys one HBAR/USD price over x402** from a cheap price-signal seller.
2. **Decide.** Groq (`GROQ_MODEL`) receives those facts (target, shortfall, runway, prices, pool gap) and the policy. It must answer exactly `{"action":"SWAP"|"HOLD","hbarIn":n,"reason":"…"}`. Any other answer is rejected and the cycle holds.
3. **Bound, in code.** The size is cut to `TREASURY_MAX_SWAP_HBAR` (5) and to what is left of `TREASURY_DAILY_HBAR` (15), and `TREASURY_HBAR_RESERVE` is kept. The cycle holds when the pool pays more than `TREASURY_MAX_POOL_GAP_BPS` under Chainlink (600 on testnet, where the only pools are thin; 300 otherwise) or when the bought price disagrees with Chainlink. The minimum output is the fresh pool quote less `TREASURY_SLIPPAGE_BPS`, so an approved swap can fill. Asset ids, router and pool are fixed in code.
4. **Naysayer.** The cycle pays `naysayer.interchange.eth` 0.01 USDC for a ruling on the exact intent. With the intent it sends a slippage mandate (`TREASURY_NAYSAYER_SLIPPAGE_BPS`, default pool gap plus slippage) that Naysayer checks the minimum against. A denial vetoes the swap, with one exception, which is configurable. Naysayer prices the pool with SaucerSwap's QuoterV2 (`0.0.1390002`). That contract is not associated with `0.0.429274`, so it can never quote this pool, and Naysayer answers `POOL_DRIFT: no pool quote available` for every such swap. That denial is recorded on the proposal as **advisory** (ruling id and HCS sequence number) and does not block. `TREASURY_NAYSAYER_ADVISORY_CODES` lists the advisory denials: `POOL_DRIFT_NO_QUOTE` by default, a check name for others, empty to make every denial block. Any other failing check, a critic denial for its own reason, a ruling for a different intent hash, or no ruling at all blocks the swap.
5. **Propose.** A swap that passes is written to the HCS decision topic as `PENDING` with the facts, the model's answer, the ruling and the expected USDC out. It runs only after `pnpm treasury:approve <id>`. The approval checks the caps again, takes a fresh pool quote, builds a new intent and asks Naysayer again. It writes `APPROVED SWAP` to HCS before sending `exactInput` to the V2 router (`0.0.1414040`) through the WHBAR/USDC 0.15% pool (`0.0.11736691`), and writes the result after.

Every price signal and ruling the treasury buys is a COST line on the ledger under the cycle's id (`treasury_…`). The swap appears under `other` in `/ledger` as `swap` and counts as neither revenue nor cost.

```
pnpm treasury:run --once             # dry run: pays nothing, writes nothing, shows what it would propose
pnpm treasury:run --once --execute   # one real cycle: buys a price, may pay for a ruling and propose a swap
pnpm treasury:approve <id>           # a human approves a PENDING swap; it executes after the checks above
```

In the API process the cycle runs every `TREASURY_INTERVAL_MIN` (60) when `TREASURY_ENABLED=on`. It is off by default and never swaps without an approval.

## Web

The same service serves a public site built from `apps/web` (Vite, plain TypeScript):

- `/` the board: outside revenue, outside payers, upstream teams paid and net from `/ledger`; the catalogue with each seller's ENS record; the tape with HashScan links; the books with own-test and arranged payers shown apart from outside revenue; and the latest decisions read from the decision topic on the mirror node.
- `/pay/` buys a pre-trade pack (or one seller through `/buy`) from the browser. The page gets the 402 quote, signs the x402 transfer in the browser with a testnet ECDSA key that never leaves the tab, and shows each upstream part, its seller and its transfer on HashScan next to the buyer's settlement. Wallet signing is not supported yet.
- `/integrate/` the 402 as `curl` and a short TypeScript buyer using `@x402/fetch` and `@x402/hedera`.
- `/sellers/` a seller claims its subname by signing the ENSIP-28 consent with a browser wallet.

The JSON index moved to `GET /api` (`GET /` still returns it to clients that ask for `application/json`). The Docker image runs `pnpm --filter @ix/web build`; for local work, `pnpm --filter @ix/web build` once, or `pnpm --filter @ix/web dev` with the API on port 8787.

## API

| Route | |
|---|---|
| `GET /catalogue` | sellers with price, category and reliability |
| `GET /resolve/:ensName` | one seller as the router reads it from ENS right now, and what `/buy` would charge |
| `GET /buy/:ensName` | buy one seller's output through Interchange (x402) |
| `POST /pack/pretrade` | the composed pre-trade pack (x402) |
| `GET /ledger` | books rebuilt from the mirror node |
| `GET /tape` | every quote and fill |
| `POST /claim` | a seller claims its subname with a signed ENSIP-28 consent |
| `GET /claim/:ens/typed-data` | the EIP-712 consent a seller signs to claim |

## Paying Interchange

Paid routes use x402 v2 with the `exact` scheme on `hedera:testnet`; the facilitator is Blocky402 by default (`X402_FACILITATOR_URL`).

- **Settle on success.** The buyer's payment is verified, the route's work runs, and the payment is settled only if that work succeeded. Otherwise the buyer gets an error with `"charged": false` and nothing moves on chain.
- **Prices** are set per request. A route can quote HBAR (tinybar) or any HTS token such as USDC `0.0.429274` (6 decimals). Given a US-dollar price, `usdQuotes` offers USDC first and HBAR at a given rate as a fallback. `/buy/:ensName` currently quotes in the seller's own asset plus the margin.
- **Receipts.** A settled response carries `PAYMENT-RESPONSE`, `X-Payment-Transaction` (Hedera transaction id) and `X-Payment-Payer`.
- **Idempotency.** Send the `payment-identifier` extension; a repeat with the same id and terms returns the first response and is never settled twice. The same id with different terms gets a 409.
- **Discovery.** `GET /.well-known/x402` lists the paid routes.

Try it with a funded testnet account:

```
BUYER_ACCOUNT_ID=0.0.x BUYER_PRIVATE_KEY=0x... \
  node --import tsx packages/payin/src/pay-cli.ts http://localhost:8787/buy/spread-divergence.interchange.eth
```

## Repository

```
packages/shared   message schemas, ENS record keys, API types
packages/payin    x402 seller side (Hedera testnet)
packages/payout   x402 buyer side with spend caps
packages/router   catalogue, probes, selection, pricing
packages/ledger   HCS writer, mirror-node reconciler, identity
packages/ens      ENSv2 names, records, roles
packages/treasury LLM-proposed HBAR -> USDC swaps with caps, a Naysayer ruling and human approval
apps/api          HTTP server
apps/web          board, pay, integrator and seller pages
```

Built with TypeScript on Node 22, `@x402/*`, `@hashgraph/sdk` and viem.

## Run locally

```
pnpm install
pnpm --filter @ix/web build   # the board, pay and integrator pages
pnpm dev                      # http://localhost:8787
pnpm test
```

With no `.env` the server starts read-only: the board, `/catalogue` and `/resolve` work, and paid routes answer 503 until an account is configured. To run the full agent:

```
cp .env.example .env    # Hedera testnet ECDSA account and key, Sepolia RPC and key, Groq key
pnpm setup:topics       # creates the ledger and decision HCS topics for your account
pnpm dev
```

## Status

Built during the hackathon and live on Hedera testnet and ENS Sepolia: paid `/buy` and the composed pre-trade pack, sellers resolved from ENS on every request with seller claims and scoped record permissions, books and decisions on HCS reconciled against the mirror node, hourly probes with LLM categories, the treasury with human approval, the HCS-14 identity and directory listing, and the public board, pay page and integrator page at https://interchange-api-4vid.onrender.com.
