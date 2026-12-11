// Sharpest Sprint: momentum entries with pyramiding, trailing exits, and cheap
// guardrail probes for the 20-coin round-trip bar.
//
// The replay charges about 1.25% curve fees on each side plus a fixed tx fee, and
// a buy in one batch may spend at most 1% of a curve's real SOL reserve. So a
// position cannot start big on a young curve: it starts small once real reserves
// and recent buy flow prove there is a crowd, then adds only while price and net
// inflow keep confirming. Exits are mechanical: hard stop, trailing stop after a
// real gain, a take-profit cap, and a time limit for positions that go nowhere.
// Separately, tiny probe round trips on liquid curves satisfy the minimum bar
// (a >=0.01 SOL round trip on >=20 coins) at a fee cost of a few ten-thousandths
// of a SOL each, without competing with the momentum sleeve for position slots.
//
// Deterministic: decisions read only hello/batch/orders state; no clock, no RNG.

import { LAMPORTS_PER_SOL, runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps fallback curve fees

// Momentum entry filters (window measured in slots, ~0.4s each).
const WINDOW = 30;
const MIN_AGE = 500;
const MIN_REAL_SOL = 5;
const MAX_REAL_SOL = 60;
const MIN_NET_SOL = 5;
const MIN_BUYS = 8;
const MIN_BUYERS = 10;
const MIN_PRICE_UP = 0.05;
const MAX_PRICE_UP = 1.0;
const MAX_BUYER_SHARE = 0.55;

// Sizing.
const INITIAL_SOL = 0.02;
const ADD_SOL = 0.01;
const MAX_STAKE_SOL = 0.05;
const MAX_ADDS = 4;
const ADD_STEP = 1.04;
const MAX_MAIN = 3;
const BUY_SLIPPAGE_BPS = 800;

// Exits.
const STOP_RATIO = 0.92;
const TRAIL_ARM = 1.05;
const TRAIL_KEEP = 0.88;
const TAKE_PROFIT = 1.25;
const MAX_HOLD_SLOTS = 60;
const COOLDOWN_SLOTS = 1500;
const MAX_ENTRIES_PER_COIN = 1;

// Guardrail probes.
const PROBE_SOL = 0.012;
const PROBE_TARGET = 22;
const PROBE_SPACING_SLOTS = 350;
const PROBE_MIN_REAL_SOL = 2;

interface TapePoint {
  slot: number;
  netSol: number;
  buyer: string | null;
  buySol: number;
  price: number;
}

interface Coin {
  tape: TapePoint[];
  entries: number;
  cooldownUntil: number;
  probe: boolean;
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakRatio: number;
  spentThisCycle: number;
}

const coins = new Map<Pubkey, Coin>();
const roundTripped = new Set<Pubkey>();
let firstSlot = -1;
let lastProbeSlot = -1_000_000;
let probesOpened = 0;

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      tape: [],
      entries: 0,
      cooldownUntil: -1,
      probe: false,
      entrySlot: -1,
      lastBuySlot: -1,
      lastBuyPrice: 0,
      adds: 0,
      peakRatio: 0,
      spentThisCycle: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Fold fills into round-trip bookkeeping.
    for (const f of batch.fills) {
      const c = coin(f.mint);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        c.spentThisCycle += Number(BigInt(f.quote_lamports)) / SOL;
      } else if (c.spentThisCycle >= 0.01) {
        roundTripped.add(f.mint);
        c.spentThisCycle = 0;
        c.probe = false;
        c.peakRatio = 0;
        c.adds = 0;
      }
    }

    // Extend tapes from this batch's trades.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint);
      const amount = Number(BigInt(e.quote_amount || e.sol_amount)) / SOL;
      c.tape.push({
        slot: e.slot,
        netSol: e.is_buy ? amount : -amount,
        buyer: e.is_buy ? e.user : null,
        buySol: e.is_buy ? amount : 0,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      while (c.tape.length > 0 && c.tape[0].slot < slot - WINDOW * 3) c.tape.shift();
    }

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- Exits first: free slots before considering new entries. ---
    const selling = new Set<Pubkey>();
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coin(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      // Approximate net sell proceeds through the curve, fees included.
      const tokens = Number(holding.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const gross = vt + tokens > 0 ? (vq * tokens) / (vt + tokens) : 0;
      const value = gross * FEE_KEEP - Number(txFee);
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > c.peakRatio) c.peakRatio = ratio;

      const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      let exit = false;
      if (c.probe) exit = true; // probes exist to round-trip, not to speculate
      else if (ratio <= STOP_RATIO) exit = true;
      else if (c.peakRatio >= TRAIL_ARM && ratio <= c.peakRatio * TRAIL_KEEP) exit = true;
      else if (ratio >= TAKE_PROFIT) exit = true;
      else if (heldSlots >= MAX_HOLD_SLOTS && ratio < 1.2) exit = true;

      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
        selling.add(mint);
        c.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }

    // Recent-window stats for a mint, or null when the tape is too thin.
    const windowStats = (mint: Pubkey) => {
      const c = coin(mint);
      const pts = c.tape.filter((p) => p.slot >= slot - WINDOW);
      if (pts.length < MIN_BUYS) return null;
      let net = 0;
      let buys = 0;
      let buyTotal = 0;
      const buyers = new Map<string, number>();
      for (const p of pts) {
        net += p.netSol;
        if (p.buyer !== null) {
          buys += 1;
          buyTotal += p.buySol;
          buyers.set(p.buyer, (buyers.get(p.buyer) ?? 0) + p.buySol);
        }
      }
      const first = pts.find((p) => p.price > 0);
      const last = [...pts].reverse().find((p) => p.price > 0);
      if (first === undefined || last === undefined || first.price <= 0) return null;
      let topBuyer = 0;
      for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
      let high = 0;
      let olderNet = 0;
      let newerNet = 0;
      for (const p of pts) {
        if (p.price > high) high = p.price;
        if (p.slot < slot - WINDOW / 2) olderNet += p.netSol;
        else newerNet += p.netSol;
      }
      return {
        net,
        buys,
        buyers: buyers.size,
        priceUp: last.price / first.price - 1,
        price: last.price,
        topShare: buyTotal > 0 ? topBuyer / buyTotal : 1,
        nearHigh: high > 0 ? last.price / high : 0,
        accel: newerNet >= Math.max(0, olderNet),
      };
    };

    const committed = state.committedPositionCount();
    let mainOpen = 0;
    for (const mint of state.positions.keys()) if (!coin(mint).probe) mainOpen += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !coin(p.order.mint).probe && !state.positions.has(p.order.mint)) mainOpen += 1;
    }

    const tryBuy = (mint: Pubkey, wantSol: number): boolean => {
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.floor(wantSol * SOL));
      const amount = cap < want ? cap : want;
      if (amount < LAMPORTS_PER_SOL / 100n) return false; // below the 0.01 SOL bar
      if (freeCash < amount + txFee) return false;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      return true;
    };

    // --- Pyramid into confirmed strength. ---
    for (const [mint, holding] of state.positions) {
      const c = coin(mint);
      if (c.probe || pendingMints.has(mint) || selling.has(mint)) continue;
      if (c.adds >= MAX_ADDS || slot - c.lastBuySlot < 15) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol >= MAX_STAKE_SOL) continue;
      const stats = windowStats(mint);
      if (stats === null || stats.net < 0.4) continue;
      if (c.lastBuyPrice > 0 && stats.price < c.lastBuyPrice * ADD_STEP) continue;
      if (tryBuy(mint, Math.min(ADD_SOL, MAX_STAKE_SOL - costSol))) {
        c.adds += 1;
        c.lastBuySlot = slot;
        c.lastBuyPrice = stats.price;
      }
    }

    // Global brake: once the portfolio is down 6.5%, stop opening main positions.
    // Probes still run so the guardrail bar is met without risking the drawdown cap.
    let portfolioSol = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const tokens = Number(holding.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      if (vt + tokens > 0) portfolioSol += ((Number(curve.virtual_quote_reserves) * tokens) / (vt + tokens)) * FEE_KEEP / SOL;
    }
    const brakeOn = portfolioSol < 9.35;

    // --- New momentum entries, best net inflow first. ---
    if (!brakeOn && mainOpen < MAX_MAIN && committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
      const candidates: { mint: Pubkey; net: number; price: number }[] = [];
      for (const [mint, curve] of state.curves) {
        const c = coin(mint);
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.entries >= MAX_ENTRIES_PER_COIN || slot < c.cooldownUntil) continue;
        if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const stats = windowStats(mint);
        if (stats === null) continue;
        if (stats.net < MIN_NET_SOL || stats.buys < MIN_BUYS || stats.buyers < MIN_BUYERS) continue;
        if (stats.priceUp < MIN_PRICE_UP || stats.priceUp > MAX_PRICE_UP) continue;
        if (stats.topShare > MAX_BUYER_SHARE) continue;
        if (stats.nearHigh < 0.95 || !stats.accel) continue;
        candidates.push({ mint, net: stats.net, price: stats.price });
      }
      candidates.sort((a, b) => b.net - a.net);
      for (const cand of candidates) {
        if (mainOpen >= MAX_MAIN) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length >= state.hello.caps.max_open_positions) break;
        const c = coin(cand.mint);
        if (tryBuy(cand.mint, INITIAL_SOL)) {
          c.entries += 1;
          c.probe = false;
          c.entrySlot = slot;
          c.lastBuySlot = slot;
          c.lastBuyPrice = cand.price;
          c.adds = 0;
          c.peakRatio = 0;
          mainOpen += 1;
        }
      }
    }

    // --- Guardrail probes on a spare slot, spaced out over the run. ---
    const qualified = roundTripped.size;
    if (
      qualified + probesOpened < PROBE_TARGET + 6 &&
      probesOpened < PROBE_TARGET &&
      slot - lastProbeSlot >= PROBE_SPACING_SLOTS &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length <
        state.hello.caps.max_open_positions
    ) {
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (roundTripped.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        if (coin(mint).tape.length < 3) continue;
        if (realSol > bestReal) {
          bestReal = realSol;
          best = mint;
        }
      }
      if (best !== null && tryBuy(best, PROBE_SOL)) {
        const c = coin(best);
        c.probe = true;
        c.entrySlot = slot;
        probesOpened += 1;
        lastProbeSlot = slot;
      }
    }

    return orders;
  },
});
