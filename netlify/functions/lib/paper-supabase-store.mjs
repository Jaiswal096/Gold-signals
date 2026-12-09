/**
 * SupabasePaperStore Adapter (Server-side Netlify Functions)
 * 1. Matches the canonical UUID-PK PostgreSQL schema (`supabase/migrations/paper_fund_schema.sql`):
 *    `paper_cycles`, `paper_trades`, `strategy_governance`, `bot_tuning_proposals`, `paper_fund_settings`.
 *    - Maps arbitrary runtime IDs (`CYCLE-1-...`, `PT-LIV-...`, `PROP-...`) deterministically to RFC-4122 UUIDs
 *    - Resolves seeded `Cycle #1` UUIDs cleanly by `cycle_number` BEFORE child `paper_trades` inserts (FK safe)
 *    - Strictly whitelists PostgreSQL columns (no PGRST204 extra-column errors) and persists auxiliary
 *      UI metadata (`equity_curve`, `clusterModel`, `overrides`, `govExtra`, `openTradeRuntime`, `idReverseMap`)
 *      in `ohlcv_cache` (`PAPER_FUND_STATE_V1_CLUSTERS`).
 * 2. Fail-open smart fallback to existing `ohlcv_cache` JSON state row (`PAPER_FUND_STATE_V1`) when
 *    relational tables have not been migrated yet, plus seamless one-time cutover hydration on first SQL deploy.
 */

import crypto from 'node:crypto';
import { getSupabaseConfig, sbFetch } from './supabase.mjs';
import { getOhlcvForTimeframe, fetchMultiTfOhlcv } from './market-data.mjs';
import { scanMultiTimeframe, toSignalItem } from './smc-engine.mjs';
import { emitInstitutionalSweepSignals } from '../../../src/bots/institutional/liquiditySweepBot.mjs';
import { computeAuctionProfile } from '../../../src/bots/institutional/auctionProfileBot.mjs';
import { createInitialPaperFundState, normalizePaperFundState } from '../../../src/bots/paperFund/paperStorage.mjs';

const STATE_FALLBACK_CACHE_KEY = 'PAPER_FUND_STATE_V1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toDeterministicUuid(input) {
  const raw = String(input || '').trim();
  if (UUID_RE.test(raw)) return raw.toLowerCase();
  const hex = crypto.createHash('sha256').update(raw || 'gold-usd-default').digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ['8', '9', 'a', 'b'][parseInt(hex[16], 16) % 4];
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function clampNum(val, maxAbs, decimals = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.max(-maxAbs, Math.min(maxAbs, n));
  return Number(clamped.toFixed(decimals));
}

export class SupabasePaperStore {
  async load() {
    const sb = getSupabaseConfig();
    if (!sb.configured) {
      return { state: createInitialPaperFundState(), backend: 'unconfigured' };
    }

    // Check dedicated relational tables first
    const relSettings = await sbFetch('paper_fund_settings?id=eq.1&limit=1', { timeoutMs: 3000 });
    if (relSettings.ok) {
      const [cycRes, trRes, govRes, propRes, metaRes, legacyFallbackRes] = await Promise.all([
        sbFetch('paper_cycles?order=cycle_number.desc&limit=50', { timeoutMs: 3000 }),
        sbFetch('paper_trades?order=opened_at.desc&limit=1000', { timeoutMs: 3500 }),
        sbFetch('strategy_governance?order=bandit_weight.desc', { timeoutMs: 3000 }),
        sbFetch('bot_tuning_proposals?order=created_at.desc&limit=100', { timeoutMs: 3000 }),
        sbFetch(`ohlcv_cache?cache_key=eq.${STATE_FALLBACK_CACHE_KEY}_CLUSTERS&select=macro_json&limit=1`, { timeoutMs: 2500 }),
        sbFetch(`ohlcv_cache?cache_key=eq.${STATE_FALLBACK_CACHE_KEY}&select=macro_json&limit=1`, { timeoutMs: 2500 }),
      ]);

      const extraMeta = metaRes.ok && Array.isArray(metaRes.data) && metaRes.data[0]?.macro_json
        ? metaRes.data[0].macro_json
        : {};

      const dbCycles = cycRes.ok && Array.isArray(cycRes.data) ? cycRes.data : [];
      const dbTrades = trRes.ok && Array.isArray(trRes.data) ? trRes.data : [];
      const dbGov = govRes.ok && Array.isArray(govRes.data) ? govRes.data : [];
      const dbProps = propRes.ok && Array.isArray(propRes.data) ? propRes.data : [];

      // Seamless one-time cutover: if relational tables were freshly seeded (0 trades, only empty Cycle #1)
      // while fallback `PAPER_FUND_STATE_V1` already accumulated real live trades, preserve them seamlessly!
      const isFreshSeedOnly =
        dbTrades.length === 0 &&
        dbCycles.length <= 1 &&
        Number(dbCycles[0]?.total_trades || 0) === 0;
      const fallbackState = legacyFallbackRes.ok && Array.isArray(legacyFallbackRes.data) && legacyFallbackRes.data[0]?.macro_json
        ? legacyFallbackRes.data[0].macro_json
        : null;

      if (isFreshSeedOnly && fallbackState && Array.isArray(fallbackState.trades) && fallbackState.trades.length > 0) {
        const seededCycle1Uuid = dbCycles.find((c) => Number(c.cycle_number) === 1)?.id;
        const migratedCycles = (fallbackState.cycles || []).map((c) => ({
          ...c,
          id: Number(c.cycle_number) === 1 && seededCycle1Uuid ? seededCycle1Uuid : toDeterministicUuid(`cycle:${c.cycle_number}`),
        }));
        const cycleUuidByNum = new Map(migratedCycles.map((c) => [Number(c.cycle_number), c.id]));
        const fallbackCycleNumById = new Map((fallbackState.cycles || []).map((c) => [c.id, Number(c.cycle_number)]));
        const migratedTrades = (fallbackState.trades || []).map((t) => {
          const cNum = fallbackCycleNumById.get(t.cycle_id) || 1;
          return {
            ...t,
            cycle_id: cycleUuidByNum.get(cNum) || seededCycle1Uuid || toDeterministicUuid(`cycle:${cNum}`),
          };
        });
        return {
          state: normalizePaperFundState({ ...fallbackState, cycles: migratedCycles, trades: migratedTrades }),
          backend: 'supabase_relational',
        };
      }

      const curvesByNum = extraMeta.equityCurvesByCycleNum || {};
      const hydratedCycles = dbCycles.map((c) => ({
        ...c,
        starting_balance: Number(c.starting_balance ?? 10000),
        current_balance: Number(c.current_balance ?? 10000),
        current_equity: Number(c.current_equity ?? 10000),
        peak_equity: Number(c.peak_equity ?? 10000),
        max_drawdown_pct: Number(c.max_drawdown_pct ?? 0),
        equity_curve: Array.isArray(curvesByNum[c.cycle_number]) && curvesByNum[c.cycle_number].length > 0
          ? curvesByNum[c.cycle_number]
          : [{ time: c.started_at, balance: Number(c.starting_balance ?? 10000), equity: Number(c.current_equity ?? 10000), drawdownPct: Number(c.max_drawdown_pct ?? 0) }],
      }));

      const openRuntime = extraMeta.openTradeRuntime || {};
      const hydratedTrades = dbTrades.map((t) => {
        const key = `${t.signal_id}::${t.track}`;
        const rt = openRuntime[key] || {};
        return {
          ...t,
          entry_price: Number(t.entry_price),
          stop_loss: Number(t.stop_loss),
          tp1: t.tp1 != null ? Number(t.tp1) : null,
          tp2: t.tp2 != null ? Number(t.tp2) : null,
          tp3: t.tp3 != null ? Number(t.tp3) : null,
          exit_price: t.exit_price != null ? Number(t.exit_price) : null,
          lot_size: Number(t.lot_size ?? 0.01),
          risk_usd: Number(t.risk_usd ?? 100),
          spread_cost_usd: Number(t.spread_cost_usd ?? 0),
          commission_usd: Number(t.commission_usd ?? 0),
          gross_pnl_usd: Number(t.gross_pnl_usd ?? 0),
          net_pnl_usd: Number(t.net_pnl_usd ?? 0),
          realized_r: Number(t.realized_r ?? 0),
          mfe_r: Number(t.mfe_r ?? 0),
          mae_r: Number(t.mae_r ?? 0),
          confidence_at_entry: t.confidence_at_entry != null ? Number(t.confidence_at_entry) : 75,
          atr14_at_entry: t.atr14_at_entry != null ? Number(t.atr14_at_entry) : 3.0,
          sl_atr_ratio: t.sl_atr_ratio != null ? Number(t.sl_atr_ratio) : 1.0,
          vwap_zscore_at_entry: t.vwap_zscore_at_entry != null ? Number(t.vwap_zscore_at_entry) : 0,
          ema_spread_at_entry: t.ema_spread_at_entry != null ? Number(t.ema_spread_at_entry) : 0,
          body_wick_ratio: t.body_wick_ratio != null ? Number(t.body_wick_ratio) : 0.5,
          active_stop_loss: rt.active_stop_loss ?? Number(t.stop_loss),
          tp1_hit: Boolean(rt.tp1_hit),
          tp2_hit: Boolean(rt.tp2_hit),
          remaining_pct: rt.remaining_pct ?? (t.status === 'OPEN' ? 1.0 : 0),
          partial_realized_usd: Number(rt.partial_realized_usd ?? 0),
        };
      });

      const govExtra = extraMeta.govExtra || {};
      const hydratedGov = dbGov.map((g) => ({
        ...g,
        bandit_weight: Number(g.bandit_weight ?? 0),
        ucb_score: Number(g.ucb_score ?? 0),
        win_rate_pct: Number(g.win_rate_pct ?? 0),
        expectancy_r: Number(g.expectancy_r ?? 0),
        profit_factor: Number(g.profit_factor ?? 1),
        sl_hit_rate_pct: Number(g.sl_hit_rate_pct ?? 0),
        net_pnl_usd: Number(g.net_pnl_usd ?? 0),
        session_breakdown: govExtra[g.strategy_key]?.session_breakdown || {},
        avg_mfe_r: govExtra[g.strategy_key]?.avg_mfe_r ?? 0,
        avg_mae_r: govExtra[g.strategy_key]?.avg_mae_r ?? 0,
      }));

      const propIdReverseMap = extraMeta.proposalIdMap || {};
      const hydratedProposals = dbProps.map((p) => ({
        ...p,
        id: propIdReverseMap[p.id] || p.id,
        expected_accuracy_lift_pct: Number(p.expected_accuracy_lift_pct ?? 0),
      }));

      const rawSettings = Array.isArray(relSettings.data) && relSettings.data[0] ? relSettings.data[0] : undefined;
      const hydratedSettings = rawSettings
        ? {
            starting_capital_usd: Number(rawSettings.starting_capital_usd ?? 10000),
            base_risk_pct: Number(rawSettings.base_risk_pct ?? 1.0),
            max_concurrent_trades: Number(rawSettings.max_concurrent_trades ?? 3),
            blowup_equity_threshold_usd: Number(rawSettings.blowup_equity_threshold_usd ?? 1000),
            evaluation_window_days: Number(rawSettings.evaluation_window_days ?? 30),
            min_trades_before_pruning: Number(rawSettings.min_trades_before_pruning ?? 25),
            governance_mode: rawSettings.governance_mode || 'SUPERVISED_APPROVAL',
            auto_apply_tuning_overrides: Boolean(rawSettings.auto_apply_tuning_overrides),
          }
        : undefined;

      const hydrated = normalizePaperFundState({
        settings: hydratedSettings,
        cycles: hydratedCycles.length > 0 ? hydratedCycles : undefined,
        trades: hydratedTrades,
        governance: hydratedGov.length > 0 ? hydratedGov : undefined,
        proposals: hydratedProposals,
        overrides: extraMeta.overrides || {},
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
      // 1. Resolve existing DB cycle UUIDs by cycle_number so seeded Cycle #1 FK never breaks
      const existingCyclesRes = await sbFetch('paper_cycles?select=id,cycle_number&limit=100', { timeoutMs: 2500 });
      const dbCycleUuidByNum = new Map(
        (existingCyclesRes.ok && Array.isArray(existingCyclesRes.data) ? existingCyclesRes.data : []).map((r) => [
          Number(r.cycle_number),
          String(r.id),
        ])
      );

      const cycleNumByMemoryId = new Map();
      const equityCurvesByCycleNum = {};
      const cycleRows = (norm.cycles || []).map((c) => {
        const cNum = Number(c.cycle_number || 1);
        const targetUuid = dbCycleUuidByNum.get(cNum) || (UUID_RE.test(String(c.id || '')) ? String(c.id).toLowerCase() : toDeterministicUuid(`cycle:${cNum}`));
        dbCycleUuidByNum.set(cNum, targetUuid);
        cycleNumByMemoryId.set(c.id, cNum);
        equityCurvesByCycleNum[cNum] = Array.isArray(c.equity_curve) ? c.equity_curve.slice(-250) : [];

        return {
          id: targetUuid,
          cycle_number: cNum,
          status: c.status || 'ACTIVE',
          starting_balance: clampNum(c.starting_balance ?? 10000, 9999999999, 2),
          current_balance: clampNum(c.current_balance ?? 10000, 9999999999, 2),
          current_equity: clampNum(c.current_equity ?? 10000, 9999999999, 2),
          peak_equity: clampNum(c.peak_equity ?? 10000, 9999999999, 2),
          max_drawdown_pct: clampNum(c.max_drawdown_pct ?? 0, 999, 2),
          total_trades: Math.max(0, Math.round(Number(c.total_trades || 0))),
          win_count: Math.max(0, Math.round(Number(c.win_count || 0))),
          loss_count: Math.max(0, Math.round(Number(c.loss_count || 0))),
          started_at: c.started_at || new Date().toISOString(),
          ended_at: c.ended_at || null,
          blowup_reason: c.blowup_reason || null,
          blowup_culprit_strategies: Array.isArray(c.blowup_culprit_strategies) ? c.blowup_culprit_strategies : [],
          top_winning_strategies: Array.isArray(c.top_winning_strategies) ? c.top_winning_strategies : [],
        };
      });

      // Persist parent `paper_cycles` FIRST before child `paper_trades` (strict foreign-key safety)
      await sbFetch('paper_cycles?on_conflict=cycle_number', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: cycleRows,
        timeoutMs: 3500,
      });

      const openTradeRuntime = {};
      const tradeRows = (norm.trades || []).slice(-600).map((t) => {
        const cNum = cycleNumByMemoryId.get(t.cycle_id) || Number(norm.cycles?.[0]?.cycle_number || 1);
        const parentUuid = dbCycleUuidByNum.get(cNum) || toDeterministicUuid(`cycle:${cNum}`);
        const sigTrackKey = `${String(t.signal_id)}::${t.track}`;
        if (t.status === 'OPEN' || t.tp1_hit || t.tp2_hit) {
          openTradeRuntime[sigTrackKey] = {
            active_stop_loss: t.active_stop_loss ?? t.stop_loss,
            tp1_hit: Boolean(t.tp1_hit),
            tp2_hit: Boolean(t.tp2_hit),
            remaining_pct: t.remaining_pct ?? 1.0,
            partial_realized_usd: Number(t.partial_realized_usd || 0),
          };
        }

        return {
          id: UUID_RE.test(String(t.id || '')) ? String(t.id).toLowerCase() : toDeterministicUuid(sigTrackKey),
          cycle_id: parentUuid,
          signal_id: String(t.signal_id),
          track: t.track,
          bot_source: String(t.bot_source || 'CORE_BOT'),
          strategy_key: String(t.strategy_key),
          timeframe: String(t.timeframe || 'M5'),
          direction: t.direction === 'SELL' ? 'SELL' : 'BUY',
          status: t.status || 'OPEN',
          entry_price: clampNum(t.entry_price, 99999999, 2),
          stop_loss: clampNum(t.stop_loss, 99999999, 2),
          tp1: t.tp1 != null ? clampNum(t.tp1, 99999999, 2) : null,
          tp2: t.tp2 != null ? clampNum(t.tp2, 99999999, 2) : null,
          tp3: t.tp3 != null ? clampNum(t.tp3, 99999999, 2) : null,
          exit_price: t.exit_price != null ? clampNum(t.exit_price, 99999999, 2) : null,
          lot_size: clampNum(t.lot_size ?? 0.01, 99999, 2),
          risk_usd: clampNum(t.risk_usd ?? 100, 99999999, 2),
          spread_cost_usd: clampNum(t.spread_cost_usd ?? 0, 9999999, 2),
          commission_usd: clampNum(t.commission_usd ?? 0, 9999999, 2),
          gross_pnl_usd: clampNum(t.gross_pnl_usd ?? 0, 99999999, 2),
          net_pnl_usd: clampNum(t.net_pnl_usd ?? 0, 99999999, 2),
          realized_r: clampNum(t.realized_r ?? 0, 9999, 3),
          mfe_r: clampNum(t.mfe_r ?? 0, 9999, 3),
          mae_r: clampNum(t.mae_r ?? 0, 9999, 3),
          confidence_at_entry: clampNum(t.confidence_at_entry ?? 75, 100, 2),
          session_tag: t.session_tag || null,
          hour_utc: t.hour_utc != null ? Math.round(Number(t.hour_utc)) : null,
          atr14_at_entry: clampNum(t.atr14_at_entry ?? 3, 99999, 4),
          sl_atr_ratio: clampNum(t.sl_atr_ratio ?? 1, 9999, 3),
          vwap_zscore_at_entry: clampNum(t.vwap_zscore_at_entry ?? 0, 9999, 3),
          ema_spread_at_entry: clampNum(t.ema_spread_at_entry ?? 0, 99999, 4),
          body_wick_ratio: clampNum(t.body_wick_ratio ?? 0.5, 9999, 3),
          cot_regime_at_entry: t.cot_regime_at_entry || 'NEUTRAL',
          sweep_detected: Boolean(t.sweep_detected),
          cluster_id: t.cluster_id != null ? Math.round(Number(t.cluster_id)) : null,
          opened_at: t.opened_at || new Date().toISOString(),
          closed_at: t.closed_at || null,
        };
      });

      const govExtra = {};
      const govRows = (norm.governance || []).map((g) => {
        govExtra[g.strategy_key] = {
          session_breakdown: g.session_breakdown || {},
          avg_mfe_r: Number(g.avg_mfe_r || 0),
          avg_mae_r: Number(g.avg_mae_r || 0),
        };
        return {
          strategy_key: String(g.strategy_key),
          display_name: String(g.display_name || g.strategy_key),
          lifecycle_state: g.lifecycle_state || 'ACTIVE',
          bandit_weight: clampNum(g.bandit_weight ?? 0.2, 1, 4),
          ucb_score: clampNum(g.ucb_score ?? 0, 99999, 4),
          rolling_30d_trades: Math.max(0, Math.round(Number(g.rolling_30d_trades || 0))),
          rolling_90d_trades: Math.max(0, Math.round(Number(g.rolling_90d_trades || 0))),
          win_rate_pct: clampNum(g.win_rate_pct ?? 0, 100, 2),
          expectancy_r: clampNum(g.expectancy_r ?? 0, 9999, 3),
          profit_factor: clampNum(g.profit_factor ?? 1, 9999, 3),
          sl_hit_rate_pct: clampNum(g.sl_hit_rate_pct ?? 0, 100, 2),
          current_loss_streak: Math.max(0, Math.round(Number(g.current_loss_streak || 0))),
          net_pnl_usd: clampNum(g.net_pnl_usd ?? 0, 9999999999, 2),
          blowup_involvement_count: Math.max(0, Math.round(Number(g.blowup_involvement_count || 0))),
          auto_decision_reason: g.auto_decision_reason || null,
          manual_override: g.manual_override || 'NONE',
          last_evaluated_at: g.last_evaluated_at || new Date().toISOString(),
        };
      });

      const proposalIdMap = {};
      const propRows = (norm.proposals || []).map((p) => {
        const origId = String(p.id);
        const propUuid = toDeterministicUuid(origId);
        proposalIdMap[propUuid] = origId;
        return {
          id: propUuid,
          target_strategy_key: String(p.target_strategy_key),
          learning_type: p.learning_type,
          severity: p.severity || 'MEDIUM',
          sample_size: Math.max(0, Math.round(Number(p.sample_size || 0))),
          evidence_summary: String(p.evidence_summary || ''),
          parameter_key: String(p.parameter_key),
          current_value: p.current_value ?? null,
          proposed_value: p.proposed_value ?? 0,
          expected_accuracy_lift_pct: clampNum(p.expected_accuracy_lift_pct ?? 0, 999, 2),
          status: p.status || 'PENDING',
          created_at: p.created_at || new Date().toISOString(),
          applied_at: p.applied_at || null,
        };
      });

      const settingsRow = {
        id: 1,
        starting_capital_usd: clampNum(norm.settings?.starting_capital_usd ?? 10000, 9999999999, 2),
        base_risk_pct: clampNum(norm.settings?.base_risk_pct ?? 1.0, 99, 2),
        max_concurrent_trades: Math.max(1, Math.round(Number(norm.settings?.max_concurrent_trades ?? 3))),
        blowup_equity_threshold_usd: clampNum(norm.settings?.blowup_equity_threshold_usd ?? 1000, 9999999999, 2),
        evaluation_window_days: Math.round(Number(norm.settings?.evaluation_window_days ?? 30)),
        min_trades_before_pruning: Math.max(1, Math.round(Number(norm.settings?.min_trades_before_pruning ?? 25))),
        governance_mode: norm.settings?.governance_mode || 'SUPERVISED_APPROVAL',
        auto_apply_tuning_overrides: Boolean(norm.settings?.auto_apply_tuning_overrides),
        updated_at: new Date().toISOString(),
      };

      const metaResPromise = sbFetch('ohlcv_cache?on_conflict=cache_key', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: {
          cache_key: `${STATE_FALLBACK_CACHE_KEY}_CLUSTERS`,
          spot_price: norm.cycles[0]?.current_equity || 10000,
          provider: 'PaperFundClusters',
          candles_json: [],
          macro_json: {
            clusterModel: norm.clusterModel,
            overrides: norm.overrides || {},
            equityCurvesByCycleNum,
            govExtra,
            openTradeRuntime,
            proposalIdMap,
            lastTickAt: norm.lastTickAt,
            lastLearningAt: norm.lastLearningAt,
          },
          fetched_at: new Date().toISOString(),
        },
      });

      const results = await Promise.all([
        sbFetch('paper_fund_settings?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: settingsRow,
        }),
        tradeRows.length > 0
          ? sbFetch('paper_trades?on_conflict=signal_id,track', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: tradeRows,
            })
          : Promise.resolve({ ok: true }),
        govRows.length > 0
          ? sbFetch('strategy_governance?on_conflict=strategy_key', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: govRows,
            })
          : Promise.resolve({ ok: true }),
        propRows.length > 0
          ? sbFetch('bot_tuning_proposals?on_conflict=id', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: propRows,
            })
          : Promise.resolve({ ok: true }),
        metaResPromise,
      ]);

      return { saved: results.every((r) => r?.ok), backend: 'supabase_relational' };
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
