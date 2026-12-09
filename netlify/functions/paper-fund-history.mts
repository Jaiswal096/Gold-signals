/**
 * Netlify Function v2: GET /api/paper-fund-history?days=90&tf=H1
 * Read-only historical XAU/USD OHLCV candle loader for the 90-Day Replay Simulator.
 * Tiered Resolution:
 *   1. REAL_MARKET_HISTORY: Twelve Data (TWELVEDATA_API_KEY) -> OANDA v20 (OANDA_API_KEY) -> Yahoo GC=F basis-aligned to Live Spot
 *   2. SYNTHETIC_GOLD_REGIME: Deterministic multi-regime XAU/USD generator if providers are unavailable/rate-limited
 */

import { fetchLiveSpotQuote } from './lib/market-data.mjs';
import { generateDeterministicGoldHistory } from '../../src/bots/paperFund/replaySimulator.mjs';

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=7200',
};

function normalizeAndSortCandles(raw = [], maxBars = 5000) {
  const byTime = new Map();
  for (const c of raw) {
    const time = Number(c?.time);
    const open = Number(c?.open);
    const high = Number(c?.high);
    const low = Number(c?.low);
    const close = Number(c?.close);
    if (
      !Number.isFinite(time) || time <= 0 ||
      !Number.isFinite(open) || open <= 0 ||
      !Number.isFinite(high) || high <= 0 ||
      !Number.isFinite(low) || low <= 0 ||
      !Number.isFinite(close) || close <= 0
    ) {
      continue;
    }
    const tSec = time > 1e12 ? Math.floor(time / 1000) : Math.floor(time);
    byTime.set(tSec, {
      time: tSec,
      open: Number(open.toFixed(2)),
      high: Number(Math.max(high, open, close).toFixed(2)),
      low: Number(Math.min(low, open, close).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: Number.isFinite(Number(c?.volume)) && Number(c.volume) > 0 ? Math.round(Number(c.volume)) : 100,
    });
  }
  const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  return sorted.slice(-Math.min(maxBars, 5500));
}

async function fetchTwelveDataHistory(tf: 'M15' | 'H1') {
  const apiKey = (process.env.TWELVEDATA_API_KEY || '').trim();
  if (!apiKey) return null;
  const interval = tf === 'M15' ? '15min' : '1h';
  const url = `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=${interval}&outputsize=5000&order=ASC&apikey=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(9000) });
  const json = await res.json();
  if (!res.ok || json.status === 'error' || !Array.isArray(json.values)) {
    throw new Error(`Twelve Data history error: ${json.message || res.status}`);
  }
  const parsed = json.values.map((c: Record<string, any>) => ({
    time: Math.floor(new Date((c.datetime.includes('T') ? c.datetime : c.datetime.replace(' ', 'T')) + 'Z').getTime() / 1000),
    open: parseFloat(c.open),
    high: parseFloat(c.high),
    low: parseFloat(c.low),
    close: parseFloat(c.close),
    volume: c.volume != null ? parseFloat(c.volume) : 120,
  }));
  const candles = normalizeAndSortCandles(parsed, 5000);
  if (candles.length < 240) throw new Error('Insufficient Twelve Data history bars');
  return { candles, provider: 'Twelve Data XAU/USD History' };
}

async function fetchOandaHistory(tf: 'M15' | 'H1') {
  const apiKey = (process.env.OANDA_API_KEY || '').trim();
  if (!apiKey) return null;
  const host = process.env.OANDA_ENV === 'live'
    ? 'https://api-fxtrade.oanda.com'
    : 'https://api-fxpractice.oanda.com';
  const url = `${host}/v3/instruments/XAU_USD/candles?granularity=${tf}&count=5000&price=M`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(9000),
  });
  const json = await res.json();
  if (!res.ok || !Array.isArray(json.candles)) {
    throw new Error(`OANDA history error: ${json.errorMessage || res.status}`);
  }
  const parsed = json.candles
    .filter((c: Record<string, any>) => c.mid && c.time)
    .map((c: Record<string, any>) => ({
      time: Math.floor(new Date(c.time).getTime() / 1000),
      open: parseFloat(c.mid.o),
      high: parseFloat(c.mid.h),
      low: parseFloat(c.mid.l),
      close: parseFloat(c.mid.c),
      volume: Number(c.volume || 120),
    }));
  const candles = normalizeAndSortCandles(parsed, 5000);
  if (candles.length < 240) throw new Error('Insufficient OANDA history bars');
  return { candles, provider: 'OANDA v20 XAU/USD History' };
}

async function fetchYahooGoldHistory(tf: 'M15' | 'H1', days: number) {
  const yahooInterval = tf === 'M15' ? '15m' : '60m';
  // Yahoo limits 15m charts to 60 days; 60m charts support 3mo/90d cleanly
  const yahooRange = tf === 'M15' ? (days <= 30 ? '1mo' : '60d') : (days <= 30 ? '1mo' : '3mo');

  const [spotQuote, yahooRes] = await Promise.all([
    fetchLiveSpotQuote().catch(() => null),
    fetch(`https://query1.finance.yahoo.com/v8/finance/chart/GC=F?interval=${yahooInterval}&range=${yahooRange}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(9000),
    }),
  ]);

  if (!yahooRes.ok) {
    throw new Error(`Yahoo GC=F HTTP ${yahooRes.status}`);
  }

  const yData = await yahooRes.json();
  const result = yData?.chart?.result?.[0];
  const timestamps = result?.timestamp || [];
  const quotes = result?.indicators?.quote?.[0] || {};
  const opens = quotes.open || [];
  const highs = quotes.high || [];
  const lows = quotes.low || [];
  const closes = quotes.close || [];
  const volumes = quotes.volume || [];

  const raw: Record<string, any>[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    if (opens[i] != null && highs[i] != null && lows[i] != null && closes[i] != null && !Number.isNaN(closes[i])) {
      raw.push({
        time: timestamps[i],
        open: Number(opens[i]),
        high: Number(highs[i]),
        low: Number(lows[i]),
        close: Number(closes[i]),
        volume: volumes[i] != null && Number(volumes[i]) > 0 ? Number(volumes[i]) : 150,
      });
    }
  }

  let candles = normalizeAndSortCandles(raw, 5000);
  if (candles.length < 240) throw new Error('Insufficient Yahoo GC=F history bars');

  // Basis-align futures OHLC to live XAU/USD spot price if available
  const lastClose = candles[candles.length - 1].close;
  if (spotQuote?.price && Math.abs(spotQuote.price - lastClose) <= spotQuote.price * 0.08) {
    const offset = spotQuote.price - lastClose;
    candles = candles.map((c) => ({
      ...c,
      open: Number((c.open + offset).toFixed(2)),
      high: Number((c.high + offset).toFixed(2)),
      low: Number((c.low + offset).toFixed(2)),
      close: Number((c.close + offset).toFixed(2)),
    }));
  }

  return {
    candles,
    provider: spotQuote?.provider ? `Yahoo GC=F (${spotQuote.provider} Aligned)` : 'Yahoo Finance GC=F History',
  };
}

export default async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: HEADERS });
  }

  const url = new URL(req.url);
  const rawDays = Number(url.searchParams.get('days') || 90);
  const days = [30, 60, 90].includes(rawDays) ? rawDays : 90;
  const rawTf = String(url.searchParams.get('tf') || 'H1').toUpperCase();
  const tf: 'M15' | 'H1' = rawTf === 'M15' ? 'M15' : 'H1';
  const forceSynthetic = url.searchParams.get('source') === 'synthetic' || url.searchParams.get('force_synthetic') === '1';
  const rawSeed = url.searchParams.get('seed');
  const seed = rawSeed != null && Number.isFinite(Number(rawSeed)) ? Number(rawSeed) : 20260901;

  if (!forceSynthetic) {
    let realData: { candles: any[]; provider: string } | null = null;
    try {
      realData = await fetchTwelveDataHistory(tf);
    } catch (_) {}

    if (!realData) {
      try {
        realData = await fetchOandaHistory(tf);
      } catch (_) {}
    }

    if (!realData) {
      try {
        realData = await fetchYahooGoldHistory(tf, days);
      } catch (_) {}
    }

    if (realData && realData.candles.length >= 240) {
      const candles = realData.candles;
      return Response.json(
        {
          dataSource: 'REAL_MARKET_HISTORY',
          provider: realData.provider,
          symbol: 'XAU/USD',
          timeframe: tf,
          requestedDays: days,
          effectiveDays: tf === 'M15' ? Math.min(days, 60) : days,
          barCount: candles.length,
          startIso: new Date(candles[0].time * 1000).toISOString(),
          endIso: new Date(candles[candles.length - 1].time * 1000).toISOString(),
          candles,
        },
        { status: 200, headers: HEADERS }
      );
    }
  }

  // Deterministic Multi-Regime Fallback when provider keys/upstreams are unavailable
  const fallback = generateDeterministicGoldHistory({ days, timeframe: tf, seed });
  return Response.json(
    {
      ...fallback,
      requestedDays: days,
      effectiveDays: tf === 'M15' ? Math.min(days, 60) : days,
    },
    { status: 200, headers: HEADERS }
  );
};

export const config = {
  path: '/api/paper-fund-history',
};
