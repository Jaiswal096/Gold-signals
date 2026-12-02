/**
 * Dynamic Uncapped Risk-to-Reward Engine (1:2 Floor -> 1:N Structural Targets)
 * Zero upper R:R caps. Structural SL first, then liquidity-driven TP ladder.
 */

export const MIN_RR_FLOOR = 2.0;
export const XAU_SPREAD_BUFFER_USD = 0.30;

export const TF_MIN_SL_FLOOR = {
  M1: 1.00,
  M5: 1.50,
  M15: 2.50,
  M30: 3.50,
  H1: 5.00,
  H4: 8.00,
};

/**
 * 1. Structural Stop-Loss First (Anti-Inflation Guardrail).
 * Never shrinks SL just to inflate R:R. Rejects setup if riskDist < minValidSlUsd.
 */
export function computeStructuralStopLoss({
  direction,
  entry,
  atr14,
  timeframe = 'M5',
  invalidationPoint = null,
}) {
  const dir = String(direction || '').toUpperCase();
  const isLong = dir === 'BUY' || dir === 'LONG';
  const atr = Math.max(Number(atr14) || 0, 0.5);
  const tfUpper = String(timeframe || 'M5').toUpperCase();
  const tfMinFloor = TF_MIN_SL_FLOOR[tfUpper] ?? 1.50;
  const minValidSlUsd = Number(Math.max(0.4 * atr, tfMinFloor).toFixed(2));

  let stopLoss;
  if (invalidationPoint != null && Number.isFinite(Number(invalidationPoint))) {
    const rawInv = Number(invalidationPoint);
    stopLoss = Number((isLong ? rawInv - XAU_SPREAD_BUFFER_USD : rawInv + XAU_SPREAD_BUFFER_USD).toFixed(2));
  } else {
    const defaultDist = Math.max(atr * 1.5, minValidSlUsd) + XAU_SPREAD_BUFFER_USD;
    stopLoss = Number((isLong ? entry - defaultDist : entry + defaultDist).toFixed(2));
  }

  const rawRiskDist = isLong ? (entry - stopLoss) : (stopLoss - entry);
  const riskDist = Number(rawRiskDist.toFixed(2));

  if (!Number.isFinite(riskDist) || riskDist <= 0 || riskDist < minValidSlUsd) {
    return {
      accepted: false,
      stopLoss,
      riskDist: Math.max(0, riskDist || 0),
      minValidSlUsd,
      rejectionReason: `Stop-hunt noise: structural SL distance ($${(riskDist || 0).toFixed(2)}) < minimum $${minValidSlUsd.toFixed(2)} for ${tfUpper}`,
    };
  }

  return {
    accepted: true,
    stopLoss,
    riskDist,
    minValidSlUsd,
    rejectionReason: null,
  };
}

/**
 * Helper: collect unmitigated fractal pivots across left/right window sizes.
 */
function scanUnmitigatedPivots(candles, entry, isLong, leftRight) {
  const pivots = [];
  if (!Array.isArray(candles) || candles.length < leftRight * 2 + 1) return pivots;

  for (let i = leftRight; i < candles.length - leftRight; i++) {
    const bar = candles[i];
    if (isLong) {
      let isPivot = true;
      for (let k = i - leftRight; k <= i + leftRight; k++) {
        if (k === i) continue;
        if (candles[k].high > bar.high) {
          isPivot = false;
          break;
        }
      }
      if (!isPivot || bar.high <= entry) continue;

      let mitigated = false;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].high >= bar.high) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        pivots.push({ price: Number(bar.high.toFixed(2)), idx: i, time: bar.time });
      }
    } else {
      let isPivot = true;
      for (let k = i - leftRight; k <= i + leftRight; k++) {
        if (k === i) continue;
        if (candles[k].low < bar.low) {
          isPivot = false;
          break;
        }
      }
      if (!isPivot || bar.low >= entry) continue;

      let mitigated = false;
      for (let j = i + 1; j < candles.length; j++) {
        if (candles[j].low <= bar.low) {
          mitigated = true;
          break;
        }
      }
      if (!mitigated) {
        pivots.push({ price: Number(bar.low.toFixed(2)), idx: i, time: bar.time });
      }
    }
  }
  return pivots;
}

/**
 * Helper: group unmitigated pivots within 0.15 * atr14 into EQH/EQL clusters.
 */
function extractEqualLiquidityClusters(pivots, atr14, isLong) {
  const tolerance = Math.max(0.15 * atr14, 0.25);
  const clusters = [];
  const used = new Set();

  for (let i = 0; i < pivots.length; i++) {
    if (used.has(i)) continue;
    const group = [pivots[i]];
    for (let j = i + 1; j < pivots.length; j++) {
      if (!used.has(j) && Math.abs(pivots[j].price - pivots[i].price) <= tolerance) {
        group.push(pivots[j]);
        used.add(j);
      }
    }
    if (group.length >= 2) {
      used.add(i);
      const extreme = isLong
        ? Math.max(...group.map((g) => g.price))
        : Math.min(...group.map((g) => g.price));
      clusters.push({
        price: Number(extreme.toFixed(2)),
        source: 'EQH_EQL',
        label: isLong ? 'EQH Liquidity' : 'EQL Liquidity',
        priority: 1,
      });
    }
  }
  return clusters;
}

/**
 * Helper: scan session (Asia/London/PDH-PDL/Weekly) liquidity extremes from bar timestamps.
 */
function extractSessionAndDailyExtremes(candles, entry, isLong, tf) {
  const results = [];
  if (!Array.isArray(candles) || candles.length < 10) return results;

  const latestBar = candles[candles.length - 1];
  const latestMs = Number(latestBar.time) * 1000;
  if (!Number.isFinite(latestMs)) return results;

  const latestDate = new Date(latestMs);
  const todayStr = latestDate.toISOString().slice(0, 10);

  let asiaHi = -Infinity;
  let asiaLo = Infinity;
  let asiaLastIdx = -1;
  let ldnHi = -Infinity;
  let ldnLo = Infinity;
  let ldnLastIdx = -1;
  let pdh = -Infinity;
  let pdl = Infinity;
  let pdLastIdx = -1;
  let wkHi = -Infinity;
  let wkLo = Infinity;
  let wkLastIdx = -1;

  // Find latest date before todayStr for Previous Day H/L
  let prevDayStr = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const dStr = new Date(Number(candles[i].time) * 1000).toISOString().slice(0, 10);
    if (dStr < todayStr) {
      prevDayStr = dStr;
      break;
    }
  }

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const dt = new Date(Number(c.time) * 1000);
    const dStr = dt.toISOString().slice(0, 10);
    const h = dt.getUTCHours();

    if (c.high > wkHi) { wkHi = c.high; wkLastIdx = i; }
    if (c.low < wkLo) { wkLo = c.low; wkLastIdx = i; }

    if (dStr === todayStr) {
      if (h >= 0 && h < 8) {
        if (c.high > asiaHi) { asiaHi = c.high; asiaLastIdx = i; }
        if (c.low < asiaLo) { asiaLo = c.low; asiaLastIdx = i; }
      }
      if (h >= 8 && h < 13) {
        if (c.high > ldnHi) { ldnHi = c.high; ldnLastIdx = i; }
        if (c.low < ldnLo) { ldnLo = c.low; ldnLastIdx = i; }
      }
    }
    if (prevDayStr && dStr === prevDayStr) {
      if (c.high > pdh) { pdh = c.high; pdLastIdx = i; }
      if (c.low < pdl) { pdl = c.low; pdLastIdx = i; }
    }
  }

  const checkUnmitigatedAndPush = (price, idx, label) => {
    if (!Number.isFinite(price) || idx < 0) return;
    if (isLong ? price <= entry : price >= entry) return;
    for (let j = idx + 1; j < candles.length; j++) {
      if (isLong && candles[j].high >= price) return;
      if (!isLong && candles[j].low <= price) return;
    }
    results.push({
      price: Number(price.toFixed(2)),
      source: 'SESSION_EXTREME',
      label,
      priority: 1,
    });
  };

  if (isLong) {
    checkUnmitigatedAndPush(asiaHi, asiaLastIdx, 'Asia High');
    checkUnmitigatedAndPush(ldnHi, ldnLastIdx, 'London High');
    checkUnmitigatedAndPush(pdh, pdLastIdx, 'PDH Liquidity');
    checkUnmitigatedAndPush(wkHi, wkLastIdx, `${tf === 'H4' || tf === 'H1' ? 'HTF ' : ''}Weekly High`);
  } else {
    checkUnmitigatedAndPush(asiaLo, asiaLastIdx, 'Asia Low');
    checkUnmitigatedAndPush(ldnLo, ldnLastIdx, 'London Low');
    checkUnmitigatedAndPush(pdl, pdLastIdx, 'PDL Liquidity');
    checkUnmitigatedAndPush(wkLo, wkLastIdx, `${tf === 'H4' || tf === 'H1' ? 'HTF ' : ''}Weekly Low`);
  }

  return results;
}

/**
 * Collects all 5 liquidity & price-discovery target pools from live OHLCV + SMC structures.
 */
export function collectTargetCandidates({
  direction,
  entry,
  stopLoss,
  candles = [],
  obs = { demand: [], supply: [] },
  fvgs = { bullish: [], bearish: [] },
  atr14 = 5.0,
  timeframe = 'M5',
  minRRFloor = MIN_RR_FLOOR,
}) {
  const dir = String(direction || '').toUpperCase();
  const isLong = dir === 'BUY' || dir === 'LONG';
  const atr = Math.max(Number(atr14) || 0, 0.5);
  const riskDist = Math.abs(entry - stopLoss);
  const candidates = [];

  // 1. Structural Pivot Liquidity Pools (internal left=3,right=3 & major left=6,right=6)
  const internalPivots = scanUnmitigatedPivots(candles, entry, isLong, 3);
  const majorPivots = scanUnmitigatedPivots(candles, entry, isLong, 6);

  for (const p of majorPivots) {
    candidates.push({
      price: p.price,
      source: 'SWING_LIQUIDITY',
      label: `${timeframe} Major Swing ${isLong ? 'High' : 'Low'}`,
      priority: 2,
    });
  }
  for (const p of internalPivots) {
    candidates.push({
      price: p.price,
      source: 'SWING_LIQUIDITY',
      label: `Swing ${isLong ? 'High' : 'Low'}`,
      priority: 3,
    });
  }

  // 2. Equal Highs / Equal Lows Clusters (High Priority)
  const combinedPivots = [...internalPivots, ...majorPivots];
  candidates.push(...extractEqualLiquidityClusters(combinedPivots, atr, isLong));

  // 3. Unmitigated Opposing FVGs & Supply/Demand Order Blocks
  if (isLong) {
    for (const fvg of fvgs?.bearish || []) {
      if (fvg.low > entry) {
        candidates.push({
          price: Number(fvg.low.toFixed(2)),
          source: 'OPPOSING_FVG',
          label: `${timeframe} Bearish FVG`,
          priority: 2,
        });
      }
    }
    for (const ob of obs?.supply || []) {
      if (ob.low > entry) {
        candidates.push({
          price: Number(ob.low.toFixed(2)),
          source: 'OPPOSING_OB',
          label: `${timeframe} Supply OB`,
          priority: 2,
        });
      }
    }
  } else {
    for (const fvg of fvgs?.bullish || []) {
      if (fvg.high < entry) {
        candidates.push({
          price: Number(fvg.high.toFixed(2)),
          source: 'OPPOSING_FVG',
          label: `${timeframe} Bullish FVG`,
          priority: 2,
        });
      }
    }
    for (const ob of obs?.demand || []) {
      if (ob.high < entry) {
        candidates.push({
          price: Number(ob.high.toFixed(2)),
          source: 'OPPOSING_OB',
          label: `${timeframe} Demand OB`,
          priority: 2,
        });
      }
    }
  }

  // 4. Session & Daily Liquidity Extremes (Asia, London, PDH/PDL, Weekly)
  candidates.push(...extractSessionAndDailyExtremes(candles, entry, isLong, timeframe));

  // 5. Price Discovery / Measured Extension Fallback when <3 structural targets reach minRRFloor
  const qualifiedStructuralCount = riskDist > 0
    ? candidates.filter((c) => {
        const dist = isLong ? c.price - entry : entry - c.price;
        return dist > 0 && dist / riskDist >= minRRFloor;
      }).length
    : 0;

  if (qualifiedStructuralCount < 3 && Array.isArray(candles) && candles.length >= 10 && riskDist > 0) {
    const legSlice = candles.slice(-Math.min(40, candles.length));
    const impulseHigh = Math.max(...legSlice.map((c) => c.high));
    const impulseLow = Math.min(...legSlice.map((c) => c.low));
    const impulseRange = Math.max(impulseHigh - impulseLow, atr * 2.5);

    for (const fib of [1.618, 2.618, 3.618, 4.236]) {
      const price = Number((isLong ? entry + impulseRange * (fib - 1) : entry - impulseRange * (fib - 1)).toFixed(2));
      const dist = isLong ? price - entry : entry - price;
      if (dist / riskDist >= minRRFloor) {
        candidates.push({
          price,
          source: 'MEASURED_EXTENSION',
          label: `${fib} Ext`,
          priority: 5,
        });
      }
    }

    // ATR volatility expansion targets scaled cleanly where k * atr >= 2.0R (uncapped)
    for (const k of [4, 7, 11]) {
      const price = Number((isLong ? entry + k * atr : entry - k * atr).toFixed(2));
      const dist = isLong ? price - entry : entry - price;
      if (dist / riskDist >= minRRFloor) {
        candidates.push({
          price,
          source: 'MEASURED_EXTENSION',
          label: `${k}× ATR Expansion`,
          priority: 5,
        });
      }
    }
  }

  return candidates;
}

/**
 * Core dynamic Take-Profit selector: enforces >= 2.0R floor, zero upper cap (1:N).
 */
export function buildDynamicTakeProfits(
  direction,
  entry,
  stopLoss,
  candidates,
  atr14,
  minRRFloor = MIN_RR_FLOOR
) {
  const dirUpper = String(direction || '').toUpperCase();
  const isBuy = dirUpper === 'BUY' || dirUpper === 'LONG';
  const riskDist = Math.abs(entry - stopLoss);
  if (!Number.isFinite(riskDist) || riskDist <= 0) {
    return { accepted: false, rejectionReason: 'Invalid zero risk distance', minRR: 0, maxRR: 0, riskRewardDisplay: '', takeProfits: [] };
  }

  // 1. Keep ONLY targets in the trade direction meeting the hard >= 2.0R floor
  const qualified = (Array.isArray(candidates) ? candidates : [])
    .map((c) => {
      const dist = isBuy ? c.price - entry : entry - c.price;
      const rr = dist / riskDist;
      return { ...c, dist, rr };
    })
    .filter((c) => Number.isFinite(c.dist) && c.dist > 0 && c.rr >= minRRFloor)
    .sort((a, b) => a.rr - b.rr); // Nearest valid >= 2.0R target first, scaling up to 1:N

  // 2. Hard Gate: NEVER emit a signal if no valid target clears minRRFloor
  if (qualified.length === 0) {
    return {
      accepted: false,
      rejectionReason: `No structural liquidity target reaches minimum 1:${minRRFloor} R:R`,
      minRR: 0,
      maxRR: 0,
      riskRewardDisplay: '',
      takeProfits: [],
    };
  }

  // 3. Deduplicate clustered targets so TP1, TP2, TP3 have meaningful separation
  const atr = Number.isFinite(Number(atr14)) && Number(atr14) > 0 ? Number(atr14) : riskDist;
  const minSeparation = Math.max(0.4 * riskDist, 0.3 * atr);
  const distinct = [];
  for (const cand of qualified) {
    const last = distinct[distinct.length - 1];
    if (!last || Math.abs(cand.price - last.price) >= minSeparation) {
      distinct.push(cand);
    } else if (cand.priority < last.priority) {
      // Replace weaker level inside the same cluster with stronger institutional magnet
      distinct[distinct.length - 1] = cand;
    }
  }

  // 4. Select up to 3 progressive targets spanning nearest >= 2.0R to furthest valid 1:N (NO upper cap)
  const picked = [];
  if (distinct.length <= 3) {
    picked.push(...distinct);
  } else {
    const first = distinct[0];
    const furthest = distinct[distinct.length - 1];
    const midIndex = Math.floor(distinct.length / 2);
    const middle = distinct[midIndex];
    picked.push(first, middle, furthest);
  }

  const splits = picked.length === 1 ? [100] : picked.length === 2 ? [50, 50] : [40, 35, 25];

  const takeProfits = picked.map((t, idx) => ({
    level: idx + 1,
    price: Number(t.price.toFixed(2)),
    rr: Number(t.rr.toFixed(2)),
    distanceUsd: Number(t.dist.toFixed(2)),
    source: t.source,
    label: t.label,
    partialClosePct: splits[idx],
  }));

  const minRR = takeProfits[0].rr;
  const maxRR = takeProfits[takeProfits.length - 1].rr;
  const riskRewardDisplay =
    takeProfits.length === 1 || minRR === maxRR
      ? `1:${maxRR}`
      : `1:${minRR} – 1:${maxRR}`;

  return {
    accepted: true,
    minRR,
    maxRR,
    riskRewardDisplay,
    takeProfits,
  };
}

/**
 * Deterministic Post-Generation Validator (Backend & Frontend Safety Net).
 * Recomputes actualRR straight from entry, stopLoss & TP prices; drops sub-2R signals.
 */
export function validateSignalTakeProfits(signal, minRRFloor = MIN_RR_FLOOR) {
  if (!signal || typeof signal !== 'object') {
    return { valid: false, reason: 'Malformed signal payload' };
  }
  const dirUpper = String(signal.direction || '').toUpperCase();
  const isBuy = dirUpper === 'BUY' || dirUpper === 'LONG';
  const entry = Number(signal.entry ?? signal.entry_price ?? 0);
  const stopLoss = Number(signal.stopLoss ?? signal.stop_loss ?? 0);

  if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || entry <= 0 || stopLoss <= 0) {
    return { valid: false, reason: 'Invalid entry or stop loss price' };
  }
  if (isBuy && stopLoss >= entry) {
    return { valid: false, reason: 'BUY stop loss must sit strictly below entry' };
  }
  if (!isBuy && stopLoss <= entry) {
    return { valid: false, reason: 'SELL stop loss must sit strictly above entry' };
  }

  const riskDist = Math.abs(entry - stopLoss);
  if (riskDist <= 0) {
    return { valid: false, reason: 'Zero risk distance' };
  }

  let rawTps = Array.isArray(signal.takeProfits) && signal.takeProfits.length > 0
    ? signal.takeProfits
    : [
        signal.tp1 != null ? { level: 1, price: Number(signal.tp1), source: 'SWING_LIQUIDITY', label: 'TP1 Target' } : null,
        signal.tp2 != null ? { level: 2, price: Number(signal.tp2), source: 'SWING_LIQUIDITY', label: 'TP2 Target' } : null,
        signal.tp3 != null ? { level: 3, price: Number(signal.tp3), source: 'SWING_LIQUIDITY', label: 'TP3 Target' } : null,
      ].filter(Boolean);

  if (rawTps.length === 0) {
    return { valid: false, reason: 'No take profit levels supplied' };
  }

  const recomputed = [];
  for (const tp of rawTps) {
    const price = Number(tp?.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    const dist = isBuy ? (price - entry) : (entry - price);
    if (dist <= 0) continue;
    const actualRR = Number((dist / riskDist).toFixed(2));
    if (actualRR < minRRFloor) continue;
    recomputed.push({
      price: Number(price.toFixed(2)),
      rr: actualRR,
      distanceUsd: Number(dist.toFixed(2)),
      source: tp.source || 'SWING_LIQUIDITY',
      label: tp.label || (actualRR >= 5 ? 'HTF Liquidity' : 'Structural Pool'),
      partialClosePct: tp.partialClosePct,
    });
  }

  // Ensure strictly progressive ladder: TP1 >= 2.0R and TP(k).rr > TP(k-1).rr
  recomputed.sort((a, b) => a.rr - b.rr);
  const progressive = [];
  for (const tp of recomputed) {
    const prev = progressive[progressive.length - 1];
    if (!prev || tp.rr > prev.rr) {
      progressive.push(tp);
    }
  }

  if (progressive.length === 0) {
    return { valid: false, reason: `All TP levels below 1:${minRRFloor} minimum floor` };
  }

  const splits = progressive.length === 1 ? [100] : progressive.length === 2 ? [50, 50] : [40, 35, 25];
  const takeProfits = progressive.slice(0, 3).map((tp, idx) => ({
    level: idx + 1,
    price: tp.price,
    rr: tp.rr,
    distanceUsd: tp.distanceUsd,
    source: tp.source,
    label: tp.label,
    partialClosePct: tp.partialClosePct ?? splits[idx],
  }));

  const minRR = takeProfits[0].rr;
  const maxRR = takeProfits[takeProfits.length - 1].rr;
  if (maxRR < minRRFloor || minRR < minRRFloor) {
    return { valid: false, reason: `Sub-${minRRFloor}R signal filtered` };
  }

  const riskRewardDisplay =
    takeProfits.length === 1 || minRR === maxRR
      ? `1:${maxRR}`
      : `1:${minRR} – 1:${maxRR}`;

  return {
    valid: true,
    minRR,
    maxRR,
    riskRewardDisplay,
    takeProfits,
  };
}
