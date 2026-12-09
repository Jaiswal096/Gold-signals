-- =====================================================================
-- Gold USD — Autonomous $10,000 Paper-Fund Evaluator & Evolution Schema
-- Additive migration: zero alterations to existing core signal tables.
-- =====================================================================

-- 1. Paper Account Cycles ($10,000 starting equity, preserved forever on blow-up)
CREATE TABLE IF NOT EXISTS public.paper_cycles (
  id TEXT PRIMARY KEY,
  cycle_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'BLOWN', 'COMPLETED_MILESTONE')),
  starting_balance NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  current_balance NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  current_equity NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  peak_equity NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  max_drawdown_pct NUMERIC(6, 2) NOT NULL DEFAULT 0.00,
  total_trades INTEGER NOT NULL DEFAULT 0,
  win_count INTEGER NOT NULL DEFAULT 0,
  loss_count INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  blowup_reason TEXT,
  blowup_culprit_strategies JSONB NOT NULL DEFAULT '[]'::jsonb,
  top_winning_strategies JSONB NOT NULL DEFAULT '[]'::jsonb,
  equity_curve JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_paper_cycles_number
  ON public.paper_cycles (cycle_number DESC);

-- 2. Dual-Track Execution Journal + Shadow Ledger (ML Feature Telemetry)
CREATE TABLE IF NOT EXISTS public.paper_trades (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES public.paper_cycles(id) ON DELETE CASCADE,
  signal_id TEXT NOT NULL,
  track TEXT NOT NULL CHECK (track IN ('LIVE_PAPER_FUND', 'SHADOW_AUDIT')),
  bot_source TEXT NOT NULL,
  strategy_key TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('BUY', 'SELL')),
  status TEXT NOT NULL CHECK (
    status IN ('OPEN', 'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'SL_HIT', 'EXPIRED', 'LIQUIDATED')
  ),
  entry_price NUMERIC(10, 2) NOT NULL,
  stop_loss NUMERIC(10, 2) NOT NULL,
  tp1 NUMERIC(10, 2) NOT NULL,
  tp2 NUMERIC(10, 2),
  tp3 NUMERIC(10, 2),
  exit_price NUMERIC(10, 2),
  lot_size NUMERIC(8, 2) NOT NULL,
  risk_usd NUMERIC(12, 2) NOT NULL,
  spread_cost_usd NUMERIC(10, 2) NOT NULL DEFAULT 0,
  commission_usd NUMERIC(10, 2) NOT NULL DEFAULT 0,
  gross_pnl_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  net_pnl_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  realized_r NUMERIC(8, 3) NOT NULL DEFAULT 0,
  mfe_r NUMERIC(8, 3) NOT NULL DEFAULT 0,
  mae_r NUMERIC(8, 3) NOT NULL DEFAULT 0,
  confidence_at_entry INTEGER NOT NULL DEFAULT 75,
  session_tag TEXT NOT NULL DEFAULT 'ASIAN',
  hour_utc INTEGER NOT NULL DEFAULT 0,
  atr14_at_entry NUMERIC(8, 2) NOT NULL DEFAULT 3.00,
  sl_atr_ratio NUMERIC(8, 3) NOT NULL DEFAULT 1.000,
  vwap_zscore_at_entry NUMERIC(8, 3) NOT NULL DEFAULT 0.000,
  ema_spread_at_entry NUMERIC(8, 3) NOT NULL DEFAULT 0.000,
  body_wick_ratio NUMERIC(8, 3) NOT NULL DEFAULT 0.500,
  cot_regime_at_entry TEXT DEFAULT 'NEUTRAL',
  sweep_detected BOOLEAN NOT NULL DEFAULT FALSE,
  cluster_id INTEGER,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  UNIQUE (signal_id, track)
);

CREATE INDEX IF NOT EXISTS idx_paper_trades_cycle_track
  ON public.paper_trades (cycle_id, track, opened_at DESC);

CREATE INDEX IF NOT EXISTS idx_paper_trades_strategy
  ON public.paper_trades (strategy_key, status, closed_at DESC);

-- 3. Strategy Lifecycle State Machine & Multi-Armed Bandit Weights
CREATE TABLE IF NOT EXISTS public.strategy_governance (
  strategy_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL CHECK (
    lifecycle_state IN ('ACTIVE', 'PROBATION', 'MUTED_FROM_LIVE', 'RETIRED')
  ) DEFAULT 'ACTIVE',
  bandit_weight NUMERIC(6, 4) NOT NULL DEFAULT 0.1429,
  ucb_score NUMERIC(8, 4) NOT NULL DEFAULT 0.0000,
  rolling_30d_trades INTEGER NOT NULL DEFAULT 0,
  rolling_90d_trades INTEGER NOT NULL DEFAULT 0,
  win_rate_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  expectancy_r NUMERIC(8, 3) NOT NULL DEFAULT 0,
  profit_factor NUMERIC(8, 2) NOT NULL DEFAULT 1.00,
  sl_hit_rate_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  current_loss_streak INTEGER NOT NULL DEFAULT 0,
  net_pnl_usd NUMERIC(12, 2) NOT NULL DEFAULT 0,
  blowup_involvement_count INTEGER NOT NULL DEFAULT 0,
  auto_decision_reason TEXT,
  last_evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  manual_override TEXT NOT NULL CHECK (
    manual_override IN ('NONE', 'FORCE_KEEP', 'FORCE_REMOVE')
  ) DEFAULT 'NONE',
  session_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  avg_mfe_r NUMERIC(8, 3) NOT NULL DEFAULT 0,
  avg_mae_r NUMERIC(8, 3) NOT NULL DEFAULT 0
);

-- 4. Supervised + Unsupervised Tuning Proposals & Active Overrides
CREATE TABLE IF NOT EXISTS public.bot_tuning_proposals (
  id TEXT PRIMARY KEY,
  target_strategy_key TEXT NOT NULL,
  learning_type TEXT NOT NULL CHECK (
    learning_type IN ('SUPERVISED_MFE_MAE', 'SUPERVISED_SESSION_SLICE', 'UNSUPERVISED_REGIME_CLUSTER')
  ),
  severity TEXT NOT NULL CHECK (severity IN ('HIGH', 'MEDIUM', 'LOW')),
  sample_size INTEGER NOT NULL DEFAULT 0,
  evidence_summary TEXT NOT NULL,
  parameter_key TEXT NOT NULL CHECK (
    parameter_key IN ('slAtrBufferDelta', 'breakevenAtR', 'minConfidenceFloor', 'blockedSessions', 'blockedClusters', 'minRRFloor')
  ),
  current_value JSONB,
  proposed_value JSONB,
  expected_accuracy_lift_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (
    status IN ('PENDING', 'AUTO_APPLIED', 'APPROVED', 'REJECTED', 'ROLLED_BACK')
  ) DEFAULT 'PENDING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.bot_tuning_overrides (
  strategy_key TEXT PRIMARY KEY,
  sl_atr_buffer_delta NUMERIC(5, 2) NOT NULL DEFAULT 0.00,
  breakeven_at_r NUMERIC(5, 2),
  min_confidence_floor INTEGER,
  blocked_sessions JSONB NOT NULL DEFAULT '[]'::jsonb,
  blocked_clusters JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_rr_floor NUMERIC(4, 2) NOT NULL DEFAULT 2.00,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Singleton Governance Settings
CREATE TABLE IF NOT EXISTS public.paper_fund_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  starting_capital_usd NUMERIC(12, 2) NOT NULL DEFAULT 10000.00,
  base_risk_pct NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
  max_concurrent_trades INTEGER NOT NULL DEFAULT 3,
  blowup_equity_threshold_usd NUMERIC(12, 2) NOT NULL DEFAULT 1000.00,
  evaluation_window_days INTEGER NOT NULL DEFAULT 30,
  min_trades_before_pruning INTEGER NOT NULL DEFAULT 25,
  governance_mode TEXT NOT NULL CHECK (governance_mode IN ('AUTONOMOUS', 'SUPERVISED_APPROVAL')) DEFAULT 'SUPERVISED_APPROVAL',
  auto_apply_tuning_overrides BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.paper_fund_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
