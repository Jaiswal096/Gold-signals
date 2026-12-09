/**
 * Netlify Function v2: GET & POST /api/paper-fund
 * Synchronous HTTP API serving active cycle, equity curve, cycle archive, strategy governance,
 * supervised/unsupervised tuning proposals, open/closed/shadow journal, and user actions.
 */

import { SupabasePaperStore, fetchServerLiveInputsForPaperFund } from './lib/paper-supabase-store.mjs';
import {
  buildPaperFundUiPayload,
  handlePaperFundAction,
  runPaperFundTick,
} from '../../src/bots/paperFund/paperFundOrchestrator.mjs';

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'CDN-Cache-Control': 'no-store',
};

const VALID_ACTIONS = new Set([
  'RUN_TICK_NOW',
  'APPLY_PROPOSAL',
  'REJECT_PROPOSAL',
  'ROLLBACK_PROPOSAL',
  'IMPORT_REPLAY_PROPOSALS',
  'SET_STRATEGY_OVERRIDE',
  'UPDATE_SETTINGS',
  'MANUAL_RESET_10K',
]);

export default async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: HEADERS });
  }

  const store = new SupabasePaperStore();
  const url = new URL(req.url);
  const rawWin = url.searchParams.get('window');
  const windowDays = rawWin != null && [0, 30, 60, 90].includes(Number(rawWin)) ? Number(rawWin) : null;

  try {
    if (req.method === 'GET') {
      const { state, backend } = await store.load();
      let current = state;

      // Keep server state fresh on read if backend is configured and stale > 120s (fail-open bounded 5s)
      const lastTickMs = current.lastTickAt ? Date.parse(current.lastTickAt) : 0;
      const isStale = !lastTickMs || Date.now() - lastTickMs > 120_000 || current.trades.length === 0;
      if (backend !== 'unconfigured' && isStale) {
        try {
          const liveInputs = await Promise.race([
            fetchServerLiveInputsForPaperFund(),
            new Promise((resolve) => setTimeout(() => resolve({ ok: false }), 5000)),
          ]) as Record<string, any>;

          if (liveInputs?.ok && (liveInputs.signals?.length || liveInputs.candles?.length)) {
            current = runPaperFundTick({
              state: current,
              signals: liveInputs.signals,
              candles: liveInputs.candles,
              spotPrice: liveInputs.spotPrice,
              telemetry: liveInputs.telemetry,
              forceLearning: current.proposals.length === 0,
              nowMs: Date.now(),
            });
            await store.save(current, backend).catch(() => {});
          }
        } catch {
          // Fail-open cleanly
        }
      }

      const view = buildPaperFundUiPayload(current, windowDays);
      return Response.json(
        {
          ...view,
          persistence_backend: backend,
        },
        { status: 200, headers: HEADERS }
      );
    }

    if (req.method === 'POST') {
      const body = await req.json().catch(() => ({})) as Record<string, any>;
      const action = String(body.action || '').trim().toUpperCase();
      if (!VALID_ACTIONS.has(action)) {
        return Response.json(
          { error: 'INVALID_ACTION', detail: `Unsupported action: ${action}` },
          { status: 400, headers: HEADERS }
        );
      }

      const loaded = await store.load();
      let baseState = loaded.state;
      if (loaded.backend === 'unconfigured' && body.clientState) {
        baseState = body.clientState;
      }

      let liveInputs: Record<string, any> = { signals: [], candles: [], spotPrice: null, telemetry: {} };
      if (action === 'RUN_TICK_NOW' || action === 'MANUAL_RESET_10K') {
        liveInputs = await fetchServerLiveInputsForPaperFund().catch(() => liveInputs);
      }

      const nextState = handlePaperFundAction({
        state: baseState,
        action,
        payload: body.payload || body,
        signals: liveInputs.signals || [],
        candles: liveInputs.candles || [],
        spotPrice: liveInputs.spotPrice ?? null,
        telemetry: liveInputs.telemetry || {},
        nowMs: Date.now(),
      });

      if (loaded.backend !== 'unconfigured') {
        await store.save(nextState, loaded.backend).catch(() => {});
      }

      const view = buildPaperFundUiPayload(nextState, windowDays);
      return Response.json(
        {
          ...view,
          persistence_backend: loaded.backend,
          action_applied: action,
        },
        { status: 200, headers: HEADERS }
      );
    }

    return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: HEADERS });
  } catch (err: unknown) {
    return Response.json(
      {
        error: 'PAPER_FUND_API_ERROR',
        detail: err instanceof Error ? err.message : 'Unexpected API failure',
      },
      { status: 500, headers: HEADERS }
    );
  }
};

export const config = {
  path: '/api/paper-fund',
};
