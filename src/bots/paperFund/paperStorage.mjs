/**
 * Paper Fund Storage Adapter Pattern
 * Provides LocalPaperStore (localStorage + in-memory fallback) and canonical state factory
 * so client-side simulation and serverless endpoints share 100% identical state structures.
 */

import { createInitialCycle, DEFAULT_PAPER_SETTINGS } from './paperExecutionEngine.mjs';
import { getDefaultStrategyRegistry } from './strategyEvolutionEngine.mjs';

export const PAPER_FUND_LS_KEY = 'gold_usd_paper_fund_state_v1';

export function createInitialPaperFundState(nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const initialCycle = createInitialCycle(1, DEFAULT_PAPER_SETTINGS.starting_capital_usd, nowIso);
  return {
    version: 1,
    settings: { ...DEFAULT_PAPER_SETTINGS },
    cycles: [initialCycle],
    trades: [],
    governance: getDefaultStrategyRegistry(nowIso),
    proposals: [],
    overrides: {},
    clusterModel: {
      status: 'COLLECTING',
      sampleCount: 0,
      requiredSamples: 32,
      stats: null,
      clusters: [],
      toxicClusterIds: [],
    },
    lastTickAt: nowIso,
    lastLearningAt: null,
  };
}

export function normalizePaperFundState(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return createInitialPaperFundState(nowMs);
  const base = createInitialPaperFundState(nowMs);
  const cycles = Array.isArray(raw.cycles) && raw.cycles.length > 0 ? raw.cycles : base.cycles;
  const activeCount = cycles.filter((c) => c.status === 'ACTIVE').length;
  if (activeCount === 0) {
    const maxNum = Math.max(...cycles.map((c) => Number(c.cycle_number || 1)));
    cycles.unshift(createInitialCycle(maxNum + 1, raw.settings?.starting_capital_usd ?? 10000, new Date(nowMs).toISOString()));
  }

  return {
    version: 1,
    settings: { ...DEFAULT_PAPER_SETTINGS, ...(raw.settings || {}) },
    cycles,
    trades: Array.isArray(raw.trades) ? raw.trades : [],
    governance: Array.isArray(raw.governance) && raw.governance.length > 0 ? raw.governance : base.governance,
    proposals: Array.isArray(raw.proposals) ? raw.proposals : [],
    overrides: raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {},
    clusterModel: raw.clusterModel && typeof raw.clusterModel === 'object' ? raw.clusterModel : base.clusterModel,
    lastTickAt: raw.lastTickAt || base.lastTickAt,
    lastLearningAt: raw.lastLearningAt || null,
  };
}

export class LocalPaperStore {
  constructor(storageKey = PAPER_FUND_LS_KEY) {
    this.storageKey = storageKey;
    this.memFallback = null;
  }

  load() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed = JSON.parse(raw);
          this.memFallback = normalizePaperFundState(parsed);
          return this.memFallback;
        }
      }
    } catch (_) {}
    if (!this.memFallback) {
      this.memFallback = createInitialPaperFundState();
    }
    return this.memFallback;
  }

  save(state) {
    const norm = normalizePaperFundState(state);
    this.memFallback = norm;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.storageKey, JSON.stringify(norm));
      }
    } catch (_) {}
    return norm;
  }
}
