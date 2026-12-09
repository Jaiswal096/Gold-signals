/**
 * SupabasePaperStore Adapter (Server-side Netlify Functions)
 * 1. Uses dedicated relational SQL tables (paper_cycles, paper_trades, strategy_governance,
 *    bot_tuning_proposals, bot_tuning_overrides, paper_fund_settings) when migrated.
 * 2. Fail-open smart fallback to existing `ohlcv_cache` JSON state row ('PAPER_FUND_STATE_V1')
 *    when the SQL migration has not yet been executed in Supabase Dashboard, ensuring
 *    zero HTTP 404/500 errors across scheduled cron & /api/paper-fund!
 */

import { getSupabaseConfig, sbFetch } from './supabase.mjs';
import { getOhlcvForTimeframe, fetchMultiTfOhlcv } from './market-data.mjs';
import { scanMultiTimeframe, toSignalItem } from './smc-engine.mjs';
import { emitInstitutionalSweepSignals } from '../../../src/bots/institutional/liquiditySweepBot.mjs';
import { computeAuctionProfile } from '../../../src/bots/institutional/auctionProfileBot.mjs';
import { createInitialPaperFundState, normalizePaperFundState } from '../../../src/bots/paperFund/paperStorage.mjs';

const STATE_FALLBACK_CACHE_KEY = 'PAPER_FUND_STATE_V1';

export class SupabasePaperStore {
  async load() {
    const sb = getSupabaseConfig();
    if (!sb.configured) {
      return { state: createInitialPaperFundState(), backend: 'unconfigured' };
    }

    // Check dedicated relational tables first
    const relSettings = await sbFetch('paper_fund_settings?id=eq.1&limit=1', { timeoutMs: 3000 });
    if (relSettings.ok) {
      const [cycRes, trRes, govRes, propRes, ovRes] = await Promise.all([
        sbFetch('paper_cycles?order=cycle_number.desc&limit=50', { timeoutMs: 3000 }),
        sbFetch('paper_trades?order=opened_at.desc&limit=1000', { timeoutMs: 3500 }),
        sbFetch('strategy_governance?order=bandit_weight.desc', { timeoutMs: 3000 }),
        sbFetch('bot_tuning_proposals?order=created_at.desc&limit=100', { timeoutMs: 3000 }),
        sbFetch('bot_tuning_overrides?limit=50', { timeoutMs: 3000 }),
      ]);

      // Fetch cluster model metadata cleanly from fallback ohlcv_cache key if present
      const clusterMeta = await sbFetch(`ohlcv_cache?cache_key=eq.${STATE_FALLBACK_CACHE_KEY}_CLUSTERS&select=macro_json&limit=1`, { timeoutMs: 2500 });
      const extraMeta = clusterMeta.ok && Array.isArray(clusterMeta.data) && clusterMeta.data[0]?.macro_json
        ? clusterMeta.data[0].macro_json
        : {};

      const ovMap = {};
      if (ovRes.ok && Array.isArray(ovRes.data)) {
        for (const r of ovRes.data) {
          ovMap[r.strategy_key] = {
            strategy_key: r.strategy_key,
            slAtrBufferDelta: Number(r.sl_atr_buffer_delta || 0),
            breakevenAtR: r.breakeven_at_r != null ? Number(r.breakeven_at_r) : null,
            minConfidenceFloor: r.min_confidence_floor != null ? Number(r.min_confidence_floor) : null,
            blockedSessions: Array.isArray(r.blocked_sessions) ? r.blocked_sessions : [],
            blockedClusters: Array.isArray(r.blocked_clusters) ? r.blocked_clusters : [],
            minRRFloor: Number(r.min_rr_floor || 2.0),
          };
        }
      }

      const hydrated = normalizePaperFundState({
        settings: Array.isArray(relSettings.data) && relSettings.data[0] ? relSettings.data[0] : undefined,
        cycles: cycRes.ok ? cycRes.data : undefined,
        trades: trRes.ok ? trRes.data : undefined,
        governance: govRes.ok ? govRes.data : undefined,
        proposals: propRes.ok ? propRes.data : undefined,
        overrides: ovMap,
        clusterModel: extraMeta.clusterModel,
        lastTickAt: extraMeta.lastTickAt,
        lastLearningAt: extraMeta.lastLearningAt,
      });

      return { state: hydrated, backend: 'supabase_relational' };
    }

    // Fallback to existing `ohlcv_cache` JSON state row when paper_fund_schema.sql hasn't been applied yet
    const cacheRes = await sbFetch(`ohlcv_cache?cache_key=eq.${STATE_FALLBACK_CACHE_KEY}&select=*&limit=1`, { timeoutMs: 3500 });
    if (cacheRes.ok && Array.isArray(cacheRes.data) && cacheRes.data[0]?.macro_json) {
      return {
        state: normalizePaperFundState(cacheRes.data[0].macro_json),
        backend: 'supabase_ohlcv_state_fallback',
      };
    }

    return { state: createInitialPaperFundState(), backend: 'supabase_ohlcv_state_fallback' };
  }

  async save(state, backendHint = null) {
    const sb = getSupabaseConfig();
    if (!sb.configured) return { saved: false, backend: 'unconfigured' };

    const norm = normalizePaperFundState(state);

    if (backendHint === 'supabase_relational') {
      const cleanTrades = (norm.trades || []).slice(-600).map(({
        active_stop_loss: _asl,
        tp1_hit: _t1h,
        tp2_hit: _t2h,
        remaining_pct: _rp,
        partial_realized_usd: _pru,
        ...sqlCols
      }) => sqlCols);

      const ovRows = Object.entries(norm.overrides || {}).map(([strategy_key, o]) => ({
        strategy_key,
        sl_atr_buffer_delta: Number(o.slAtrBufferDelta || 0),
        breakeven_at_r: o.breakevenAtR,
        min_confidence_floor: o.minConfidenceFloor,
        blocked_sessions: o.blockedSessions || [],
        blocked_clusters: o.blockedClusters || [],
        min_rr_floor: Number(o.minRRFloor || 2.0),
        updated_at: new Date().toISOString(),
      }));

      await Promise.allSettled([
        sbFetch('paper_fund_settings?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: { id: 1, ...norm.settings, updated_at: new Date().toISOString() },
        }),
        sbFetch('paper_cycles?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: norm.cycles,
        }),
        cleanTrades.length > 0
          ? sbFetch('paper_trades?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: cleanTrades,
            })
          : Promise.resolve(),
        sbFetch('strategy_governance?on_conflict=strategy_key', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: norm.governance,
        }),
        norm.proposals.length > 0
          ? sbFetch('bot_tuning_proposals?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: norm.proposals,
            })
          : Promise.resolve(),
        ovRows.length > 0
          ? sbFetch('bot_tuning_overrides?on_conflict=strategy_key', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: ovRows,
            })
          : Promise.resolve(),
        sbFetch('ohlcv_cache?on_conflict=cache_key', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: {
            cache_key: `${STATE_FALLBACK_CACHE_KEY}_CLUSTERS`,
            spot_price: norm.cycles[0]?.current_equity || 10000,
            provider: 'PaperFundClusters',
            candles_json: [],
            macro_json: {
              clusterModel: norm.clusterModel,
              lastTickAt: norm.lastTickAt,
              lastLearningAt: norm.lastLearningAt,
            },
            fetched_at: new Date().toISOString(),
          },
        }),
      ]);
      return { saved: true, backend: 'supabase_relational' };
    }

    // Pre-migration fail-open state row persistence inside `ohlcv_cache`
    const res = await sbFetch('ohlcv_cache?on_conflict=cache_key', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: {
        cache_key: STATE_FALLBACK_CACHE_KEY,
        spot_price: norm.cycles[0]?.current_equity || 10000,
        provider: 'PaperFundEvaluatorV1',
        candles_json: [],
        macro_json: norm,
        fetched_at: new Date().toISOString(),
      },
      timeoutMs: 4000,
    });
    return { saved: res.ok, backend: 'supabase_ohlcv_state_fallback' };
  }
}

export async function fetchServerLiveInputsForPaperFund() {
  try {
    const primary = await getOhlcvForTimeframe('M5', { limit: 200 });
    const multiTf = await fetchMultiTfOhlcv(['M15', 'H1', 'H4']).catch(() => ({}));
    multiTf.M5 = primary;

    const scan = scanMultiTimeframe(multiTf, primary.macro, 'M5');
    const coreSignals = [...(scan.live_signals || []), ...(scan.future_setups || [])].map(toSignalItem);
    const auctionProfile = computeAuctionProfile(primary.candles, 40);
    const sweepSignals = emitInstitutionalSweepSignals({
      candles: primary.candles,
      timeframe: 'M5',
      spot: primary.spot,
      auctionProfile,
    });

    return {
      ok: true,
      candles: primary.candles || [],
      spotPrice: primary.spot ?? null,
      signals: [...coreSignals, ...sweepSignals],
      telemetry: {
        vwap: auctionProfile?.vwap ?? null,
        stdDev: auctionProfile?.stdDev ?? null,
        atr14: scan.summaries?.M5?.atr14 ?? null,
      },
    };
  } catch (err) {
    return { ok: false, candles: [], spotPrice: null, signals: [], telemetry: {}, error: err.message };
  }
}
