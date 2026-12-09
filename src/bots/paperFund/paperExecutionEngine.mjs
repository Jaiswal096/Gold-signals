/**
 * Dual-Track $10,000 Paper Execution, Mark-to-Market MFE/MAE Grading & Blow-Up Auto-Renewal Engine
 */

import { getRiskMultiplierForStrategy } from './strategyEvolutionEngine.mjs';
import { classifyLiveTradeCluster } from './unsupervisedClustering.mjs';

const CONTRACT_SIZE_OZ = 100;
const SPREAD_USD_OZ = 0.25;
const COMMISSION_PER_LOT = 7.0;
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;

export const DEFAULT_PAPER_SETTINGS = {
  starting_capital_usd: 10000,
  base_risk_pct: 1.0,
  max_concurrent_trades: 3,
  blowup_equity_threshold_usd: 1000,
  evaluation_window_days: 30,
  min_trades_before_pruning: 25,
  governance_mode: 'SUPERVISED_APPROVAL',
  auto_apply_tuning_overrides: false,
};

export function createInitialCycle(cycleNumber = 1, startingBalance = 10000, nowIso = new Date().toISOString()) {
  return {
    id: `CYCLE-${cycleNumber}-${Date.now()}`,
    cycle_number: cycleNumber,
    status: 'ACTIVE',
    starting_balance: startingBalance,
    current_balance: startingBalance,
    current_equity: startingBalance,
    peak_equity: startingBalance,
    max_drawdown_pct: 0,
    total_trades: 0,
    win_count: 0,
    loss_count: 0,
    started_at: nowIso,
    ended_at: null,
    blowup_reason: null,
    blowup_culprit_strategies: [],
    top_winning_strategies: [],
    equity_curve: [
      { time: nowIso, balance: startingBalance, equity: startingBalance, drawdownPct: 0 },
    ],
  };
}

export function classifyUtcSession(dateInput = new Date()) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(dt.getTime())) return { session_tag: 'ASIAN', hour_utc: 0 };
  const h = dt.getUTCHours();
  if (h >= 12 && h < 16) return { session_tag: 'LDN_NY_OVERLAP', hour_utc: h };
  if (h >= 7 && h < 12) return { session_tag: 'LONDON', hour_utc: h };
  if (h >= 16 && h < 21) return { session_tag: 'NEW_YORK', hour_utc: h };
  if (h >= 0 && h < 7) return { session_tag: 'ASIAN', hour_utc: h };
  return { session_tag: 'OFF_HOURS', hour_utc: h };
}

function normalizeBotSourceForPaper(sig) {
  if (sig?.botSource === 'HYBRID_CONFLUENCE') return 'HYBRID_CONFLUENCE';
  if (sig?.botSource === 'INSTITUTIONAL_SWEEP_BOT' || sig?.botLabel === 'H-F-Signals sp') return 'H-F-Signals sp';
  return 'CORE_BOT';
}

export function extractSignalFeatures(sig, candles = [], telemetry = {}, clusterModel = null) {
  const createdMs = sig?.createdAt ? Date.parse(sig.createdAt) : Date.now();
  const { session_tag, hour_utc } = classifyUtcSession(Number.isFinite(createdMs) ? new Date(createdMs) : new Date());

  const entry = Number(sig.entry);
  const sl = Number(sig.stopLoss);
  const atr14 = Number(sig.indicators?.atr14 ?? telemetry?.atr14 ?? 3.0) || 3.0;
  const slDist = Math.abs(entry - sl);
  const slAtrRatio = Number((slDist / Math.max(0.5, atr14)).toFixed(3));

  let vwapZ = 0;
  if (telemetry?.vwap != null) {
    const denom = Math.max(1, Number(telemetry.stdDev || atr14));
    vwapZ = Number(((entry - Number(telemetry.vwap)) / denom).toFixed(3));
  }

  const ema9 = Number(sig.confluences?.ema?.ema9 ?? sig.indicators?.ema9 ?? entry);
  const ema15 = Number(sig.confluences?.ema?.ema15 ?? sig.indicators?.ema15 ?? entry);
  const emaSpread = Number(((ema9 - ema15) / Math.max(0.5, atr14)).toFixed(3));

  let bodyWickRatio = 0.5;
  if (Array.isArray(candles) && candles.length > 0) {
    const last = candles[candles.length - 1];
    const rng = Math.max(0.05, Number(last.high) - Number(last.low));
    bodyWickRatio = Number((Math.abs(Number(last.close) - Number(last.open)) / rng).toFixed(3));
  }

  const cotRegime = sig.institutionalOverlay?.cotRegime || telemetry?.cotRegime || 'NEUTRAL';
  const sweepDetected = Boolean(sig.institutionalOverlay?.sweepDetected || sig.botSource === 'INSTITUTIONAL_SWEEP_BOT' || sig.botSource === 'HYBRID_CONFLUENCE');

  const features = {
    atr14_at_entry: Number(atr14.toFixed(2)),
    sl_atr_ratio: slAtrRatio,
    vwap_zscore_at_entry: vwapZ,
    ema_spread_at_entry: emaSpread,
    body_wick_ratio: bodyWickRatio,
    session_tag,
    hour_utc,
    cot_regime_at_entry: cotRegime,
    sweep_detected: sweepDetected,
  };
  features.cluster_id = classifyLiveTradeCluster(features, clusterModel);
  return features;
}

function computeBrokerLots(riskBudgetUsd, slDistanceUsd) {
  const stopPerLot = Math.max(0.25, slDistanceUsd) * CONTRACT_SIZE_OZ;
  const spreadPerLot = SPREAD_USD_OZ * CONTRACT_SIZE_OZ; // $25
  const totalRiskPerLot = stopPerLot + spreadPerLot + COMMISSION_PER_LOT;
  const rawLots = riskBudgetUsd / Math.max(1, totalRiskPerLot);
  return Number((Math.floor((rawLots + 1e-9) / 0.01) * 0.01).toFixed(2));
}

function resolveCombinedOverrides(strategyKey, overridesMap = {}) {
  const g = overridesMap.ALL_BOTS || {};
  const s = overridesMap[strategyKey] || {};
  return {
    slAtrBufferDelta: Number(s.slAtrBufferDelta ?? g.slAtrBufferDelta ?? 0),
    breakevenAtR: s.breakevenAtR ?? g.breakevenAtR ?? null,
    minConfidenceFloor: s.minConfidenceFloor ?? g.minConfidenceFloor ?? null,
    blockedSessions: Array.from(new Set([...(g.blockedSessions || []), ...(s.blockedSessions || [])])),
    blockedClusters: Array.from(new Set([...(g.blockedClusters || []), ...(s.blockedClusters || [])])),
    minRRFloor: Math.max(2.0, Number(s.minRRFloor ?? g.minRRFloor ?? 2.0)),
  };
}

function unrealizedPnlForTrade(trade, markPrice) {
  const remFrac = trade.remaining_pct ?? 1.0;
  const isBuy = trade.direction === 'BUY';
  const diff = isBuy ? (markPrice - trade.entry_price) : (trade.entry_price - markPrice);
  const gross = diff * CONTRACT_SIZE_OZ * trade.lot_size * remFrac;
  const partialRealized = Number(trade.partial_realized_usd || 0);
  const cost = (trade.spread_cost_usd + trade.commission_usd) * remFrac;
  return Number((partialRealized + gross - cost).toFixed(2));
}

function closeTradeCleanly(trade, exitPrice, closeStatus, closedIso) {
  const remFrac = trade.remaining_pct ?? 1.0;
  const isBuy = trade.direction === 'BUY';
  const diff = isBuy ? (exitPrice - trade.entry_price) : (trade.entry_price - exitPrice);
  const remGross = diff * CONTRACT_SIZE_OZ * trade.lot_size * remFrac;
  const totalGross = Number((Number(trade.partial_realized_usd || 0) + remGross).toFixed(2));
  const totalCost = Number((trade.spread_cost_usd + trade.commission_usd).toFixed(2));
  const netPnl = Number((totalGross - totalCost).toFixed(2));
  const realizedR = trade.risk_usd > 0 ? Number((netPnl / trade.risk_usd).toFixed(3)) : 0;

  return {
    ...trade,
    status: closeStatus,
    exit_price: Number(exitPrice.toFixed(2)),
    remaining_pct: 0,
    gross_pnl_usd: totalGross,
    net_pnl_usd: netPnl,
    realized_r: realizedR,
    closed_at: closedIso,
  };
}

/**
 * Grade a single OPEN trade against a chronological array of candles since opening (or latest candle).
 */
export function gradeOpenTradeAgainstCandles(trade, candles = [], overridesMap = {}, nowMs = Date.now(), spotPrice = null) {
  let cur = { ...trade };
  const isBuy = cur.direction === 'BUY';
  const initialSlDist = Math.max(0.25, Math.abs(cur.entry_price - cur.stop_loss));
  const ov = resolveCombinedOverrides(cur.strategy_key, overridesMap);

  const relevantBars = Array.isArray(candles) && candles.length > 0 ? candles : [];
  let activeSl = Number(cur.active_stop_loss ?? cur.stop_loss);
  let remainingPct = cur.remaining_pct ?? 1.0;
  let partialRealizedUsd = Number(cur.partial_realized_usd || 0);
  let tp1Hit = Boolean(cur.tp1_hit);
  let tp2Hit = Boolean(cur.tp2_hit);
  let mfeR = Number(cur.mfe_r || 0);
  let maeR = Number(cur.mae_r || 0);

  for (const bar of relevantBars) {
    const hi = Number(bar.high);
    const lo = Number(bar.low);
    const barIso = bar.time
      ? new Date(Number(bar.time) > 1e12 ? Number(bar.time) : Number(bar.time) * 1000).toISOString()
      : new Date(nowMs).toISOString();

    const favExcursion = isBuy ? (hi - cur.entry_price) : (cur.entry_price - lo);
    const advExcursion = isBuy ? (cur.entry_price - lo) : (hi - cur.entry_price);
    mfeR = Math.max(mfeR, Number((favExcursion / initialSlDist).toFixed(3)));
    maeR = Math.max(maeR, Number((advExcursion / initialSlDist).toFixed(3)));

    const touchedSl = isBuy ? lo <= activeSl : hi >= activeSl;
    const touchedTp1 = !tp1Hit && (isBuy ? hi >= cur.tp1 : lo <= cur.tp1);

    // Conservative Intrabar Rule: if same bar hits BOTH SL and TP1, resolve as SL_HIT (or TP1_HIT runner BE)
    if (touchedSl) {
      cur = {
        ...cur,
        active_stop_loss: activeSl,
        remaining_pct: remainingPct,
        partial_realized_usd: partialRealizedUsd,
        tp1_hit: tp1Hit,
        tp2_hit: tp2Hit,
        mfe_r: mfeR,
        mae_r: maeR,
      };
      const finalStatus = tp2Hit ? 'TP2_HIT' : (tp1Hit ? 'TP1_HIT' : 'SL_HIT');
      return closeTradeCleanly(cur, activeSl, finalStatus, barIso);
    }

    // Supervised Breakeven Auto-Lock Override
    if (ov.breakevenAtR != null && !tp1Hit) {
      const beTrigger = isBuy
        ? cur.entry_price + ov.breakevenAtR * initialSlDist
        : cur.entry_price - ov.breakevenAtR * initialSlDist;
      const reachedBe = isBuy ? hi >= beTrigger : lo <= beTrigger;
      if (reachedBe) {
        activeSl = Number((isBuy ? cur.entry_price + 0.25 : cur.entry_price - 0.25).toFixed(2));
      }
    }

    if (touchedTp1) {
      const hasMoreTps = Boolean(cur.tp2);
      if (!hasMoreTps) {
        cur = { ...cur, mfe_r: mfeR, mae_r: maeR, tp1_hit: true, partial_realized_usd: partialRealizedUsd, remaining_pct: remainingPct };
        return closeTradeCleanly(cur, cur.tp1, 'TP1_HIT', barIso);
      }
      const closeFrac = 0.40;
      const diff = isBuy ? (cur.tp1 - cur.entry_price) : (cur.entry_price - cur.tp1);
      partialRealizedUsd += diff * CONTRACT_SIZE_OZ * cur.lot_size * closeFrac;
      remainingPct = Number((remainingPct - closeFrac).toFixed(2));
      tp1Hit = true;
      activeSl = Number((isBuy ? cur.entry_price + 0.25 : cur.entry_price - 0.25).toFixed(2));
    }

    if (tp1Hit && !tp2Hit && cur.tp2) {
      const touchedTp2 = isBuy ? hi >= cur.tp2 : lo <= cur.tp2;
      if (touchedTp2) {
        const closeFrac = cur.tp3 ? 0.35 : remainingPct;
        const diff = isBuy ? (cur.tp2 - cur.entry_price) : (cur.entry_price - cur.tp2);
        partialRealizedUsd += diff * CONTRACT_SIZE_OZ * cur.lot_size * closeFrac;
        remainingPct = Number(Math.max(0, remainingPct - closeFrac).toFixed(2));
        tp2Hit = true;
        if (!cur.tp3 || remainingPct <= 0.01) {
          cur = { ...cur, mfe_r: mfeR, mae_r: maeR, tp1_hit: true, tp2_hit: true, partial_realized_usd: partialRealizedUsd, remaining_pct: 0 };
          return closeTradeCleanly(cur, cur.tp2, 'TP2_HIT', barIso);
        }
      }
    }

    if (tp2Hit && cur.tp3 && remainingPct > 0.01) {
      const touchedTp3 = isBuy ? hi >= cur.tp3 : lo <= cur.tp3;
      if (touchedTp3) {
        cur = { ...cur, mfe_r: mfeR, mae_r: maeR, tp1_hit: true, tp2_hit: true, partial_realized_usd: partialRealizedUsd, remaining_pct: remainingPct };
        return closeTradeCleanly(cur, cur.tp3, 'TP3_HIT', barIso);
      }
    }
  }

  // 48-hour open trade expiry check
  const openedMs = Date.parse(cur.opened_at);
  if (Number.isFinite(openedMs) && nowMs - openedMs >= FORTY_EIGHT_HOURS_MS && spotPrice != null) {
    cur = { ...cur, active_stop_loss: activeSl, remaining_pct: remainingPct, partial_realized_usd: partialRealizedUsd, tp1_hit: tp1Hit, tp2_hit: tp2Hit, mfe_r: mfeR, mae_r: maeR };
    return closeTradeCleanly(cur, Number(spotPrice), 'EXPIRED', new Date(nowMs).toISOString());
  }

  return {
    ...cur,
    active_stop_loss: activeSl,
    remaining_pct: remainingPct,
    partial_realized_usd: Number(partialRealizedUsd.toFixed(2)),
    tp1_hit: tp1Hit,
    tp2_hit: tp2Hit,
    mfe_r: mfeR,
    mae_r: maeR,
  };
}

/**
 * Atomic Blow-Up Autopsy + Infinite $10,000 Cycle Auto-Renewal.
 */
export function handleAccountBlowUp({
  cycle,
  cycleTrades = [],
  spotPrice,
  blowupReason,
  nowIso = new Date().toISOString(),
  startingCapital = 10000,
} = {}) {
  const closedTrades = [];
  const remainingTrades = [];
  let updatedBalance = Number(cycle.current_balance);
  let wins = Number(cycle.win_count || 0);
  let losses = Number(cycle.loss_count || 0);

  for (const t of cycleTrades) {
    if (t.cycle_id === cycle.id && t.track === 'LIVE_PAPER_FUND' && t.status === 'OPEN') {
      const liq = closeTradeCleanly(t, Number(spotPrice), 'LIQUIDATED', nowIso);
      updatedBalance += liq.net_pnl_usd;
      if (liq.net_pnl_usd >= 0) wins += 1;
      else losses += 1;
      closedTrades.push(liq);
    } else {
      remainingTrades.push(t);
    }
  }

  const allThisCycleLive = [...remainingTrades, ...closedTrades].filter(
    (t) => t.cycle_id === cycle.id && t.track === 'LIVE_PAPER_FUND' && t.status !== 'OPEN'
  );

  // Autopsy grouped by strategy_key
  const byStrat = new Map();
  let totalGrossLosses = 0;
  for (const t of allThisCycleLive) {
    if (!byStrat.has(t.strategy_key)) {
      byStrat.set(t.strategy_key, { strategyKey: t.strategy_key, netPnl: 0, netLossUsd: 0, slHits: 0, tradesCount: 0, winCount: 0 });
    }
    const row = byStrat.get(t.strategy_key);
    row.tradesCount += 1;
    row.netPnl += Number(t.net_pnl_usd || 0);
    if (t.net_pnl_usd < 0) {
      const absL = Math.abs(Number(t.net_pnl_usd));
      row.netLossUsd += absL;
      totalGrossLosses += absL;
    } else {
      row.winCount += 1;
    }
    if (t.status === 'SL_HIT') row.slHits += 1;
  }

  const culprits = Array.from(byStrat.values())
    .filter((s) => s.netPnl < 0)
    .sort((a, b) => b.netLossUsd - a.netLossUsd)
    .map((s) => ({
      strategyKey: s.strategyKey,
      netLossUsd: Number(s.netLossUsd.toFixed(2)),
      slHits: s.slHits,
      tradesCount: s.tradesCount,
    }));

  const culpritSet25Pct = new Set(
    culprits
      .filter((c) => totalGrossLosses > 0 && c.netLossUsd / totalGrossLosses >= 0.25)
      .map((c) => c.strategyKey)
  );
  if (culpritSet25Pct.size === 0 && culprits[0]) {
    culpritSet25Pct.add(culprits[0].strategyKey);
  }

  const topWinners = Array.from(byStrat.values())
    .filter((s) => s.netPnl > 0)
    .sort((a, b) => b.netPnl - a.netPnl)
    .slice(0, 3)
    .map((s) => ({
      strategyKey: s.strategyKey,
      netProfitUsd: Number(s.netPnl.toFixed(2)),
      winCount: s.winCount,
    }));

  const finalEquity = Number(Math.max(0, updatedBalance).toFixed(2));
  const peakEq = Math.max(Number(cycle.peak_equity || startingCapital), finalEquity);
  const ddPct = Number(Math.max(Number(cycle.max_drawdown_pct || 0), ((peakEq - finalEquity) / peakEq) * 100).toFixed(2));

  const blownCycle = {
    ...cycle,
    status: 'BLOWN',
    current_balance: finalEquity,
    current_equity: finalEquity,
    max_drawdown_pct: ddPct,
    win_count: wins,
    loss_count: losses,
    ended_at: nowIso,
    blowup_reason: blowupReason,
    blowup_culprit_strategies: culprits,
    top_winning_strategies: topWinners,
    equity_curve: [
      ...(cycle.equity_curve || []),
      { time: nowIso, balance: finalEquity, equity: finalEquity, drawdownPct: ddPct },
    ].slice(-250),
  };

  const nextCycle = createInitialCycle(Number(cycle.cycle_number) + 1, startingCapital, nowIso);

  return {
    blownCycle,
    nextCycle,
    updatedTrades: [...remainingTrades, ...closedTrades],
    culpritKeys: culpritSet25Pct,
  };
}

/**
 * Main Dual-Track Tick Runner:
 *   1. Grades OPEN trades against OHLCV candles & spot
 *   2. Checks Blow-Up & spawns Cycle #(N+1) if equity <= threshold or < min margin
 *   3. Enters new deduplicated signals into Track A (LIVE) & Track B (SHADOW)
 */
export function runPaperExecutionTick({
  activeCycle,
  trades = [],
  signals = [],
  candles = [],
  spotPrice = null,
  governanceList = [],
  overridesMap = {},
  settings = DEFAULT_PAPER_SETTINGS,
  telemetry = {},
  clusterModel = null,
  nowMs = Date.now(),
} = {}) {
  const mergedSettings = { ...DEFAULT_PAPER_SETTINGS, ...(settings || {}) };
  const nowIso = new Date(nowMs).toISOString();
  let cycle = activeCycle ? { ...activeCycle } : createInitialCycle(1, mergedSettings.starting_capital_usd, nowIso);
  const liveSpot = Number(spotPrice ?? candles?.[candles.length - 1]?.close ?? signals?.[0]?.entry ?? 3650);

  // Build lookup maps
  const govByKey = new Map((governanceList || []).map((g) => [g.strategy_key, g]));
  const existingSignalTrackSet = new Set(trades.map((t) => `${t.signal_id}::${t.track}`));

  // 1. Grade all OPEN trades
  const recentBars = Array.isArray(candles) && candles.length > 0
    ? candles.slice(-3)
    : [{ high: liveSpot, low: liveSpot, close: liveSpot, time: nowMs }];

  let balance = Number(cycle.current_balance);
  let wins = Number(cycle.win_count || 0);
  let losses = Number(cycle.loss_count || 0);
  const updatedTrades = [];
  let unrealizedLiveUsd = 0;

  for (const t of trades) {
    if (t.status !== 'OPEN') {
      updatedTrades.push(t);
      continue;
    }
    const graded = gradeOpenTradeAgainstCandles(t, recentBars, overridesMap, nowMs, liveSpot);
    updatedTrades.push(graded);

    if (graded.track === 'LIVE_PAPER_FUND' && graded.cycle_id === cycle.id) {
      if (graded.status !== 'OPEN') {
        balance = Number((balance + graded.net_pnl_usd).toFixed(2));
        if (graded.net_pnl_usd >= 0) wins += 1;
        else losses += 1;
      } else {
        unrealizedLiveUsd += unrealizedPnlForTrade(graded, liveSpot);
      }
    }
  }

  let currentEquity = Number((balance + unrealizedLiveUsd).toFixed(2));
  let peakEquity = Math.max(Number(cycle.peak_equity || mergedSettings.starting_capital_usd), currentEquity);
  let maxDd = Number(Math.max(Number(cycle.max_drawdown_pct || 0), peakEquity > 0 ? ((peakEqRatio(peakEquity, currentEquity)) * 100) : 0).toFixed(2));

  cycle = {
    ...cycle,
    current_balance: balance,
    current_equity: currentEquity,
    peak_equity: peakEquity,
    max_drawdown_pct: maxDd,
    win_count: wins,
    loss_count: losses,
  };

  // 2. Check Blow-Up Condition BEFORE taking new entries
  const minMarginFor001Lot = Number(((liveSpot * 1) / 100).toFixed(2));
  const blowupHit =
    currentEquity <= mergedSettings.blowup_equity_threshold_usd ||
    currentEquity < minMarginFor001Lot;

  let blownCycleArchive = null;
  let blowupCulpritKeys = new Set();

  if (blowupHit) {
    const reason = currentEquity <= mergedSettings.blowup_equity_threshold_usd
      ? `Equity ($${currentEquity.toFixed(2)}) breached <= $${mergedSettings.blowup_equity_threshold_usd} (${maxDd.toFixed(1)}% DD)`
      : `Equity ($${currentEquity.toFixed(2)}) fell below minimum 0.01-lot margin ($${minMarginFor001Lot.toFixed(2)})`;
    const blowRes = handleAccountBlowUp({
      cycle,
      cycleTrades: updatedTrades,
      spotPrice: liveSpot,
      blowupReason: reason,
      nowIso,
      startingCapital: mergedSettings.starting_capital_usd,
    });
    blownCycleArchive = blowRes.blownCycle;
    cycle = blowRes.nextCycle;
    updatedTrades.length = 0;
    updatedTrades.push(...blowRes.updatedTrades);
    blowupCulpritKeys = blowRes.culpritKeys;
    balance = cycle.current_balance;
    currentEquity = cycle.current_equity;
    peakEquity = cycle.peak_equity;
    maxDd = 0;
  }

  // 3. Enter Eligible Signals into Track B (SHADOW_AUDIT) & Track A (LIVE_PAPER_FUND)
  let openLiveCount = updatedTrades.filter((t) => t.cycle_id === cycle.id && t.track === 'LIVE_PAPER_FUND' && t.status === 'OPEN').length;

  for (const sig of signals || []) {
    if (!sig || !sig.id) continue;
    const statusUpper = String(sig.status || '').toUpperCase();
    // Only enter triggered ACTIVE/LIVE signals (not distant PENDING/FUTURE_SETUP awaiting price)
    if (statusUpper !== 'ACTIVE' && statusUpper !== 'LIVE') continue;

    const strategyKey = sig.strategyKey || sig.indicators?.strategy_key || 'fvg_ema_expansion';
    const gov = govByKey.get(strategyKey);
    const botSource = normalizeBotSourceForPaper(sig);
    const entry = Number(sig.entry);
    const sl = Number(sig.stopLoss);
    const tp1 = Number(sig.takeProfits?.[0]?.price ?? sig.tp1);
    const tp2 = sig.takeProfits?.[1]?.price ?? sig.tp2 ?? null;
    const tp3 = sig.takeProfits?.[2]?.price ?? sig.tp3 ?? null;
    if (!Number.isFinite(entry) || !Number.isFinite(sl) || !Number.isFinite(tp1)) continue;

    const slDist = Math.abs(entry - sl);
    if (slDist <= 0.25) continue;

    const confidence = Math.round(Number(sig.institutionalOverlay?.overlayScore ?? sig.confidence ?? 75));
    const features = extractSignalFeatures(sig, candles, telemetry, clusterModel);

    // Track B — Unbiased Shadow Audit (ALWAYS records every bot at normalized $100 virtual 1R)
    const shadowKey = `${sig.id}::SHADOW_AUDIT`;
    if (!existingSignalTrackSet.has(shadowKey)) {
      existingSignalTrackSet.add(shadowKey);
      const shadowLots = Math.max(0.01, computeBrokerLots(100, slDist));
      const shadowCost = {
        spread: Number((SPREAD_USD_OZ * CONTRACT_SIZE_OZ * shadowLots).toFixed(2)),
        comm: Number((COMMISSION_PER_LOT * shadowLots).toFixed(2)),
      };
      updatedTrades.push({
        id: `PT-SHD-${sig.id}`,
        cycle_id: cycle.id,
        signal_id: String(sig.id),
        track: 'SHADOW_AUDIT',
        bot_source: botSource,
        strategy_key: strategyKey,
        timeframe: String(sig.timeframe || 'M5').toUpperCase(),
        direction: sig.direction === 'SELL' ? 'SELL' : 'BUY',
        status: 'OPEN',
        entry_price: Number(entry.toFixed(2)),
        stop_loss: Number(sl.toFixed(2)),
        active_stop_loss: Number(sl.toFixed(2)),
        tp1: Number(tp1.toFixed(2)),
        tp2: tp2 != null ? Number(Number(tp2).toFixed(2)) : null,
        tp3: tp3 != null ? Number(Number(tp3).toFixed(2)) : null,
        exit_price: null,
        lot_size: shadowLots,
        risk_usd: 100,
        spread_cost_usd: shadowCost.spread,
        commission_usd: shadowCost.comm,
        gross_pnl_usd: 0,
        net_pnl_usd: 0,
        realized_r: 0,
        tp1_hit: false,
        tp2_hit: false,
        remaining_pct: 1.0,
        partial_realized_usd: 0,
        mfe_r: 0,
        mae_r: 0,
        confidence_at_entry: confidence,
        ...features,
        opened_at: sig.createdAt || nowIso,
        closed_at: null,
      });
    }

    // Track A — Live $10,000 Paper Fund Portfolio
    const liveKey = `${sig.id}::LIVE_PAPER_FUND`;
    if (existingSignalTrackSet.has(liveKey)) continue;
    if (openLiveCount >= mergedSettings.max_concurrent_trades) continue;

    const lifecycleState = gov?.lifecycle_state || 'ACTIVE';
    const overrideMode = gov?.manual_override || 'NONE';
    const isPermittedState =
      overrideMode === 'FORCE_KEEP' ||
      (overrideMode !== 'FORCE_REMOVE' && (lifecycleState === 'ACTIVE' || lifecycleState === 'PROBATION'));
    if (!isPermittedState) continue;

    const ov = resolveCombinedOverrides(strategyKey, overridesMap);
    if (ov.minConfidenceFloor != null && confidence < ov.minConfidenceFloor) continue;
    if (ov.blockedSessions.includes(features.session_tag)) continue;
    if (features.cluster_id != null && ov.blockedClusters.includes(features.cluster_id)) continue;

    const mult = getRiskMultiplierForStrategy(gov, governanceList);
    const effectiveRiskPct = Math.min(2.0, Number(mergedSettings.base_risk_pct) * (mult > 0 ? mult : 1.0));
    const riskBudgetUsd = Number((balance * (effectiveRiskPct / 100)).toFixed(2));
    const lotSize = computeBrokerLots(riskBudgetUsd, slDist);
    if (lotSize < 0.01) continue;

    existingSignalTrackSet.add(liveKey);
    openLiveCount += 1;
    cycle.total_trades = Number(cycle.total_trades || 0) + 1;

    const spreadCostUsd = Number((SPREAD_USD_OZ * CONTRACT_SIZE_OZ * lotSize).toFixed(2));
    const commissionUsd = Number((COMMISSION_PER_LOT * lotSize).toFixed(2));

    updatedTrades.push({
      id: `PT-LIV-${sig.id}-C${cycle.cycle_number}`,
      cycle_id: cycle.id,
      signal_id: String(sig.id),
      track: 'LIVE_PAPER_FUND',
      bot_source: botSource,
      strategy_key: strategyKey,
      timeframe: String(sig.timeframe || 'M5').toUpperCase(),
      direction: sig.direction === 'SELL' ? 'SELL' : 'BUY',
      status: 'OPEN',
      entry_price: Number(entry.toFixed(2)),
      stop_loss: Number(sl.toFixed(2)),
      active_stop_loss: Number(sl.toFixed(2)),
      tp1: Number(tp1.toFixed(2)),
      tp2: tp2 != null ? Number(Number(tp2).toFixed(2)) : null,
      tp3: tp3 != null ? Number(Number(tp3).toFixed(2)) : null,
      exit_price: null,
      lot_size: lotSize,
      risk_usd: riskBudgetUsd,
      spread_cost_usd: spreadCostUsd,
      commission_usd: commissionUsd,
      gross_pnl_usd: 0,
      net_pnl_usd: 0,
      realized_r: 0,
      tp1_hit: false,
      tp2_hit: false,
      remaining_pct: 1.0,
      partial_realized_usd: 0,
      mfe_r: 0,
      mae_r: 0,
      confidence_at_entry: confidence,
      ...features,
      opened_at: sig.createdAt || nowIso,
      closed_at: null,
    });
  }

  // Recompute equity curve point
  const openLiveAfter = updatedTrades.filter((t) => t.cycle_id === cycle.id && t.track === 'LIVE_PAPER_FUND' && t.status === 'OPEN');
  const unrealizedEnd = openLiveAfter.reduce((sum, t) => sum + unrealizedPnlForTrade(t, liveSpot), 0);
  cycle.current_equity = Number((cycle.current_balance + unrealizedEnd).toFixed(2));
  cycle.peak_equity = Math.max(Number(cycle.peak_equity || mergedSettings.starting_capital_usd), cycle.current_equity);
  cycle.max_drawdown_pct = Number(
    Math.max(Number(cycle.max_drawdown_pct || 0), cycle.peak_equity > 0 ? ((cycle.peak_equity - cycle.current_equity) / cycle.peak_equity) * 100 : 0).toFixed(2)
  );

  const curve = Array.isArray(cycle.equity_curve) ? [...cycle.equity_curve] : [];
  const lastPt = curve[curve.length - 1];
  const ptChanged = !lastPt || Math.abs(lastPt.equity - cycle.current_equity) >= 0.5 || Date.parse(nowIso) - Date.parse(lastPt.time) >= 300_000;
  if (ptChanged) {
    curve.push({
      time: nowIso,
      balance: cycle.current_balance,
      equity: cycle.current_equity,
      drawdownPct: cycle.max_drawdown_pct,
    });
  }
  cycle.equity_curve = curve.slice(-250);

  return {
    activeCycle: cycle,
    blownCycleArchive,
    blowupCulpritKeys,
    trades: updatedTrades,
  };
}

function peakEqRatio(peak, cur) {
  return peak > cur ? (peak - cur) / peak : 0;
}
