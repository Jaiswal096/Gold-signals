/**
 * Paper Fund Master Orchestrator
 * Coordinates Dual-Track Execution, Blow-Up Renewal, Strategy Lifecycle Evolution,
 * Supervised/Unsupervised ML Learning Advisor, and UI View Projection.
 */

import {
  DEFAULT_PAPER_SETTINGS,
  createInitialCycle,
  handleAccountBlowUp,
  runPaperExecutionTick,
} from './paperExecutionEngine.mjs';
import {
  evaluateStrategyLifecycle,
  getLiveAllowedStrategyKeys,
} from './strategyEvolutionEngine.mjs';
import {
  applyProposalToOverrides,
  rollbackProposalFromOverrides,
  runLearningAdvisor,
} from './learningAdvisor.mjs';
import { normalizePaperFundState } from './paperStorage.mjs';

const LEARNING_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 86_400_000;

export function runPaperFundTick({
  state: rawState,
  signals = [],
  candles = [],
  spotPrice = null,
  telemetry = {},
  forceLearning = false,
  nowMs = Date.now(),
} = {}) {
  const st = normalizePaperFundState(rawState, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  // Locate current ACTIVE cycle (always exactly one active)
  const sortedCycles = [...st.cycles].sort((a, b) => Number(b.cycle_number) - Number(a.cycle_number));
  let activeCycle = sortedCycles.find((c) => c.status === 'ACTIVE') || sortedCycles[0];
  const archivedCycles = sortedCycles.filter((c) => c.id !== activeCycle.id);

  const prevClosedCount = st.trades.filter((t) => t.status !== 'OPEN').length;

  // 1. Run Execution & Blow-Up Auto-Renewal Engine
  const execRes = runPaperExecutionTick({
    activeCycle,
    trades: st.trades,
    signals,
    candles,
    spotPrice,
    governanceList: st.governance,
    overridesMap: st.overrides,
    settings: st.settings,
    telemetry,
    clusterModel: st.clusterModel,
    nowMs,
  });

  const nextCycles = execRes.blownCycleArchive
    ? [execRes.activeCycle, execRes.blownCycleArchive, ...archivedCycles]
    : [execRes.activeCycle, ...archivedCycles];

  // Keep journal bounded safely for storage performance while preserving long-run 90d+ history
  const trades = execRes.trades.slice(-1200);
  const newClosedCount = trades.filter((t) => t.status !== 'OPEN').length;
  const tradeJustClosed = newClosedCount > prevClosedCount;

  // 2. Evaluate Strategy Lifecycle State Machine & Bandit Weights
  const nextGovernance = evaluateStrategyLifecycle({
    existingGovernance: st.governance,
    allTrades: trades,
    settings: st.settings,
    blowupCulpritKeys: execRes.blowupCulpritKeys,
    nowMs,
  });

  // 3. Run Learning Advisor (hourly, whenever a trade closes, or forced)
  const lastLearnMs = st.lastLearningAt ? Date.parse(st.lastLearningAt) : 0;
  const shouldLearn =
    forceLearning ||
    tradeJustClosed ||
    !st.lastLearningAt ||
    nowMs - lastLearnMs >= LEARNING_INTERVAL_MS;

  let nextProposals = st.proposals;
  let nextOverrides = st.overrides;
  let nextClusterModel = st.clusterModel;
  let nextLastLearningAt = st.lastLearningAt;

  if (shouldLearn) {
    const learnRes = runLearningAdvisor({
      allTrades: trades,
      existingProposals: st.proposals,
      overridesMap: st.overrides,
      settings: st.settings,
      nowMs,
    });
    nextProposals = learnRes.proposals;
    nextOverrides = learnRes.overridesMap;
    nextClusterModel = {
      status: learnRes.clusterModel.status,
      sampleCount: learnRes.clusterModel.sampleCount,
      requiredSamples: learnRes.clusterModel.requiredSamples,
      stats: learnRes.clusterModel.stats,
      clusters: learnRes.clusterModel.clusters,
      toxicClusterIds: learnRes.clusterModel.toxicClusterIds,
    };
    nextLastLearningAt = nowIso;
  }

  return {
    version: 1,
    settings: st.settings,
    cycles: nextCycles,
    trades,
    governance: nextGovernance,
    proposals: nextProposals,
    overrides: nextOverrides,
    clusterModel: nextClusterModel,
    lastTickAt: nowIso,
    lastLearningAt: nextLastLearningAt,
  };
}

export function handlePaperFundAction({
  state: rawState,
  action,
  payload = {},
  signals = [],
  candles = [],
  spotPrice = null,
  telemetry = {},
  nowMs = Date.now(),
} = {}) {
  const st = normalizePaperFundState(rawState, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  if (action === 'RUN_TICK_NOW') {
    return runPaperFundTick({ state: st, signals, candles, spotPrice, telemetry, forceLearning: true, nowMs });
  }

  if (action === 'UPDATE_SETTINGS') {
    const nextSettings = {
      ...st.settings,
      ...(payload.base_risk_pct != null ? { base_risk_pct: Math.max(0.5, Math.min(3.0, Number(payload.base_risk_pct))) } : {}),
      ...(payload.max_concurrent_trades != null ? { max_concurrent_trades: Math.max(1, Math.min(10, Math.round(Number(payload.max_concurrent_trades)))) } : {}),
      ...(payload.evaluation_window_days != null && [0, 30, 60, 90].includes(Number(payload.evaluation_window_days))
        ? { evaluation_window_days: Number(payload.evaluation_window_days) }
        : {}),
      ...(payload.governance_mode && ['AUTONOMOUS', 'SUPERVISED_APPROVAL'].includes(payload.governance_mode)
        ? {
            governance_mode: payload.governance_mode,
            auto_apply_tuning_overrides: payload.governance_mode === 'AUTONOMOUS',
          }
        : {}),
    };
    const nextGovernance = evaluateStrategyLifecycle({
      existingGovernance: st.governance,
      allTrades: st.trades,
      settings: nextSettings,
      nowMs,
    });
    const learnRes = runLearningAdvisor({
      allTrades: st.trades,
      existingProposals: st.proposals,
      overridesMap: st.overrides,
      settings: nextSettings,
      nowMs,
    });
    return {
      ...st,
      settings: nextSettings,
      governance: nextGovernance,
      proposals: learnRes.proposals,
      overrides: learnRes.overridesMap,
      clusterModel: {
        status: learnRes.clusterModel.status,
        sampleCount: learnRes.clusterModel.sampleCount,
        requiredSamples: learnRes.clusterModel.requiredSamples,
        stats: learnRes.clusterModel.stats,
        clusters: learnRes.clusterModel.clusters,
        toxicClusterIds: learnRes.clusterModel.toxicClusterIds,
      },
      lastLearningAt: nowIso,
    };
  }

  if (action === 'SET_STRATEGY_OVERRIDE') {
    const { strategyKey, manualOverride } = payload;
    if (!strategyKey || !['NONE', 'FORCE_KEEP', 'FORCE_REMOVE'].includes(manualOverride)) return st;
    return {
      ...st,
      governance: st.governance.map((g) => (
        g.strategy_key === strategyKey ? { ...g, manual_override: manualOverride, last_evaluated_at: nowIso } : g
      )),
    };
  }

  if (action === 'APPLY_PROPOSAL') {
    const prop = st.proposals.find((p) => p.id === payload.proposalId);
    if (!prop) return st;
    const nextOverrides = applyProposalToOverrides(prop, st.overrides);
    const nextProps = st.proposals.map((p) => (
      p.id === prop.id ? { ...p, status: 'APPROVED', applied_at: nowIso } : p
    ));
    return { ...st, proposals: nextProps, overrides: nextOverrides };
  }

  if (action === 'REJECT_PROPOSAL') {
    const nextProps = st.proposals.map((p) => (
      p.id === payload.proposalId ? { ...p, status: 'REJECTED' } : p
    ));
    return { ...st, proposals: nextProps };
  }

  if (action === 'ROLLBACK_PROPOSAL') {
    const prop = st.proposals.find((p) => p.id === payload.proposalId);
    if (!prop) return st;
    const nextOverrides = rollbackProposalFromOverrides(prop, st.overrides);
    const nextProps = st.proposals.map((p) => (
      p.id === prop.id ? { ...p, status: 'ROLLED_BACK', applied_at: null } : p
    ));
    return { ...st, proposals: nextProps, overrides: nextOverrides };
  }

  if (action === 'IMPORT_REPLAY_PROPOSALS') {
    const incoming = Array.isArray(payload.proposals) ? payload.proposals : [];
    const verified = incoming.filter((p) => p && Number(p.sample_size) >= 25 && p.target_strategy_key && p.parameter_key);
    if (verified.length === 0) return st;

    const byId = new Map((st.proposals || []).map((p) => [p.id, p]));
    for (const p of verified) {
      const bridgeId = String(p.id).startsWith('REPLAY-') ? String(p.id) : `REPLAY-${p.id}`;
      const existing = byId.get(bridgeId);
      // Do not overwrite already manually approved/applied/rejected decisions in Live Fund
      if (existing && ['APPROVED', 'AUTO_APPLIED', 'REJECTED'].includes(existing.status)) continue;

      const summary = String(p.evidence_summary || '').includes('[90D Replay]')
        ? p.evidence_summary
        : `[90D Replay] ${p.evidence_summary || ''}`.trim();

      byId.set(bridgeId, {
        id: bridgeId,
        target_strategy_key: String(p.target_strategy_key),
        learning_type: p.learning_type || 'SUPERVISED_MFE_MAE',
        severity: p.severity || 'MEDIUM',
        sample_size: Number(p.sample_size),
        evidence_summary: summary,
        parameter_key: p.parameter_key,
        current_value: p.current_value ?? null,
        proposed_value: p.proposed_value,
        expected_accuracy_lift_pct: Number(p.expected_accuracy_lift_pct || 0),
        status: 'PENDING', // Always PENDING in Live Approval Queue — NEVER auto-mutates live bots
        created_at: nowIso,
        applied_at: null,
      });
    }

    return {
      ...st,
      proposals: Array.from(byId.values()).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    };
  }

  if (action === 'MANUAL_RESET_10K') {
    const sorted = [...st.cycles].sort((a, b) => Number(b.cycle_number) - Number(a.cycle_number));
    const active = sorted.find((c) => c.status === 'ACTIVE') || sorted[0];
    const archived = sorted.filter((c) => c.id !== active.id);
    const liveSpot = Number(spotPrice ?? candles?.[candles.length - 1]?.close ?? 3650);
    const res = handleAccountBlowUp({
      cycle: active,
      cycleTrades: st.trades,
      spotPrice: liveSpot,
      blowupReason: 'Manual $10,000 Paper Fund Cycle Reset triggered by user',
      nowIso,
      startingCapital: st.settings.starting_capital_usd || 10000,
    });
    const archivedFinal = { ...res.blownCycle, status: 'COMPLETED_MILESTONE' };
    return {
      ...st,
      cycles: [res.nextCycle, archivedFinal, ...archived],
      trades: res.updatedTrades,
      lastTickAt: nowIso,
    };
  }

  return st;
}

export function buildPaperFundUiPayload(rawState, windowDaysOverride = null, nowMs = Date.now()) {
  const st = normalizePaperFundState(rawState, nowMs);
  const windowDays = windowDaysOverride != null ? Number(windowDaysOverride) : Number(st.settings.evaluation_window_days ?? 30);
  const sortedCycles = [...st.cycles].sort((a, b) => Number(b.cycle_number) - Number(a.cycle_number));
  const activeCycle = sortedCycles.find((c) => c.status === 'ACTIVE') || sortedCycles[0];
  const blowupCount = sortedCycles.filter((c) => c.status === 'BLOWN').length;

  const cutoffMs = windowDays > 0 ? nowMs - windowDays * DAY_MS : 0;
  const closedDedupMap = new Map();
  for (const t of st.trades) {
    if (t.status === 'OPEN') continue;
    const ms = Date.parse(t.closed_at || t.opened_at || nowMs);
    if (windowDays > 0 && ms < cutoffMs) continue;
    const k = t.signal_id || t.id;
    const prev = closedDedupMap.get(k);
    if (!prev || (t.track === 'LIVE_PAPER_FUND' && prev.track !== 'LIVE_PAPER_FUND')) {
      closedDedupMap.set(k, t);
    }
  }
  const closedInWindow = Array.from(closedDedupMap.values());
  const winCount = closedInWindow.filter((t) => Number(t.realized_r) > 0 || String(t.status).startsWith('TP')).length;
  const grossWinR = closedInWindow.filter((t) => Number(t.realized_r) > 0).reduce((s, t) => s + Number(t.realized_r), 0);
  const grossLossR = closedInWindow.filter((t) => Number(t.realized_r) < 0).reduce((s, t) => s + Math.abs(Number(t.realized_r)), 0);
  const longRunExpR = closedInWindow.length > 0
    ? Number((closedInWindow.reduce((s, t) => s + Number(t.realized_r || 0), 0) / closedInWindow.length).toFixed(2))
    : 0;
  const longRunPf = closedInWindow.length > 0
    ? Number((grossWinR / Math.max(0.01, grossLossR)).toFixed(2))
    : 1.0;

  const activeBots = st.governance.filter((g) => g.lifecycle_state === 'ACTIVE');
  const probationBots = st.governance.filter((g) => g.lifecycle_state === 'PROBATION');
  const mutedBots = st.governance.filter((g) => g.lifecycle_state === 'MUTED_FROM_LIVE' || g.lifecycle_state === 'RETIRED');
  const bestBot = [...st.governance].sort((a, b) => Number(b.net_pnl_usd || 0) - Number(a.net_pnl_usd || 0) || Number(b.expectancy_r || 0) - Number(a.expectancy_r || 0))[0] || null;
  const allowedKeys = getLiveAllowedStrategyKeys(st.governance, st.settings);

  return {
    ok: true,
    windowDays,
    settings: st.settings,
    activeCycle,
    cycles: sortedCycles,
    blowupCount,
    openLiveTrades: st.trades.filter((t) => t.track === 'LIVE_PAPER_FUND' && t.status === 'OPEN'),
    closedLiveTrades: st.trades.filter((t) => t.track === 'LIVE_PAPER_FUND' && t.status !== 'OPEN').sort((a, b) => Date.parse(b.closed_at || b.opened_at) - Date.parse(a.closed_at || a.opened_at)),
    shadowTrades: st.trades.filter((t) => t.track === 'SHADOW_AUDIT').sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at)),
    governance: st.governance,
    proposals: st.proposals,
    overrides: st.overrides,
    clusterModel: st.clusterModel,
    allowedStrategyKeys: allowedKeys ? Array.from(allowedKeys) : [],
    kpis: {
      equityUsd: activeCycle.current_equity,
      returnPct: Number((((activeCycle.current_equity - activeCycle.starting_balance) / Math.max(1, activeCycle.starting_balance)) * 100).toFixed(2)),
      maxDrawdownPct: activeCycle.max_drawdown_pct,
      activeCount: activeBots.length,
      probationCount: probationBots.length,
      mutedCount: mutedBots.length,
      closedSampleCount: closedInWindow.length,
      winRatePct: closedInWindow.length > 0 ? Number(((winCount / closedInWindow.length) * 100).toFixed(1)) : 0,
      expectancyR: longRunExpR,
      profitFactor: longRunPf,
      bestBot,
    },
    lastTickAt: st.lastTickAt,
    lastLearningAt: st.lastLearningAt,
  };
}
