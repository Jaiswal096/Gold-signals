/**
 * Strict TypeScript Contracts for Autonomous $10,000 Paper-Fund Evaluator & Self-Adapting Meta-Bot
 */

export type CycleStatus = "ACTIVE" | "BLOWN" | "COMPLETED_MILESTONE";
export type PaperTrack = "LIVE_PAPER_FUND" | "SHADOW_AUDIT";
export type TradeStatus = "OPEN" | "TP1_HIT" | "TP2_HIT" | "TP3_HIT" | "SL_HIT" | "EXPIRED" | "LIQUIDATED";
export type LifecycleState = "ACTIVE" | "PROBATION" | "MUTED_FROM_LIVE" | "RETIRED";
export type ManualOverride = "NONE" | "FORCE_KEEP" | "FORCE_REMOVE";
export type GovernanceMode = "AUTONOMOUS" | "SUPERVISED_APPROVAL";
export type SessionTag = "ASIAN" | "LONDON" | "LDN_NY_OVERLAP" | "NEW_YORK" | "OFF_HOURS";

export type LearningType =
  | "SUPERVISED_MFE_MAE"
  | "SUPERVISED_SESSION_SLICE"
  | "UNSUPERVISED_REGIME_CLUSTER";

export type ParameterKey =
  | "slAtrBufferDelta"
  | "breakevenAtR"
  | "minConfidenceFloor"
  | "blockedSessions"
  | "blockedClusters"
  | "minRRFloor";

export type ProposalStatus = "PENDING" | "AUTO_APPLIED" | "APPROVED" | "REJECTED" | "ROLLED_BACK";

export interface BlowupCulprit {
  strategyKey: string;
  netLossUsd: number;
  slHits: number;
  tradesCount: number;
}

export interface PaperCycle {
  id: string;
  cycle_number: number;
  status: CycleStatus;
  starting_balance: number;
  current_balance: number;
  current_equity: number;
  peak_equity: number;
  max_drawdown_pct: number;
  total_trades: number;
  win_count: number;
  loss_count: number;
  started_at: string;
  ended_at?: string | null;
  blowup_reason?: string | null;
  blowup_culprit_strategies: BlowupCulprit[];
  top_winning_strategies: { strategyKey: string; netProfitUsd: number; winCount: number }[];
  equity_curve?: { time: string; balance: number; equity: number; drawdownPct: number }[];
}

export interface PaperTrade {
  id: string;
  cycle_id: string;
  signal_id: string;
  track: PaperTrack;
  bot_source: "H-F-Signals sp" | "CORE_BOT" | "HYBRID_CONFLUENCE";
  strategy_key: string;
  timeframe: string;
  direction: "BUY" | "SELL";
  status: TradeStatus;
  entry_price: number;
  stop_loss: number;
  active_stop_loss?: number;
  tp1: number;
  tp2?: number | null;
  tp3?: number | null;
  exit_price?: number | null;
  lot_size: number;
  risk_usd: number;
  spread_cost_usd: number;
  commission_usd: number;
  gross_pnl_usd: number;
  net_pnl_usd: number;
  realized_r: number;
  tp1_hit?: boolean;
  tp2_hit?: boolean;
  remaining_pct?: number;
  partial_realized_usd?: number;
  mfe_r: number;
  mae_r: number;
  confidence_at_entry: number;
  session_tag: SessionTag;
  hour_utc: number;
  atr14_at_entry: number;
  sl_atr_ratio: number;
  vwap_zscore_at_entry: number;
  ema_spread_at_entry: number;
  body_wick_ratio: number;
  cot_regime_at_entry: string;
  sweep_detected: boolean;
  cluster_id?: number | null;
  opened_at: string;
  closed_at?: string | null;
}

export interface StrategyGovernanceRecord {
  strategy_key: string;
  display_name: string;
  lifecycle_state: LifecycleState;
  bandit_weight: number;
  ucb_score: number;
  rolling_30d_trades: number;
  rolling_90d_trades: number;
  win_rate_pct: number;
  expectancy_r: number;
  profit_factor: number;
  sl_hit_rate_pct: number;
  current_loss_streak: number;
  net_pnl_usd: number;
  blowup_involvement_count: number;
  auto_decision_reason: string;
  last_evaluated_at: string;
  manual_override: ManualOverride;
  session_breakdown?: Record<string, { trades: number; wins: number; slHits: number; expectancyR: number }>;
  avg_mfe_r?: number;
  avg_mae_r?: number;
}

export interface BotTuningProposal {
  id: string;
  target_strategy_key: string;
  learning_type: LearningType;
  severity: "HIGH" | "MEDIUM" | "LOW";
  sample_size: number;
  evidence_summary: string;
  parameter_key: ParameterKey;
  current_value: unknown;
  proposed_value: unknown;
  expected_accuracy_lift_pct: number;
  status: ProposalStatus;
  created_at: string;
  applied_at?: string | null;
}

export interface BotTuningOverride {
  strategy_key: string;
  slAtrBufferDelta: number;
  breakevenAtR: number | null;
  minConfidenceFloor: number | null;
  blockedSessions: SessionTag[];
  blockedClusters: number[];
  minRRFloor: number;
}

export interface PaperFundSettings {
  starting_capital_usd: number;
  base_risk_pct: number;
  max_concurrent_trades: number;
  blowup_equity_threshold_usd: number;
  evaluation_window_days: 30 | 60 | 90 | 0; // 0 = All time
  min_trades_before_pruning: number;
  governance_mode: GovernanceMode;
  auto_apply_tuning_overrides: boolean;
}

export interface ReplayConfig {
  days: 30 | 60 | 90;
  timeframe: "M15" | "H1";
  startingBalance: number; // default 10000
  baseRiskPct: number;     // default 1.0
  governanceMode: "AUTONOMOUS" | "SUPERVISED_APPROVAL";
  enableAutoRenewalLoop: boolean; // default true
}

export interface ReplayProgress {
  currentBar: number;
  totalBars: number;
  percent: number;
  simulatedDateIso: string;
  activeCycleNumber: number;
  blowUpsSoFar: number;
  totalTradesSoFar: number;
  currentEquity: number;
}
