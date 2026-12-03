/**
 * Pure Live-Time Age Pruning Utility for Older / Past Signals (> 48 Hours).
 * ESM runtime module usable in browsers (<script type="module">), Node.js, and Netlify Functions.
 */

export const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000; // 172,800,000 ms (exact 48 hours)

export function parseSignalEpochMs(rawTimestamp) {
  if (rawTimestamp == null) return null;
  if (typeof rawTimestamp === 'number') {
    if (!Number.isFinite(rawTimestamp) || rawTimestamp <= 0) return null;
    // Handle both Unix seconds (10-digit) and Unix milliseconds (13-digit)
    return rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
  }
  const parsed = Date.parse(String(rawTimestamp));
  return Number.isNaN(parsed) ? null : parsed;
}

export function isOlderThanTwoDays(signal, nowMs = Date.now()) {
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

  // Fail-safe: if timestamp is missing/unparseable, do not accidentally crash
  if (ts === null) return false;
  return nowMs - ts > TWO_DAYS_MS;
}

export function pruneExpiredOlderSignals(signals, nowMs = Date.now()) {
  if (!Array.isArray(signals)) return [];
  return signals.filter((sig) => !isOlderThanTwoDays(sig, nowMs));
}
