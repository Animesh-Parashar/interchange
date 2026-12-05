// Pays an x402 URL on Hedera as a buyer, for trying the paywall end to end.
//   BUYER_ACCOUNT_ID=0.0.x BUYER_PRIVATE_KEY=0x... node --import tsx packages/payin/src/pay-cli.ts <url> [maxTinybar] [paymentId] [jsonBody]
// Pays in HBAR only, capped at maxTinybar (default 0.5 HBAR). With a JSON body the request is a POST.
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PAYMENT_IDENTIFIER, appendPaymentIdentifierToExtensions } from "@x402/extensions/payment-identifier";
import { hashscanTx } from "@ix/shared";

const [url, maxTinybar = "50000000", paymentIdArg, jsonBody] = process.argv.slice(2);
const paymentId = paymentIdArg || undefined;
const account = process.env.BUYER_ACCOUNT_ID;
const key = process.env.BUYER_PRIVATE_KEY;
if (!url || !account || !key) {
  console.error("usage: BUYER_ACCOUNT_ID=.. BUYER_PRIVATE_KEY=.. pay-cli.ts <url> [maxTinybar] [paymentId] [jsonBody]");
  process.exit(2);
}

const network = "hedera:testnet";
const signer = createClientHederaSigner(account, PrivateKey.fromStringECDSA(key.replace(/^0x/, "")), { network });
const client = new x402Client()
  .register(network, new ExactHederaScheme(signer))
  .setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: maxTinybar }] })
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0" && r.extra?.assetTransferMethod !== "transferExecutor"))
  .registerExtension({
    key: PAYMENT_IDENTIFIER,
    enrichPaymentPayload: async (payload, required) => {
      const ext = structuredClone({ ...(required.extensions ?? {}), ...(payload.extensions ?? {}) });
      return { ...payload, extensions: appendPaymentIdentifierToExtensions(ext, paymentId) };
    },
  });

const init: RequestInit = jsonBody
  ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(JSON.parse(jsonBody)) }
  : {};
const res = await wrapFetchWithPayment(fetch, client)(url, init);
console.log(`status ${res.status}`);
console.log(await res.text());
const receipt = res.headers.get("PAYMENT-RESPONSE");
if (receipt) {
  const r = decodePaymentResponseHeader(receipt);
  console.log(`settled: ${r.success} tx ${r.transaction} payer ${r.payer}`);
  if (r.transaction) console.log(hashscanTx(r.transaction));
}
