/**
 * Netlify Function v2: GET /api/institutional-context
 * Isolated institutional data fetcher (Zero changes to core signal bots):
 *   1. Official CFTC Disaggregated Futures COMEX Gold (088691) positioning (6h CDN cache)
 *   2. Optional Cross-Asset XAG/USD & DXY intraday swings/deltas (?includeMacro=1)
 *   3. Optional Supabase `cme_gc_orderflow` absorption slot (fail-open null if unprovisioned)
 */

import { getSupabaseConfig, sbFetch } from './lib/supabase.mjs';

const CFTC_GOLD_URL =
  "https://publicreporting.cftc.gov/resource/72hh-3qpy.json?$where=cftc_contract_market_code='088691'&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=52";

const COT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MACRO_CACHE_TTL_MS = 2 * 60 * 1000;
const EXTERNAL_TIMEOUT_MS = 2400;

let _cotCache: { data: Record<string, unknown> | null; fetchedAt: number } = { data: null, fetchedAt: 0 };
let _macroSeriesCache: { data: Record<string, unknown> | null; fetchedAt: number } = { data: null, fetchedAt: 0 };

function baseCorsHeaders(cacheControl: string) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Cache-Control': cacheControl,
  };
}

export function classifyCotRegime(managedMoneyNet: number, wowChange: number, cotIndex52w: number): string {
  if (cotIndex52w >= 85) return 'CROWDED_LONG_CAUTION';
  if (cotIndex52w <= 15) return 'CROWDED_SHORT_SQUEEZE';
  if (managedMoneyNet > 0 && wowChange > 0) return 'INSTITUTIONAL_ACCUMULATION';
  if (managedMoneyNet < 0 && wowChange < 0) return 'INSTITUTIONAL_DISTRIBUTION';
  return 'NEUTRAL';
}

export function computeCotMetrics(rows: Record<string, unknown>[]) {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const parsed = rows
    .map((r) => {
      const reportDate = String(r.report_date_as_yyyy_mm_dd || '').slice(0, 10);
      const mmLong = Number(r.m_money_positions_long_all ?? 0);
      const mmShort = Number(r.m_money_positions_short_all ?? 0);
      const openInterest = Number(r.open_interest_all ?? 0);
      const swapLong = Number(r.swap_positions_long_all ?? 0);
      const swapShort = Number(r.swap__positions_short_all ?? r.swap_positions_short_all ?? 0);
      if (!reportDate || !Number.isFinite(mmLong) || !Number.isFinite(mmShort)) return null;
      return {
        reportDate,
        managedMoneyLong: Math.round(mmLong),
        managedMoneyShort: Math.round(mmShort),
        managedMoneyNet: Math.round(mmLong - mmShort),
        openInterest: Math.round(openInterest),
        swapLong: Math.round(swapLong),
        swapShort: Math.round(swapShort),
        swapNet: Math.round(swapLong - swapShort),
      };
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  if (parsed.length === 0) return null;

  // Ensure descending by report date (latest first)
  parsed.sort((a, b) => (a.reportDate < b.reportDate ? 1 : a.reportDate > b.reportDate ? -1 : 0));

  const latest = parsed[0];
  const prevWeek = parsed[1] || latest;
  const nets = parsed.map((p) => p.managedMoneyNet);

  const min52w = Math.min(...nets);
  const max52w = Math.max(...nets);
  const mean52w = nets.reduce((acc, v) => acc + v, 0) / nets.length;
  const variance52w = nets.reduce((acc, v) => acc + Math.pow(v - mean52w, 2), 0) / nets.length;
  const stdDev52w = Math.sqrt(variance52w);

  const wowChange = latest.managedMoneyNet - prevWeek.managedMoneyNet;
  const cotIndex52w = Number(
    (((latest.managedMoneyNet - min52w) / Math.max(1, max52w - min52w)) * 100).toFixed(1)
  );
  const zScore52w = Number(((latest.managedMoneyNet - mean52w) / Math.max(1, stdDev52w)).toFixed(2));
  const cotRegime = classifyCotRegime(latest.managedMoneyNet, wowChange, cotIndex52w);

  return {
    contractCode: '088691',
    market: 'COMEX Gold (Disaggregated Futures)',
    reportDate: latest.reportDate,
    managedMoneyLong: latest.managedMoneyLong,
    managedMoneyShort: latest.managedMoneyShort,
    managedMoneyNet: latest.managedMoneyNet,
    wowChange,
    openInterest: latest.openInterest,
    swapNet: latest.swapNet,
    min52w,
    max52w,
    mean52w: Math.round(mean52w),
    stdDev52w: Number(stdDev52w.toFixed(1)),
    cotIndex52w,
    zScore52w,
    cotRegime,
    weeksCount: parsed.length,
  };
}

async function fetchCftcGoldCot() {
  const now = Date.now();
  if (_cotCache.data && now - _cotCache.fetchedAt < COT_CACHE_TTL_MS) {
    return { data: _cotCache.data, cached: true };
  }

  const res = await fetch(CFTC_GOLD_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'GoldUSD-Institutional/1.0' },
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`CFTC HTTP ${res.status}`);
  }
  const rows = await res.json();
  const metrics = computeCotMetrics(Array.isArray(rows) ? rows : []);
  if (!metrics) {
    throw new Error('CFTC response empty or invalid');
  }

  _cotCache = { data: metrics, fetchedAt: now };
  return { data: metrics, cached: false };
}

interface BarSlice {
  time: number;
  high: number;
  low: number;
  close: number;
}

function summarizeSeriesForSmt(bars: BarSlice[]) {
  if (!Array.isArray(bars) || bars.length < 10) return null;
  const recent20 = bars.slice(-20);
  const splitIdx = Math.max(5, Math.floor(recent20.length / 2));
  const prior = recent20.slice(0, splitIdx);
  const current = recent20.slice(splitIdx);

  const priorHigh = Math.max(...prior.map((b) => b.high));
  const recentHigh = Math.max(...current.map((b) => b.high));
  const priorLow = Math.min(...prior.map((b) => b.low));
  const recentLow = Math.min(...current.map((b) => b.low));

  const last = bars[bars.length - 1];
  const prev5 = bars[Math.max(0, bars.length - 6)];
  const delta5Pct = prev5.close > 0 ? Number((((last.close - prev5.close) / prev5.close) * 100).toFixed(3)) : 0;

  return {
    latest: Number(last.close.toFixed(3)),
    delta5BarPct: delta5Pct,
    priorHigh: Number(priorHigh.toFixed(3)),
    recentHigh: Number(recentHigh.toFixed(3)),
    madeHigherHigh: recentHigh > priorHigh,
    priorLow: Number(priorLow.toFixed(3)),
    recentLow: Number(recentLow.toFixed(3)),
    madeLowerLow: recentLow < priorLow,
    barsCount: recent20.length,
  };
}

async function fetchYahooShortSeries(symbol: string): Promise<BarSlice[] | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=15m&range=2d`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const ts: number[] = result?.timestamp || [];
    const quote = result?.indicators?.quote?.[0] || {};
    const highs: number[] = quote.high || [];
    const lows: number[] = quote.low || [];
    const closes: number[] = quote.close || [];

    const out: BarSlice[] = [];
    for (let i = 0; i < ts.length; i++) {
      if (highs[i] != null && lows[i] != null && closes[i] != null) {
        out.push({
          time: Number(ts[i]) * 1000,
          high: Number(highs[i]),
          low: Number(lows[i]),
          close: Number(closes[i]),
        });
      }
    }
    return out.length >= 10 ? out.slice(-30) : null;
  } catch {
    return null;
  }
}

async function fetchTwelveDataShortSeries(symbol: string, apiKey: string): Promise<BarSlice[] | null> {
  try {
    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=15min&outputsize=30&order=ASC&apikey=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS) });
    if (!res.ok) return null;
    const json = await res.json();
    if (!Array.isArray(json?.values)) return null;
    const out: BarSlice[] = json.values
      .map((v: Record<string, string>) => ({
        time: Date.parse((v.datetime.includes('T') ? v.datetime : v.datetime.replace(' ', 'T')) + 'Z'),
        high: parseFloat(v.high),
        low: parseFloat(v.low),
        close: parseFloat(v.close),
      }))
      .filter((b: BarSlice) => Number.isFinite(b.time) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close));
    return out.length >= 10 ? out : null;
  } catch {
    return null;
  }
}

async function fetchOptionalMacroSnapshot() {
  const now = Date.now();
  if (_macroSeriesCache.data && now - _macroSeriesCache.fetchedAt < MACRO_CACHE_TTL_MS) {
    return _macroSeriesCache.data;
  }

  const tdKey = (process.env.TWELVEDATA_API_KEY || '').trim();
  const [xagBars, dxyBars] = await Promise.all([
    tdKey ? fetchTwelveDataShortSeries('XAG/USD', tdKey) : fetchYahooShortSeries('SI=F'),
    tdKey ? fetchTwelveDataShortSeries('DXY', tdKey) : fetchYahooShortSeries('DX-Y.NYB'),
  ]);

  const xag = xagBars ? summarizeSeriesForSmt(xagBars) : null;
  const dxy = dxyBars ? summarizeSeriesForSmt(dxyBars) : null;

  const macro = xag || dxy
    ? {
        xag,
        dxy,
        source: tdKey ? 'twelvedata' : 'yahoo-proxy',
        updatedAt: new Date().toISOString(),
      }
    : null;

  _macroSeriesCache = { data: macro, fetchedAt: now };
  return macro;
}

async function fetchOptionalCmeOrderFlow() {
  try {
    const sb = getSupabaseConfig();
    if (!sb.configured) return null;

    const res = await sbFetch('cme_gc_orderflow?order=timestamp.desc&limit=1', { timeoutMs: 2000 });
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return null;

    const row = res.data[0];
    if (!row || row.price == null || !row.type) return null;

    return {
      type: String(row.type).toUpperCase(), // "ABSORPTION" | "CVD_DIVERGENCE" | "BREAKOUT_FLOW"
      side: row.side ? String(row.side).toUpperCase() : null,
      price: Number(row.price),
      timestamp: row.timestamp || row.created_at || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export default async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('', {
      status: 204,
      headers: baseCorsHeaders('public, s-maxage=21600, stale-while-revalidate=43200'),
    });
  }

  const url = new URL(req.url);
  const includeMacro = url.searchParams.get('includeMacro') === '1';

  let cot: Record<string, unknown> | null = null;
  let cotCached = false;
  let cotError: string | null = null;

  try {
    const cotRes = await fetchCftcGoldCot();
    cot = cotRes.data;
    cotCached = cotRes.cached;
  } catch (err: unknown) {
    cotError = err instanceof Error ? err.message : 'CFTC fetch unavailable';
    cot = (_cotCache.data as Record<string, unknown> | null) || null;
  }

  let macro: Record<string, unknown> | null = null;
  let cmeOrderFlow: Record<string, unknown> | null = null;

  if (includeMacro) {
    const [macroRes, orderFlowRes] = await Promise.allSettled([
      fetchOptionalMacroSnapshot(),
      fetchOptionalCmeOrderFlow(),
    ]);
    macro = macroRes.status === 'fulfilled' ? macroRes.value : null;
    cmeOrderFlow = orderFlowRes.status === 'fulfilled' ? orderFlowRes.value : null;
  }

  const cacheHeader = !cot
    ? 'no-store, no-cache, must-revalidate'
    : includeMacro
      ? 'public, max-age=120, s-maxage=300, stale-while-revalidate=900'
      : 'public, s-maxage=21600, stale-while-revalidate=43200';

  return Response.json(
    {
      ok: Boolean(cot),
      status: cot ? 'LIVE' : 'DEGRADED',
      cot,
      cotCached,
      ...(cotError ? { cotError } : {}),
      macro,
      cmeOrderFlow,
      fetchedAt: new Date().toISOString(),
    },
    {
      status: 200,
      headers: baseCorsHeaders(cacheHeader),
    }
  );
};

export const config = {
  path: '/api/institutional-context',
};
