-- =====================================================================
-- Gold USD — Autonomous $10,000 Paper-Fund Evaluator & Evolution Schema
-- Additive migration: zero alterations to existing core signal tables.
-- =====================================================================

-- 1. $10,000 Paper Account Cycles (Append-Only Blow-Up & Renewal History)
create table if not exists public.paper_cycles (
  id uuid primary key default gen_random_uuid(),
  cycle_number integer not null unique,
  status text not null check (status in ('ACTIVE', 'BLOWN', 'COMPLETED_MILESTONE')),
  starting_balance numeric(14,2) not null default 10000.00,
  current_balance numeric(14,2) not null default 10000.00,
  current_equity numeric(14,2) not null default 10000.00,
  peak_equity numeric(14,2) not null default 10000.00,
  max_drawdown_pct numeric(6,2) not null default 0.00,
  total_trades integer not null default 0,
  win_count integer not null default 0,
  loss_count integer not null default 0,
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  blowup_reason text,
  blowup_culprit_strategies jsonb not null default '[]'::jsonb,
  top_winning_strategies jsonb not null default '[]'::jsonb
);

-- 2. Dual-Track Execution Journal (Live $10K Paper Fund + Unbiased Shadow Audit)
create table if not exists public.paper_trades (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid references public.paper_cycles(id) on delete cascade,
  signal_id text not null,
  track text not null check (track in ('LIVE_PAPER_FUND', 'SHADOW_AUDIT')),
  bot_source text not null,
  strategy_key text not null,
  timeframe text not null,
  direction text not null check (direction in ('BUY', 'SELL')),
  status text not null check (status in ('OPEN', 'TP1_HIT', 'TP2_HIT', 'TP3_HIT', 'SL_HIT', 'EXPIRED', 'LIQUIDATED')),
  entry_price numeric(12,2) not null,
  stop_loss numeric(12,2) not null,
  tp1 numeric(12,2),
  tp2 numeric(12,2),
  tp3 numeric(12,2),
  exit_price numeric(12,2),
  lot_size numeric(8,2) not null default 0.01,
  risk_usd numeric(12,2) not null default 100.00,
  spread_cost_usd numeric(10,2) not null default 0.00,
  commission_usd numeric(10,2) not null default 0.00,
  gross_pnl_usd numeric(12,2) not null default 0.00,
  net_pnl_usd numeric(12,2) not null default 0.00,
  realized_r numeric(8,3) not null default 0.000,
  mfe_r numeric(8,3) not null default 0.000,
  mae_r numeric(8,3) not null default 0.000,
  confidence_at_entry numeric(5,2),
  session_tag text,
  hour_utc integer,
  atr14_at_entry numeric(10,4),
  sl_atr_ratio numeric(8,3),
  vwap_zscore_at_entry numeric(8,3),
  ema_spread_at_entry numeric(10,4),
  body_wick_ratio numeric(8,3),
  cot_regime_at_entry text,
  sweep_detected boolean not null default false,
  cluster_id integer,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  unique (signal_id, track)
);

create index if not exists idx_paper_trades_status on public.paper_trades(status);
create index if not exists idx_paper_trades_strategy_closed on public.paper_trades(strategy_key, closed_at desc);

-- 3. Strategy Lifecycle & Multi-Armed Bandit Governance
create table if not exists public.strategy_governance (
  strategy_key text primary key,
  display_name text not null,
  lifecycle_state text not null default 'ACTIVE' check (lifecycle_state in ('ACTIVE', 'PROBATION', 'MUTED_FROM_LIVE', 'RETIRED')),
  bandit_weight numeric(6,4) not null default 0.2000,
  ucb_score numeric(10,4) not null default 0.0000,
  rolling_30d_trades integer not null default 0,
  rolling_90d_trades integer not null default 0,
  win_rate_pct numeric(6,2) not null default 0.00,
  expectancy_r numeric(8,3) not null default 0.000,
  profit_factor numeric(8,3) not null default 0.000,
  sl_hit_rate_pct numeric(6,2) not null default 0.00,
  current_loss_streak integer not null default 0,
  net_pnl_usd numeric(14,2) not null default 0.00,
  blowup_involvement_count integer not null default 0,
  auto_decision_reason text,
  manual_override text not null default 'NONE' check (manual_override in ('NONE', 'FORCE_KEEP', 'FORCE_REMOVE')),
  last_evaluated_at timestamptz not null default now()
);

-- 4. Supervised + Unsupervised Tuning Proposals & Active Overrides
create table if not exists public.bot_tuning_proposals (
  id uuid primary key default gen_random_uuid(),
  target_strategy_key text not null,
  learning_type text not null check (learning_type in ('SUPERVISED_MFE_MAE', 'SUPERVISED_SESSION_SLICE', 'UNSUPERVISED_REGIME_CLUSTER')),
  severity text not null check (severity in ('HIGH', 'MEDIUM', 'LOW')),
  sample_size integer not null default 0,
  evidence_summary text not null,
  parameter_key text not null,
  current_value jsonb,
  proposed_value jsonb not null,
  expected_accuracy_lift_pct numeric(6,2),
  status text not null default 'PENDING' check (status in ('PENDING', 'AUTO_APPLIED', 'APPROVED', 'REJECTED', 'ROLLED_BACK')),
  created_at timestamptz not null default now(),
  applied_at timestamptz
);

-- 5. Singleton Governance Settings
create table if not exists public.paper_fund_settings (
  id integer primary key default 1 check (id = 1),
  starting_capital_usd numeric(14,2) not null default 10000.00,
  base_risk_pct numeric(5,2) not null default 1.00,
  max_concurrent_trades integer not null default 3,
  blowup_equity_threshold_usd numeric(14,2) not null default 1000.00,
  evaluation_window_days integer not null default 30,
  min_trades_before_pruning integer not null default 25,
  governance_mode text not null default 'SUPERVISED_APPROVAL' check (governance_mode in ('AUTONOMOUS', 'SUPERVISED_APPROVAL')),
  auto_apply_tuning_overrides boolean not null default false,
  updated_at timestamptz not null default now()
);

-- Seed Initial Settings & Active Cycle #1 ($10,000)
insert into public.paper_fund_settings (id) values (1) on conflict (id) do nothing;
insert into public.paper_cycles (cycle_number, status, starting_balance, current_balance, current_equity, peak_equity)
values (1, 'ACTIVE', 10000.00, 10000.00, 10000.00, 10000.00)
on conflict (cycle_number) do nothing;

-- Enable Row Level Security (Netlify Functions use secret key; browser has zero direct write access)
alter table public.paper_cycles enable row level security;
alter table public.paper_trades enable row level security;
alter table public.strategy_governance enable row level security;
alter table public.bot_tuning_proposals enable row level security;
alter table public.paper_fund_settings enable row level security;
