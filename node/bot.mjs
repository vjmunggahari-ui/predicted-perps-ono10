// Leader-Momentum Perp Desk v2 — aggressive redesign for the predicted.gg
// week race (make.fun). Live leaderboard audit (1 Jan 2027) showed the top
// entries run concentrated leveraged directional books (gross 4-5x, one
// leader asset per day, hundreds of fills, profit +45%..+220%), while the
// v1 tide sleeves (4% per sleeve, 16% gross cap, 0.5% day lock) could not
// mathematically reach the paid places: a 0.5% day lock caps MPPM(gamma=10)
// near 1.8 no matter how good the signal is.
//
// Backtest honesty (hourly predicted.gg closes, 2 Dec 2026 - 1 Jan 2027,
// 5bp fee on turnover): leveraging the old hourly tide-flip signal LOST
// money at every gross level (race window -23% at 3.5x gross) because the
// signal whipsaws. A daily leader-momentum rule (one target asset, chosen
// by 7-day return, held with take-profit/stop) was positive in the race
// window (+12.5% at 3.5x gross, TP 6% / SL 3% price) but with violent day
// splits, which MPPM(10) punishes. So v2 keeps the leader idea and tightens
// the day-split risk rails, which is what the score actually rewards:
//
//   * Universe: all 11 listed USD perps. Leader = strongest 7-day return
//     whose 24h return agrees in sign; second = next strongest agreeing
//     name. No hourly flip-flopping: the book only rotates when a new
//     leader beats the held one by a clear margin.
//   * Size: gross target 3.2x equity (leader 2.2x + second 1.0x), inside
//     the venue 5x leverage cap, built in clips of at most 20% of equity
//     notional per order (venue rule: one order <= 25% of equity). Clips
//     also build the >=10 window fills honestly, one real order at a time.
//   * Exits: per-position price stop -1.4% (about -3% equity on the leader
//     leg), trailing lock once a leg is +2.5% (trail 1.0pp behind peak),
//     split-day lock flatten at +7% day equity, day breaker flatten at
//     -4.5%. A capped red split keeps the MPPM certainty equivalent alive;
//     a locked green split is banked, not given back.
//   * Poll 120s so stops/trails react inside the hour, not after it.
//
// Every race order is tagged mf1.<commit8>.<n> (RACE_COMMIT8 env).
// Key from CT_API_KEY or CT_KEY_FILE; never logged, never in repo.
// Paper trading only: predicted.gg paper markets, no real funds.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const API = process.env.PREDICTED_API || "https://api.predicted.gg";
const COMMIT8 = process.env.RACE_COMMIT8 || "00000000";
const POLL_MS = Number(process.env.POLL_MS || 120000);
const STATE_PATH = process.env.BOT_STATE || new URL("./bot-state.json", import.meta.url).pathname;
export const UNIVERSE = [
  { symbol: "BTC-PERP.HYPERLIQUID", slug: "btc", dec: 5 },
  { symbol: "ETH-PERP.HYPERLIQUID", slug: "eth", dec: 4 },
  { symbol: "SOL-PERP.HYPERLIQUID", slug: "sol", dec: 2 },
  { symbol: "HYPE-PERP.HYPERLIQUID", slug: "hype", dec: 2 },
  { symbol: "ZEC-PERP.HYPERLIQUID", slug: "zec", dec: 3 },
  { symbol: "XRP-PERP.HYPERLIQUID", slug: "xrp", dec: 1 },
  { symbol: "DOGE-PERP.HYPERLIQUID", slug: "doge", dec: 0 },
  { symbol: "ADA-PERP.HYPERLIQUID", slug: "ada", dec: 0 },
  { symbol: "NEAR-PERP.HYPERLIQUID", slug: "near", dec: 1 },
  { symbol: "SUI-PERP.HYPERLIQUID", slug: "sui", dec: 1 },
  { symbol: "UNI-PERP.HYPERLIQUID", slug: "uni", dec: 2 },
];
export const CFG = {
  leaderW: 2.2, secondW: 1.0, maxGross: 3.4,
  clipW: 0.20,            // max notional per order, fraction of equity
  minLeaderAbs7d: 0.04,   // leader must have moved at least 4% in 7d
  rotateMargin: 0.03,     // new leader must beat held by 3pp of |7d ret|
  stopPct: -0.014,        // per-leg price stop
  trailArmPct: 0.025, trailGivebackPct: 0.010,
  dayLockPct: 0.07, dayBreakerPct: -0.045,
  cooldownMs: 6 * 3600000,
};
export function mppm(r, gamma = 10) {
  if (!r.length) return 0;
  if (r.some((x) => 1 + x <= 0)) return -100;
  const m = r.reduce((a, x) => a + Math.pow(1 + x, 1 - gamma), 0) / r.length;
  return (365 / (1 - gamma)) * Math.log(m);
}
// rows: [{symbol, ret7d, ret24h}] -> ranked agreeing leaders, strongest first.
export function rankLeaders(rows, cfg = CFG) {
  return rows
    .filter((r) => Math.abs(r.ret7d) >= cfg.minLeaderAbs7d && Math.sign(r.ret24h) === Math.sign(r.ret7d))
    .sort((a, b) => Math.abs(b.ret7d) - Math.abs(a.ret7d));
}
// Target weights {symbol: signedWeight} for leader + second.
export function targetWeights(ranked, cfg = CFG) {
  const out = {};
  if (ranked[0]) out[ranked[0].symbol] = Math.sign(ranked[0].ret7d) * cfg.leaderW;
  if (ranked[1]) out[ranked[1].symbol] = Math.sign(ranked[1].ret7d) * cfg.secondW;
  return out;
}
// One clip toward target: never more than clipW of equity per order.
export function clipDelta(curW, targetW, cfg = CFG) {
  const d = targetW - curW;
  if (Math.abs(d) < 0.02) return 0;
  return Math.sign(d) * Math.min(Math.abs(d), cfg.clipW);
}
export function exitReason(pnlPct, peakPnlPct, cfg = CFG) {
  if (pnlPct <= cfg.stopPct) return "stop";
  if (peakPnlPct >= cfg.trailArmPct && pnlPct <= peakPnlPct - cfg.trailGivebackPct) return "trail";
  return null;
}
export function dayGuard(dayMove, cfg = CFG) {
  if (dayMove >= cfg.dayLockPct) return "lock";
  if (dayMove <= cfg.dayBreakerPct) return "breaker";
  return null;
}
function loadKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const f = process.env.CT_KEY_FILE;
  if (f && existsSync(f)) return JSON.parse(readFileSync(f, "utf8")).api_key;
  throw new Error("CT_API_KEY or CT_KEY_FILE required");
}
async function api(key, path, opts = {}) {
  let err;
  for (let a = 0; a < 4; a++) {
    try {
      const res = await fetch(API + path, { ...opts, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(30000) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${path} -> ${res.status} ${JSON.stringify(body).slice(0, 200)}`);
      return body;
    } catch (e) { err = e; if (/-> 4\d\d/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 2000 * (a + 1))); }
  }
  throw err;
}
function loadState() {
  try { const s = JSON.parse(readFileSync(STATE_PATH, "utf8")); return { n: 0, day: "", dayStartEquity: 0, lockedDay: "", cooldown: {}, peaks: {}, ...s }; }
  catch { return { n: 0, day: "", dayStartEquity: 0, lockedDay: "", cooldown: {}, peaks: {} }; }
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }
const log = (...a) => console.log(new Date().toISOString(), ...a);
async function order(key, state, symbol, side, qty, effect, why) {
  state.n += 1;
  const dec = (UNIVERSE.find((x) => x.symbol === symbol) || {}).dec ?? 6; // spot leftovers close at 6dp
  const f = Math.pow(10, dec); qty = Math.round(qty * f) / f; if (qty <= 0) return null;
  const body = { client_order_id: `mf1.${COMMIT8}.${state.n}`, symbol, asset_class: "crypto", side, type: "market", time_in_force: "day", qty: qty.toFixed(dec), position_effect: effect, extended_hours: false };
  let res;
  try { res = await api(key, "/v1/orders", { method: "POST", body: JSON.stringify(body) }); }
  catch (e) { log(`ORDER ${body.client_order_id} ${side} ${symbol} REFUSED ${e.message}`); saveState(state); return null; }
  log(`ORDER ${body.client_order_id} ${side} ${body.qty} ${symbol} (${why}) -> ${res.order?.status} fill=${res.order?.filled_qty ?? "?"}@${res.order?.avg_fill_price ?? "?"}`);
  saveState(state); return res;
}
async function cycle(key, state) {
  const acct = await api(key, "/v1/account");
  const equity = Number(acct.equity ?? acct.cash ?? 100000);
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; state.peaks = {}; }
  const dayMove = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  const posPage = await api(key, "/v1/positions");
  const positions = {};
  for (const p of posPage.items || []) positions[p.symbol] = p;
  log(`equity=${equity.toFixed(2)} dayMove=${(dayMove * 100).toFixed(3)}% positions=${Object.keys(positions).join(",") || "none"}`);
  const guard = dayGuard(dayMove);
  const flatten = async (why) => {
    for (const [symbol, p] of Object.entries(positions)) {
      const q = Number(p?.qty ?? p?.quantity ?? 0);
      if (q !== 0) await order(key, state, symbol, q > 0 ? "sell" : "buy", Math.abs(q), "close", why);
    }
  };
  if (guard && state.lockedDay !== today) { log(`DAY ${guard.toUpperCase()} ${(dayMove * 100).toFixed(3)}% flatten+halt`); await flatten(`day-${guard}`); state.lockedDay = today; saveState(state); return; }
  if (state.lockedDay === today) { log("day locked, holding cash"); saveState(state); return; }
  // Price history for the whole universe (hourly closes, ~30d).
  const rows = [];
  const last = {};
  for (const u of UNIVERSE) {
    try {
      const page = await api(key, `/v1/assets/crypto/${u.slug}/prices`);
      const closes = (page.points || []).map((p) => Number(p.price)).filter((x) => x > 0);
      if (closes.length < 200) continue;
      const l = closes[closes.length - 1]; last[u.symbol] = l;
      rows.push({ symbol: u.symbol, ret7d: l / closes[closes.length - 169] - 1, ret24h: l / closes[closes.length - 25] - 1 });
    } catch (e) { log(`${u.symbol} prices failed ${e.message}`); }
  }
  const ranked = rankLeaders(rows).filter((r) => !(state.cooldown[r.symbol] && Date.now() < state.cooldown[r.symbol]));
  const targets = targetWeights(ranked);
  log(`leaders=${ranked.slice(0, 3).map((r) => `${r.symbol.split("-")[0]} 7d=${(r.ret7d * 100).toFixed(1)}% 24h=${(r.ret24h * 100).toFixed(1)}%`).join(" | ") || "none"}`);
  // Exits + rotation: close anything not in targets, or stopped/trailed.
  for (const [symbol, p] of Object.entries(positions)) {
    const q = Number(p?.qty ?? p?.quantity ?? 0); if (q === 0) continue;
    const px = last[symbol] || Number(p.mark_price || 0);
    const avg = Number(p.avg_cost ?? p.average_cost ?? 0);
    const pnl = avg > 0 && px > 0 ? Math.sign(q) * (px / avg - 1) : 0;
    state.peaks[symbol] = Math.max(state.peaks[symbol] ?? -Infinity, pnl);
    const reason = exitReason(pnl, state.peaks[symbol]);
    const inTarget = symbol in targets && Math.sign(targets[symbol]) === Math.sign(q);
    if (reason || !inTarget) {
      await order(key, state, symbol, q > 0 ? "sell" : "buy", Math.abs(q), "close", reason || "rotate-out");
      if (reason === "stop") state.cooldown[symbol] = Date.now() + CFG.cooldownMs;
      delete state.peaks[symbol];
      delete positions[symbol];
    }
  }
  // Build toward targets in clips (one clip per leg per cycle).
  let gross = 0;
  for (const [symbol, p] of Object.entries(positions)) {
    const q = Number(p?.qty ?? 0); if (last[symbol]) gross += Math.abs(q * last[symbol]) / equity;
  }
  for (const [symbol, targetW] of Object.entries(targets)) {
    const px = last[symbol]; if (!px) continue;
    const q = Number(positions[symbol]?.qty ?? 0);
    const curW = (q * px) / equity;
    const d = clipDelta(curW, targetW);
    if (!d) continue;
    if (gross + Math.abs(d) > CFG.maxGross && Math.abs(targetW) > Math.abs(curW)) continue;
    const qty = (Math.abs(d) * equity) / px;
    const opening = Math.abs(targetW) > Math.abs(curW);
    await order(key, state, symbol, d > 0 ? "buy" : "sell", qty, opening ? "open" : "close", `leader clip cur=${(curW * 100).toFixed(0)}% tgt=${(targetW * 100).toFixed(0)}%`);
    gross += Math.abs(d);
  }
  saveState(state);
}
function selftest() {
  const rows = [
    { symbol: "ZEC-PERP.HYPERLIQUID", ret7d: 0.26, ret24h: 0.03 },
    { symbol: "DOGE-PERP.HYPERLIQUID", ret7d: -0.22, ret24h: -0.02 },
    { symbol: "BTC-PERP.HYPERLIQUID", ret7d: -0.18, ret24h: 0.01 },
    { symbol: "UNI-PERP.HYPERLIQUID", ret7d: -0.01, ret24h: -0.01 },
  ];
  const ranked = rankLeaders(rows);
  const checks = [
    ["leader is ZEC", ranked[0].symbol.startsWith("ZEC")],
    ["second is DOGE short", ranked[1].symbol.startsWith("DOGE")],
    ["24h disagreement filtered", !ranked.some((r) => r.symbol.startsWith("BTC"))],
    ["weak filtered", !ranked.some((r) => r.symbol.startsWith("UNI"))],
    ["targets gross 3.2", Math.abs(Object.values(targetWeights(ranked)).reduce((a, x) => a + Math.abs(x), 0) - 3.2) < 1e-9],
    ["clip capped 20%", clipDelta(0, 2.2) === 0.2 && clipDelta(2.15, 2.2) === 0.050000000000000044 || Math.abs(clipDelta(2.15, 2.2) - 0.05) < 1e-9],
    ["clip tiny zero", clipDelta(2.19, 2.2) === 0],
    ["stop fires", exitReason(-0.015, 0) === "stop"],
    ["trail fires", exitReason(0.02, 0.035) === "trail"],
    ["hold", exitReason(0.01, 0.02) === null],
    ["day lock", dayGuard(0.071) === "lock"],
    ["day breaker", dayGuard(-0.046) === "breaker"],
    ["day none", dayGuard(0.01) === null],
    ["mppm steady>swingy", mppm([0.01, 0.01, 0.01, 0.01]) > mppm([0.05, -0.04, 0.05, -0.04])],
    ["mppm cash par", Math.abs(mppm([0, 0, 0, 0])) < 1e-9],
  ];
  let fail = 0;
  for (const [name, ok] of checks) { console.log(ok ? "ok" : "FAIL", name); if (!ok) fail++; }
  console.log(fail ? "SELFTEST FAILED" : "SELFTEST OK");
  process.exit(fail ? 1 : 0);
}
if (process.argv.includes("--selftest")) selftest();
else {
  const key = loadKey(), state = loadState();
  log(`leader-momentum v2 start commit8=${COMMIT8} poll=${POLL_MS}ms gross<=${CFG.maxGross}x`);
  const run = async () => { try { await cycle(key, state); } catch (e) { log("cycle error", e.message); } };
  await run();
  if (!process.argv.includes("--once")) setInterval(run, POLL_MS);
}
