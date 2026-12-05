// npm i @x402/fetch@2.33.0 @x402/hedera@2.33.0   then: HEDERA_ACCOUNT=0.0.x HEDERA_KEY=0x... npx tsx buy-pack.ts
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const network = "hedera:testnet";
const key = PrivateKey.fromStringECDSA(process.env.HEDERA_KEY!.replace(/^0x/, "")); // testnet ECDSA key
const signer = createClientHederaSigner(process.env.HEDERA_ACCOUNT!, key, { network });
const client = new x402Client()
  .register(network, new ExactHederaScheme(signer))
  .setSpendControls({ maxAmountPerPayment: false, allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: "100000000" }] }) // at most 1 HBAR
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0"));

const res = await wrapFetchWithPayment(fetch, client)("https://interchange-api-4vid.onrender.com/pack/pretrade", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ pair: "HBAR-USDC" }),
});
const pack = await res.json();
for (const p of pack.parts ?? []) console.log(p.category, p.seller, p.amount, p.asset, p.txId);
const receipt = res.headers.get("PAYMENT-RESPONSE");
if (receipt) console.log("settled", decodePaymentResponseHeader(receipt).transaction);
else console.log(res.status, pack);
