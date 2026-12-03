/**
 * Pure Live-Time Age Pruning Utility for Older / Past Signals (> 48 Hours).
 * Compares all timestamps strictly in UTC epoch milliseconds relative to Date.now().
 */

export const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000; // 172,800,000 ms (exact 48 hours)

export function parseSignalEpochMs(rawTimestamp: string | number | undefined | null): number | null {
  if (rawTimestamp == null) return null;
  if (typeof rawTimestamp === 'number') {
    if (!Number.isFinite(rawTimestamp) || rawTimestamp <= 0) return null;
    // Handle both Unix seconds (10-digit) and Unix milliseconds (13-digit)
    return rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
  }
  const parsed = Date.parse(String(rawTimestamp));
  return Number.isNaN(parsed) ? null : parsed;
}

export interface OlderSignalTimestampFields {
  closedAt?: string | number | null;
  closed_at?: string | number | null;
  updatedAt?: string | number | null;
  updated_at?: string | number | null;
  createdAt?: string | number | null;
  created_at?: string | number | null;
  opened_at?: string | number | null;
  timestamp?: string | number | null;
}

export function isOlderThanTwoDays(
  signal: OlderSignalTimestampFields,
  nowMs: number = Date.now()
): boolean {
  if (!signal || typeof signal !== 'object') return false;

  const ts =
    parseSignalEpochMs(signal.closedAt) ??
    parseSignalEpochMs(signal.closed_at) ??
    parseSignalEpochMs(signal.updatedAt) ??
    parseSignalEpochMs(signal.updated_at) ??
    parseSignalEpochMs(signal.createdAt) ??
    parseSignalEpochMs(signal.created_at) ??
    parseSignalEpochMs(signal.opened_at) ??
    parseSignalEpochMs(signal.timestamp);

  // Fail-safe: if timestamp is missing/unparseable, do not accidentally crash or drop blindly
  if (ts === null) return false;
  return nowMs - ts > TWO_DAYS_MS;
}

export function pruneExpiredOlderSignals<T extends Record<string, any>>(
  signals: T[],
  nowMs: number = Date.now()
): T[] {
  if (!Array.isArray(signals)) return [];
  return signals.filter((sig) => !isOlderThanTwoDays(sig, nowMs));
}
