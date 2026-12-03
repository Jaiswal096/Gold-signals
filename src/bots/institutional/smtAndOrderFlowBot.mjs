/**
 * Bot 4 — Cross-Asset SMT Divergence & Pluggable CME GC Order-Flow Adapter
 * Evaluates XAU/USD vs XAG/USD 20-bar swing divergence, inverse DXY 5-bar momentum,
 * and optional Databento CME GC absorption / breakout-delta events (fail-open).
 */

import { normalizeCandlesMs, normalizeTimeMs } from './liquiditySweepBot.mjs';

export function computeGoldSwingExtremes(rawCandles = [], lookback = 20) {
  const candles = normalizeCandlesMs(rawCandles);
  if (candles.length < 10) return null;

  const recent = candles.slice(-Math.max(10, lookback));
  const splitIdx = Math.max(5, Math.floor(recent.length / 2));
  const prior = recent.slice(0, splitIdx);
  const current = recent.slice(splitIdx);

  const priorHigh = Math.max(...prior.map((c) => c.high));
  const recentHigh = Math.max(...current.map((c) => c.high));
  const priorLow = Math.min(...prior.map((c) => c.low));
  const recentLow = Math.min(...current.map((c) => c.low));

  return {
    madeHigherHigh: recentHigh > priorHigh,
    madeLowerLow: recentLow < priorLow,
    priorHigh,
    recentHigh,
    priorLow,
    recentLow,
  };
}

export function evaluateSmtAndOrderFlow({
  direction,
  entry = null,
  candles = [],
  macroContext = null,
  fallbackMacro = null,
  cmeOrderFlow = null,
  sweepDetected = false,
  nowMs = null,
} = {}) {
  const isBuy = String(direction || '').toUpperCase() === 'BUY';
  const normCandles = normalizeCandlesMs(candles);
  const latestBarMs = normCandles.length > 0 ? normCandles[normCandles.length - 1].time : (nowMs || Date.now());
  const refPrice = Number.isFinite(Number(entry)) ? Number(entry) : normCandles[normCandles.length - 1]?.close;

  // 1. SMT Divergence (XAU/USD vs XAG/USD)
  let smtConfirmed = false;
  let smtRawPts = 0;
  let smtDetail = 'XAG/USD SMT feed unconfigured';
  const goldSwings = computeGoldSwingExtremes(normCandles, 20);
  const xag = macroContext?.xag || null;

  if (goldSwings && xag && typeof xag.madeLowerLow === 'boolean' && typeof xag.madeHigherHigh === 'boolean') {
    if (isBuy && goldSwings.madeLowerLow && !xag.madeLowerLow) {
      smtConfirmed = true;
      smtRawPts = 15;
      smtDetail = 'Bullish SMT Divergence: Gold swept lower low while Silver held higher low';
    } else if (!isBuy && goldSwings.madeHigherHigh && !xag.madeHigherHigh) {
      smtConfirmed = true;
      smtRawPts = 15;
      smtDetail = 'Bearish SMT Divergence: Gold made higher high while Silver failed high';
    } else {
      smtDetail = `No XAU/XAG SMT divergence (XAG 5-bar ${xag.delta5BarPct >= 0 ? '+' : ''}${xag.delta5BarPct ?? 0}%)`;
    }
  }

  // 2. Inverse DXY Short-Window Momentum
  const dxyDelta =
    macroContext?.dxy?.delta5BarPct != null
      ? Number(macroContext.dxy.delta5BarPct)
      : fallbackMacro?.dxy_change_pct != null
        ? Number(fallbackMacro.dxy_change_pct)
        : null;

  let dxyPts = 0;
  let dxyDetail = 'DXY feed unavailable';
  const macroFeedConnected = Boolean(xag || dxyDelta != null);

  if (dxyDelta != null && Number.isFinite(dxyDelta)) {
    if ((isBuy && dxyDelta <= -0.04) || (!isBuy && dxyDelta >= 0.04)) {
      dxyPts = 10;
      dxyDetail = `DXY ${dxyDelta >= 0 ? '+' : ''}${dxyDelta.toFixed(2)}% supports Gold ${isBuy ? 'BUY' : 'SELL'}`;
    } else if ((isBuy && dxyDelta >= 0.15) || (!isBuy && dxyDelta <= -0.15)) {
      dxyPts = -10;
      dxyDetail = `Headwind: DXY ${dxyDelta >= 0 ? '+' : ''}${dxyDelta.toFixed(2)}% opposes Gold ${isBuy ? 'BUY' : 'SELL'}`;
    } else {
      dxyPts = 0;
      dxyDetail = `DXY neutral (${dxyDelta >= 0 ? '+' : ''}${dxyDelta.toFixed(2)}%)`;
    }
  }

  // Normalize cross-asset contribution cleanly into the 0..10 (up to 15 with SMT) scale
  const crossAssetScoreDelta = !macroFeedConnected
    ? 5 // smooth fail-open normalization when cross-asset feeds aren't connected
    : smtConfirmed
      ? Math.min(15, 10 + (dxyPts > 0 ? 5 : 0))
      : Math.max(-10, Math.min(10, dxyPts));

  // 3. Pluggable CME GC Order-Flow Slot (ABSORPTION / CVD_DIVERGENCE / BREAKOUT_FLOW)
  let cmeAbsorptionStatus = 'NOT_CONNECTED';
  let cmeScoreDelta = 0;
  let cmeVetoReason = null;
  let cmeDetail = 'CME GC order-flow adapter idle (ready for Databento stream)';

  if (cmeOrderFlow && typeof cmeOrderFlow === 'object' && cmeOrderFlow.type && Number.isFinite(Number(cmeOrderFlow.price))) {
    const flowType = String(cmeOrderFlow.type).toUpperCase();
    const flowSide = cmeOrderFlow.side ? String(cmeOrderFlow.side).toUpperCase() : null;
    const flowPrice = Number(cmeOrderFlow.price);
    const flowMs = normalizeTimeMs(
      typeof cmeOrderFlow.timestamp === 'string'
        ? Date.parse(cmeOrderFlow.timestamp)
        : Number(cmeOrderFlow.timestamp)
    );
    const ageMs = Math.abs(latestBarMs - flowMs);
    const priceDiff = Number.isFinite(refPrice) ? Math.abs(flowPrice - refPrice) : Infinity;
    const withinWindow = ageMs <= 10 * 60 * 1000;

    if ((flowType === 'ABSORPTION' || flowType === 'CVD_DIVERGENCE') && withinWindow && priceDiff <= 1.50 && sweepDetected) {
      cmeAbsorptionStatus = 'ABSORPTION_CONFIRMED';
      cmeScoreDelta = 15;
      cmeDetail = `CME GC ${flowType} confirmed @ $${flowPrice.toFixed(2)} (Δ$${priceDiff.toFixed(2)})`;
    } else if (
      flowType === 'BREAKOUT_FLOW' &&
      withinWindow &&
      priceDiff <= 2.50 &&
      ((isBuy && flowSide === 'SELL') || (!isBuy && flowSide === 'BUY'))
    ) {
      cmeAbsorptionStatus = 'BREAKOUT_WARNING';
      cmeScoreDelta = -15;
      cmeVetoReason = 'CME_GC_BREAKOUT_FLOW';
      cmeDetail = `Hard Veto: Aggressive CME GC ${flowSide || ''} breakout delta @ $${flowPrice.toFixed(2)}`;
    } else {
      cmeDetail = `CME GC stream connected (${flowType} @ $${flowPrice.toFixed(2)})`;
    }
  }

  return {
    macroFeedConnected,
    smtConfirmed,
    smtRawPts,
    dxyPts,
    crossAssetScoreDelta,
    cmeAbsorptionStatus,
    cmeScoreDelta,
    cmeVetoReason,
    detail: `${smtDetail} | ${dxyDetail}`,
    cmeDetail,
  };
}
