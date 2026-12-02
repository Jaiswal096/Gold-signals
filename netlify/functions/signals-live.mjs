/**
 * Netlify Function v2: GET /api/signals/live
 * Returns active LIVE signals and upcoming FUTURE_SETUP predictions from Supabase
 * (`source = 'SMC_ENGINE'`), resolving any breached TP/SL trades along the way.
 */

import { fetchMultiTfOhlcv, getOhlcvForTimeframe, normalizeTimeframe } from './lib/market-data.mjs';
import { scanMultiTimeframe, analyzeTimeframe, toSignalItem } from './lib/smc-engine.mjs';
import { syncSmcLifecycle } from './lib/smc-persistence.mjs';
import { getSupabaseConfig, querySignals } from './lib/supabase.mjs';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cache-Control': 'no-cache, no-store, must-revalidate',
};

const STALE_MS = 35 * 1000;

function formatSignalForClient(row) {
  const ind = row.indicators_json || row.indicators || {};
  const item = toSignalItem(row);
  return {
    ...item,
    // Compatibility fields retained for SQL schema & legacy inspector helpers
    source: row.source || 'SMC_ENGINE',
    legacy_status: row.status,
    legacy_direction: row.direction,
    pair: item.symbol,
    strategy: row.strategy,
    entry_price: item.entry,
    stop_loss: item.stopLoss,
    tp1: item.takeProfits[0]?.price ?? (row.tp1 != null ? Number(row.tp1) : null),
    tp2: item.takeProfits[1]?.price ?? (row.tp2 != null ? Number(row.tp2) : null),
    tp3: item.takeProfits[2]?.price ?? (row.tp3 != null ? Number(row.tp3) : null),
    rr_ratio: item.maxRR || (row.rr_ratio != null ? Number(row.rr_ratio) : 0),
    minRR: item.minRR,
    maxRR: item.maxRR,
    riskRewardDisplay: item.riskRewardDisplay,
    _rrValid: item._rrValid,
    confidence_inst: row.confidence_inst != null ? Number(row.confidence_inst) : null,
    confidence_macro: row.confidence_macro != null ? Number(row.confidence_macro) : null,
    confidence_tech: row.confidence_tech != null ? Number(row.confidence_tech) : null,
    distance_pips: row.distance_pips != null ? Number(row.distance_pips) : 0,
    indicators: ind,
    reason: row.reason,
    opened_at: item.createdAt,
    updated_at: row.updated_at || item.createdAt,
  };
}

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: CORS_HEADERS });
  }

  try {
    const url = new URL(req.url);
    const tf = normalizeTimeframe(url.searchParams.get('tf') || 'M5');
    const forceScan = url.searchParams.get('refresh') === '1';

    const primaryBundle = await getOhlcvForTimeframe(tf, { limit: 200, forceRefresh: forceScan });
    const sb = getSupabaseConfig();

    let liveRows = [];
    let futureRows = [];
    const persistenceMode = sb.configured ? 'SUPABASE_SMC_ENGINE' : 'STATELESS_LIVE_OHLCV';
    let summaries = {};

    if (sb.configured && !forceScan) {
      const dbRes = await querySignals(
        'source=eq.SMC_ENGINE&status=in.(LIVE,FUTURE_SETUP)&order=opened_at.desc&limit=35'
      );
      if (dbRes.ok && Array.isArray(dbRes.data) && dbRes.data.length > 0) {
        const futureDb = dbRes.data.filter((r) => r.status === 'FUTURE_SETUP');
        const hasRequestedTf = dbRes.data.some((r) => r.timeframe === tf);
        const hasDynamicTargets = dbRes.data.some((r) => Array.isArray(r.indicators_json?.take_profits) && r.indicators_json.take_profits.length > 0);
        const newestMs = futureDb.length > 0
          ? Math.max(...futureDb.map((r) => new Date(r.updated_at || r.opened_at).getTime()))
          : 0;
        if (hasRequestedTf && hasDynamicTargets && newestMs > 0 && Date.now() - newestMs < STALE_MS) {
          liveRows = dbRes.data.filter((r) => r.status === 'LIVE');
          futureRows = futureDb;
        }
      }
    }

    if (liveRows.length === 0 && futureRows.length === 0) {
      const scanTfs = Array.from(new Set(['M5', 'M15', 'H1', 'H4', tf]));
      const otherTfs = scanTfs.filter((item) => item !== tf);
      const multiTf = otherTfs.length > 0 ? await fetchMultiTfOhlcv(otherTfs) : {};
      multiTf[tf] = primaryBundle;

      const scan = scanMultiTimeframe(multiTf, primaryBundle.macro, tf);
      summaries = scan.summaries;

      const m5Candles = multiTf.M5?.candles || primaryBundle.candles;
      const synced = await syncSmcLifecycle({
        scanResult: scan,
        m5Candles,
        spot: primaryBundle.spot,
      });

      liveRows = synced.activeLive;
      futureRows = synced.futureSetups;
    } else {
      const tfAnalysis = analyzeTimeframe(tf, primaryBundle.candles, primaryBundle.spot, primaryBundle.macro);
      summaries[tf] = tfAnalysis.summary;
    }

    let filteredSub2R = 0;
    const filterAndSort = (rows, sortFn) => rows
      .map((r) => {
        const f = formatSignalForClient(r);
        f.distance_pips = Number((Math.abs(f.entry_price - primaryBundle.spot) * 10).toFixed(1));
        return f;
      })
      .filter((f) => {
        if (!f._rrValid) {
          filteredSub2R += 1;
          return false;
        }
        return true;
      })
      .sort(sortFn);

    const liveFormatted = filterAndSort(liveRows, (a, b) => {
      if (a.timeframe === tf && b.timeframe !== tf) return -1;
      if (b.timeframe === tf && a.timeframe !== tf) return 1;
      return (b.confidence || 0) - (a.confidence || 0);
    });

    const futureFormatted = filterAndSort(futureRows, (a, b) => {
      if (a.timeframe === tf && b.timeframe !== tf) return -1;
      if (b.timeframe === tf && a.timeframe !== tf) return 1;
      return a.distance_pips - b.distance_pips;
    });

    if (filteredSub2R > 0) {
      console.debug(`[signals-live] Filtered ${filteredSub2R} sub-2R signal(s) cleanly.`);
    }

    const activeSummary = summaries[tf] || summaries.M5 || summaries.M15 || Object.values(summaries)[0] || {};

    return Response.json(
      {
        spot_price: primaryBundle.spot,
        change: primaryBundle.change,
        change_pct: primaryBundle.changePercent,
        timeframe: tf,
        provider: primaryBundle.provider,
        persistence_mode: persistenceMode,
        updated_at: new Date().toISOString(),
        macro: primaryBundle.macro,
        indicators: activeSummary,
        smc_analysis: {
          choch: activeSummary.choch || null,
          ob: activeSummary.ob || null,
          fvg: activeSummary.fvg || null,
          swing_high: activeSummary.swing_high || null,
          swing_low: activeSummary.swing_low || null,
          ema9: activeSummary.ema9 || null,
          ema15: activeSummary.ema15 || null,
          ema50: activeSummary.ema50 || null,
          atr14: activeSummary.atr14 || null,
          rsi14: activeSummary.rsi14 || null,
          price_action: activeSummary.price_action || null,
        },
        items: [...liveFormatted, ...futureFormatted].map((s) => toSignalItem(s)),
        live_signals: liveFormatted,
        future_setups: futureFormatted,
      },
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (err) {
    return Response.json(
      { error: 'LIVE_SIGNALS_ERROR', detail: err.message || 'Failed to compute live signals' },
      { status: err.statusCode || 502, headers: CORS_HEADERS }
    );
  }
};
