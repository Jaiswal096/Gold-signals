/**
 * Zero-Lookahead 90-Day Chunked Historical Replay Simulator & Deterministic Gold Regime Generator.
 * Reuses exact core & institutional bot modules (smcEngine, dynamicRR, institutionalOrchestrator,
 * paperExecutionEngine, strategyEvolutionEngine, learningAdvisor, unsupervisedClustering).
 * Strictly isolated from Live 24/7 Fund storage (uses localStorage key `goldusd_paper_replay_state`).
 */

import { analyzeTimeframe, computeATR, toSignalItem } from '../core/smcEngine.mjs';
import { validateSignalTakeProfits, MIN_RR_FLOOR } from '../../utils/dynamicRR.mjs';
import { runInstitutionalMetaOverlay } from '../institutional/institutionalOrchestrator.mjs';
import {
  DEFAULT_PAPER_SETTINGS,
  createInitialCycle,
  runPaperExecutionTick,
} from './paperExecutionEngine.mjs';
import {
  evaluateStrategyLifecycle,
  getDefaultStrategyRegistry,
} from './strategyEvolutionEngine.mjs';
import { runLearningAdvisor, sanitizeOverrideBounds } from './learningAdvisor.mjs';
import { buildPaperFundUiPayload } from './paperFundOrchestrator.mjs';
import { normalizePaperFundState } from './paperStorage.mjs';

export const REPLAY_STATE_LS_KEY = 'goldusd_paper_replay_state';
const CHUNK_BARS = 120;
const DAY_MS = 86_400_000;

/**
 * Mulberry32 deterministic seeded PRNG (zero Math.random).
 */
function createSeededRng(seedInput = 20260901) {
  let a = (Number(seedInput) || 20260901) >>> 0;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic Multi-Regime XAU/USD Historical Fallback Generator.
 * Models Asian compression, London liquidity sweep wicks + reclaims, NY expansions,
 * alternating bull/bear/choppy multi-day macro regimes, and realistic volume profiles.
 */
export function generateDeterministicGoldHistory({
  days = 90,
  timeframe = 'H1',
  basePrice = 3680,
  seed = 20260901,
  endEpochSec = null,
} = {}) {
  const tf = timeframe === 'M15' ? 'M15' : 'H1';
  const stepSec = tf === 'M15' ? 900 : 3600;
  const effectiveDays = tf === 'M15' ? Math.min(60, Number(days) || 60) : Math.min(90, Number(days) || 90);
  const nowSec = endEpochSec != null
    ? Math.floor(Number(endEpochSec) / stepSec) * stepSec
    : Math.floor(Date.now() / (stepSec * 1000)) * stepSec;
  const startSec = nowSec - effectiveDays * 86400;

  const rng = createSeededRng(seed);
  const gauss = () => {
    const u1 = Math.max(1e-6, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const candles = [];
  let price = Number(basePrice) || 3680;
  let dayIdx = 0;
  let lastDateKey = '';

  // Pre-build realistic macro regime phases cycling every ~4-6 trading days
  const regimes = [
    { drift: 0.22, volScale: 1.05, meanRev: 0.08 },   // Bullish institutional leg
    { drift: -0.02, volScale: 0.62, meanRev: 0.34 },  // Low-ATR choppy mean-reversion (tests pruning)
    { drift: -0.25, volScale: 1.25, meanRev: 0.10 },  // Sharp bearish distribution drop
    { drift: 0.08, volScale: 1.45, meanRev: 0.16 },   // High-volatility NY sweep/expansion
  ];

  let anchorMean = price;
  let lastSweptDir = 1;

  for (let ts = startSec; ts <= nowSec; ts += stepSec) {
    const dt = new Date(ts * 1000);
    const utcDay = dt.getUTCDay();
    const utcHour = dt.getUTCHours();

    // Realistic Gold Globex weekend close (Fri 22:00 UTC -> Sun 23:00 UTC)
    if (utcDay === 6) continue;
    if (utcDay === 5 && utcHour >= 22) continue;
    if (utcDay === 0 && utcHour < 22) continue;

    const dateKey = dt.toISOString().slice(0, 10);
    if (dateKey !== lastDateKey) {
      lastDateKey = dateKey;
      dayIdx += 1;
      anchorMean = price * 0.65 + anchorMean * 0.35;
    }

    const regime = regimes[Math.floor(dayIdx / 5) % regimes.length];

    // Intraday Gold session microstructure
    let sessionVol = tf === 'M15' ? 1.85 : 3.6;
    let sessionDrift = 0;
    let volumeBase = tf === 'M15' ? 180 : 620;
    let isLondonSweepHour = false;

    if (utcHour >= 0 && utcHour < 7) {
      // Asian range compression
      sessionVol *= 0.58;
      volumeBase *= 0.55;
      sessionDrift = (anchorMean - price) * 0.06;
    } else if (utcHour >= 7 && utcHour < 12) {
      // London open & stop-hunt raids
      sessionVol *= 1.15;
      volumeBase *= 1.35;
      isLondonSweepHour = utcHour === 8 || utcHour === 9;
    } else if (utcHour >= 12 && utcHour < 17) {
      // NY / London overlap expansion
      sessionVol *= 1.48;
      volumeBase *= 1.85;
      sessionDrift = regime.drift * (tf === 'M15' ? 0.35 : 0.95);
    } else {
      // Late NY / rollover cooldown
      sessionVol *= 0.78;
      volumeBase *= 0.85;
    }

    const stepVol = sessionVol * regime.volScale;
    const reversionPull = (anchorMean - price) * regime.meanRev * (tf === 'M15' ? 0.08 : 0.18);
    const rawDelta = sessionDrift + reversionPull + gauss() * stepVol;

    const open = Number(price.toFixed(2));
    let close = Number(Math.max(1800, open + rawDelta).toFixed(2));

    // Inject periodic London/NY stop-hunt sweep + reclaim candles for realistic institutional dynamics
    let upperWick = Math.abs(gauss()) * stepVol * 0.45 + 0.35;
    let lowerWick = Math.abs(gauss()) * stepVol * 0.45 + 0.35;

    if (isLondonSweepHour && (dt.getUTCMinutes() === 0) && rng() < 0.65) {
      lastSweptDir *= -1;
      if (lastSweptDir > 0) {
        // BSL stop-hunt wick above resistance + bearish reclaim close
        upperWick += stepVol * 1.45;
        close = Number((open - Math.abs(rawDelta) * 0.5 - stepVol * 0.35).toFixed(2));
      } else {
        // SSL stop-hunt wick below support + bullish reclaim close
        lowerWick += stepVol * 1.45;
        close = Number((open + Math.abs(rawDelta) * 0.5 + stepVol * 0.35).toFixed(2));
      }
    }

    const high = Number((Math.max(open, close) + upperWick).toFixed(2));
    const low = Number(Math.max(1750, Math.min(open, close) - lowerWick).toFixed(2));
    const volume = Math.max(40, Math.round(volumeBase * (0.7 + rng() * 0.9)));

    candles.push({ time: ts, open, high, low, close, volume });
    price = close;
  }

  return {
    dataSource: 'SYNTHETIC_GOLD_REGIME',
    provider: 'Gold USD Deterministic Multi-Regime Fallback',
    symbol: 'XAU/USD',
    timeframe: tf,
    barCount: candles.length,
    startIso: candles[0] ? new Date(candles[0].time * 1000).toISOString() : null,
    endIso: candles[candles.length - 1] ? new Date(candles[candles.length - 1].time * 1000).toISOString() : null,
    candles,
  };
}

/**
 * Isolated Replay Storage Helpers (NEVER touches Live 24/7 key `gold_usd_paper_fund_state_v1`).
 */
export function loadReplayState() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(REPLAY_STATE_LS_KEY);
      if (raw) return JSON.parse(raw);
    }
  } catch (_) {}
  return null;
}

export function saveReplayState(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const compact = {
    ...payload,
    // Bound serialized trade journal slices so localStorage never hits quota
    openLiveTrades: Array.isArray(payload.openLiveTrades) ? payload.openLiveTrades.slice(0, 50) : [],
    closedLiveTrades: Array.isArray(payload.closedLiveTrades) ? payload.closedLiveTrades.slice(0, 300) : [],
    shadowTrades: Array.isArray(payload.shadowTrades) ? payload.shadowTrades.slice(0, 350) : [],
  };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(REPLAY_STATE_LS_KEY, JSON.stringify(compact));
    }
  } catch (_) {}
  return compact;
}

export function clearReplayState() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(REPLAY_STATE_LS_KEY);
    }
  } catch (_) {}
}

/**
 * Apply bounded SL ATR buffer delta override onto a candidate signal safely without violating >= 2.0R.
 */
function applySlAtrBufferToSignal(sig, overridesMap, atr14) {
  const stratOv = sanitizeOverrideBounds(overridesMap?.[sig.strategyKey] || {});
  const globalOv = sanitizeOverrideBounds(overridesMap?.ALL_BOTS || {});
  const slDelta = Math.max(stratOv.slAtrBufferDelta || 0, globalOv.slAtrBufferDelta || 0);
  if (slDelta <= 0) return sig;

  const isBuy = sig.direction === 'BUY';
  const widener = Number((slDelta * Math.max(1.0, atr14)).toFixed(2));
  const nextSl = Number((isBuy ? Number(sig.stopLoss) - widener : Number(sig.stopLoss) + widener).toFixed(2));
  const val = validateSignalTakeProfits(
    {
      direction: sig.direction,
      entry: Number(sig.entry),
      stopLoss: nextSl,
      takeProfits: sig.takeProfits || [],
    },
    Math.max(MIN_RR_FLOOR, stratOv.minRRFloor || 2.0, globalOv.minRRFloor || 2.0)
  );
  if (!val.valid) return sig;
  return {
    ...sig,
    stopLoss: nextSl,
    takeProfits: val.takeProfits,
    minRR: val.minRR,
    maxRR: val.maxRR,
    riskReward: val.riskRewardDisplay,
    riskRewardDisplay: val.riskRewardDisplay,
  };
}

/**
 * Normalize raw candles cleanly for replay consumption (ascending UTC seconds).
 */
function normalizeReplayCandles(raw = []) {
  if (!Array.isArray(raw)) return [];
  const map = new Map();
  for (const c of raw) {
    const tRaw = Number(c?.time);
    const o = Number(c?.open);
    const h = Number(c?.high);
    const l = Number(c?.low);
    const cl = Number(c?.close);
    if (!Number.isFinite(tRaw) || tRaw <= 0) continue;
    if (![o, h, l, cl].every((v) => Number.isFinite(v) && v > 0)) continue;
    const tSec = tRaw > 1e12 ? Math.floor(tRaw / 1000) : Math.floor(tRaw);
    map.set(tSec, {
      time: tSec,
      open: Number(o.toFixed(2)),
      high: Number(Math.max(h, o, cl).toFixed(2)),
      low: Number(Math.min(l, o, cl).toFixed(2)),
      close: Number(cl.toFixed(2)),
      volume: Number.isFinite(Number(c?.volume)) && Number(c.volume) > 0 ? Number(c.volume) : 100,
    });
  }
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

/**
 * Zero-Lookahead Chunked Bar-by-Bar 30/60/90-Day Replay Engine.
 */
export async function runHistoricalReplay({
  candles: rawCandles = [],
  config = {},
  dataSource = 'REAL_MARKET_HISTORY',
  provider = 'Market History',
  onProgress = null,
  signal = null,
} = {}) {
  const cfg = {
    days: [30, 60, 90].includes(Number(config.days)) ? Number(config.days) : 90,
    timeframe: config.timeframe === 'M15' ? 'M15' : 'H1',
    startingBalance: Number(config.startingBalance) > 0 ? Number(config.startingBalance) : 10000,
    baseRiskPct: Number(config.baseRiskPct) > 0 ? Math.min(3.0, Math.max(0.5, Number(config.baseRiskPct))) : 1.0,
    governanceMode: config.governanceMode === 'SUPERVISED_APPROVAL' ? 'SUPERVISED_APPROVAL' : 'AUTONOMOUS',
    enableAutoRenewalLoop: config.enableAutoRenewalLoop !== false,
  };

  let candles = normalizeReplayCandles(rawCandles);
  if (candles.length < 220) {
    const fallback = generateDeterministicGoldHistory({
      days: cfg.days,
      timeframe: cfg.timeframe,
    });
    candles = fallback.candles;
    dataSource = fallback.dataSource;
    provider = fallback.provider;
  }

  // Apply days filter cleanly while keeping +200 warmup bars beforehand when possible
  const warmupBars = Math.min(200, Math.max(40, Math.floor(candles.length * 0.2)));
  const lastSec = candles[candles.length - 1].time;
  const targetStartSec = lastSec - cfg.days * 86400;
  let firstEvalIdx = candles.findIndex((c) => c.time >= targetStartSec);
  if (firstEvalIdx < warmupBars) firstEvalIdx = warmupBars;
  if (firstEvalIdx >= candles.length - 5) firstEvalIdx = Math.min(warmupBars, candles.length - 10);

  const startBarIso = new Date(candles[firstEvalIdx].time * 1000).toISOString();
  const isAutonomous = cfg.governanceMode === 'AUTONOMOUS';

  const settings = {
    ...DEFAULT_PAPER_SETTINGS,
    starting_capital_usd: cfg.startingBalance,
    base_risk_pct: cfg.baseRiskPct,
    max_concurrent_trades: 3,
    blowup_equity_threshold_usd: cfg.enableAutoRenewalLoop ? Math.round(cfg.startingBalance * 0.1) : -1e9,
    evaluation_window_days: cfg.days === 30 || cfg.days === 60 || cfg.days === 90 ? cfg.days : 90,
    min_trades_before_pruning: 25,
    governance_mode: cfg.governanceMode,
    auto_apply_tuning_overrides: isAutonomous,
  };

  let activeCycle = createInitialCycle(1, cfg.startingBalance, startBarIso);
  const archivedCycles = [];
  let executionTrades = []; // Open trades + current active cycle live trades ONLY (O(1) fast grading)
  const archivedClosedTrades = []; // Completed shadow trades & closed trades from archived cycles
  let governance = getDefaultStrategyRegistry(startBarIso);
  // In Static Baseline (SUPERVISED_APPROVAL), keep all bots enabled equally without pruning
  const staticBaselineGov = getDefaultStrategyRegistry(startBarIso);
  let proposals = [];
  let overrides = {};
  let clusterModel = {
    status: 'COLLECTING',
    sampleCount: 0,
    requiredSamples: 32,
    stats: null,
    clusters: [],
    toxicClusterIds: [],
  };

  let blowUpsSoFar = 0;
  let lastDayKey = '';
  let lastLearningIso = null;
  let lastClusterClosedCount = 0;
  const lastSignalBarByKeyDir = new Map();
  const cooldownBars = cfg.timeframe === 'M15' ? 12 : 4;
  const totalEvalBars = Math.max(1, candles.length - firstEvalIdx);
  const startedWallMs = Date.now();
  let aborted = false;

  const getAllTrades = () => [...archivedClosedTrades, ...executionTrades];

  for (let t = firstEvalIdx; t < candles.length; t++) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }

    const curBar = candles[t];
    const barMs = curBar.time * 1000;
    const barIso = new Date(barMs).toISOString();
    const dayKey = barIso.slice(0, 10);

    // Warmup lookback window: STRICTLY candles[0..t], NEVER inspects t+1
    const windowStart = Math.max(0, t - 220);
    const windowCandles = candles.slice(windowStart, t + 1);
    const atr14 = computeATR(windowCandles, 14);

    // Daily UTC Boundary Pass: Strategy Evolution Lifecycle + Supervised/Unsupervised ML Advisor
    if (lastDayKey && dayKey !== lastDayKey) {
      const allTradesSnapshot = getAllTrades();
      const closedCountNow = allTradesSnapshot.filter((tr) => tr.status !== 'OPEN').length;
      if (closedCountNow > 0) {
        governance = evaluateStrategyLifecycle({
          existingGovernance: governance,
          allTrades: allTradesSnapshot,
          settings,
          nowMs: barMs,
        });

        // Re-run full K-Means + Supervised Advisor whenever >= 12 new closed trades arrive (or first >= 20/32 milestones)
        const shouldClusterRefresh =
          closedCountNow - lastClusterClosedCount >= 12 ||
          (lastClusterClosedCount < 32 && closedCountNow >= 32) ||
          proposals.length === 0;

        if (shouldClusterRefresh) {
          lastClusterClosedCount = closedCountNow;
          const learnRes = runLearningAdvisor({
            allTrades: allTradesSnapshot,
            existingProposals: proposals,
            overridesMap: overrides,
            settings,
            nowMs: barMs,
          });
          proposals = learnRes.proposals;
          if (isAutonomous) {
            overrides = learnRes.overridesMap;
          }
          clusterModel = {
            status: learnRes.clusterModel.status,
            sampleCount: learnRes.clusterModel.sampleCount,
            requiredSamples: learnRes.clusterModel.requiredSamples,
            stats: learnRes.clusterModel.stats,
            clusters: learnRes.clusterModel.clusters,
            toxicClusterIds: learnRes.clusterModel.toxicClusterIds,
          };
          lastLearningIso = barIso;
        }
      }
    }
    lastDayKey = dayKey;

    // Emit Core Bots (SMC/FVG/PA/EMA) + H-F-Signals sp Overlay ONLY from candles[0..t]
    const coreAnalysis = analyzeTimeframe(cfg.timeframe, windowCandles, curBar.close, null, barIso, { liveOnly: true });
    const coreActiveSignals = (coreAnalysis.liveSignals || []).map(toSignalItem);

    const overlayRes = await runInstitutionalMetaOverlay({
      coreSignals: coreActiveSignals,
      candles: windowCandles,
      timeframe: cfg.timeframe,
      mode: 'ENRICH_AND_MERGE',
      nowDate: new Date(barMs),
    });

    // Deduplicate dense multi-bar persistence using realistic bar cooldown per (strategyKey, direction)
    const activeOverridesForExec = isAutonomous ? overrides : {};
    const govForExec = isAutonomous ? governance : staticBaselineGov;

    const candidateSignals = [];
    for (const s of overlayRes.signals || []) {
      if (String(s.status || '').toUpperCase() !== 'ACTIVE') continue;
      const cdKey = `${s.strategyKey}::${s.direction}`;
      const prevBar = lastSignalBarByKeyDir.get(cdKey);
      if (prevBar != null && t - prevBar < cooldownBars) continue;
      lastSignalBarByKeyDir.set(cdKey, t);

      const tunedSig = isAutonomous
        ? applySlAtrBufferToSignal(s, activeOverridesForExec, atr14)
        : s;
      candidateSignals.push({
        ...tunedSig,
        id: `RPL-${s.id}-B${curBar.time}`,
        createdAt: barIso,
      });
    }

    // Dual-Track Execution on single current bar `[curBar]` ONLY (zero lookahead, never re-grades prior bars)
    const tickRes = runPaperExecutionTick({
      activeCycle,
      trades: executionTrades,
      signals: candidateSignals,
      candles: [curBar],
      spotPrice: curBar.close,
      governanceList: govForExec,
      overridesMap: activeOverridesForExec,
      settings,
      telemetry: {
        vwap: overlayRes.telemetry?.vwap ?? null,
        stdDev: atr14,
        atr14,
        cotRegime: 'NEUTRAL',
      },
      clusterModel: clusterModel.status === 'READY' ? clusterModel : null,
      nowMs: barMs,
    });

    activeCycle = tickRes.activeCycle;

    // Partition closed shadow trades & prior-cycle trades into archivedClosedTrades to keep per-bar tick O(1)
    const nextExecTrades = [];
    for (const tr of tickRes.trades) {
      if (tr.status !== 'OPEN' && (tr.track === 'SHADOW_AUDIT' || tr.cycle_id !== activeCycle.id)) {
        archivedClosedTrades.push(tr);
      } else {
        nextExecTrades.push(tr);
      }
    }
    executionTrades = nextExecTrades;

    if (tickRes.blownCycleArchive) {
      archivedCycles.unshift(tickRes.blownCycleArchive);
      blowUpsSoFar += 1;
      governance = evaluateStrategyLifecycle({
        existingGovernance: governance,
        allTrades: getAllTrades(),
        settings,
        blowupCulpritKeys: tickRes.blowupCulpritKeys,
        nowMs: barMs,
      });
    }

    // Chunked cooperative yield every 120 bars so UI remains 60fps responsive
    const processed = t - firstEvalIdx + 1;
    if (processed % CHUNK_BARS === 0 || t === candles.length - 1) {
      if (typeof onProgress === 'function') {
        onProgress({
          currentBar: processed,
          totalBars: totalEvalBars,
          percent: Math.min(100, Math.round((processed / totalEvalBars) * 100)),
          simulatedDateIso: barIso,
          activeCycleNumber: activeCycle.cycle_number,
          blowUpsSoFar,
          totalTradesSoFar: archivedClosedTrades.length + executionTrades.length,
          currentEquity: activeCycle.current_equity,
        });
      }
      if (t < candles.length - 1) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  // Final End-of-Replay Evolution & ML Evaluation Pass
  const endBar = candles[candles.length - 1];
  const endMs = endBar.time * 1000;
  const endIso = new Date(endMs).toISOString();
  const trades = getAllTrades();

  governance = evaluateStrategyLifecycle({
    existingGovernance: governance,
    allTrades: trades,
    settings,
    nowMs: endMs,
  });

  const finalLearn = runLearningAdvisor({
    allTrades: trades,
    existingProposals: proposals,
    overridesMap: overrides,
    settings,
    nowMs: endMs,
  });
  proposals = finalLearn.proposals;
  if (isAutonomous) overrides = finalLearn.overridesMap;
  clusterModel = {
    status: finalLearn.clusterModel.status,
    sampleCount: finalLearn.clusterModel.sampleCount,
    requiredSamples: finalLearn.clusterModel.requiredSamples,
    stats: finalLearn.clusterModel.stats,
    clusters: finalLearn.clusterModel.clusters,
    toxicClusterIds: finalLearn.clusterModel.toxicClusterIds,
  };
  lastLearningIso = endIso;

  const finalState = normalizePaperFundState(
    {
      version: 1,
      settings,
      cycles: [activeCycle, ...archivedCycles],
      trades,
      governance,
      proposals,
      overrides,
      clusterModel,
      lastTickAt: endIso,
      lastLearningAt: lastLearningIso,
    },
    endMs
  );

  // Project onto the exact UI payload contract using endMs as reference clock so all 90-day trades stay in window
  const uiView = buildPaperFundUiPayload(finalState, cfg.days, endMs);

  const replayResult = {
    ...uiView,
    isReplay: true,
    aborted,
    persistence_backend: 'replay_sandbox',
    replayMeta: {
      days: cfg.days,
      timeframe: cfg.timeframe,
      governanceMode: cfg.governanceMode,
      dataSource,
      provider,
      barsProcessed: totalEvalBars,
      warmupBars: firstEvalIdx,
      startIso: startBarIso,
      endIso,
      durationMs: Date.now() - startedWallMs,
      executedAtIso: new Date().toISOString(),
    },
  };

  if (!aborted) {
    saveReplayState(replayResult);
  }

  return replayResult;
}
