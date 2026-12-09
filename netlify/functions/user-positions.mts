/**
 * Netlify Function v2: /api/user-positions
 * Dual-Key Device Recognition (Persistent `device_id` cookie/header + Normalized SHA-256 `ip_hash`)
 * with strict 48-hour UTC TTL auto-cleanup against `public.user_chart_positions`
 * (and automatic pre-migration fail-open fallback in Supabase `ohlcv_cache`).
 */

import crypto from 'node:crypto';
import type { Config, Context } from '@netlify/functions';
import { getSupabaseConfig, sbFetch } from './lib/supabase.mjs';

export const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;
const DEVICE_COOKIE_NAME = 'goldusd_device_id';
const FALLBACK_CACHE_KEY = 'USER_CHART_POSITIONS_STORE_V1';
const VALID_DIRECTIONS = new Set(['LONG', 'SHORT']);
const VALID_STATUSES = new Set(['OPEN', 'CLOSED_TP', 'CLOSED_SL', 'CLOSED_MANUAL']);
const DEVICE_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

function buildHeaders(extra: Record<string, string> = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-device-id',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'CDN-Cache-Control': 'no-store',
    ...extra,
  };
}

function parseCookieHeader(cookieStr: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieStr) return out;
  for (const part of cookieStr.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function normalizeClientIp(rawIp: string | null | undefined): string {
  let token = String(rawIp || '').split(',')[0].trim();
  if (!token) return '127.0.0.1';
  // Strip IPv6 bracket port e.g. [::1]:8080 or IPv4 port 1.2.3.4:5678
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) token = token.slice(1, closeIdx);
  } else {
    const colonCount = (token.match(/:/g) || []).length;
    if (colonCount === 1) token = token.split(':')[0];
  }
  return token.toLowerCase() || '127.0.0.1';
}

export function computeIpHash(rawIp: string | null | undefined): string {
  const ip = normalizeClientIp(rawIp);
  const salt = (process.env.POSITION_IP_SALT || 'goldusd_positions_ip_salt_v1').trim();
  return crypto.createHash('sha256').update(`${ip}:${salt}`).digest('hex').slice(0, 32);
}

export function resolveDualIdentity(req: Request, context?: Context) {
  const headerDevice = (req.headers.get('x-device-id') || '').trim();
  const rawCtxCookie = context?.cookies?.get?.(DEVICE_COOKIE_NAME) as unknown;
  const cookieFromCtx = typeof rawCtxCookie === 'string'
    ? rawCtxCookie
    : ((rawCtxCookie as Record<string, any>)?.value || '');
  const cookieFromHeader = parseCookieHeader(req.headers.get('cookie'))[DEVICE_COOKIE_NAME] || '';

  let deviceId = '';
  let isNewDevice = false;
  if (DEVICE_ID_RE.test(headerDevice)) {
    deviceId = headerDevice;
  } else if (DEVICE_ID_RE.test(cookieFromCtx)) {
    deviceId = cookieFromCtx;
  } else if (DEVICE_ID_RE.test(cookieFromHeader)) {
    deviceId = cookieFromHeader;
  } else {
    deviceId = crypto.randomUUID();
    isNewDevice = true;
  }

  const rawIp =
    context?.ip ||
    req.headers.get('x-nf-client-connection-ip') ||
    req.headers.get('x-forwarded-for') ||
    req.headers.get('client-ip') ||
    req.headers.get('x-real-ip') ||
    '127.0.0.1';

  const ipHash = computeIpHash(rawIp);

  // Always issue/refresh 30-day Lax cookie so device_id survives tab close & IP rotation
  if (context?.cookies?.set) {
    try {
      context.cookies.set({
        name: DEVICE_COOKIE_NAME,
        value: deviceId,
        maxAge: 30 * 24 * 60 * 60,
        path: '/',
        sameSite: 'Lax',
      });
    } catch (_) {}
  }

  const setCookieHeader = `${DEVICE_COOKIE_NAME}=${encodeURIComponent(deviceId)}; Max-Age=2592000; Path=/; SameSite=Lax`;
  return { deviceId, ipHash, isNewDevice, setCookieHeader };
}

function isMissingRelationError(res: any): boolean {
  if (!res || res.ok) return false;
  const errStr = String(res.error || res.data?.message || '').toLowerCase();
  const codeStr = String(res.data?.code || '').toLowerCase();
  return (
    res.status === 404 ||
    codeStr === '42p01' ||
    codeStr === 'pgrst205' ||
    errStr.includes('user_chart_positions') && (errStr.includes('does not exist') || errStr.includes('schema cache'))
  );
}

async function loadFallbackPositions(): Promise<any[]> {
  const res = await sbFetch(`ohlcv_cache?cache_key=eq.${FALLBACK_CACHE_KEY}&select=macro_json&limit=1`, { timeoutMs: 3500 });
  if (res.ok && Array.isArray(res.data) && Array.isArray(res.data[0]?.macro_json?.positions)) {
    return res.data[0].macro_json.positions;
  }
  return [];
}

async function saveFallbackPositions(positions: any[]): Promise<boolean> {
  const res = await sbFetch('ohlcv_cache?on_conflict=cache_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: {
      cache_key: FALLBACK_CACHE_KEY,
      spot_price: 0,
      provider: 'UserPositionsFallbackV1',
      candles_json: [],
      macro_json: { positions: positions.slice(0, 500) },
      fetched_at: new Date().toISOString(),
    },
    timeoutMs: 3500,
  });
  return res.ok;
}

/**
 * Deletes ONLY rows strictly expired past their UTC 48h `expires_at` deadline.
 * Rows with `expires_at > NOW()` are NEVER deleted.
 */
export async function cleanupExpiredUserPositions(nowMs: number = Date.now()) {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) return { ok: false, configured: false };
  const nowIso = new Date(nowMs).toISOString();

  const relDel = await sbFetch(`user_chart_positions?expires_at=lt.${encodeURIComponent(nowIso)}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' },
    timeoutMs: 3000,
  });

  if (!relDel.ok && isMissingRelationError(relDel)) {
    const existing = await loadFallbackPositions();
    const active = existing.filter((p) => {
      const exp = Date.parse(p?.expires_at || '');
      return Number.isFinite(exp) && exp > nowMs;
    });
    if (active.length !== existing.length) {
      await saveFallbackPositions(active);
    }
    return { ok: true, mode: 'supabase_ohlcv_fallback', purgedCount: existing.length - active.length };
  }

  return { ok: relDel.ok, mode: 'supabase_relational', cutoffIso: nowIso };
}

function normalizePositionDirection(raw: unknown): 'LONG' | 'SHORT' | null {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'LONG' || upper === 'BUY') return 'LONG';
  if (upper === 'SHORT' || upper === 'SELL') return 'SHORT';
  return null;
}

function normalizeOptionalNum(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : null;
}

export default async (req: Request, context: Context) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: buildHeaders() });
  }

  const identity = resolveDualIdentity(req, context);
  const { deviceId, ipHash, isNewDevice, setCookieHeader } = identity;
  const headers = buildHeaders({ 'Set-Cookie': setCookieHeader });

  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    return Response.json(
      {
        ok: true,
        configured: false,
        storage_mode: 'client_cache_only',
        deviceId,
        positions: [],
        serverTime: new Date().toISOString(),
      },
      { status: 200, headers }
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const url = new URL(req.url);

  try {
    // ── GET /api/user-positions ─────────────────────────────────────────
    if (req.method === 'GET') {
      await cleanupExpiredUserPositions(nowMs);

      const orFilter = `(${`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`})`;
      const relRes = await sbFetch(
        `user_chart_positions?expires_at=gt.${encodeURIComponent(nowIso)}&or=${encodeURIComponent(orFilter)}&order=opened_at.desc&limit=100`,
        { timeoutMs: 3500 }
      );

      if (relRes.ok) {
        let rows: any[] = Array.isArray(relRes.data) ? relRes.data : [];

        // One-time cutover: migrate any active pre-migration fallback rows if present
        const fbRows = await loadFallbackPositions().catch(() => []);
        const matchingFb = fbRows.filter((p) => {
          const exp = Date.parse(p?.expires_at || '');
          return Number.isFinite(exp) && exp > nowMs && (p.device_id === deviceId || p.ip_hash === ipHash);
        });
        if (matchingFb.length > 0 && rows.length === 0) {
          const ins = await sbFetch('user_chart_positions?on_conflict=id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
            body: matchingFb,
            timeoutMs: 3500,
          });
          if (ins.ok && Array.isArray(ins.data)) {
            rows = ins.data;
            const remainingFb = fbRows.filter((p) => !matchingFb.some((m) => m.id === p.id));
            await saveFallbackPositions(remainingFb).catch(() => {});
          }
        }

        // Backfill device_id onto rows recovered solely via ip_hash when browser storage/cookie was cleared
        const toBackfill = isNewDevice ? rows.filter((r) => r.device_id !== deviceId && r.ip_hash === ipHash) : [];
        if (toBackfill.length > 0) {
          await Promise.allSettled(
            toBackfill.map((r) =>
              sbFetch(`user_chart_positions?id=eq.${encodeURIComponent(r.id)}`, {
                method: 'PATCH',
                headers: { Prefer: 'return=minimal' },
                body: { device_id: deviceId },
                timeoutMs: 2500,
              })
            )
          );
          rows = rows.map((r) => (toBackfill.some((b) => b.id === r.id) ? { ...r, device_id: deviceId } : r));
        }

        return Response.json(
          {
            ok: true,
            configured: true,
            storage_mode: 'supabase_relational',
            deviceId,
            count: rows.length,
            positions: rows,
            serverTime: nowIso,
          },
          { status: 200, headers }
        );
      }

      if (isMissingRelationError(relRes)) {
        const allFb = await loadFallbackPositions();
        let changed = false;
        const activeMatched = allFb
          .filter((p) => {
            const exp = Date.parse(p?.expires_at || '');
            return Number.isFinite(exp) && exp > nowMs && (p.device_id === deviceId || p.ip_hash === ipHash);
          })
          .map((p) => {
            if (isNewDevice && p.ip_hash === ipHash && p.device_id !== deviceId) {
              changed = true;
              return { ...p, device_id: deviceId };
            }
            return p;
          })
          .sort((a, b) => Date.parse(b.opened_at) - Date.parse(a.opened_at));

        if (changed) {
          const updatedAll = allFb.map((p) => activeMatched.find((m) => m.id === p.id) || p);
          await saveFallbackPositions(updatedAll).catch(() => {});
        }

        return Response.json(
          {
            ok: true,
            configured: true,
            storage_mode: 'supabase_ohlcv_fallback',
            deviceId,
            count: activeMatched.length,
            positions: activeMatched,
            serverTime: nowIso,
          },
          { status: 200, headers }
        );
      }

      return Response.json(
        { ok: false, error: relRes.error || 'SUPABASE_QUERY_FAILED', deviceId, positions: [] },
        { status: relRes.status || 502, headers }
      );
    }

    // ── POST /api/user-positions ────────────────────────────────────────
    if (req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const direction = normalizePositionDirection(body.direction);
      if (!direction) {
        return Response.json(
          { ok: false, error: 'INVALID_DIRECTION', detail: 'Direction must be LONG/BUY or SHORT/SELL' },
          { status: 400, headers }
        );
      }

      const entryPrice = Number(body.entry_price ?? body.entry);
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
        return Response.json(
          { ok: false, error: 'INVALID_ENTRY_PRICE', detail: 'entry_price must be a positive number' },
          { status: 400, headers }
        );
      }

      const expiresIso = new Date(nowMs + FORTY_EIGHT_HOURS_MS).toISOString();
      const lotRaw = Number(body.lot_size ?? body.lots ?? 0.01);
      const record = {
        id: crypto.randomUUID(),
        device_id: deviceId,
        ip_hash: ipHash,
        signal_id: body.signal_id ? String(body.signal_id).slice(0, 120) : null,
        symbol: String(body.symbol || 'XAU/USD').slice(0, 24),
        timeframe: String(body.timeframe || 'M5').toUpperCase().slice(0, 10),
        direction,
        status: 'OPEN',
        entry_price: Number(entryPrice.toFixed(2)),
        stop_loss: normalizeOptionalNum(body.stop_loss ?? body.stopLoss),
        tp1: normalizeOptionalNum(body.tp1),
        tp2: normalizeOptionalNum(body.tp2),
        tp3: normalizeOptionalNum(body.tp3),
        lot_size: Number.isFinite(lotRaw) && lotRaw > 0 ? Number(lotRaw.toFixed(2)) : 0.01,
        strategy_name: body.strategy_name ? String(body.strategy_name).slice(0, 120) : null,
        opened_at: nowIso,
        expires_at: expiresIso,
        closed_at: null,
      };

      const relIns = await sbFetch('user_chart_positions', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: record,
        timeoutMs: 3500,
      });

      if (relIns.ok) {
        const persisted = (Array.isArray(relIns.data) && relIns.data[0]) || record;
        return Response.json(
          { ok: true, storage_mode: 'supabase_relational', deviceId, position: persisted },
          { status: 201, headers }
        );
      }

      if (isMissingRelationError(relIns)) {
        const existing = await loadFallbackPositions();
        const active = existing.filter((p) => Date.parse(p?.expires_at || '') > nowMs);
        active.unshift(record);
        const saved = await saveFallbackPositions(active);
        if (!saved) {
          return Response.json(
            { ok: false, error: 'SUPABASE_FALLBACK_WRITE_FAILED', deviceId },
            { status: 502, headers }
          );
        }
        return Response.json(
          { ok: true, storage_mode: 'supabase_ohlcv_fallback', deviceId, position: record },
          { status: 201, headers }
        );
      }

      return Response.json(
        { ok: false, error: relIns.error || 'SUPABASE_INSERT_FAILED', details: relIns.data, deviceId },
        { status: relIns.status || 502, headers }
      );
    }

    // ── PATCH /api/user-positions ───────────────────────────────────────
    if (req.method === 'PATCH') {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const id = String(url.searchParams.get('id') || body.id || '').trim();
      const nextStatus = String(body.status || 'CLOSED_MANUAL').trim().toUpperCase();
      if (!id) {
        return Response.json({ ok: false, error: 'ID_REQUIRED', deviceId }, { status: 400, headers });
      }
      if (!VALID_STATUSES.has(nextStatus)) {
        return Response.json({ ok: false, error: 'INVALID_STATUS', deviceId }, { status: 400, headers });
      }

      const patchFields = {
        status: nextStatus,
        closed_at: nextStatus === 'OPEN' ? null : (body.closed_at || nowIso),
      };
      const orFilter = `(${`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`})`;
      const relPatch = await sbFetch(
        `user_chart_positions?id=eq.${encodeURIComponent(id)}&or=${encodeURIComponent(orFilter)}`,
        {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: patchFields,
          timeoutMs: 3500,
        }
      );

      if (relPatch.ok) {
        const updated = (Array.isArray(relPatch.data) && relPatch.data[0]) || null;
        return Response.json(
          { ok: true, storage_mode: 'supabase_relational', deviceId, position: updated },
          { status: 200, headers }
        );
      }

      if (isMissingRelationError(relPatch)) {
        const existing = await loadFallbackPositions();
        let matched = null;
        const updated = existing.map((p) => {
          if (p.id === id && (p.device_id === deviceId || p.ip_hash === ipHash)) {
            matched = { ...p, ...patchFields };
            return matched;
          }
          return p;
        });
        await saveFallbackPositions(updated);
        return Response.json(
          { ok: true, storage_mode: 'supabase_ohlcv_fallback', deviceId, position: matched },
          { status: 200, headers }
        );
      }

      return Response.json(
        { ok: false, error: relPatch.error || 'SUPABASE_PATCH_FAILED', deviceId },
        { status: relPatch.status || 502, headers }
      );
    }

    // ── DELETE /api/user-positions?id=<uuid> ────────────────────────────
    if (req.method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) {
        return Response.json({ ok: false, error: 'ID_REQUIRED', deviceId }, { status: 400, headers });
      }

      const orFilter = `(${`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`})`;
      const relDel = await sbFetch(
        `user_chart_positions?id=eq.${encodeURIComponent(id)}&or=${encodeURIComponent(orFilter)}`,
        {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
          timeoutMs: 3500,
        }
      );

      if (relDel.ok) {
        return Response.json(
          { ok: true, storage_mode: 'supabase_relational', deviceId, deletedId: id },
          { status: 200, headers }
        );
      }

      if (isMissingRelationError(relDel)) {
        const existing = await loadFallbackPositions();
        const remaining = existing.filter((p) => !(p.id === id && (p.device_id === deviceId || p.ip_hash === ipHash)));
        await saveFallbackPositions(remaining);
        return Response.json(
          { ok: true, storage_mode: 'supabase_ohlcv_fallback', deviceId, deletedId: id },
          { status: 200, headers }
        );
      }

      return Response.json(
        { ok: false, error: relDel.error || 'SUPABASE_DELETE_FAILED', deviceId },
        { status: relDel.status || 502, headers }
      );
    }

    return Response.json({ ok: false, error: 'METHOD_NOT_ALLOWED', deviceId }, { status: 405, headers });
  } catch (err: unknown) {
    return Response.json(
      { ok: false, error: 'USER_POSITIONS_ERROR', detail: err instanceof Error ? err.message : 'Unexpected failure', deviceId },
      { status: 500, headers }
    );
  }
};

export const config: Config = {
  path: '/api/user-positions',
};
