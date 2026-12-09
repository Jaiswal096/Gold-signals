-- =====================================================================
-- Gold USD — 48-Hour User Chart Position Persistence Schema
-- Tracks user-placed LONG / SHORT chart positions across reloads via
-- dual-key recognition (persistent device_id + salted server ip_hash).
-- Strictly UTC timestamptz TTL (expires_at = opened_at + 48 hours).
-- =====================================================================

create table if not exists public.user_chart_positions (
  id uuid primary key default gen_random_uuid(),
  device_id text not null,
  ip_hash text not null,
  signal_id text,
  symbol text not null default 'XAU/USD',
  timeframe text not null default 'M5',
  direction text not null check (direction in ('LONG', 'SHORT')),
  status text not null default 'OPEN' check (status in ('OPEN', 'CLOSED_TP', 'CLOSED_SL', 'CLOSED_MANUAL')),
  entry_price numeric(12,2) not null,
  stop_loss numeric(12,2),
  tp1 numeric(12,2),
  tp2 numeric(12,2),
  tp3 numeric(12,2),
  lot_size numeric(8,2) default 0.01,
  strategy_name text,
  opened_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '48 hours'),
  closed_at timestamptz
);

create index if not exists idx_user_positions_device_exp
  on public.user_chart_positions (device_id, expires_at desc);

create index if not exists idx_user_positions_ip_exp
  on public.user_chart_positions (ip_hash, expires_at desc);

-- Enable RLS; all client access routes securely through Netlify Functions using server secret key
alter table public.user_chart_positions enable row level security;
