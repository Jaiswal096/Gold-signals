/**
 * Institutional Meta-Orchestrator Layer (Non-Destructive Additive Overlay)
 * Executes strictly AFTER core signal bots produce their SignalItem[] array.
 * Combines:
 *   Bot 1: SL-Cluster Liquidity Sweep & Reclaim Detector
 *   Bot 2: Anchored Session VWAP + 40-bin Volume Profile Runway Engine
 *   Bot 3: CFTC COMEX Gold Managed Money COT Modifier
 *   Bot 4: Cross-Asset XAU/XAG SMT, DXY Momentum & Pluggable CME GC Order Flow
 */

import {
  normalizeCandlesMs,
  computeAtr14,
  isLondonGoldFixWindow,
  mapLiquidityPools,
  emitInstitutionalSweepSignals,
} from './liquiditySweepBot.mjs';
import { computeAuctionProfile, evaluateAuctionLocation } from './auctionProfileBot.mjs';
import { evaluateCotPositioning } from './cotPositioningBot.mjs';
import { evaluateSmtAndOrderFlow } from './smtAndOrderFlowBot.mjs';

function cloneSignal(sig) {
  return {
    ...sig,
    entryZone: Array.isArray(sig.entryZone) ? [...sig.entryZone] : sig.entryZone,
    takeProfits: Array.isArray(sig.takeProfits) ? sig.takeProfits.map((t) => ({ ...t })) : [],
    tags: Array.isArray(sig.tags) ? [...sig.tags] : [],
    confluences: sig.confluences
      ? {
          smc: { ...(sig.confluences.smc || {}) },
          priceAction: { ...(sig.confluences.priceAction || {}) },
          ema: { ...(sig.confluences.ema || {}) },
        }
      : undefined,
    indicators: sig.indicators ? { ...sig.indicators } : undefined,
  };
}

function isInInstitutionalLiquiditySession(nowDate) {
  const dt = nowDate instanceof Date ? nowDate : new Date(nowDate || Date.now());
  if (Number.isNaN(dt.getTime())) return false;
  const h = dt.getUTCHours();
  const min = h * 60 + dt.getUTCMinutes();
  const londonKillzone = min >= 7 * 60 && min <= 11 * 60;
  const nyOverlapKillzone = min >= 12 * 60 + 30 && min <= 16 * 60 + 30;
  return londonKillzone || nyOverlapKillzone;
}

export function getBotDisplayLabel(botSource) {
  if (botSource === 'HYBRID_CONFLUENCE') return 'H-F-Signals sp + Core';
  if (botSource === 'INSTITUTIONAL_SWEEP_BOT') return 'H-F-Signals sp';
  return 'Core Bot';
}

function fuseCoreAndSweepSignal(coreSig, sweepSig) {
  const fused = cloneSignal(coreSig);
  fused.botSource = 'HYBRID_CONFLUENCE';
  fused.sweepEvent = sweepSig.sweepEvent;
  if (fused.confluences?.smc) {
    fused.confluences.smc.liquidity = sweepSig.sweepEvent?.summary || fused.confluences.smc.liquidity;
  }
  const existingTags = new Set(fused.tags || []);
  existingTags.add('SL SWEEP');
  fused.tags = Array.from(existingTags).slice(0, 4);
  return fused;
}

/**
 * Additive non-destructive Meta-Bot Orchestrator.
 */
export async function runInstitutionalMetaOverlay({
  coreSignals = [],
  candles: rawCandles = [],
  timeframe = 'M5',
  mode = 'ENRICH_AND_MERGE',
  cotContext = null,
  macroContext = null,
  fallbackMacro = null,
  cmeOrderFlow = null,
  nowDate = null,
} = {}) {
  const safeCore = Array.isArray(coreSignals) ? coreSignals.map(cloneSignal) : [];
  const candles = normalizeCandlesMs(rawCandles);
  const tf = String(timeframe || 'M5').toUpperCase();
  const spot = candles.length > 0 ? candles[candles.length - 1].close : (safeCore[0]?.entry ?? null);

  const atr14 = candles.length >= 2 ? computeAtr14(candles, 14) : 3.0;
  const pools = candles.length >= 6 ? mapLiquidityPools(candles, atr14) : [];
  const auctionProfile = candles.length >= 4 ? computeAuctionProfile(candles, 40) : null;

  const refTime = nowDate
    ? new Date(nowDate)
    : (candles.length > 0 ? new Date(candles[candles.length - 1].time) : new Date());
  const londonFixActive = isLondonGoldFixWindow(refTime);
  const primeSessionActive = londonFixActive || isInInstitutionalLiquiditySession(refTime);

  // Bot 1: Generate standalone Liquidity Sweep + Reclaim candidates (for requested TF)
  const sweepCandidates = candles.length >= 10
    ? emitInstitutionalSweepSignals({
        candles,
        timeframe: tf,
        spot,
        pools,
        atr14,
        auctionProfile,
      })
    : [];

  // Deduplicate & Fuse standalone sweeps with matching coreSignals
  const mergedSignals = [];
  const matchedSweepIds = new Set();

  for (const core of safeCore) {
    const coreTf = String(core.timeframe || tf).toUpperCase();
    const matchSweep = sweepCandidates.find(
      (sw) =>
        !matchedSweepIds.has(sw.id) &&
        sw.direction === core.direction &&
        coreTf === sw.timeframe &&
        Math.abs(Number(core.entry) - Number(sw.entry)) <= 0.5 * atr14
    );

    if (matchSweep) {
      matchedSweepIds.add(matchSweep.id);
      mergedSignals.push(fuseCoreAndSweepSignal(core, matchSweep));
    } else {
      core.botSource = core.botSource || 'CORE_BOT';
      mergedSignals.push(core);
    }
  }

  for (const sw of sweepCandidates) {
    if (!matchedSweepIds.has(sw.id)) {
      mergedSignals.push(sw);
    }
  }

  // Score every signal with Bots 1-4 + Session telemetry
  const scoredSignals = mergedSignals.map((sig) => {
    const botSource = sig.botSource || 'CORE_BOT';
    const isHybrid = botSource === 'HYBRID_CONFLUENCE';
    const isSweepBot = botSource === 'INSTITUTIONAL_SWEEP_BOT';
    const coreMentionedSweep = /sweep|raided/i.test(sig.confluences?.smc?.liquidity || '');
    const sweepDetected = Boolean(isSweepBot || isHybrid || sig.sweepEvent || coreMentionedSweep);

    const scoreBreakdown = [];
    const vetoReasons = [];

    // Factor 1: Base Core / Sweep Trigger (+35, +10 hybrid confluence bonus)
    let rawScore = 35;
    scoreBreakdown.push({
      factor: 'Base Strategy Trigger',
      points: 35,
      detail: isSweepBot ? 'H-F-Signals sp SL-Sweep Reclaim' : `${sig.strategy || 'Core SMC/PA/EMA'} trigger`,
    });
    if (isHybrid) {
      rawScore += 10;
      scoreBreakdown.push({
        factor: 'Hybrid Confluence Bonus',
        points: 10,
        detail: 'Core Bot + Liquidity Sweep Bot aligned within 0.5 ATR',
      });
    }

    // Factor 2: SL-Cluster Sweep + Fast Reclaim Confirmed (+20)
    if (sweepDetected) {
      const pts = (isSweepBot || isHybrid) ? 20 : 12;
      rawScore += pts;
      scoreBreakdown.push({
        factor: 'SL-Cluster Sweep Reclaim',
        points: pts,
        detail: sig.sweepEvent?.summary || sig.confluences?.smc?.liquidity || 'Confirmed liquidity sweep',
      });
    }

    // Factor 3: Bot 2 — VWAP & Volume Profile Runway (+15 max / -10 HVN blocked)
    const auctionEval = evaluateAuctionLocation({
      direction: sig.direction,
      entry: Number(sig.entry),
      stopLoss: Number(sig.stopLoss),
      takeProfits: sig.takeProfits,
      sweepDetected,
      profile: auctionProfile,
      atr14,
    });
    if (auctionEval.scoreDelta !== 0) {
      rawScore += auctionEval.scoreDelta;
    }
    if (auctionEval.severeHvnVeto) {
      vetoReasons.push('SEVERE_HVN_OBSTRUCTION');
    }
    scoreBreakdown.push({
      factor: 'VWAP & Volume Profile',
      points: auctionEval.scoreDelta,
      detail: auctionEval.detail,
    });

    // Factor 4: Bot 3 — CFTC COMEX Gold COT Positioning (+10 / +12 / -8; normalized +4 if unavailable)
    const cotEval = evaluateCotPositioning({
      direction: sig.direction,
      cot: cotContext,
      sweepDetected,
    });
    const cotUnavailable = cotEval.cotRegime === 'UNAVAILABLE';
    const effectiveCotPts = cotUnavailable ? 4 : cotEval.scoreDelta;
    rawScore += effectiveCotPts;
    scoreBreakdown.push({
      factor: 'CFTC COMEX Gold COT',
      points: effectiveCotPts,
      detail: cotEval.detail,
    });

    // Factor 5: Bot 4 — Cross-Asset XAU/XAG SMT + DXY + CME GC Order Flow
    const smtEval = evaluateSmtAndOrderFlow({
      direction: sig.direction,
      entry: Number(sig.entry),
      candles,
      macroContext,
      fallbackMacro,
      cmeOrderFlow,
      sweepDetected,
      nowMs: refTime.getTime(),
    });
    rawScore += smtEval.crossAssetScoreDelta;
    scoreBreakdown.push({
      factor: 'Cross-Asset SMT & DXY',
      points: smtEval.crossAssetScoreDelta,
      detail: smtEval.detail,
    });

    if (smtEval.cmeVetoReason) {
      vetoReasons.push(smtEval.cmeVetoReason);
    }
    if (smtEval.cmeScoreDelta !== 0) {
      rawScore += smtEval.cmeScoreDelta;
      scoreBreakdown.push({
        factor: 'CME GC Order Flow',
        points: smtEval.cmeScoreDelta,
        detail: smtEval.cmeDetail,
      });
    }

    // Factor 6: Session / London Gold Fix Window (+10 active / +4 off-peak)
    const sessionPts = londonFixActive ? 10 : (primeSessionActive ? 8 : 4);
    rawScore += sessionPts;
    scoreBreakdown.push({
      factor: londonFixActive ? 'London Gold Fix Window' : 'Session Liquidity Window',
      points: sessionPts,
      detail: londonFixActive
        ? 'London AM/PM Gold Fix institutional fixing window active'
        : (primeSessionActive ? 'Active London/NY Killzone liquidity' : 'Off-peak Asian/Rollover session'),
    });

    const overlayScore = Math.max(0, Math.min(100, Math.round(rawScore)));
    const tier = vetoReasons.length > 0
      ? 'VETOED'
      : overlayScore >= 80
        ? 'A_PLUS_INSTITUTIONAL'
        : overlayScore >= 65
          ? 'B_TIER_VALIDATED'
          : 'CAUTION_LOW_CONVICTION';

    const badges = [];
    if (sweepDetected) badges.push('SL SWEEP');
    if (auctionEval.volumeProfileRunway === 'CLEAR_LVN_RUNWAY') badges.push('LVN RUNWAY');
    else if (auctionEval.vwapAlignment === 'ALIGNED' && badges.length < 3) badges.push('VWAP+');
    if (cotEval.badge && badges.length < 3) badges.push(cotEval.badge);
    if (smtEval.smtConfirmed && badges.length < 3) badges.push('SMT');
    if (smtEval.cmeAbsorptionStatus === 'ABSORPTION_CONFIRMED' && badges.length < 3) badges.push('CME ABS');
    if (londonFixActive && badges.length < 3) badges.push('LDN FIX');

    sig.coreConfidence = sig.coreConfidence ?? sig.confidence;
    sig.botSource = botSource;
    sig.botLabel = getBotDisplayLabel(botSource);
    sig.institutionalOverlay = {
      overlayScore,
      tier,
      botSource,
      botLabel: sig.botLabel,
      sweepDetected,
      ...(sig.sweepEvent?.summary
        ? { sweepSummary: sig.sweepEvent.summary }
        : (coreMentionedSweep ? { sweepSummary: sig.confluences?.smc?.liquidity } : {})),
      londonFixWindow: londonFixActive,
      vwapAlignment: auctionEval.vwapAlignment,
      volumeProfileRunway: auctionEval.volumeProfileRunway,
      cotRegime: cotEval.cotRegime,
      ...(cotEval.cotIndex52w != null ? { cotIndex52w: cotEval.cotIndex52w } : {}),
      ...(cotEval.cotReportDate ? { cotReportDate: cotEval.cotReportDate } : {}),
      smtConfirmed: smtEval.smtConfirmed,
      cmeAbsorptionStatus: smtEval.cmeAbsorptionStatus,
      badges: badges.slice(0, 3),
      vetoReasons,
      scoreBreakdown,
    };

    return sig;
  });

  // Sort by overlayScore descending (with Hybrid tie-breaker)
  const rankWeight = { HYBRID_CONFLUENCE: 3, INSTITUTIONAL_SWEEP_BOT: 2, CORE_BOT: 1 };
  scoredSignals.sort((a, b) => {
    const scoreDiff = (b.institutionalOverlay?.overlayScore || 0) - (a.institutionalOverlay?.overlayScore || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return (rankWeight[b.botSource] || 0) - (rankWeight[a.botSource] || 0);
  });

  let finalSignals = scoredSignals;
  let filteredCount = 0;

  if (mode === 'STRICT_INSTITUTIONAL_ONLY') {
    finalSignals = scoredSignals.filter((s) => {
      const ov = s.institutionalOverlay;
      const keep = ov && ov.overlayScore >= 65 && ov.tier !== 'VETOED';
      if (!keep) filteredCount += 1;
      return keep;
    });
  }

  const nearestBsl = pools
    .filter((p) => p.side === 'BSL' && spot != null && p.price > spot)
    .sort((a, b) => a.price - b.price)[0] || null;
  const nearestSsl = pools
    .filter((p) => p.side === 'SSL' && spot != null && p.price < spot)
    .sort((a, b) => b.price - a.price)[0] || null;

  return {
    signals: finalSignals,
    telemetry: {
      activePoolsCount: pools.length,
      pools,
      nearestBsl,
      nearestSsl,
      vwap: auctionProfile?.vwap ?? null,
      poc: auctionProfile?.poc ?? null,
      vah: auctionProfile?.vah ?? null,
      val: auctionProfile?.val ?? null,
      volumeMode: auctionProfile?.volumeMode ?? null,
      cotRegime: cotContext?.cotRegime ?? 'UNAVAILABLE',
      cotIndex52w: cotContext?.cotIndex52w ?? null,
      cotReportDate: cotContext?.reportDate ?? null,
      londonFixActive,
      filteredCount,
    },
  };
}
