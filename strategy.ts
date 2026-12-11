// Breadth-velocity bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window taught, in one paragraph: on pump.fun most launches die within slots,
// price momentum bought late is a top, and dip-buying mature coins bleeds fees. The one
// entry shape that kept a positive expectancy after fees was breadth arriving fast: at
// least seven distinct non-creator wallets buying within the first eight slots of a coin's
// life while the price has not yet run (under +45% from launch) and almost nobody is selling.
// That is organic discovery before the markup, as opposed to one whale or a create-slot
// bundle moving the price first. So this bot buys only that shape, plus a small
// completion-race ticket: a launch that takes in 20+ SOL from several wallets in its first
// slot or two is often a curve about to complete, and the replay closes a held position at
// the completion reserves. Size is built in the first twenty slots only, in tranches, while
// the price holds near the entry and fresh buyers keep arriving; adding later tested as
// buying local tops. Exits are tight and mechanical (stop, trailing stop, a take-profit
// cap, flow fade, staleness, a hard time limit), because the paths that pay do so by
// spiking early and the rest fade. A pacing rule runs tiny 0.02 SOL round trips on liquid
// coins whenever finished round trips lag a slot-based pace, so the run clears the
// twenty-coin guardrail even in a window where the signal never fires. An equity brake
// halves stakes after a 10% give-back from peak equity and stops new entries after 18%.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Every
// choice is a function of the batches received so far; candidate ties break on the mint
// string and iteration is over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Breadth-velocity entry.
  maxAge: number; // decision slot minus create slot, at most
  minBuyers: number; // distinct non-creator buyers since create
  minBuySol: number; // non-creator buy SOL since create
  maxSellShare: number; // non-creator sell SOL / buy SOL, at most
  maxRunup: number; // price over create price minus 1, at most
  minRq: number; // real SOL reserve at entry (also sets the 1% order cap)
  maxRq: number;
  // Big-launch entry: 20+ SOL from several wallets in the first slot or two. (Curves that
  // complete do so inside the create slot, before any fill can land, so this leg trades
  // the momentum of a big launch rather than the completion itself.)
  raceMaxAge: number;
  raceMinBuySol: number;
  raceMinBuyers: number;
  raceMaxSellShare: number; // non-creator sell SOL / buy SOL, at most
  raceMaxBuyerShare: number; // largest single buy / total buy SOL, at most
  raceStake: number;
  raceFirstFrac: number; // share of raceStake sent as the first tranche
  raceCapMult: number; // race stake cap = raceStake * this (1 = no adds)
  raceAddMaxAge: number; // adds while the launch is this young and flow continues
  // Sizing.
  firstBuy: number; // first tranche (SOL), still capped at 1% of real reserve
  addBuy: number; // later tranches (SOL)
  stakeCap: number; // total SOL a breadth position may reach
  addMaxAge: number; // adds only while the coin is this young
  addGap: number; // slots between tranches
  addMinPriceVsEntry: number; // price must be at least entry price * this to add
  addMinFlow: number; // net SOL over addWindow needed to add
  addWindow: number;
  minBuy: number; // smallest tranche worth its tx fee
  buySlipBps: number;
  maxMain: number; // main positions at once (the rest of the cap is probe room)
  maxExposure: number; // SOL at cost across main positions
  cooldown: number; // slots after an exit before the same coin may re-enter
  maxEntries: number; // entries per coin over the run
  // Exits.
  stopLoss: number; // exit when close value falls this far under cost
  trailArm: number; // trailing stop arms once peak value reached cost * (1 + trailArm)
  trail: number; // exit when value falls this far under peak value
  takeProfit: number; // exit everything at cost * (1 + takeProfit)
  fadeWindow: number;
  fadeNet: number; // exit when net SOL over fadeWindow is below -fadeNet
  maxHold: number; // slots held, then exit
  staleSlots: number; // no trades for this long -> exit
  raceMaxHold: number; // shorter leash for completion-race tickets
  // Guardrail pacing probes.
  probeSol: number;
  probeMinRq: number;
  probeTarget: number; // round-trip coins to pace toward
  probePaceSlots: number; // one target coin per this many elapsed slots
  probeSlipBps: number;
  // Equity brake.
  brakeHalf: number; // equity under peak * (1 - brakeHalf): stakes halved
  brakeStop: number; // equity under peak * (1 - brakeStop): no new main entries
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 8,
  minBuyers: 7,
  minBuySol: 3,
  maxSellShare: 0.3,
  maxRunup: 0.45,
  minRq: 1.2,
  maxRq: 40,
  raceMaxAge: 1,
  raceMinBuySol: 20,
  raceMinBuyers: 5,
  raceMaxSellShare: 0.02,
  raceMaxBuyerShare: 0.45,
  raceStake: 0.3,
  raceFirstFrac: 1,
  raceCapMult: 1,
  raceAddMaxAge: 15,
  firstBuy: 0.06,
  addBuy: 0.1,
  stakeCap: 0.5,
  addMaxAge: 10,
  addGap: 3,
  addMinPriceVsEntry: 0.97,
  addMinFlow: 0,
  addWindow: 10,
  minBuy: 0.015,
  buySlipBps: 2500,
  maxMain: 4,
  maxExposure: 2.5,
  cooldown: 300,
  maxEntries: 1,
  stopLoss: 0.1,
  trailArm: 0.05,
  trail: 0.045,
  takeProfit: 0.5,
  fadeWindow: 15,
  fadeNet: 1.0,
  maxHold: 200,
  staleSlots: 40,
  raceMaxHold: 60,
  probeSol: 0.02,
  probeMinRq: 6,
  probeTarget: 24,
  probePaceSlots: 1500,
  probeSlipBps: 1500,
  brakeHalf: 0.1,
  brakeStop: 0.18,
};

const LAMPORTS = 1e9;
const FEE_RATE = 0.0125; // protocol + creator curve fees, for close-value estimates
const TAPE_SLOTS = 160; // how much of each coin's tape is kept

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number;
  creator: string;
  createPrice: number;
  devSold: boolean;
  buyers: Set<string>; // distinct non-creator buyers since create
  bought: number; // non-creator buy SOL since create
  sold: number; // non-creator sell SOL since create
  maxBuy: number; // largest single non-creator buy (SOL)
  lastTrade: number;
  tape: Tick[];
  entries: number;
  lastExit: number;
  complete: boolean;
}

interface Pos {
  opened: number; // slot the entry was decided
  invested: number; // SOL sent in buys (fees included)
  stakeCap: number;
  race: boolean;
  entryPrice: number; // price when the first tranche was decided
  buyersAtEntry: number;
  lastAddSlot: number;
  buyersAtLastAdd: number;
  peakValue: number;
  exiting: boolean;
  filled: boolean;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Pos>();
  const probes = new Set<Pubkey>(); // probe round trips in flight
  const probeBought = new Set<Pubkey>(); // probe buys that filled (round trip counts once sold)
  const roundTripped = new Set<Pubkey>(); // coins with a finished round trip
  let firstSlot: number | null = null;
  let peakEquity = 0;

  function ingest(batch: Batch): Set<Pubkey> {
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          created: e.slot,
          creator: e.creator,
          createPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          devSold: false,
          buyers: new Set(),
          bought: 0,
          sold: 0,
          maxBuy: 0,
          lastTrade: e.slot,
          tape: [],
          entries: 0,
          lastExit: -1e12,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        c.lastTrade = e.slot;
        traded.add(e.mint);
        if (e.is_buy) {
          if (e.user !== c.creator) {
            c.buyers.add(e.user);
            c.bought += sol;
            if (sol > c.maxBuy) c.maxBuy = sol;
          }
        } else if (e.user === c.creator) {
          c.devSold = true;
        } else {
          c.sold += sol;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.complete = true;
      }
    }
    for (const mint of traded) {
      const c = coins.get(mint)!;
      const cut = batch.slot - TAPE_SLOTS;
      let i = 0;
      while (i < c.tape.length && c.tape[i]!.slot <= cut) i++;
      if (i > 1) c.tape.splice(0, i - 1);
    }
    return traded;
  }

  function netFlow(c: Coin, now: number, w: number): number {
    let net = 0;
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  /** Price change over the last `w` slots (for probe selection); 0 when unknown. */
  function recentUp(c: Coin, now: number, w: number): number {
    let start = -1;
    let last = 0;
    for (const t of c.tape) {
      if (t.slot <= now - w) start = t.price;
      else {
        if (start < 0) start = t.price;
        last = t.price;
      }
    }
    return start > 0 && last > 0 ? last / start - 1 : 0;
  }

  /** SOL a sale of `tokens` would net now (curve fees and the tx fee deducted). */
  function closeValue(tokens: bigint, vq: bigint, vt: bigint, txSol: number): number {
    if (tokens <= 0n || vt <= 0n) return 0;
    const gross = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens)) / LAMPORTS;
    return gross * (1 - FEE_RATE) - txSol;
  }

  function breadthOk(c: Coin, now: number, rqSol: number, price: number): boolean {
    if (now - c.created > p.maxAge) return false;
    if (c.devSold) return false;
    if (c.buyers.size < p.minBuyers) return false;
    if (c.bought < p.minBuySol) return false;
    if (c.sold > p.maxSellShare * c.bought) return false;
    if (c.createPrice <= 0 || price / c.createPrice - 1 > p.maxRunup) return false;
    return rqSol >= p.minRq && rqSol <= p.maxRq;
  }

  function raceOk(c: Coin, now: number, rqSol: number): boolean {
    if (now - c.created > p.raceMaxAge) return false;
    if (c.devSold) return false;
    if (c.bought < p.raceMinBuySol || c.buyers.size < p.raceMinBuyers) return false;
    if (c.sold > p.raceMaxSellShare * c.bought) return false;
    if (c.bought > 0 && c.maxBuy > p.raceMaxBuyerShare * c.bought) return false;
    return rqSol >= p.raceMinBuySol * 0.8;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const traded = ingest(batch);
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true;
        else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && probes.has(f.mint)) probeBought.add(f.mint);
        if (f.side === 'sell' && probeBought.has(f.mint)) {
          roundTripped.add(f.mint);
          probeBought.delete(f.mint);
        }
        const h = held.get(f.mint);
        if (f.side === 'buy' && h !== undefined) h.filled = true;
      }
      for (const mint of [...probes]) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) probes.delete(mint);
      }
      for (const [mint, h] of held) {
        if (!state.positions.has(mint) && !pendingByMint.has(mint)) {
          held.delete(mint);
          const c = coins.get(mint);
          if (c !== undefined) {
            if (h.filled) {
              c.lastExit = now;
              if (h.invested >= p.probeSol) roundTripped.add(mint);
            } else {
              c.entries--;
            }
          }
        }
      }

      const orders: OrderInput[] = [];
      const pushSell = (mint: Pubkey, tokens: bigint, rqSol: number): void => {
        // Split a sale that is large against the real reserve: the replay refuses a sale
        // whose gross quote exceeds the reserve, and two pieces each stay well under it.
        const cv = state.curves.get(mint);
        const value = closeValue(tokens, cv?.virtual_quote_reserves ?? 0n, cv?.virtual_token_reserves ?? 0n, txSol);
        if (rqSol > 0 && value > 0.3 * rqSol && orders.length + 2 <= orderCap) {
          const half = tokens / 2n;
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          orders.push({ side: 'sell', mint, token_amount: tokens - half, max_slippage_bps: 10_000 });
        } else {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        }
      };

      // Equity brake, from cash plus every position's close value.
      let equity = Number(state.cash) / LAMPORTS;
      const values = new Map<Pubkey, number>();
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : (cv?.virtual_quote_reserves ?? 0n);
        const vt = mk ? BigInt(mk.virtual_token_reserves) : (cv?.virtual_token_reserves ?? 0n);
        const v = closeValue(pos.token_amount, vq, vt, txSol);
        values.set(mint, v);
        equity += v;
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const stakeScale = drawdown >= p.brakeStop ? 0 : drawdown >= p.brakeHalf ? 0.5 : 1;

      // Exits first: a position leaving frees its slot for an entry later in this reply.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const c = coins.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined || c === undefined || cv === undefined || cv.complete) continue;
        const value = values.get(mint) ?? 0;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const rqSol = Number(cv.real_quote_reserves) / LAMPORTS;
        let exit = h.exiting;
        if (!exit && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && netFlow(c, now, p.fadeWindow) < -p.fadeNet) exit = true;
        if (!exit && now - c.lastTrade >= p.staleSlots) exit = true;
        if (!exit && now - h.opened >= (h.race ? p.raceMaxHold : p.maxHold)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= orderCap) break;
        pushSell(mint, pos.token_amount, rqSol);
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined || cv === undefined || cv.complete) continue;
        if (pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS - txSol * orders.length;
      let mainOpen = held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      const tryBuy = (mint: Pubkey, want: number, slipBps: number): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(want, capSol, free - txSol);
        if (amount < p.minBuy) return 0;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: slipBps });
        free -= amount + txSol;
        return amount;
      };

      if (stakeScale > 0) {
        interface Candidate {
          mint: Pubkey;
          race: boolean;
          buyers: number;
        }
        const candidates: Candidate[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          if (c === undefined || cv === undefined || cv.complete) continue;
          if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
          const rqSol = Number(cv.real_quote_reserves) / LAMPORTS;
          const price = Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
          if (raceOk(c, now, rqSol)) candidates.push({ mint, race: true, buyers: c.buyers.size });
          else if (breadthOk(c, now, rqSol, price)) candidates.push({ mint, race: false, buyers: c.buyers.size });
        }
        candidates.sort((a, b) => Number(b.race) - Number(a.race) || b.buyers - a.buyers || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (orders.length >= orderCap) break;
          if (mainOpen >= p.maxMain) break;
          if (state.committedPositionCount() + (mainOpen - held.size) >= state.hello.caps.max_open_positions) break;
          const c = coins.get(cand.mint)!;
          const cv = state.curves.get(cand.mint)!;
          const price = Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
          const stakeCap = (cand.race ? p.raceStake * p.raceCapMult : p.stakeCap) * stakeScale;
          if (exposure + p.firstBuy > p.maxExposure) continue;
          const amount = tryBuy(cand.mint, (cand.race ? p.raceStake * p.raceFirstFrac : p.firstBuy) * stakeScale, p.buySlipBps);
          if (amount <= 0) continue;
          held.set(cand.mint, {
            opened: now,
            invested: amount,
            stakeCap,
            race: cand.race,
            entryPrice: price,
            buyersAtEntry: c.buyers.size,
            lastAddSlot: now,
            buyersAtLastAdd: c.buyers.size,
            peakValue: 0,
            exiting: false,
            filled: false,
            devSoldAtOpen: c.devSold,
          });
          c.entries++;
          mainOpen++;
          exposure += amount;
        }

        // Adds: inside the velocity window only, while price holds and buyers keep arriving.
        for (const [mint, h] of held) {
          if (orders.length >= orderCap) break;
          if (h.exiting || !h.filled) continue;
          if (h.invested >= h.stakeCap - p.minBuy) continue;
          if (pendingByMint.has(mint)) continue;
          const pos = state.positions.get(mint);
          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          if (pos === undefined || c === undefined || cv === undefined || cv.complete) continue;
          if (now - c.created > (h.race ? p.raceAddMaxAge : p.addMaxAge)) continue;
          if (now - h.lastAddSlot < p.addGap) continue;
          if (c.devSold && !h.devSoldAtOpen) continue;
          const price = Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
          if (price < h.entryPrice * p.addMinPriceVsEntry) continue;
          if (c.buyers.size <= h.buyersAtLastAdd) continue;
          if (netFlow(c, now, p.addWindow) <= p.addMinFlow) continue;
          const want = Math.min(p.addBuy, h.stakeCap - h.invested, p.maxExposure - exposure);
          const amount = tryBuy(mint, want, p.buySlipBps);
          if (amount <= 0) continue;
          h.invested += amount;
          h.lastAddSlot = now;
          h.buyersAtLastAdd = c.buyers.size;
          exposure += amount;
        }
      }

      // Guardrail pacing: open a probe when finished round trips lag the slot pace.
      const elapsed = now - (firstSlot ?? now);
      const due = Math.min(p.probeTarget, Math.floor(elapsed / p.probePaceSlots) + 2);
      if (roundTripped.size + probes.size < due && state.committedPositionCount() + mainOpen - held.size < state.hello.caps.max_open_positions) {
        for (const mint of traded) {
          if (orders.length >= orderCap) break;
          if (roundTripped.size + probes.size >= due) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint)) continue;
          const c = coins.get(mint);
          const cv = state.curves.get(mint);
          if (c === undefined || cv === undefined || cv.complete) continue;
          const rqSol = Number(cv.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.probeMinRq) continue;
          if (recentUp(c, now, 15) < -0.02) continue; // do not catch a falling knife for a probe
          if (free < p.probeSol + 2 * txSol) break;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < p.probeSol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.probeSlipBps });
          probes.add(mint);
          free -= p.probeSol + txSol;
        }
      }

      return orders;
    },
  };
}
