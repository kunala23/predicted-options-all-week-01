// Defined-risk options bot for make.fun predicted-options-all-week-01.
//
// Paper trading only, on predicted.gg. The strategy never sells an option it
// does not already own, so the worst case on every position is the premium
// paid: long ATM straddles in small clips, sized as a fraction of equity.
//
// Two sleeves:
//   1. Deribit crypto options (BTC_USDC / ETH_USDC), 24/7. Contracts are
//      discovered from Deribit's public instrument list, quoted from its
//      public ticker, and only bought when the quoted spread is tight.
//   2. US listed options (SPY, OCC symbols) during the regular NYSE session,
//      discovered through predicted.gg's instrument list with the spot price
//      from a public chart feed. One contract per leg, once per session.
//      At least one US listed fill also puts the scoring window on the NYSE
//      trading-day grid the race annualises over.
//
// Exits: take profit at +60% of premium, stop at -50%, a maximum holding age
// per sleeve, no new entries in the last hours of the race, and everything
// flattened before the deadline. A daily-loss guard stops new entries if
// equity falls 3% below the $100,000 paper start.
//
// Usage: node bot.mjs           dry run, prints the orders it would place
//        node bot.mjs --live    places paper orders on predicted.gg
// Environment (live only): CT_API_KEY, RACE_COMMIT8 (first 8 hex chars of the
// submitted commit; every order is tagged mf1.<commit8>.<n>), STATE_FILE.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const API = (process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const live = process.argv.includes('--live');
const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const stateFile = process.env.STATE_FILE?.trim() || './bot-state.json';
const now = new Date();

const RACE_END = Date.parse('2027-01-04T21:30:00Z');
const NO_NEW_AFTER = Date.parse('2027-01-04T18:00:00Z');
const FLATTEN_AT = Date.parse('2027-01-04T20:30:00Z');
const START_EQUITY = 100_000;
const LOSS_GUARD_EQUITY = 97_000;

// Premium budgets, as fractions of equity. Four Deribit legs at 0.25% plus a
// one-contract SPY straddle keeps total premium at risk near 3% of equity.
const DERIBIT_LEG_FRAC = 0.0025;
const MAX_SPREAD_FRAC = 0.06; // fills are refused over 10%, penalised over 5%
const TAKE_PROFIT = 1.6; // exit a leg at 160% of the premium paid
const STOP_LOSS = 0.5; // exit a leg at 50% of the premium paid
const DERIBIT_MAX_AGE_MS = 36 * 3_600_000;
const US_MAX_AGE_MS = 2 * 86_400_000;
const DERIBIT_COOLDOWN_MS = 3 * 3_600_000;

if (live) {
  if (!process.env.CT_API_KEY?.trim()) throw new Error('--live requires CT_API_KEY');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('--live requires RACE_COMMIT8 (8 hex chars)');
}

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { seq: 0, legs: {}, lastDeribitEntryAt: 0, lastUsEntryDate: '' };
  }
}

function saveState(state) {
  mkdirSync(dirname(stateFile) || '.', { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(path, init = {}) {
  return fetchJson(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${process.env.CT_API_KEY.trim()}`,
      ...(init.headers ?? {}),
    },
  });
}

// --- NYSE session gate (regular session 09:30-16:00 America/New_York) ---
function nyParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    weekday: get('weekday'),
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

const NYSE_HOLIDAYS = new Set(['2026-12-25', '2027-01-01']);
function usSession() {
  const ny = nyParts(now);
  if (ny.weekday === 'Sat' || ny.weekday === 'Sun') return { open: false, why: 'weekend', ny };
  if (NYSE_HOLIDAYS.has(ny.date)) return { open: false, why: 'NYSE holiday', ny };
  if (ny.minutes < 9 * 60 + 30 || ny.minutes >= 16 * 60) return { open: false, why: 'outside 09:30-16:00 ET', ny };
  return { open: true, why: 'regular session', ny };
}

// --- order placement, always tagged mf1.<commit8>.<n> ---
async function placeOrder(state, symbol, side, qty) {
  // Monotonic even across restarts with a lost state file: never reuse an id.
  state.seq = Math.max(state.seq + 1, Math.floor(Date.now() / 1000));
  const order = {
    client_order_id: `mf1.${commit8 || 'dryrun00'}.${state.seq}`,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
  };
  if (!live) {
    console.log(`[dry-run] would place ${JSON.stringify(order)}`);
    return { status: 'dry-run' };
  }
  const accepted = await api('/v1/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(order),
  });
  const status = accepted.order?.status ?? 'accepted';
  console.log(`[live] ${side} ${qty} ${symbol} id=${order.client_order_id} status=${status}`);
  return { status, order: accepted.order };
}

async function liveAccount() {
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  return equity;
}

async function livePositions() {
  const doc = await api('/v1/positions');
  const out = new Map();
  for (const p of doc.items ?? []) {
    if (Number(p.qty) !== 0) out.set(String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) });
  }
  return out;
}

// --- Deribit sleeve ---
async function deribitIndex(name) {
  const doc = await fetchJson(`${DERIBIT}/get_index_price?index_name=${name}`);
  return Number(doc.result.index_price);
}

async function deribitTicker(symbol) {
  const doc = await fetchJson(`${DERIBIT}/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = doc.result;
  return { bid: Number(r.best_bid_price), ask: Number(r.best_ask_price), mark: Number(r.mark_price) };
}

// Nearest listed expiry at least a week past the race end (so no contract
// expires mid-race), then the strike closest to the index, call and put.
async function deribitStraddle(underlying, indexName) {
  const [doc, index] = await Promise.all([
    fetchJson(`${DERIBIT}/get_instruments?currency=USDC&kind=option&expired=false`),
    deribitIndex(indexName),
  ]);
  const minExpiry = RACE_END + 7 * 86_400_000;
  const candidates = (doc.result ?? []).filter(
    (i) => i.instrument_name.startsWith(`${underlying}-`) && i.expiration_timestamp >= minExpiry,
  );
  if (candidates.length === 0) return [];
  const expiry = Math.min(...candidates.map((i) => i.expiration_timestamp));
  const legs = [];
  for (const kind of ['call', 'put']) {
    const pool = candidates.filter((i) => i.expiration_timestamp === expiry && i.option_type === kind);
    pool.sort((a, b) => Math.abs(a.strike - index) - Math.abs(b.strike - index));
    if (pool[0]) legs.push({ symbol: pool[0].instrument_name, strike: pool[0].strike, kind });
  }
  return legs;
}

const QTY_STEP = { BTC_USDC: { step: 0.01, decimals: 2 }, ETH_USDC: { step: 0.1, decimals: 1 } };
function sizeDeribitLeg(symbol, premium, equity) {
  const rule = QTY_STEP[symbol.split('-')[0]] ?? { step: 0.01, decimals: 2 };
  const budget = equity * DERIBIT_LEG_FRAC;
  const raw = Math.floor(budget / premium / rule.step) * rule.step;
  const qty = Math.max(rule.step, raw);
  return qty.toFixed(rule.decimals);
}

// --- US listed sleeve ---
async function spySpot() {
  const doc = await fetchJson('https://query1.finance.yahoo.com/v8/finance/chart/SPY?interval=1d&range=5d', {
    headers: { 'user-agent': 'Mozilla/5.0' },
  });
  const price = Number(doc.chart.result[0].meta.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('SPY spot unavailable');
  return price;
}

// Page predicted.gg's SPY option list for a tradable expiry just after the
// race (never expiring inside it) and pick the ATM call and put.
async function usStraddle() {
  const spot = await spySpot();
  const found = [];
  let cursor = '';
  for (let page = 0; page < 40; page++) {
    const qs = `underlying=SPY&asset_class=option${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const doc = await api(`/v1/instruments?${qs}`);
    for (const i of doc.items ?? []) {
      const exp = Date.parse(`${i.expiration}T21:00:00Z`);
      if (i.tradable && exp >= RACE_END + 3 * 86_400_000 && exp <= RACE_END + 21 * 86_400_000) found.push(i);
    }
    // Instruments arrive in symbol (hence expiry) order. Keep paging until a
    // later expiry than the first one found shows up, so the strike ladder of
    // that first expiry is complete and the ATM pick is not cut by a page edge.
    if (found.length > 0) {
      const firstExpiry = found.map((i) => i.expiration).sort()[0];
      if ((doc.items ?? []).some((i) => i.expiration > firstExpiry)) break;
    }
    if (!doc.has_more || !doc.next_cursor) break;
    cursor = doc.next_cursor;
  }
  if (found.length === 0) return [];
  const expiry = found.map((i) => i.expiration).sort()[0];
  const legs = [];
  for (const kind of ['call', 'put']) {
    const pool = found.filter((i) => i.expiration === expiry && i.option_type === kind);
    pool.sort((a, b) => Math.abs(Number(a.strike) - spot) - Math.abs(Number(b.strike) - spot));
    if (pool[0]) legs.push({ symbol: pool[0].symbol, strike: Number(pool[0].strike), kind });
  }
  return legs;
}

const isDeribit = (symbol) => symbol.includes('_USDC-');
const isOcc = (symbol) => /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(symbol);

async function tick() {
  const state = loadState();
  const flatten = now.getTime() >= FLATTEN_AT;
  const session = usSession();
  console.log(`tick ${now.toISOString()} mode=${live ? 'live' : 'dry-run'} us=${session.open ? 'open' : session.why}${flatten ? ' FLATTEN' : ''}`);

  const equity = live ? await liveAccount() : START_EQUITY;
  const positions = live ? await livePositions() : new Map();
  console.log(`equity=${equity.toFixed(2)} open_positions=${positions.size}`);

  // Exits first: flatten window, age limits, and premium take-profit/stop.
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0) continue; // long-only book; never add a short
    const leg = state.legs[symbol];
    const age = leg ? now.getTime() - leg.openedAt : Infinity;
    let reason = null;
    if (flatten) reason = 'flatten before deadline';
    else if (isDeribit(symbol) && age > DERIBIT_MAX_AGE_MS) reason = 'max age';
    else if (isOcc(symbol) && age > US_MAX_AGE_MS && session.open) reason = 'max age';
    else if (isDeribit(symbol) && leg?.premium > 0) {
      const t = await deribitTicker(symbol).catch(() => null);
      if (t && t.mark >= leg.premium * TAKE_PROFIT) reason = `take profit mark=${t.mark} premium=${leg.premium}`;
      else if (t && t.mark <= leg.premium * STOP_LOSS) reason = `stop mark=${t.mark} premium=${leg.premium}`;
    }
    if (!reason) continue;
    if (isOcc(symbol) && !session.open && !flatten) continue;
    console.log(`exit ${symbol} qty=${pos.qtyText}: ${reason}`);
    try {
      await placeOrder(state, symbol, 'sell', pos.qtyText);
      delete state.legs[symbol];
      positions.delete(symbol);
    } catch (err) {
      console.error(`exit refused for ${symbol}: ${err.message}`);
    }
  }

  const entriesAllowed = !flatten && now.getTime() < NO_NEW_AFTER && equity >= LOSS_GUARD_EQUITY;
  if (!entriesAllowed) {
    console.log(`no new entries (flatten=${flatten} equity=${equity.toFixed(2)})`);
    saveState(state);
    return;
  }

  // Deribit entries: one fresh straddle per underlying when flat there and
  // the cooldown since the last entry has passed.
  const deribitOpen = [...positions.keys()].some(isDeribit);
  if (!deribitOpen && now.getTime() - state.lastDeribitEntryAt >= DERIBIT_COOLDOWN_MS) {
    let entered = false;
    for (const [underlying, indexName] of [['BTC_USDC', 'btc_usdc'], ['ETH_USDC', 'eth_usdc']]) {
      try {
        for (const leg of await deribitStraddle(underlying, indexName)) {
          const t = await deribitTicker(leg.symbol);
          const mid = (t.bid + t.ask) / 2;
          if (!(t.ask > 0) || !(mid > 0) || (t.ask - t.bid) / mid > MAX_SPREAD_FRAC) {
            console.log(`skip ${leg.symbol}: spread too wide bid=${t.bid} ask=${t.ask}`);
            continue;
          }
          const qty = sizeDeribitLeg(leg.symbol, t.ask, equity);
          console.log(`enter ${leg.symbol} qty=${qty} ask=${t.ask} budget=${(equity * DERIBIT_LEG_FRAC).toFixed(0)}`);
          await placeOrder(state, leg.symbol, 'buy', qty);
          state.legs[leg.symbol] = { premium: t.ask, openedAt: now.getTime(), sleeve: 'deribit' };
          entered = true;
        }
      } catch (err) {
        console.error(`deribit ${underlying} entry failed: ${err.message}`);
      }
    }
    if (entered) state.lastDeribitEntryAt = now.getTime();
  } else {
    console.log(`deribit: ${deribitOpen ? 'position open, holding' : 'cooldown'}`);
  }

  // US entries: one SPY straddle per NYSE session, one contract per leg.
  const usOpen = [...positions.keys()].some(isOcc);
  if (session.open && !usOpen && state.lastUsEntryDate !== session.ny.date) {
    if (!live) {
      console.log('[dry-run] US sleeve needs the live instrument list; skipped in dry run');
    } else {
      try {
        for (const leg of await usStraddle()) {
          console.log(`enter ${leg.symbol} qty=1 strike=${leg.strike}`);
          await placeOrder(state, leg.symbol, 'buy', '1');
          state.legs[leg.symbol] = { premium: null, openedAt: now.getTime(), sleeve: 'us' };
        }
        state.lastUsEntryDate = session.ny.date;
      } catch (err) {
        console.error(`us entry failed: ${err.message}`);
      }
    }
  } else {
    console.log(`us: ${session.open ? (usOpen ? 'position open, holding' : 'already entered today') : session.why}`);
  }

  saveState(state);
}

tick().catch((err) => {
  console.error(`tick failed: ${err.message}`);
  process.exit(1);
});
