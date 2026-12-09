/**
 * Long-Run Strategy Evolution & Auto-Pruning Engine
 * Rolling 30-90 day weighted evaluation (exponential decay lambda = 0.97/day),
 * Discounted UCB1 Multi-Armed Bandit allocation, deterministic 4-state lifecycle
 * transitions, auto-recovery via Shadow Audit, and fail-open URL filtering hooks.
 */

export const STRATEGY_DISPLAY_NAMES = {
  ob_liquidity_sweep: 'SMC • Order Block Liquidity Sweep',
  fvg_ema_expansion: 'FVG • EMA 9/15 Trend Expansion',
  pa_clean_traffic: 'PA • Clean-Traffic Corridor',
  ema_ribbon_pullback: 'EMA 9/15 Institutional Pullback',
  silver_bullet_fvg: 'Silver Bullet Killzone FVG',
  ny_open_orb_sweep: 'COMEX / NY Open ORB Reversal',
  institutional_sl_sweep_reclaim: 'H-F-Signals sp • SL Sweep Reclaim',
};

const DECAY_LAMBDA_PER_DAY = 0.97;
const DAY_MS = 86_400_000;

export function getStrategyDisplayName(strategyKey) {
  return STRATEGY_DISPLAY_NAMES[strategyKey] || String(strategyKey || 'Unknown Strategy').replace(/_/g, ' ');
}

export function getDefaultStrategyRegistry(nowIso = new Date().toISOString()) {
  const keys = Object.keys(STRATEGY_DISPLAY_NAMES);
  const equalWeight = Number((1 / keys.length).toFixed(4));
  return keys.map((key) => ({
    strategy_key: key,
    display_name: STRATEGY_DISPLAY_NAMES[key],
    lifecycle_state: 'ACTIVE',
    bandit_weight: equalWeight,
    ucb_score: 0.5,
    rolling_30d_trades: 0,
    rolling_90d_trades: 0,
    win_rate_pct: 0,
    expectancy_r: 0,
    profit_factor: 1.0,
    sl_hit_rate_pct: 0,
    current_loss_streak: 0,
    net_pnl_usd: 0,
    blowup_involvement_count: 0,
    auto_decision_reason: 'Exploration grace phase (< 15 trades)',
    last_evaluated_at: nowIso,
    manual_override: 'NONE',
    session_breakdown: {},
    avg_mfe_r: 0,
    avg_mae_r: 0,
  }));
}

function deduplicateClosedTrades(trades) {
  const map = new Map();
  for (const t of trades) {
    if (!t || t.status === 'OPEN') continue;
    const key = t.signal_id || t.id;
    const prev = map.get(key);
    if (!prev || (t.track === 'LIVE_PAPER_FUND' && prev.track !== 'LIVE_PAPER_FUND')) {
      map.set(key, t);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const ta = Date.parse(a.closed_at || a.opened_at || 0);
    const tb = Date.parse(b.closed_at || b.opened_at || 0);
    return tb - ta; // newest first
  });
}

function computeStatsForSet(trades, nowMs) {
  const n = trades.length;
  if (n === 0) {
    return {
      n: 0,
      winRateFrac: 0,
      winRatePct: 0,
      slHitRateFrac: 0,
      slHitRatePct: 0,
      expectancyR: 0,
      decayedMeanR: 0,
      decayedWeightSum: 0,
      profitFactor: 1.0,
      lossStreak: 0,
      netPnlUsd: 0,
      avgMfeR: 0,
      avgMaeR: 0,
      spanDays: 0,
      cycleCount: 0,
      sessionBreakdown: {},
    };
  }

  let wins = 0;
  let slHits = 0;
  let winSumR = 0;
  let lossSumR = 0;
  let lossCount = 0;
  let grossProfitR = 0;
  let grossLossR = 0;
  let netPnlUsd = 0;
  let mfeSum = 0;
  let maeSum = 0;
  let decayedSumR = 0;
  let decayedWeightSum = 0;

  let lossStreak = 0;
  let streakBroken = false;
  let minTs = Infinity;
  let maxTs = 0;
  const cycles = new Set();
  const sessAgg = {};

  for (const t of trades) {
    const r = Number(t.realized_r || 0);
    const pnl = Number(t.net_pnl_usd || 0);
    const isWin = r > 0 || String(t.status).startsWith('TP');
    const isSl = t.status === 'SL_HIT';

    if (!streakBroken) {
      if (isSl || r < 0) lossStreak += 1;
      else streakBroken = true;
    }

    if (isWin) {
      wins += 1;
      winSumR += r;
      grossProfitR += r;
    } else {
      lossCount += 1;
      lossSumR += Math.abs(r);
      grossLossR += Math.abs(r);
    }
    if (isSl) slHits += 1;

    netPnlUsd += pnl;
    mfeSum += Number(t.mfe_r || 0);
    maeSum += Number(t.mae_r || 0);
    if (t.cycle_id) cycles.add(t.cycle_id);

    const closedMs = Date.parse(t.closed_at || t.opened_at || nowMs);
    if (Number.isFinite(closedMs)) {
      if (closedMs < minTs) minTs = closedMs;
      if (closedMs > maxTs) maxTs = closedMs;
    }
    const ageDays = Number.isFinite(closedMs) ? Math.max(0, (nowMs - closedMs) / DAY_MS) : 0;
    const w = Math.pow(DECAY_LAMBDA_PER_DAY, ageDays);
    decayedSumR += r * w;
    decayedWeightSum += w;

    const sess = t.session_tag || 'ASIAN';
    if (!sessAgg[sess]) sessAgg[sess] = { trades: 0, wins: 0, slHits: 0, sumR: 0 };
    sessAgg[sess].trades += 1;
    if (isWin) sessAgg[sess].wins += 1;
    if (isSl) sessAgg[sess].slHits += 1;
    sessAgg[sess].sumR += r;
  }

  const winFrac = wins / n;
  const lossFrac = lossCount / n;
  const avgWinR = wins > 0 ? winSumR / wins : 0;
  const avgLossR = lossCount > 0 ? lossSumR / lossCount : 0;
  const expectancyR = Number(((winFrac * avgWinR) - (lossFrac * avgLossR)).toFixed(3));
  const profitFactor = Number((grossProfitR / Math.max(0.001, grossLossR)).toFixed(2));
  const slHitRateFrac = slHits / n;

  const sessionBreakdown = {};
  for (const [sess, s] of Object.entries(sessAgg)) {
    sessionBreakdown[sess] = {
      trades: s.trades,
      wins: s.wins,
      slHits: s.slHits,
      expectancyR: Number((s.sumR / Math.max(1, s.trades)).toFixed(3)),
    };
  }

  const spanDays = Number.isFinite(minTs) && maxTs >= minTs ? (maxTs - minTs) / DAY_MS : 0;

  return {
    n,
    winRateFrac: winFrac,
    winRatePct: Number((winFrac * 100).toFixed(1)),
    slHitRateFrac,
    slHitRatePct: Number((slHitRateFrac * 100).toFixed(1)),
    expectancyR,
    decayedMeanR: decayedWeightSum > 0 ? decayedSumR / decayedWeightSum : expectancyR,
    decayedWeightSum,
    profitFactor: grossLossR === 0 && grossProfitR > 0 ? Math.min(9.99, grossProfitR + 1) : profitFactor,
    lossStreak,
    netPnlUsd: Number(netPnlUsd.toFixed(2)),
    avgMfeR: Number((mfeSum / n).toFixed(2)),
    avgMaeR: Number((maeSum / n).toFixed(2)),
    spanDays,
    cycleCount: cycles.size,
    sessionBreakdown,
  };
}

/**
 * Evaluates every strategy lifecycle state, Bandit UCB1 scores, and Auto-Recovery.
 */
export function evaluateStrategyLifecycle({
  existingGovernance = [],
  allTrades = [],
  settings = {},
  blowupCulpritKeys = new Set(),
  nowMs = Date.now(),
} = {}) {
  const windowDays = Number(settings.evaluation_window_days ?? 30);
  const minTradesBeforePruning = Math.max(15, Number(settings.min_trades_before_pruning ?? 25));
  const nowIso = new Date(nowMs).toISOString();

  // Discover all strategy keys (default + any dynamically emitted in trades/existing governance)
  const govMap = new Map();
  for (const def of getDefaultStrategyRegistry(nowIso)) {
    govMap.set(def.strategy_key, { ...def });
  }
  for (const g of existingGovernance || []) {
    if (!g?.strategy_key) continue;
    govMap.set(g.strategy_key, {
      ...g,
      display_name: g.display_name || getStrategyDisplayName(g.strategy_key),
    });
  }
  for (const t of allTrades || []) {
    if (t?.strategy_key && !govMap.has(t.strategy_key)) {
      govMap.set(t.strategy_key, {
        strategy_key: t.strategy_key,
        display_name: getStrategyDisplayName(t.strategy_key),
        lifecycle_state: 'ACTIVE',
        bandit_weight: 0.1,
        ucb_score: 0.5,
        rolling_30d_trades: 0,
        rolling_90d_trades: 0,
        win_rate_pct: 0,
        expectancy_r: 0,
        profit_factor: 1.0,
        sl_hit_rate_pct: 0,
        current_loss_streak: 0,
        net_pnl_usd: 0,
        blowup_involvement_count: 0,
        auto_decision_reason: 'Exploration grace phase (< 15 trades)',
        last_evaluated_at: nowIso,
        manual_override: 'NONE',
        session_breakdown: {},
        avg_mfe_r: 0,
        avg_mae_r: 0,
      });
    }
  }

  const dedupClosed = deduplicateClosedTrades(allTrades || []);
  const cutoffWindowMs = windowDays > 0 ? nowMs - windowDays * DAY_MS : 0;
  const cutoff30Ms = nowMs - 30 * DAY_MS;
  const cutoff90Ms = nowMs - 90 * DAY_MS;

  const windowTradesAll = dedupClosed.filter((t) => {
    if (windowDays === 0) return true;
    const ms = Date.parse(t.closed_at || t.opened_at || nowMs);
    return ms >= cutoffWindowMs;
  });

  const statsByKey = new Map();
  let totalDecayedTrades = 0;

  for (const key of govMap.keys()) {
    const keyWindowTrades = windowTradesAll.filter((t) => t.strategy_key === key);
    const keyAllClosed = dedupClosed.filter((t) => t.strategy_key === key);
    const key30d = keyAllClosed.filter((t) => Date.parse(t.closed_at || t.opened_at || nowMs) >= cutoff30Ms);
    const key90d = keyAllClosed.filter((t) => Date.parse(t.closed_at || t.opened_at || nowMs) >= cutoff90Ms);
    const shadowTrades = (allTrades || [])
      .filter((t) => t.strategy_key === key && t.track === 'SHADOW_AUDIT' && t.status !== 'OPEN')
      .sort((a, b) => Date.parse(b.closed_at || b.opened_at || 0) - Date.parse(a.closed_at || a.opened_at || 0));

    const winStats = computeStatsForSet(keyWindowTrades, nowMs);
    const allStats = computeStatsForSet(keyAllClosed, nowMs);
    const shadowLast20 = computeStatsForSet(shadowTrades.slice(0, 20), nowMs);

    totalDecayedTrades += winStats.decayedWeightSum;
    statsByKey.set(key, {
      winStats,
      allStats,
      shadowLast20,
      count30d: key30d.length,
      count90d: key90d.length,
    });
  }

  // Evaluate UCB1 and 4-state lifecycle rules per strategy
  const results = [];
  for (const [key, prevGov] of govMap.entries()) {
    const entry = statsByKey.get(key);
    const st = entry.winStats;
    const allSt = entry.allStats;
    const shadow20 = entry.shadowLast20;

    const ucbExplore = 0.65 * Math.sqrt(Math.log(totalDecayedTrades + 1) / Math.max(1, st.decayedWeightSum));
    const ucbScore = Number(((st.n > 0 ? st.decayedMeanR : 0.25) + ucbExplore).toFixed(4));

    let blowupCount = Number(prevGov.blowup_involvement_count || 0);
    if (blowupCulpritKeys.has(key)) blowupCount += 1;

    let nextState = prevGov.lifecycle_state || 'ACTIVE';
    let reason = prevGov.auto_decision_reason || 'Exploration grace phase (< 15 trades)';

    // Deterministic 4-state transition engine
    if (
      allSt.spanDays >= 60 &&
      allSt.n >= 40 &&
      allSt.expectancyR < -0.15 &&
      allSt.profitFactor < 0.80 &&
      (allSt.cycleCount >= 2 || blowupCount >= 1)
    ) {
      nextState = 'RETIRED';
      reason = `Retired: ${allSt.n} trades over ${Math.round(allSt.spanDays)}d (Expectancy ${allSt.expectancyR}R, PF ${allSt.profitFactor})`;
    } else if (nextState === 'MUTED_FROM_LIVE') {
      // Check Auto-Recovery Path via last 20 Shadow Audit trades
      if (shadow20.n >= 20 && shadow20.expectancyR >= 0.20 && shadow20.profitFactor >= 1.30) {
        nextState = 'PROBATION';
        reason = `Auto-Recovered via Shadow Audit: +${shadow20.expectancyR}R (PF ${shadow20.profitFactor}) on last 20 shadow setups`;
      } else {
        reason = `Muted from Live: ${st.slHitRatePct}% SL rate / ${st.expectancyR}R expectancy (Shadow monitoring active)`;
      }
    } else if (st.lossStreak >= 8) {
      nextState = 'MUTED_FROM_LIVE';
      reason = `Emergency Circuit Breaker: ${st.lossStreak} consecutive SL hits`;
    } else if (
      (st.n >= minTradesBeforePruning || (st.spanDays >= 30 && st.n >= 20)) &&
      (st.expectancyR < -0.10 || st.profitFactor < 0.85 || st.slHitRateFrac >= 0.72)
    ) {
      nextState = 'MUTED_FROM_LIVE';
      reason = `Auto-Muted: ${st.n} trades | Expectancy ${st.expectancyR}R | PF ${st.profitFactor} | SL ${st.slHitRatePct}%`;
    } else if (
      blowupCulpritKeys.has(key) &&
      st.n >= 10 &&
      st.expectancyR < 0
    ) {
      nextState = 'PROBATION';
      reason = `Demoted after Cycle Blow-Up culprit attribution (${st.expectancyR}R)`;
    } else if (
      st.lossStreak >= 5 ||
      (st.n >= 15 && (st.expectancyR <= 0 || st.slHitRateFrac >= 0.68))
    ) {
      nextState = 'PROBATION';
      reason = `Probation (0.5x risk): ${st.n} trades, ${st.expectancyR}R expectancy, ${st.slHitRatePct}% SL rate`;
    } else if (st.n < 15) {
      nextState = 'ACTIVE';
      reason = `Exploration grace phase (${st.n}/15 closed trades)`;
    } else if (st.expectancyR > 0.05 && st.profitFactor >= 1.15) {
      nextState = 'ACTIVE';
      reason = `Outperforming: +${st.expectancyR}R expectancy, PF ${st.profitFactor}, WR ${st.winRatePct}%`;
    } else {
      nextState = 'ACTIVE';
      reason = `Active Standard: ${st.expectancyR}R expectancy across ${st.n} trades`;
    }

    // Never auto-promote an already RETIRED strategy back up on short noise
    if (prevGov.lifecycle_state === 'RETIRED') {
      nextState = 'RETIRED';
      reason = prevGov.auto_decision_reason || reason;
    }

    results.push({
      strategy_key: key,
      display_name: getStrategyDisplayName(key),
      lifecycle_state: nextState,
      bandit_weight: 0,
      ucb_score: ucbScore,
      rolling_30d_trades: entry.count30d,
      rolling_90d_trades: entry.count90d,
      win_rate_pct: st.winRatePct,
      expectancy_r: st.expectancyR,
      profit_factor: st.profitFactor,
      sl_hit_rate_pct: st.slHitRatePct,
      current_loss_streak: st.lossStreak,
      net_pnl_usd: st.netPnlUsd,
      blowup_involvement_count: blowupCount,
      auto_decision_reason: reason,
      last_evaluated_at: nowIso,
      manual_override: prevGov.manual_override || 'NONE',
      session_breakdown: st.sessionBreakdown,
      avg_mfe_r: st.avgMfeR,
      avg_mae_r: st.avgMaeR,
    });
  }

  // Softmax normalization over positive UCB scores of non-muted strategies for Bandit Weights
  const activePool = results.filter((r) => r.lifecycle_state === 'ACTIVE' || r.lifecycle_state === 'PROBATION');
  if (activePool.length > 0) {
    const scores = activePool.map((r) => Math.max(0, r.ucb_score));
    const maxS = Math.max(...scores);
    const exps = scores.map((s) => Math.exp(s - maxS));
    const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
    activePool.forEach((r, idx) => {
      r.bandit_weight = Number((exps[idx] / sumExp).toFixed(4));
    });
  }

  return results;
}

/**
 * Returns Set<string> of strategy keys allowed on #terminal live feed URL (Fail-Open).
 */
export function getLiveAllowedStrategyKeys(governanceList = [], settings = {}) {
  if (!Array.isArray(governanceList) || governanceList.length === 0) return null; // null = fail-open allow all
  const isAuto = settings?.governance_mode === 'AUTONOMOUS';
  const allowed = new Set();
  for (const g of governanceList) {
    const ov = g.manual_override || 'NONE';
    if (ov === 'FORCE_KEEP') {
      allowed.add(g.strategy_key);
    } else if (ov === 'FORCE_REMOVE') {
      continue;
    } else if (!isAuto) {
      allowed.add(g.strategy_key);
    } else if (g.lifecycle_state === 'ACTIVE' || g.lifecycle_state === 'PROBATION') {
      allowed.add(g.strategy_key);
    }
  }
  return allowed;
}

export function getRiskMultiplierForStrategy(strategyGov, allGovernanceList = []) {
  if (!strategyGov) return 1.0;
  if (strategyGov.lifecycle_state === 'PROBATION') return 0.5;
  if (strategyGov.lifecycle_state !== 'ACTIVE') return 0;

  const activeRanked = (allGovernanceList || [])
    .filter((g) => g.lifecycle_state === 'ACTIVE')
    .sort((a, b) => Number(b.ucb_score || 0) - Number(a.ucb_score || 0));
  const idx = activeRanked.findIndex((g) => g.strategy_key === strategyGov.strategy_key);
  const hasTrades = (strategyGov.rolling_30d_trades || 0) > 0 || (strategyGov.rolling_90d_trades || 0) > 0;
  if (hasTrades && idx >= 0 && idx < Math.max(1, Math.ceil(activeRanked.length * 0.25)) && Number(strategyGov.expectancy_r) > 0) {
    return 1.25;
  }
  return 1.0;
}
