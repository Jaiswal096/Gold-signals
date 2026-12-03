/**
 * Strict TypeScript Contracts for the Non-Destructive Institutional Meta-Bot Overlay Suite
 */

export type Timeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4";

export interface Candle {
  time: number; // unix ms or sec (normalize internally to ms)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface LiquidityPool {
  id: string;
  price: number;
  side: "BSL" | "SSL"; // Buy-Side Liquidity (stops above highs) | Sell-Side Liquidity (stops below lows)
  source: "PDH_PDL" | "ASIA_EXTREME" | "LONDON_EXTREME" | "EQH_EQL" | "PSYCH_ROUND";
  label: string;
  strength: number; // 1 to 5
  sweptAt?: number;
  brokenTrend?: boolean;
}

export interface AuctionProfile {
  vwap: number;
  upperBand1: number;
  lowerBand1: number;
  upperBand2: number;
  lowerBand2: number;
  poc: number;
  vah: number;
  val: number;
  hvns: number[];
  lvns: number[];
  volumeMode?: "EXCHANGE_VOLUME" | "RANGE_PROXY";
}

export interface InstitutionalScoreFactor {
  factor: string;
  points: number;
  detail: string;
}

export interface InstitutionalOverlayMetadata {
  overlayScore: number; // 0-100 calibrated institutional conviction
  tier: "A_PLUS_INSTITUTIONAL" | "B_TIER_VALIDATED" | "CAUTION_LOW_CONVICTION" | "VETOED";
  botSource: "CORE_BOT" | "INSTITUTIONAL_SWEEP_BOT" | "HYBRID_CONFLUENCE";
  sweepDetected: boolean;
  sweepSummary?: string; // e.g., "BSL Sweep of London High (2658.40) + Fast Reclaim"
  londonFixWindow: boolean;
  vwapAlignment: "ALIGNED" | "EXTENDED_WARNING" | "COUNTER_VWAP";
  volumeProfileRunway: "CLEAR_LVN_RUNWAY" | "NEAR_POC_MAGNET" | "BLOCKED_BY_HVN";
  cotRegime: string;
  cotIndex52w?: number;
  cotReportDate?: string;
  smtConfirmed: boolean;
  cmeAbsorptionStatus: "ABSORPTION_CONFIRMED" | "BREAKOUT_WARNING" | "NOT_CONNECTED";
  badges: string[]; // Max 3 concise tags for card UI (e.g., "SL SWEEP", "VWAP+LVN", "COT +")
  vetoReasons: string[];
  scoreBreakdown: InstitutionalScoreFactor[];
}

export interface CotContext {
  reportDate: string;
  managedMoneyLong: number;
  managedMoneyShort: number;
  managedMoneyNet: number;
  wowChange: number;
  openInterest: number;
  swapNet: number;
  cotIndex52w: number;
  zScore52w: number;
  cotRegime:
    | "CROWDED_LONG_CAUTION"
    | "CROWDED_SHORT_SQUEEZE"
    | "INSTITUTIONAL_ACCUMULATION"
    | "INSTITUTIONAL_DISTRIBUTION"
    | "NEUTRAL"
    | "UNAVAILABLE";
}

export interface CmeOrderFlowEvent {
  type: "ABSORPTION" | "CVD_DIVERGENCE" | "BREAKOUT_FLOW";
  side?: "BUY" | "SELL" | null;
  price: number;
  timestamp: string | number;
}
