/**
 * Bot 2 — Session VWAP & Volume Profile Auction Engine (Isolated Module)
 * Computes 00:00 UTC anchored Session VWAP ±1σ/±2σ bands and a 40-bin Volume Profile
 * (POC, 70% VAH/VAL, HVN >= 1.35x mean, LVN <= 0.55x mean) to evaluate institutional
 * trade location and HVN/LVN target runway.
 */

import { normalizeCandlesMs } from './liquiditySweepBot.mjs';

export function computeAuctionProfile(rawCandles = [], binsCount = 40) {
  const candles = normalizeCandlesMs(rawCandles);
  if (candles.length === 0) return null;

  const latestMs = candles[candles.length - 1].time;
  const todayStr = new Date(latestMs).toISOString().slice(0, 10);

  // Anchor Session VWAP at 00:00 UTC of current UTC day (fallback to window if intraday < 4 bars)
  const todayBars = candles.filter((c) => new Date(c.time).toISOString().slice(0, 10) === todayStr);
  const vwapBars = todayBars.length >= 4 ? todayBars : candles;

  const hasTrueVolume = candles.some((c) => Number(c.volume) > 0);
  const volumeMode = hasTrueVolume ? 'EXCHANGE_VOLUME' : 'RANGE_PROXY';
  const getVol = (c) => (hasTrueVolume ? Math.max(0.01, Number(c.volume) || 0) : Math.max(0.05, c.high - c.low) * 100);

  let sumPv = 0;
  let sumVol = 0;
  for (const c of vwapBars) {
    const tp = (c.high + c.low + c.close) / 3;
    const vol = getVol(c);
    sumPv += tp * vol;
    sumVol += vol;
  }
  const vwap = sumVol > 0 ? sumPv / sumVol : candles[candles.length - 1].close;

  let sumVarV = 0;
  for (const c of vwapBars) {
    const tp = (c.high + c.low + c.close) / 3;
    const vol = getVol(c);
    sumVarV += vol * Math.pow(tp - vwap, 2);
  }
  const stdDev = sumVol > 0 ? Math.sqrt(sumVarV / sumVol) : 1.0;

  // Volume Profile across up to last 200 intraday bars bucketed into 40 equal bins
  const profileBars = candles.slice(-200);
  let sessionLow = Infinity;
  let sessionHigh = -Infinity;
  for (const c of profileBars) {
    if (c.low < sessionLow) sessionLow = c.low;
    if (c.high > sessionHigh) sessionHigh = c.high;
  }
  const totalSpan = Math.max(0.4, sessionHigh - sessionLow);
  const nBins = Math.max(10, binsCount);
  const binStep = totalSpan / nBins;
  const bins = Array.from({ length: nBins }, (_, idx) => ({
    idx,
    low: sessionLow + idx * binStep,
    high: sessionLow + (idx + 1) * binStep,
    mid: Number((sessionLow + (idx + 0.5) * binStep).toFixed(2)),
    vol: 0,
  }));

  let profileTotalVol = 0;
  for (const c of profileBars) {
    const vol = getVol(c);
    profileTotalVol += vol;
    const bStart = Math.max(0, Math.min(nBins - 1, Math.floor((c.low - sessionLow) / binStep)));
    const bEnd = Math.max(bStart, Math.min(nBins - 1, Math.floor((c.high - sessionLow) / binStep)));
    const spanBins = bEnd - bStart + 1;
    const sliceVol = vol / spanBins;
    for (let b = bStart; b <= bEnd; b++) {
      bins[b].vol += sliceVol;
    }
  }

  let pocIdx = 0;
  for (let i = 1; i < nBins; i++) {
    if (bins[i].vol > bins[pocIdx].vol) pocIdx = i;
  }
  const poc = bins[pocIdx].mid;

  // Value Area (70% of total volume expanding around POC)
  const targetVaVol = profileTotalVol * 0.70;
  let vaVol = bins[pocIdx].vol;
  let loIdx = pocIdx;
  let hiIdx = pocIdx;
  while (vaVol < targetVaVol && (loIdx > 0 || hiIdx < nBins - 1)) {
    const downVol = loIdx > 0 ? bins[loIdx - 1].vol : -1;
    const upVol = hiIdx < nBins - 1 ? bins[hiIdx + 1].vol : -1;
    if (upVol >= downVol && hiIdx < nBins - 1) {
      hiIdx += 1;
      vaVol += bins[hiIdx].vol;
    } else if (loIdx > 0) {
      loIdx -= 1;
      vaVol += bins[loIdx].vol;
    } else {
      break;
    }
  }
  const val = Number(bins[loIdx].low.toFixed(2));
  const vah = Number(bins[hiIdx].high.toFixed(2));

  const meanBinVol = profileTotalVol / nBins;
  const hvns = [];
  const extremeHvns = [];
  const lvns = [];
  for (const b of bins) {
    if (b.vol >= 1.35 * meanBinVol) hvns.push(b.mid);
    if (b.vol >= 1.85 * meanBinVol) extremeHvns.push(b.mid);
    if (b.vol <= 0.55 * meanBinVol && b.vol > 0) lvns.push(b.mid);
  }

  return {
    vwap: Number(vwap.toFixed(2)),
    stdDev: Number(stdDev.toFixed(2)),
    upperBand1: Number((vwap + stdDev).toFixed(2)),
    lowerBand1: Number((vwap - stdDev).toFixed(2)),
    upperBand2: Number((vwap + 2 * stdDev).toFixed(2)),
    lowerBand2: Number((vwap - 2 * stdDev).toFixed(2)),
    poc,
    vah,
    val,
    hvns,
    extremeHvns,
    lvns,
    sessionSpan: Number(totalSpan.toFixed(2)),
    volumeMode,
  };
}

/**
 * Scores VWAP Location & Volume Profile Runway between entry and TP1 (1.5R corridor check).
 */
export function evaluateAuctionLocation({
  direction,
  entry,
  stopLoss,
  takeProfits = [],
  sweepDetected = false,
  profile = null,
  atr14 = 3.0,
}) {
  if (!profile || !Number.isFinite(entry) || !Number.isFinite(stopLoss)) {
    return {
      vwapAlignment: 'ALIGNED',
      volumeProfileRunway: 'NEAR_POC_MAGNET',
      scoreDelta: 0,
      severeHvnVeto: false,
      detail: 'Auction profile unavailable (fail-open neutral)',
    };
  }

  const isBuy = String(direction || '').toUpperCase() === 'BUY';
  const riskDist = Math.abs(entry - stopLoss);
  const atr = Math.max(0.5, Number(atr14) || 3.0);

  let vwapAlignment = 'ALIGNED';
  let vwapPts = 0;

  if (isBuy) {
    if (entry > profile.upperBand2) {
      vwapAlignment = 'EXTENDED_WARNING';
      vwapPts = -6;
    } else if (entry <= profile.lowerBand1 && sweepDetected) {
      vwapAlignment = 'ALIGNED';
      vwapPts = 8;
    } else if (entry < profile.lowerBand2 && !sweepDetected) {
      vwapAlignment = 'COUNTER_VWAP';
      vwapPts = -4;
    } else if (Math.abs(entry - profile.vwap) <= Math.max(atr * 0.75, profile.stdDev)) {
      vwapAlignment = 'ALIGNED';
      vwapPts = 7;
    } else {
      vwapAlignment = 'ALIGNED';
      vwapPts = 5;
    }
  } else {
    if (entry < profile.lowerBand2) {
      vwapAlignment = 'EXTENDED_WARNING';
      vwapPts = -6;
    } else if (entry >= profile.upperBand1 && sweepDetected) {
      vwapAlignment = 'ALIGNED';
      vwapPts = 8;
    } else if (entry > profile.upperBand2 && !sweepDetected) {
      vwapAlignment = 'COUNTER_VWAP';
      vwapPts = -4;
    } else if (Math.abs(entry - profile.vwap) <= Math.max(atr * 0.75, profile.stdDev)) {
      vwapAlignment = 'ALIGNED';
      vwapPts = 7;
    } else {
      vwapAlignment = 'ALIGNED';
      vwapPts = 5;
    }
  }

  // Runway Check between entry and 1.5R / TP1
  const r15Price = isBuy ? entry + 1.5 * riskDist : entry - 1.5 * riskDist;
  const r065Price = isBuy ? entry + 0.65 * riskDist : entry - 0.65 * riskDist;
  const tp1Price = Number(takeProfits?.[0]?.price ?? (isBuy ? entry + 2 * riskDist : entry - 2 * riskDist));

  const clearanceMargin = 0.20 * atr;
  const inCorridorBefore15 = (lvl) => (
    isBuy
      ? lvl > entry + clearanceMargin && lvl < r15Price
      : lvl < entry - clearanceMargin && lvl > r15Price
  );
  const inCorridorBefore065 = (lvl) => (
    isBuy
      ? lvl > entry + clearanceMargin && lvl < r065Price
      : lvl < entry - clearanceMargin && lvl > r065Price
  );
  const inFullTp1Corridor = (lvl) => (
    isBuy
      ? lvl > entry + clearanceMargin && lvl < tp1Price
      : lvl < entry - clearanceMargin && lvl > tp1Price
  );

  const isHigherTfSwing = profile.sessionSpan ? riskDist > Math.max(12, profile.sessionSpan * 0.65) : false;
  const blockingHvns15 = (profile.hvns || []).filter(inCorridorBefore15);
  const extremeWall065 = (profile.extremeHvns || profile.hvns || []).filter(inCorridorBefore065);
  const corridorLvns = (profile.lvns || []).filter(inFullTp1Corridor);

  let volumeProfileRunway = 'NEAR_POC_MAGNET';
  let runwayPts = 3;
  let severeHvnVeto = false;

  if (!isHigherTfSwing && extremeWall065.length >= 2 && corridorLvns.length === 0) {
    volumeProfileRunway = 'BLOCKED_BY_HVN';
    runwayPts = -10;
    severeHvnVeto = true;
  } else if (corridorLvns.length > 0 && extremeWall065.length === 0) {
    volumeProfileRunway = 'CLEAR_LVN_RUNWAY';
    runwayPts = 8;
  } else if (blockingHvns15.length >= 2 && corridorLvns.length === 0) {
    volumeProfileRunway = 'BLOCKED_BY_HVN';
    runwayPts = -10;
  }

  const combined = Math.max(-10, Math.min(15, vwapPts + runwayPts));
  return {
    vwapAlignment,
    volumeProfileRunway,
    scoreDelta: combined,
    severeHvnVeto,
    detail: `VWAP $${profile.vwap.toFixed(2)} (${vwapAlignment}) • POC $${profile.poc.toFixed(2)} • ${volumeProfileRunway}`,
  };
}
