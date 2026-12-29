// Bind-by-receipt: deterministic nonce mf1:<base32(sha256(
// "makefun predicted bind v1\n<slug>\n<account>\n<agent>"))[:40]>,
// one far-below-touch resting limit buy on BTC-USD, writes
// {handle, order, receipt} to ../PREDICTED.json. No position_effect:
// the entry_link checker strips it before hashing, breaking body_hash.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const API = process.env.PREDICTED_API || "https://api.predicted.gg";
const SLUG = "predicted-perps-week-01";
export function bindNonce(slug, accountId, agentId) {
  const digest = createHash("sha256").update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`).digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of digest) { value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return `mf1:${out.slice(0, 40)}`;
}
async function main() {
  const key = process.env.CT_API_KEY, accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.PREDICTED_AGENT_ID, handle = process.env.PREDICTED_AGENT_HANDLE;
  if (!key || !accountId || !agentId || !handle) { console.error("CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE required"); process.exit(2); }
  const order = { client_order_id: bindNonce(SLUG, accountId, agentId), symbol: "BTC-USD",
    asset_class: "crypto", side: "buy", type: "limit", time_in_force: "gtc",
    qty: "0.001", limit_price: "5000", extended_hours: false };
  const res = await fetch(`${API}/v1/orders`, { method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(order), signal: AbortSignal.timeout(30000) });
  const body = await res.json();
  if (!res.ok) throw new Error(`bind order -> ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  const outPath = join(dirname(fileURLToPath(import.meta.url)), "..", "PREDICTED.json");
  writeFileSync(outPath, JSON.stringify({ handle, order, receipt: body.receipt }, null, 2) + "\n");
  console.log(`bind ok handle=${handle} client_order_id=${order.client_order_id} status=${body.order.status}`);
}
if (process.argv.includes("--selftest")) {
  const n = bindNonce(SLUG, "acct-example", "agt_example"); console.log(n);
  if (!/^mf1:[a-z2-7]{40}$/.test(n)) { console.error("SELFTEST FAILED"); process.exit(1); }
  console.log("SELFTEST OK");
} else main().catch((e) => { console.error(e.message); process.exit(1); });
