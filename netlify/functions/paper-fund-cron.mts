/**
 * Netlify Scheduled Function v2: paper-fund-cron
 * Runs every 5 minutes in UTC (strictly < 30s Netlify timeout):
 *   1. Loads live M5 OHLCV candles & core/H-F-Signals sp signals
 *   2. Executes Paper Fund Dual-Track evaluation, MFE/MAE grading & $10k blow-up auto-renewal
 *   3. Runs Strategy Lifecycle Evolution & Supervised/Unsupervised Advisor hourly or on close
 */

import { SupabasePaperStore, fetchServerLiveInputsForPaperFund } from './lib/paper-supabase-store.mjs';
import { runPaperFundTick } from '../../src/bots/paperFund/paperFundOrchestrator.mjs';
import { cleanupExpiredUserPositions } from './user-positions.mts';

export const config = {
  schedule: '*/5 * * * *',
};

export default async () => {
  const startedAt = Date.now();
  try {
    const store = new SupabasePaperStore();
    const [{ state, backend }, liveInputs] = await Promise.all([
      store.load(),
      fetchServerLiveInputsForPaperFund(),
      cleanupExpiredUserPositions().catch(() => null),
    ]);

    if (backend === 'unconfigured') {
      return Response.json({
        ok: true,
        skipped: true,
        reason: 'SUPABASE_NOT_CONFIGURED (client LocalPaperStore handles standalone evaluation)',
        durationMs: Date.now() - startedAt,
      });
    }

    const nextState = runPaperFundTick({
      state,
      signals: liveInputs.signals,
      candles: liveInputs.candles,
      spotPrice: liveInputs.spotPrice,
      telemetry: liveInputs.telemetry,
      forceLearning: false,
      nowMs: Date.now(),
    });

    const saved = await store.save(nextState, backend);
    const activeCycle = nextState.cycles.find((c) => c.status === 'ACTIVE') || nextState.cycles[0];

    return Response.json({
      ok: true,
      backend: saved.backend,
      saved: saved.saved,
      cycle_number: activeCycle?.cycle_number ?? 1,
      equity: activeCycle?.current_equity ?? 10000,
      trades_count: nextState.trades.length,
      proposals_count: nextState.proposals.length,
      durationMs: Date.now() - startedAt,
    });
  } catch (err: unknown) {
    return Response.json(
      {
        error: 'PAPER_FUND_CRON_ERROR',
        detail: err instanceof Error ? err.message : 'Unexpected cron error',
        durationMs: Date.now() - startedAt,
      },
      { status: 500 }
    );
  }
};
