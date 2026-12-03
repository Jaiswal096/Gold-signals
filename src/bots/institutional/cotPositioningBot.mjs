/**
 * Bot 3 — CFTC COT Macro Modifier (Isolated Module)
 * Consumes /api/institutional-context output (cached 1h in memory) and scores
 * COMEX Gold Managed Money alignment & crowded-positioning reversal setups.
 */

const CONTEXT_TTL_MS = 60 * 60 * 1000;
let _clientContextCache = { data: null, fetchedAt: 0 };

export async function fetchCachedInstitutionalContext({
  endpoint = '/api/institutional-context?includeMacro=1',
  force = false,
  timeoutMs = 2400,
} = {}) {
  const now = Date.now();
  if (!force && _clientContextCache.data && now - _clientContextCache.fetchedAt < CONTEXT_TTL_MS) {
    return { ..._clientContextCache.data, fromCache: true };
  }

  const ctrl = new AbortController();
  const tid = setTimeout(() => {
    try { ctrl.abort('institutional_context_timeout'); } catch (_) {}
  }, Math.min(2500, Math.max(400, timeoutMs)));

  try {
    const res = await fetch(endpoint, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (!payload || typeof payload !== 'object') throw new Error('Malformed context payload');
    _clientContextCache = { data: payload, fetchedAt: now };
    return { ...payload, fromCache: false };
  } catch (err) {
    return {
      ok: false,
      status: 'UNAVAILABLE',
      cot: _clientContextCache.data?.cot || null,
      macro: _clientContextCache.data?.macro || null,
      cmeOrderFlow: _clientContextCache.data?.cmeOrderFlow || null,
      error: err instanceof Error ? err.message : 'Institutional context unavailable',
    };
  } finally {
    clearTimeout(tid);
  }
}

export function clearInstitutionalContextCache() {
  _clientContextCache = { data: null, fetchedAt: 0 };
}

export function evaluateCotPositioning({ direction, cot = null, sweepDetected = false } = {}) {
  if (!cot || !cot.cotRegime || cot.cotRegime === 'UNAVAILABLE') {
    return {
      cotRegime: 'UNAVAILABLE',
      cotIndex52w: null,
      cotReportDate: null,
      scoreDelta: 0,
      badge: null,
      cautionNote: null,
      detail: 'CFTC COT feed unavailable (neutral fail-open)',
    };
  }

  const isBuy = String(direction || '').toUpperCase() === 'BUY';
  const regime = String(cot.cotRegime);
  const idxVal = Number.isFinite(Number(cot.cotIndex52w)) ? Number(cot.cotIndex52w) : null;
  const reportDate = cot.reportDate || null;

  if (
    sweepDetected &&
    ((isBuy && regime === 'CROWDED_SHORT_SQUEEZE') || (!isBuy && regime === 'CROWDED_LONG_CAUTION'))
  ) {
    return {
      cotRegime: regime,
      cotIndex52w: idxVal,
      cotReportDate: reportDate,
      scoreDelta: 12,
      badge: 'COT SQUEEZE',
      cautionNote: null,
      detail: `Sweep reversal fading ${regime} (COT 52w: ${idxVal ?? '—'}/100)`,
    };
  }

  if (
    (isBuy && regime === 'INSTITUTIONAL_ACCUMULATION') ||
    (!isBuy && regime === 'INSTITUTIONAL_DISTRIBUTION')
  ) {
    return {
      cotRegime: regime,
      cotIndex52w: idxVal,
      cotReportDate: reportDate,
      scoreDelta: 10,
      badge: 'COT +',
      cautionNote: null,
      detail: `Aligned with Managed Money (${regime}, COT ${idxVal ?? '—'}/100)`,
    };
  }

  if (
    (isBuy && regime === 'CROWDED_LONG_CAUTION') ||
    (!isBuy && regime === 'CROWDED_SHORT_SQUEEZE')
  ) {
    return {
      cotRegime: regime,
      cotIndex52w: idxVal,
      cotReportDate: reportDate,
      scoreDelta: -8,
      badge: null,
      cautionNote: `Chasing crowded positioning (${regime}, COT ${idxVal ?? '—'}/100)`,
      detail: `Caution: chasing ${regime} (COT 52w: ${idxVal ?? '—'}/100)`,
    };
  }

  return {
    cotRegime: regime,
    cotIndex52w: idxVal,
    cotReportDate: reportDate,
    scoreDelta: 0,
    badge: null,
    cautionNote: null,
    detail: `COMEX Managed Money ${regime} (COT 52w: ${idxVal ?? '—'}/100)`,
  };
}
