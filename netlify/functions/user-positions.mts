/**
 * Netlify Function v2: /api/user-positions
 * Dual-Key Device Recognition (Persistent `device_id` cookie/header + Normalized SHA-256 `ip_hash`)
 * with strict 48-hour UTC TTL auto-cleanup against `public.user_chart_positions`.
 * Uses `@supabase/supabase-js` admin client with server secret key (`BYPASSRLS`)
 * and zero client Authorization header passthrough. Never swallows DB errors.
 */

import crypto from 'node:crypto';
import type { Config, Context } from '@netlify/functions';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;
const DEVICE_COOKIE_NAME = 'goldusd_device_id';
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

export function getAdminSupabaseEnvMeta() {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const secretKey = (process.env.SUPABASE_SECRET_KEY || '').trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const key = secretKey || serviceRoleKey;
  const keyEnvRead = secretKey ? 'SUPABASE_SECRET_KEY' : (serviceRoleKey ? 'SUPABASE_SERVICE_ROLE_KEY' : null);
  return {
    configured: Boolean(/^https?:\/\/.+/i.test(url) && key && !key.includes('your_supabase')),
    url,
    key,
    envNamesRead: ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
    activeKeyEnv: keyEnvRead,
  };
}

class ServerlessNoopWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  CONNECTING = 0;
  OPEN = 1;
  CLOSING = 2;
  CLOSED = 3;
  readyState = 3;
  url: string;
  protocol = '';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(address: string | URL) {
    this.url = String(address);
  }
  close() {}
  send() {}
  addEventListener() {}
  removeEventListener() {}
}

function getAdminSupabaseClient(): { client: SupabaseClient | null; meta: ReturnType<typeof getAdminSupabaseEnvMeta> } {
  const meta = getAdminSupabaseEnvMeta();
  if (!meta.configured) return { client: null, meta };

  // Server-only admin client: never forwards client Authorization header; bypasses RLS cleanly
  const client = createClient(meta.url, meta.key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    realtime: {
      // Prevent @supabase/realtime-js from throwing on Node 20 Lambda when native WebSocket is absent
      transport: (typeof globalThis.WebSocket === 'function'
        ? globalThis.WebSocket
        : ServerlessNoopWebSocket) as unknown as NonNullable<NonNullable<Parameters<typeof createClient>[2]>['realtime']>['transport'],
    },
    global: {
      fetch: (...args) => globalThis.fetch(...args),
    },
  });
  return { client, meta };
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

/**
 * Deletes ONLY rows strictly expired past their UTC 48h `expires_at` deadline.
 * Rows with `expires_at > NOW()` are NEVER deleted.
 */
export async function cleanupExpiredUserPositions(nowMs: number = Date.now()) {
  const { client } = getAdminSupabaseClient();
  if (!client) return { ok: false, configured: false };
  const nowIso = new Date(nowMs).toISOString();
  const { error } = await client
    .from('user_chart_positions')
    .delete()
    .lt('expires_at', nowIso);

  if (error) {
    console.error('[user-positions cleanup error]', {
      message: error.message,
      code: error.code,
      details: error.details,
      hint: error.hint,
    });
    return { ok: false, error: error.message, code: error.code ?? null };
  }
  return { ok: true, cutoffIso: nowIso };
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

function dbErrorResponse(op: string, error: any, deviceId: string, headers: Record<string, string>) {
  console.error(`[user-positions ${op} Supabase error]`, {
    message: error?.message,
    code: error?.code,
    details: error?.details,
    hint: error?.hint,
  });
  return Response.json(
    {
      ok: false,
      error: error?.message || `Supabase ${op} failed`,
      code: error?.code || 'SUPABASE_ERROR',
      details: error?.details || null,
      deviceId,
    },
    { status: 500, headers }
  );
}

export default async (req: Request, context: Context) => {
  if (req.method === 'OPTIONS') {
    return new Response('', { status: 204, headers: buildHeaders() });
  }

  const identity = resolveDualIdentity(req, context);
  const { deviceId, ipHash, isNewDevice, setCookieHeader } = identity;
  const headers = buildHeaders({ 'Set-Cookie': setCookieHeader });

  const { client: supabase, meta } = getAdminSupabaseClient();
  if (!supabase) {
    console.error('[user-positions config error] Missing SUPABASE_URL or SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY');
    return Response.json(
      {
        ok: false,
        configured: false,
        error: 'SUPABASE_NOT_CONFIGURED: missing SUPABASE_URL or SUPABASE_SECRET_KEY / SUPABASE_SERVICE_ROLE_KEY',
        code: 'SUPABASE_NOT_CONFIGURED',
        deviceId,
      },
      { status: 500, headers }
    );
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const url = new URL(req.url);

  try {
    // ── GET /api/user-positions ─────────────────────────────────────────
    if (req.method === 'GET') {
      const cleanRes = await cleanupExpiredUserPositions(nowMs);
      if (!cleanRes.ok && cleanRes.error) {
        return dbErrorResponse('GET cleanup', cleanRes, deviceId, headers);
      }

      const { data: rows, error } = await supabase
        .from('user_chart_positions')
        .select('*')
        .gt('expires_at', nowIso)
        .or(`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`)
        .order('opened_at', { ascending: false })
        .limit(100);

      if (error) {
        return dbErrorResponse('GET select', error, deviceId, headers);
      }

      let positions = Array.isArray(rows) ? rows : [];

      // Backfill new device_id onto rows recovered via ip_hash when browser storage/cookie was cleared
      if (isNewDevice) {
        const toBackfillIds = positions
          .filter((r) => r.device_id !== deviceId && r.ip_hash === ipHash)
          .map((r) => r.id);
        if (toBackfillIds.length > 0) {
          const { error: bfErr } = await supabase
            .from('user_chart_positions')
            .update({ device_id: deviceId })
            .in('id', toBackfillIds);
          if (!bfErr) {
            positions = positions.map((r) => (toBackfillIds.includes(r.id) ? { ...r, device_id: deviceId } : r));
          }
        }
      }

      return Response.json(
        {
          ok: true,
          configured: true,
          storage_mode: 'supabase_relational',
          env_key_used: meta.activeKeyEnv,
          deviceId,
          count: positions.length,
          positions,
          serverTime: nowIso,
        },
        { status: 200, headers }
      );
    }

    // ── POST /api/user-positions ────────────────────────────────────────
    if (req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const direction = normalizePositionDirection(body.direction);
      if (!direction) {
        return Response.json(
          { ok: false, error: 'INVALID_DIRECTION: Direction must be LONG/BUY or SHORT/SELL', code: 'INVALID_DIRECTION', deviceId },
          { status: 400, headers }
        );
      }

      const entryPrice = Number(body.entry_price ?? body.entry);
      if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
        return Response.json(
          { ok: false, error: 'INVALID_ENTRY_PRICE: entry_price must be a positive number', code: 'INVALID_ENTRY_PRICE', deviceId },
          { status: 400, headers }
        );
      }

      const expiresIso = new Date(nowMs + FORTY_EIGHT_HOURS_MS).toISOString();
      const lotRaw = Number(body.lot_size ?? body.lots ?? 0.01);
      const record = {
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

      const { data: inserted, error } = await supabase
        .from('user_chart_positions')
        .insert(record)
        .select()
        .single();

      if (error) {
        return dbErrorResponse('POST insert', error, deviceId, headers);
      }

      return Response.json(
        {
          ok: true,
          storage_mode: 'supabase_relational',
          env_key_used: meta.activeKeyEnv,
          deviceId,
          position: inserted,
        },
        { status: 201, headers }
      );
    }

    // ── PATCH /api/user-positions ───────────────────────────────────────
    if (req.method === 'PATCH') {
      const body = (await req.json().catch(() => ({}))) as Record<string, any>;
      const id = String(url.searchParams.get('id') || body.id || '').trim();
      const nextStatus = String(body.status || 'CLOSED_MANUAL').trim().toUpperCase();
      if (!id) {
        return Response.json({ ok: false, error: 'ID_REQUIRED', code: 'ID_REQUIRED', deviceId }, { status: 400, headers });
      }
      if (!VALID_STATUSES.has(nextStatus)) {
        return Response.json({ ok: false, error: 'INVALID_STATUS', code: 'INVALID_STATUS', deviceId }, { status: 400, headers });
      }

      const patchFields = {
        status: nextStatus,
        closed_at: nextStatus === 'OPEN' ? null : (body.closed_at || nowIso),
      };

      const { data: updated, error } = await supabase
        .from('user_chart_positions')
        .update(patchFields)
        .eq('id', id)
        .or(`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`)
        .select()
        .single();

      if (error) {
        return dbErrorResponse('PATCH update', error, deviceId, headers);
      }

      return Response.json(
        { ok: true, storage_mode: 'supabase_relational', deviceId, position: updated },
        { status: 200, headers }
      );
    }

    // ── DELETE /api/user-positions?id=<uuid> ────────────────────────────
    if (req.method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) {
        return Response.json({ ok: false, error: 'ID_REQUIRED', code: 'ID_REQUIRED', deviceId }, { status: 400, headers });
      }

      const { error } = await supabase
        .from('user_chart_positions')
        .delete()
        .eq('id', id)
        .or(`device_id.eq.${deviceId},ip_hash.eq.${ipHash}`);

      if (error) {
        return dbErrorResponse('DELETE remove', error, deviceId, headers);
      }

      return Response.json(
        { ok: true, storage_mode: 'supabase_relational', deviceId, deletedId: id },
        { status: 200, headers }
      );
    }

    return Response.json({ ok: false, error: 'METHOD_NOT_ALLOWED', code: 'METHOD_NOT_ALLOWED', deviceId }, { status: 405, headers });
  } catch (err: unknown) {
    console.error('[user-positions unexpected error]', err);
    return Response.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Unexpected failure',
        code: 'USER_POSITIONS_EXCEPTION',
        deviceId,
      },
      { status: 500, headers }
    );
  }
};

export const config: Config = {
  path: '/api/user-positions',
};
