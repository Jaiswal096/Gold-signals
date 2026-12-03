/**
 * Bot 1 — Algorithmic Liquidity Sweep & SL-Cluster Hunter (Isolated Module)
 * Maps PDH/PDL, Asia (00-05 UTC), London (07-12 UTC), EQH/EQL clusters, and $10/$50
 * psychological round numbers. Detects stop-hunt wick sweeps + fast reclaims while
 * aborting cleanly on consecutive full-body trend breakouts. Reuses src/utils/dynamicRR.mjs.
 */

import {
  MIN_RR_FLOOR,
  computeStructuralStopLoss,
  collectTargetCandidates,
  buildDynamicTakeProfits,
  validateSignalTakeProfits,
} from '../../utils/dynamicRR.mjs';

export function normalizeTimeMs(rawTime) {
  const n = Number(rawTime);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n > 1e12 ? Math.floor(n) : Math.floor(n * 1000);
}

export function normalizeTimeSec(rawTime) {
  return Math.floor(normalizeTimeMs(rawTime) / 1000);
}

export function normalizeCandlesMs(rawCandles = []) {
  if (!Array.isArray(rawCandles)) return [];
  return rawCandles
    .map((c) => {
      const open = Number(c?.open);
      const high = Number(c?.high);
      const low = Number(c?.low);
      const close = Number(c?.close);
      if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) return null;
      return {
        time: normalizeTimeMs(c.time),
        open: Number(open.toFixed(2)),
        high: Number(Math.max(high, open, close).toFixed(2)),
        low: Number(Math.min(low, open, close).toFixed(2)),
        close: Number(close.toFixed(2)),
        volume: Number.isFinite(Number(c.volume)) && Number(c.volume) > 0 ? Number(c.volume) : 0,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.time - b.time);
}

export function computeAtr14(candles, period = 14) {
  const list = normalizeCandlesMs(candles);
  if (list.length < 2) return 2.5;
  const trs = [];
  for (let i = 1; i < list.length; i++) {
    const cur = list[i];
    const prevClose = list[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const len = Math.min(period, trs.length);
  let atr = trs.slice(0, len).reduce((s, v) => s + v, 0) / len;
  for (let i = len; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return Number(Math.max(0.5, atr).toFixed(2));
}

/**
 * DST-safe London Gold Fix windows (10:15–10:45 & 14:45–15:15 Europe/London).
 */
export function isLondonGoldFixWindow(dateInput = new Date()) {
  try {
    const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(dt.getTime())) return false;
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(dt).map((p) => [p.type, p.value]));
    if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false;
    const hh = Number(parts.hour) % 24;
    const mm = Number(parts.minute);
    const totalMin = hh * 60 + mm;
    const inAmFix = totalMin >= 10 * 60 + 15 && totalMin <= 10 * 60 + 45;
    const inPmFix = totalMin >= 14 * 60 + 45 && totalMin <= 15 * 60 + 15;
    return inAmFix || inPmFix;
  } catch {
    return false;
  }
}

function scanFractalSwings(candles, leftRight = 3, maxScanEnd = candles.length - 1) {
  const highs = [];
  const lows = [];
  const end = Math.min(candles.length - leftRight, maxScanEnd + 1);
  for (let i = leftRight; i < end; i++) {
    const bar = candles[i];
    let isHi = true;
    let isLo = true;
    for (let k = i - leftRight; k <= i + leftRight; k++) {
      if (k === i) continue;
      if (candles[k].high > bar.high) isHi = false;
      if (candles[k].low < bar.low) isLo = false;
    }
    if (isHi) highs.push({ idx: i, price: bar.high, time: bar.time });
    if (isLo) lows.push({ idx: i, price: bar.low, time: bar.time });
  }
  return { highs, lows };
}

function wasPoolMitigatedBeforeRecentWindow(candles, startIdx, side, price, recentWindowLen = 3) {
  const stopCheck = Math.max(0, candles.length - recentWindowLen);
  for (let i = Math.max(0, startIdx); i < stopCheck; i++) {
    if (side === 'BSL' && candles[i].close > price) return true;
    if (side === 'SSL' && candles[i].close < price) return true;
  }
  return false;
}

/**
 * SL-Cluster Pool Mapper:
 * PDH/PDL, Asia (00-05 UTC), London (07-12 UTC), EQH/EQL within 0.15*ATR, $10/$50 round levels.
 */
export function mapLiquidityPools(rawCandles, atrInput = null) {
  const candles = normalizeCandlesMs(rawCandles);
  if (candles.length < 6) return [];

  const atr14 = Number.isFinite(Number(atrInput)) && Number(atrInput) > 0
    ? Number(atrInput)
    : computeAtr14(candles);
  const spot = candles[candles.length - 1].close;
  const latestDt = new Date(candles[candles.length - 1].time);
  const todayStr = latestDt.toISOString().slice(0, 10);

  let prevDayStr = null;
  for (let i = candles.length - 1; i >= 0; i--) {
    const dStr = new Date(candles[i].time).toISOString().slice(0, 10);
    if (dStr < todayStr) {
      prevDayStr = dStr;
      break;
    }
  }

  let pdh = -Infinity;
  let pdhIdx = -1;
  let pdl = Infinity;
  let pdlIdx = -1;

  let asiaHi = -Infinity;
  let asiaHiIdx = -1;
  let asiaLo = Infinity;
  let asiaLoIdx = -1;

  let ldnHi = -Infinity;
  let ldnHiIdx = -1;
  let ldnLo = Infinity;
  let ldnLoIdx = -1;

  // Exclude the last candle when forming today's intraday pools only if needed? No, exclude last 3 bars
  // for intraday session extreme anchors when the raid itself occurred in the last 3 bars, OR scan up to length - 3
  // for session anchors if > 10 bars today so the sweep bar itself doesn't define and self-mask the session extreme.
  const todayCount = candles.filter((c) => new Date(c.time).toISOString().slice(0, 10) === todayStr).length;
  const intradayAnchorEnd = todayCount > 6 ? candles.length - 3 : candles.length;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const dt = new Date(c.time);
    const dStr = dt.toISOString().slice(0, 10);
    const h = dt.getUTCHours();

    if (prevDayStr && dStr === prevDayStr) {
      if (c.high > pdh) { pdh = c.high; pdhIdx = i; }
      if (c.low < pdl) { pdl = c.low; pdlIdx = i; }
    }

    if (dStr === todayStr && i < intradayAnchorEnd) {
      if (h >= 0 && h < 5) {
        if (c.high > asiaHi) { asiaHi = c.high; asiaHiIdx = i; }
        if (c.low < asiaLo) { asiaLo = c.low; asiaLoIdx = i; }
      }
      if (h >= 7 && h < 12) {
        if (c.high > ldnHi) { ldnHi = c.high; ldnHiIdx = i; }
        if (c.low < ldnLo) { ldnLo = c.low; ldnLoIdx = i; }
      }
    }
  }

  const rawPools = [];

  if (pdhIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, pdhIdx + 1, 'BSL', pdh, 3)) {
    rawPools.push({ id: `BSL_PDH_${pdh}`, price: Number(pdh.toFixed(2)), side: 'BSL', source: 'PDH_PDL', label: 'PDH', strength: 5 });
  }
  if (pdlIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, pdlIdx + 1, 'SSL', pdl, 3)) {
    rawPools.push({ id: `SSL_PDL_${pdl}`, price: Number(pdl.toFixed(2)), side: 'SSL', source: 'PDH_PDL', label: 'PDL', strength: 5 });
  }

  if (asiaHiIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, asiaHiIdx + 1, 'BSL', asiaHi, 3)) {
    rawPools.push({ id: `BSL_ASIA_${asiaHi}`, price: Number(asiaHi.toFixed(2)), side: 'BSL', source: 'ASIA_EXTREME', label: 'Asia High', strength: 4 });
  }
  if (asiaLoIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, asiaLoIdx + 1, 'SSL', asiaLo, 3)) {
    rawPools.push({ id: `SSL_ASIA_${asiaLo}`, price: Number(asiaLo.toFixed(2)), side: 'SSL', source: 'ASIA_EXTREME', label: 'Asia Low', strength: 4 });
  }

  if (ldnHiIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, ldnHiIdx + 1, 'BSL', ldnHi, 3)) {
    rawPools.push({ id: `BSL_LDN_${ldnHi}`, price: Number(ldnHi.toFixed(2)), side: 'BSL', source: 'LONDON_EXTREME', label: 'London High', strength: 4 });
  }
  if (ldnLoIdx >= 0 && !wasPoolMitigatedBeforeRecentWindow(candles, ldnLoIdx + 1, 'SSL', ldnLo, 3)) {
    rawPools.push({ id: `SSL_LDN_${ldnLo}`, price: Number(ldnLo.toFixed(2)), side: 'SSL', source: 'LONDON_EXTREME', label: 'London Low', strength: 4 });
  }

  // EQH / EQL cluster detection across left=3,right=3 fractal pivots within 0.15 * atr14
  const { highs, lows } = scanFractalSwings(candles, 3, Math.max(0, candles.length - 4));
  const clusterTol = Math.max(0.15 * atr14, 0.25);

  const clusterSide = (pivots, side, label) => {
    const used = new Set();
    for (let i = 0; i < pivots.length; i++) {
      if (used.has(i)) continue;
      const group = [pivots[i]];
      for (let j = i + 1; j < pivots.length; j++) {
        if (!used.has(j) && Math.abs(pivots[j].price - pivots[i].price) <= clusterTol) {
          group.push(pivots[j]);
          used.add(j);
        }
      }
      if (group.length >= 2) {
        used.add(i);
        const lastIdx = Math.max(...group.map((g) => g.idx));
        const extreme = side === 'BSL'
          ? Math.max(...group.map((g) => g.price))
          : Math.min(...group.map((g) => g.price));
        if (!wasPoolMitigatedBeforeRecentWindow(candles, lastIdx + 1, side, extreme, 3)) {
          rawPools.push({
            id: `${side}_${label}_${extreme}`,
            price: Number(extreme.toFixed(2)),
            side,
            source: 'EQH_EQL',
            label,
            strength: group.length >= 3 ? 5 : 4,
          });
        }
      }
    }
  };

  clusterSide(highs, 'BSL', 'EQH Cluster');
  clusterSide(lows, 'SSL', 'EQL Cluster');

  // Nearest $10 and $50 psychological round levels within 2.5 * atr14
  const maxPsychDist = Math.max(2.5 * atr14, 8);
  const startStep = Math.floor((spot - maxPsychDist) / 10) * 10;
  const endStep = Math.ceil((spot + maxPsychDist) / 10) * 10;
  for (let lvl = startStep; lvl <= endStep; lvl += 10) {
    if (Math.abs(lvl - spot) > maxPsychDist) continue;
    const isMajor50 = lvl % 50 === 0;
    const side = lvl >= spot ? 'BSL' : 'SSL';
    rawPools.push({
      id: `${side}_PSYCH_${lvl}`,
      price: Number(lvl.toFixed(2)),
      side,
      source: 'PSYCH_ROUND',
      label: `$${lvl} Psych`,
      strength: isMajor50 ? 4 : 3,
    });
  }

  // Deduplicate exact overlapping prices per side keeping highest institutional strength
  const deduped = [];
  const sortedByStrength = [...rawPools].sort((a, b) => b.strength - a.strength);
  for (const p of sortedByStrength) {
    const clash = deduped.find((d) => d.side === p.side && Math.abs(d.price - p.price) < 0.25);
    if (!clash) deduped.push(p);
  }

  return deduped.sort((a, b) => a.price - b.price);
}

function hasConsecutiveBreakoutAbort(windowCandles, pool, atr14, side) {
  const thresh = 0.25 * atr14;
  for (let i = 1; i < windowCandles.length; i++) {
    const prev = windowCandles[i - 1];
    const curr = windowCandles[i];
    const prevRange = Math.max(0.01, prev.high - prev.low);
    const currRange = Math.max(0.01, curr.high - curr.low);

    if (side === 'BSL') {
      const prevBodyAbove = prev.close > prev.open && (prev.close - prev.open) >= prevRange * 0.4 && prev.close > pool.price + thresh;
      const currBodyAbove = curr.close > curr.open && (curr.close - curr.open) >= currRange * 0.4 && curr.close > pool.price + thresh;
      const expanding = currRange >= prevRange * 0.9 || currRange >= atr14 * 0.65;
      if (prevBodyAbove && currBodyAbove && expanding) return true;
    } else {
      const prevBodyBelow = prev.close < prev.open && (prev.open - prev.close) >= prevRange * 0.4 && prev.close < pool.price - thresh;
      const currBodyBelow = curr.close < curr.open && (curr.open - curr.close) >= currRange * 0.4 && curr.close < pool.price - thresh;
      const expanding = currRange >= prevRange * 0.9 || currRange >= atr14 * 0.65;
      if (prevBodyBelow && currBodyBelow && expanding) return true;
    }
  }
  return false;
}

/**
 * Stop-Hunt Sweep + Reclaim Detector across the last 3 closed candles.
 */
export function detectSweepReclaims(rawCandles, pools = [], atrInput = null) {
  const candles = normalizeCandlesMs(rawCandles);
  if (candles.length < 3 || !Array.isArray(pools) || pools.length === 0) return [];

  const atr14 = Number.isFinite(Number(atrInput)) && Number(atrInput) > 0
    ? Number(atrInput)
    : computeAtr14(candles);

  const windowStart = Math.max(0, candles.length - 3);
  const windowCandles = candles.slice(windowStart);
  const latest = windowCandles[windowCandles.length - 1];
  const sweepThresh = 0.12 * atr14;
  const displaceThresh = 0.10 * atr14;
  const events = [];

  for (const pool of pools) {
    // 1. Breakout Abort Filter FIRST
    if (hasConsecutiveBreakoutAbort(windowCandles, pool, atr14, pool.side)) {
      pool.brokenTrend = true;
      continue;
    }

    if (pool.side === 'BSL') {
      const sweepIdx = windowCandles.findIndex((c) => c.high > pool.price + sweepThresh);
      if (sweepIdx === -1) continue;

      const s = windowCandles[sweepIdx];
      const sRange = Math.max(0.01, s.high - s.low);
      const upperWickRatio = (s.high - Math.max(s.open, s.close)) / sRange;
      const sameBarReclaim = s.close < pool.price && upperWickRatio >= 0.45;

      let displacementBar = null;
      for (let j = sweepIdx + 1; j < windowCandles.length && j <= sweepIdx + 2; j++) {
        const b = windowCandles[j];
        if (b.close < b.open && b.close < pool.price - displaceThresh) {
          displacementBar = b;
          break;
        }
      }

      if (!sameBarReclaim && !displacementBar) continue;
      // Do not emit fade if latest bar closed back above pool breakout level
      if (latest.close > pool.price + 0.15 * atr14) continue;

      const sweepExtreme = Math.max(...windowCandles.slice(sweepIdx).map((c) => c.high));
      pool.sweptAt = s.time;
      events.push({
        direction: 'SELL',
        pool,
        sweepCandleTime: s.time,
        reclaimCandleTime: (displacementBar || s).time,
        sweepExtreme: Number(sweepExtreme.toFixed(2)),
        reclaimMode: sameBarReclaim ? 'WICK_RECLAIM' : 'DISPLACEMENT_RECLAIM',
        summary: `BSL Sweep of ${pool.label} ($${pool.price.toFixed(2)}) + ${sameBarReclaim ? 'Rejection Wick Reclaim' : 'Bearish Displacement Reclaim'}`,
      });
    } else if (pool.side === 'SSL') {
      const sweepIdx = windowCandles.findIndex((c) => c.low < pool.price - sweepThresh);
      if (sweepIdx === -1) continue;

      const s = windowCandles[sweepIdx];
      const sRange = Math.max(0.01, s.high - s.low);
      const lowerWickRatio = (Math.min(s.open, s.close) - s.low) / sRange;
      const sameBarReclaim = s.close > pool.price && lowerWickRatio >= 0.45;

      let displacementBar = null;
      for (let j = sweepIdx + 1; j < windowCandles.length && j <= sweepIdx + 2; j++) {
        const b = windowCandles[j];
        if (b.close > b.open && b.close > pool.price + displaceThresh) {
          displacementBar = b;
          break;
        }
      }

      if (!sameBarReclaim && !displacementBar) continue;
      if (latest.close < pool.price - 0.15 * atr14) continue;

      const sweepExtreme = Math.min(...windowCandles.slice(sweepIdx).map((c) => c.low));
      pool.sweptAt = s.time;
      events.push({
        direction: 'BUY',
        pool,
        sweepCandleTime: s.time,
        reclaimCandleTime: (displacementBar || s).time,
        sweepExtreme: Number(sweepExtreme.toFixed(2)),
        reclaimMode: sameBarReclaim ? 'WICK_RECLAIM' : 'DISPLACEMENT_RECLAIM',
        summary: `SSL Sweep of ${pool.label} ($${pool.price.toFixed(2)}) + ${sameBarReclaim ? 'Rejection Wick Reclaim' : 'Bullish Displacement Reclaim'}`,
      });
    }
  }

  // Keep strongest pool per direction
  const bestByDir = new Map();
  for (const ev of events) {
    const cur = bestByDir.get(ev.direction);
    if (!cur || ev.pool.strength > cur.pool.strength) {
      bestByDir.set(ev.direction, ev);
    }
  }
  return Array.from(bestByDir.values());
}

/**
 * Generates standalone INSTITUTIONAL_SWEEP_BOT SignalItem[] reusing existing dynamicRR.mjs.
 */
export function emitInstitutionalSweepSignals({
  candles: rawCandles = [],
  timeframe = 'M5',
  spot: spotInput = null,
  obs = { demand: [], supply: [] },
  fvgs = { bullish: [], bearish: [] },
  pools: suppliedPools = null,
  atr14: suppliedAtr = null,
  auctionProfile = null,
} = {}) {
  const candles = normalizeCandlesMs(rawCandles);
  if (candles.length < 10) return [];

  const atr14 = Number.isFinite(Number(suppliedAtr)) && Number(suppliedAtr) > 0
    ? Number(suppliedAtr)
    : computeAtr14(candles);
  const pools = Array.isArray(suppliedPools) ? suppliedPools : mapLiquidityPools(candles, atr14);
  const events = detectSweepReclaims(candles, pools, atr14);
  if (events.length === 0) return [];

  const lastBar = candles[candles.length - 1];
  const entry = Number(((Number.isFinite(Number(spotInput)) && Number(spotInput) > 0) ? Number(spotInput) : lastBar.close).toFixed(2));
  const candlesSec = candles.map((c) => ({ ...c, time: normalizeTimeSec(c.time) }));
  const nowIso = new Date(lastBar.time).toISOString();
  const tf = String(timeframe || 'M5').toUpperCase();
  const emitted = [];

  for (const ev of events) {
    const dir = ev.direction;
    const isBuy = dir === 'BUY';
    const slRes = computeStructuralStopLoss({
      direction: dir,
      entry,
      atr14,
      timeframe: tf,
      invalidationPoint: ev.sweepExtreme,
    });
    if (!slRes.accepted) continue;

    // Collect opposing structural candidates via existing uncapped dynamicRR helper
    const candidates = collectTargetCandidates({
      direction: dir,
      entry,
      stopLoss: slRes.stopLoss,
      candles: candlesSec,
      obs,
      fvgs,
      atr14,
      timeframe: tf,
      minRRFloor: MIN_RR_FLOOR,
    });

    // Inject opposite mapped SL-Cluster liquidity pools
    for (const p of pools) {
      if ((isBuy && p.side === 'BSL' && p.price > entry) || (!isBuy && p.side === 'SSL' && p.price < entry)) {
        candidates.push({
          price: p.price,
          source: p.source,
          label: `Opposing ${p.label}`,
          priority: p.strength >= 4 ? 1 : 3,
        });
      }
    }

    // Inject Auction Profile opposing targets (POC, VAH/VAL, LVNs)
    if (auctionProfile) {
      const profileLvls = [
        { price: auctionProfile.poc, label: 'Session POC', priority: 2 },
        { price: isBuy ? auctionProfile.vah : auctionProfile.val, label: isBuy ? 'Value Area High' : 'Value Area Low', priority: 2 },
        ...(auctionProfile.lvns || []).map((lvn) => ({ price: Number(lvn), label: 'LVN Pocket', priority: 3 })),
      ];
      for (const lvl of profileLvls) {
        if (!Number.isFinite(lvl.price)) continue;
        if ((isBuy && lvl.price > entry) || (!isBuy && lvl.price < entry)) {
          candidates.push({
            price: Number(lvl.price.toFixed(2)),
            source: 'AUCTION_PROFILE',
            label: lvl.label,
            priority: lvl.priority,
          });
        }
      }
    }

    const rrRes = buildDynamicTakeProfits(dir, entry, slRes.stopLoss, candidates, atr14, MIN_RR_FLOOR);
    if (!rrRes.accepted) continue;

    const val = validateSignalTakeProfits({
      direction: dir,
      entry,
      stopLoss: slRes.stopLoss,
      takeProfits: rrRes.takeProfits,
    }, MIN_RR_FLOOR);
    if (!val.valid) continue;

    const bucketSec = Math.floor(lastBar.time / 300_000) * 300;
    emitted.push({
      id: `INST-${tf}-${dir}-${ev.pool.source}-${bucketSec}`,
      symbol: 'XAU/USD',
      direction: dir,
      timeframe: tf,
      status: 'ACTIVE',
      botSource: 'INSTITUTIONAL_SWEEP_BOT',
      botLabel: 'H-F-Signals sp',
      strategy: 'INSTITUTIONAL_SL_SWEEP_RECLAIM',
      strategyKey: 'institutional_sl_sweep_reclaim',
      entry,
      entryZone: [
        Number(Math.min(entry, ev.pool.price).toFixed(2)),
        Number(Math.max(entry, ev.pool.price).toFixed(2)),
      ],
      stopLoss: slRes.stopLoss,
      takeProfits: val.takeProfits,
      minRR: val.minRR,
      maxRR: val.maxRR,
      riskReward: val.riskRewardDisplay,
      riskRewardDisplay: val.riskRewardDisplay,
      _rrValid: true,
      confidence: 78,
      confidence_inst: 84,
      confidence_macro: 72,
      confidence_tech: 76,
      distance_pips: 0,
      createdAt: nowIso,
      invalidationNote: `Close ${isBuy ? 'below' : 'above'} sweep extreme $${ev.sweepExtreme.toFixed(2)} invalidates reclaim`,
      confluences: {
        smc: {
          structure: ev.summary,
          zone: `${ev.pool.label} ($${ev.pool.price.toFixed(2)})`,
          liquidity: `${ev.pool.side} Strength ${ev.pool.strength}/5`,
          bias: isBuy ? 'BULLISH' : 'BEARISH',
        },
        priceAction: {
          pattern: ev.reclaimMode === 'WICK_RECLAIM' ? 'Stop-Hunt Rejection Wick Reclaim' : 'Displacement Reclaim Close',
          keyLevel: `$${ev.pool.price.toFixed(2)}`,
        },
        ema: {
          alignment: 'FLAT',
          note: `H-F-Signals sp SL Sweep Reclaim (${tf})`,
        },
      },
      tags: ['SL SWEEP', ev.pool.label, `1:${val.maxRR}`],
      indicators: { atr14, strategy_key: 'institutional_sl_sweep_reclaim' },
      sweepEvent: ev,
    });
  }

  return emitted;
}
