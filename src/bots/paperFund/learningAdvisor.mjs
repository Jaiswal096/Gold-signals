/**
 * Supervised + Unsupervised Self-Improving Bot Advisor
 * Runs purely in JS (< 50ms) across closed paper/shadow trades:
 *   1. Supervised MAE Stop-Hunt Detector (slAtrBufferDelta)
 *   2. Supervised MFE Breakeven Lock Optimizer (breakevenAtR)
 *   3. Supervised Session & Hour Toxicity Slicer (blockedSessions)
 *   4. Supervised Confidence Floor Sweep (minConfidenceFloor)
 *   5. Unsupervised K-Means Toxic Micro-Regime Detector (blockedClusters)
 */

import { discoverRegimeClusters } from './unsupervisedClustering.mjs';

export function sanitizeOverrideBounds(ov = {}) {
  const slDelta = Number(ov.slAtrBufferDelta ?? 0);
  const beR = ov.breakevenAtR != null ? Number(ov.breakevenAtR) : null;
  const confFloor = ov.minConfidenceFloor != null ? Math.round(Number(ov.minConfidenceFloor)) : null;
  const minRr = Number(ov.minRRFloor ?? 2.0);
  const blockedSessions = Array.isArray(ov.blockedSessions) ? Array.from(new Set(ov.blockedSessions)) : [];
  const blockedClusters = Array.isArray(ov.blockedClusters)
    ? Array.from(new Set(ov.blockedClusters.map((c) => Number(c)).filter((c) => Number.isInteger(c) && c >= 0 && c <= 3)))
    : [];

  return {
    strategy_key: ov.strategy_key || 'ALL_BOTS',
    slAtrBufferDelta: Number(Math.max(0, Math.min(0.60, Number.isFinite(slDelta) ? slDelta : 0)).toFixed(2)),
    breakevenAtR: beR != null && Number.isFinite(beR) ? Number(Math.max(0.8, Math.min(1.5, beR)).toFixed(2)) : null,
    minConfidenceFloor: confFloor != null && Number.isFinite(confFloor) ? Math.max(55, Math.min(85, confFloor)) : null,
    blockedSessions,
    blockedClusters,
    minRRFloor: Number(Math.max(2.0, Number.isFinite(minRr) ? minRr : 2.0).toFixed(2)),
  };
}

function deduplicateLabeledTrades(allTrades = []) {
  const map = new Map();
  for (const t of allTrades) {
    if (!t || t.status === 'OPEN') continue;
    const key = t.signal_id || t.id;
    const prev = map.get(key);
    if (!prev || (t.track === 'LIVE_PAPER_FUND' && prev.track !== 'LIVE_PAPER_FUND')) {
      map.set(key, t);
    }
  }
  return Array.from(map.values());
}

export function applyProposalToOverrides(proposal, overridesMap = {}) {
  const next = { ...overridesMap };
  const target = proposal.target_strategy_key || 'ALL_BOTS';
  const cur = sanitizeOverrideBounds({ ...(next[target] || { strategy_key: target }) });

  if (proposal.parameter_key === 'slAtrBufferDelta') {
    cur.slAtrBufferDelta = Number(proposal.proposed_value);
  } else if (proposal.parameter_key === 'breakevenAtR') {
    cur.breakevenAtR = Number(proposal.proposed_value);
  } else if (proposal.parameter_key === 'minConfidenceFloor') {
    cur.minConfidenceFloor = Number(proposal.proposed_value);
  } else if (proposal.parameter_key === 'blockedSessions') {
    const additions = Array.isArray(proposal.proposed_value) ? proposal.proposed_value : [proposal.proposed_value];
    cur.blockedSessions = Array.from(new Set([...cur.blockedSessions, ...additions]));
  } else if (proposal.parameter_key === 'blockedClusters') {
    const additions = Array.isArray(proposal.proposed_value) ? proposal.proposed_value : [proposal.proposed_value];
    cur.blockedClusters = Array.from(new Set([...cur.blockedClusters, ...additions.map(Number)]));
  } else if (proposal.parameter_key === 'minRRFloor') {
    cur.minRRFloor = Math.max(2.0, Number(proposal.proposed_value || 2.0));
  }

  next[target] = sanitizeOverrideBounds(cur);
  return next;
}

export function rollbackProposalFromOverrides(proposal, overridesMap = {}) {
  const next = { ...overridesMap };
  const target = proposal.target_strategy_key || 'ALL_BOTS';
  const cur = sanitizeOverrideBounds({ ...(next[target] || { strategy_key: target }) });

  if (proposal.parameter_key === 'slAtrBufferDelta') {
    cur.slAtrBufferDelta = proposal.current_value != null ? Number(proposal.current_value) : 0;
  } else if (proposal.parameter_key === 'breakevenAtR') {
    cur.breakevenAtR = proposal.current_value != null ? Number(proposal.current_value) : null;
  } else if (proposal.parameter_key === 'minConfidenceFloor') {
    cur.minConfidenceFloor = proposal.current_value != null ? Number(proposal.current_value) : null;
  } else if (proposal.parameter_key === 'blockedSessions') {
    const removed = new Set(Array.isArray(proposal.proposed_value) ? proposal.proposed_value : [proposal.proposed_value]);
    cur.blockedSessions = cur.blockedSessions.filter((s) => !removed.has(s));
  } else if (proposal.parameter_key === 'blockedClusters') {
    const removed = new Set((Array.isArray(proposal.proposed_value) ? proposal.proposed_value : [proposal.proposed_value]).map(Number));
    cur.blockedClusters = cur.blockedClusters.filter((c) => !removed.has(Number(c)));
  }

  next[target] = sanitizeOverrideBounds(cur);
  return next;
}

/**
 * Generates Supervised + Unsupervised proposals and optionally auto-applies
 * high-severity verified proposals when governance_mode === 'AUTONOMOUS'.
 */
export function runLearningAdvisor({
  allTrades = [],
  existingProposals = [],
  overridesMap = {},
  settings = {},
  nowMs = Date.now(),
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const dedupTrades = deduplicateLabeledTrades(allTrades);
  const clusterModel = discoverRegimeClusters(dedupTrades);

  // Attach discovered cluster_id back onto in-memory trades when available
  if (clusterModel.status === 'READY') {
    for (const t of allTrades) {
      const k = t.signal_id || t.id;
      if (clusterModel.assignments.has(k)) {
        t.cluster_id = clusterModel.assignments.get(k);
      }
    }
  }

  const propById = new Map();
  for (const p of existingProposals || []) {
    if (p?.id) propById.set(p.id, { ...p });
  }

  let updatedOverrides = { ...overridesMap };
  const byStrategy = new Map();
  for (const t of dedupTrades) {
    if (!t.strategy_key) continue;
    if (!byStrategy.has(t.strategy_key)) byStrategy.set(t.strategy_key, []);
    byStrategy.get(t.strategy_key).push(t);
  }

  const upsertProposal = (cand) => {
    const prev = propById.get(cand.id);
    // Preserve terminal human/auto decisions so rejected or already-applied proposals aren't reset
    if (prev && ['APPROVED', 'REJECTED', 'AUTO_APPLIED', 'ROLLED_BACK'].includes(prev.status)) {
      propById.set(cand.id, { ...prev, sample_size: cand.sample_size, evidence_summary: cand.evidence_summary });
      return;
    }

    let nextStatus = 'PENDING';
    let appliedAt = null;
    const isAutonomousAuto = settings.governance_mode === 'AUTONOMOUS' || settings.auto_apply_tuning_overrides === true;

    if (isAutonomousAuto && cand.severity === 'HIGH' && cand.sample_size >= 25 && cand.expected_accuracy_lift_pct > 0) {
      nextStatus = 'AUTO_APPLIED';
      appliedAt = nowIso;
      updatedOverrides = applyProposalToOverrides(cand, updatedOverrides);
    }

    propById.set(cand.id, {
      ...cand,
      status: nextStatus,
      created_at: prev?.created_at || nowIso,
      applied_at: appliedAt,
    });
  };

  // --- SECTION 4.1: Supervised Diagnostics (requires >= 20 closed trades per strategy) ---
  for (const [strategyKey, trades] of byStrategy.entries()) {
    if (trades.length < 20) continue;

    const curOv = sanitizeOverrideBounds(updatedOverrides[strategyKey] || { strategy_key: strategyKey });
    const winners = trades.filter((t) => Number(t.realized_r) > 0 || String(t.status).startsWith('TP'));
    const slHits = trades.filter((t) => t.status === 'SL_HIT');
    const winRateBase = (winners.length / trades.length) * 100;

    // 1. SL Too Tight / MAE Stop-Hunt Detector
    const avgWinningMae = winners.length > 0
      ? winners.reduce((s, t) => s + Number(t.mae_r || 0), 0) / winners.length
      : 0;
    const tightSlMisses = slHits.filter((t) => Number(t.mfe_r || 0) >= 0.75 && Number(t.mae_r || 0) <= 1.2);
    const tightMissRatio = slHits.length > 0 ? tightSlMisses.length / slHits.length : 0;

    if ((avgWinningMae > 0.75 || tightMissRatio >= 0.35) && slHits.length >= 6) {
      const nextDelta = Number(Math.min(0.60, (curOv.slAtrBufferDelta || 0) + 0.20).toFixed(2));
      if (nextDelta > curOv.slAtrBufferDelta) {
        const estLift = Number(Math.min(18, Math.max(4.5, tightMissRatio * 20)).toFixed(1));
        upsertProposal({
          id: `PROP-${strategyKey}-MAE-SL`,
          target_strategy_key: strategyKey,
          learning_type: 'SUPERVISED_MFE_MAE',
          severity: slHits.length >= 12 ? 'HIGH' : 'MEDIUM',
          sample_size: trades.length,
          evidence_summary: `Winning trades average ${avgWinningMae.toFixed(2)}R MAE; ${tightSlMisses.length}/${slHits.length} SL hits showed +0.75R+ MFE before sweep-out. Widen SL ATR buffer to +${nextDelta}.`,
          parameter_key: 'slAtrBufferDelta',
          current_value: curOv.slAtrBufferDelta,
          proposed_value: nextDelta,
          expected_accuracy_lift_pct: estLift,
        });
      }
    }

    // 2. Premature Reversal / Breakeven Optimizer (MFE >= 1.15R on >= 45% of SL_HIT trades)
    const highMfeLosses = slHits.filter((t) => Number(t.mfe_r || 0) >= 1.15);
    const highMfeShare = slHits.length > 0 ? highMfeLosses.length / slHits.length : 0;
    if (slHits.length >= 5 && highMfeShare >= 0.45 && curOv.breakevenAtR == null) {
      const savedLosses = highMfeLosses.length;
      const oldExp = trades.reduce((s, t) => s + Number(t.realized_r || 0), 0) / trades.length;
      const newExp = (trades.reduce((s, t) => s + (t.status === 'SL_HIT' && Number(t.mfe_r || 0) >= 1.15 ? 0 : Number(t.realized_r || 0)), 0)) / trades.length;
      const liftPct = Number(Math.max(5, ((newExp - oldExp) * 25) || (highMfeShare * 18)).toFixed(1));
      upsertProposal({
        id: `PROP-${strategyKey}-MFE-BE`,
        target_strategy_key: strategyKey,
        learning_type: 'SUPERVISED_MFE_MAE',
        severity: trades.length >= 25 ? 'HIGH' : 'MEDIUM',
        sample_size: trades.length,
        evidence_summary: `${Math.round(highMfeShare * 100)}% (${savedLosses}/${slHits.length}) of SL hits reached >= +1.15R MFE before reversing. Lock SL to Breakeven at +1.0R (lifts exp from ${oldExp.toFixed(2)}R to ${newExp.toFixed(2)}R).`,
        parameter_key: 'breakevenAtR',
        current_value: null,
        proposed_value: 1.0,
        expected_accuracy_lift_pct: liftPct,
      });
    }

    // 3. Session & Hour Toxicity Slicer
    const sessGroups = {};
    for (const t of trades) {
      const s = t.session_tag || 'ASIAN';
      if (!sessGroups[s]) sessGroups[s] = [];
      sessGroups[s].push(t);
    }
    const toxicSessions = [];
    let hasProfitableOtherSession = false;
    for (const [sess, list] of Object.entries(sessGroups)) {
      const exp = list.reduce((a, b) => a + Number(b.realized_r || 0), 0) / Math.max(1, list.length);
      if (exp > 0) hasProfitableOtherSession = true;
      const slRate = list.filter((x) => x.status === 'SL_HIT').length / Math.max(1, list.length);
      if (list.length >= 10 && slRate >= 0.72 && exp <= -0.25 && !curOv.blockedSessions.includes(sess)) {
        toxicSessions.push({ sess, count: list.length, slPct: Math.round(slRate * 100), exp: Number(exp.toFixed(2)) });
      }
    }
    if (toxicSessions.length > 0 && hasProfitableOtherSession) {
      const worst = toxicSessions.sort((a, b) => a.exp - b.exp)[0];
      upsertProposal({
        id: `PROP-${strategyKey}-SESS-${worst.sess}`,
        target_strategy_key: strategyKey,
        learning_type: 'SUPERVISED_SESSION_SLICE',
        severity: worst.count >= 12 ? 'HIGH' : 'MEDIUM',
        sample_size: worst.count,
        evidence_summary: `${worst.sess} session shows ${worst.slPct}% SL hit rate (${worst.exp}R expectancy across ${worst.count} trades) while other sessions are profitable. Block ${worst.sess}.`,
        parameter_key: 'blockedSessions',
        current_value: curOv.blockedSessions,
        proposed_value: [worst.sess],
        expected_accuracy_lift_pct: Number(Math.min(20, Math.max(6, worst.slPct - 55)).toFixed(1)),
      });
    }

    // 4. Confidence Threshold Calibration Sweep [60, 65, 70, 75, 80, 85]
    let bestThresh = null;
    let bestObjective = -Infinity;
    let bestWinRate = winRateBase;
    for (const thresh of [60, 65, 70, 75, 80, 85]) {
      const sub = trades.filter((t) => Number(t.confidence_at_entry || 0) >= thresh);
      if (sub.length < Math.ceil(trades.length * 0.35)) continue;
      const subExp = sub.reduce((a, b) => a + Number(b.realized_r || 0), 0) / sub.length;
      const obj = subExp * Math.sqrt(sub.length);
      if (obj > bestObjective) {
        bestObjective = obj;
        bestThresh = thresh;
        bestWinRate = (sub.filter((t) => Number(t.realized_r) > 0 || String(t.status).startsWith('TP')).length / sub.length) * 100;
      }
    }
    if (
      bestThresh != null &&
      bestWinRate - winRateBase >= 8.0 &&
      (curOv.minConfidenceFloor == null || bestThresh > curOv.minConfidenceFloor)
    ) {
      upsertProposal({
        id: `PROP-${strategyKey}-CONF-${bestThresh}`,
        target_strategy_key: strategyKey,
        learning_type: 'SUPERVISED_MFE_MAE',
        severity: 'MEDIUM',
        sample_size: trades.length,
        evidence_summary: `Raising confidence floor to ${bestThresh}% improves win rate by +${(bestWinRate - winRateBase).toFixed(1)}% (${winRateBase.toFixed(1)}% -> ${bestWinRate.toFixed(1)}%) while retaining >= 35% of trades.`,
        parameter_key: 'minConfidenceFloor',
        current_value: curOv.minConfidenceFloor,
        proposed_value: bestThresh,
        expected_accuracy_lift_pct: Number((bestWinRate - winRateBase).toFixed(1)),
      });
    }
  }

  // --- SECTION 4.2: Unsupervised K-Means Toxic Cluster Proposals ---
  if (clusterModel.status === 'READY' && clusterModel.toxicClusterIds.length > 0) {
    const globalOv = sanitizeOverrideBounds(updatedOverrides.ALL_BOTS || { strategy_key: 'ALL_BOTS' });
    for (const cid of clusterModel.toxicClusterIds) {
      const cl = clusterModel.clusters.find((c) => c.cluster_id === cid);
      if (!cl || globalOv.blockedClusters.includes(cid)) continue;
      upsertProposal({
        id: `PROP-CLUSTER-${cid}-TOXIC`,
        target_strategy_key: 'ALL_BOTS',
        learning_type: 'UNSUPERVISED_REGIME_CLUSTER',
        severity: 'HIGH',
        sample_size: cl.sample_count,
        evidence_summary: `Unsupervised Cluster #${cid} ("${cl.label}") exhibits ${cl.sl_hit_rate_pct}% SL hit rate (${cl.expectancy_r}R across ${cl.sample_count} trades). Suppress entries mapping to this regime.`,
        parameter_key: 'blockedClusters',
        current_value: globalOv.blockedClusters,
        proposed_value: [cid],
        expected_accuracy_lift_pct: Number(Math.min(22, Math.max(8, cl.sl_hit_rate_pct - 55)).toFixed(1)),
      });
    }
  }

  return {
    proposals: Array.from(propById.values()).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    overridesMap: updatedOverrides,
    clusterModel,
  };
}
