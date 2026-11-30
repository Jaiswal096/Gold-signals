/* ==========================================================================
   Gold USD — DST-Safe Timezone Resolver & Market Session Projection Engine
   Native Intl.DateTimeFormat implementation (zero heavy external libraries).
   Supports synchronous first-paint detection for TradingView + reactive switcher.
   ========================================================================== */
(function (root, factory) {
  const api = factory();
  root.GoldUsdTimezone = api;
  if (typeof globalThis !== 'undefined') globalThis.GoldUsdTimezone = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  const OVERRIDE_STORAGE_KEY = 'goldusd_tz_override';
  const USE24H_STORAGE_KEY = 'goldusd_tz_use24h';
  const FALLBACK_TZ = 'Etc/UTC';

  const TZ_ALIASES = {
    UTC: 'Etc/UTC',
    GMT: 'Etc/UTC',
    Z: 'Etc/UTC',
    'Etc/GMT': 'Etc/UTC',
    'Asia/Calcutta': 'Asia/Kolkata',
    'US/Eastern': 'America/New_York',
    'US/Central': 'America/Chicago',
    'US/Mountain': 'America/Denver',
    'US/Pacific': 'America/Los_Angeles',
    'Europe/Kiev': 'Europe/Kyiv',
    'Asia/Saigon': 'Asia/Ho_Chi_Minh',
    'Asia/Katmandu': 'Asia/Kathmandu',
    'Asia/Rangoon': 'Asia/Yangon',
    'Europe/Frankfurt': 'Europe/Berlin',
    'Australia/ACT': 'Australia/Sydney',
  };

  const SHORT_TZ_OVERRIDES = {
    'Etc/UTC': 'UTC',
    'Asia/Kolkata': 'IST',
    'Asia/Singapore': 'SGT',
    'Asia/Dubai': 'GST',
    'Asia/Hong_Kong': 'HKT',
    'Asia/Tokyo': 'JST',
    'Asia/Shanghai': 'CST',
    'Asia/Seoul': 'KST',
  };

  const TRADINGVIEW_SUPPORTED_TIMEZONES = [
    'Etc/UTC',
    'Africa/Cairo',
    'Africa/Johannesburg',
    'Africa/Lagos',
    'Africa/Nairobi',
    'America/Anchorage',
    'America/Argentina/Buenos_Aires',
    'America/Bogota',
    'America/Caracas',
    'America/Chicago',
    'America/El_Salvador',
    'America/Juneau',
    'America/Lima',
    'America/Los_Angeles',
    'America/Mexico_City',
    'America/New_York',
    'America/Phoenix',
    'America/Santiago',
    'America/Sao_Paulo',
    'America/Toronto',
    'America/Vancouver',
    'Asia/Almaty',
    'Asia/Bahrain',
    'Asia/Bangkok',
    'Asia/Chongqing',
    'Asia/Colombo',
    'Asia/Dhaka',
    'Asia/Dubai',
    'Asia/Ho_Chi_Minh',
    'Asia/Hong_Kong',
    'Asia/Jakarta',
    'Asia/Jerusalem',
    'Asia/Karachi',
    'Asia/Kathmandu',
    'Asia/Kolkata',
    'Asia/Kuwait',
    'Asia/Manila',
    'Asia/Muscat',
    'Asia/Nicosia',
    'Asia/Qatar',
    'Asia/Riyadh',
    'Asia/Seoul',
    'Asia/Shanghai',
    'Asia/Singapore',
    'Asia/Taipei',
    'Asia/Tehran',
    'Asia/Tokyo',
    'Asia/Yangon',
    'Atlantic/Reykjavik',
    'Australia/Adelaide',
    'Australia/Brisbane',
    'Australia/Perth',
    'Australia/Sydney',
    'Europe/Amsterdam',
    'Europe/Athens',
    'Europe/Belgrade',
    'Europe/Berlin',
    'Europe/Bratislava',
    'Europe/Brussels',
    'Europe/Bucharest',
    'Europe/Budapest',
    'Europe/Copenhagen',
    'Europe/Dublin',
    'Europe/Helsinki',
    'Europe/Istanbul',
    'Europe/Lisbon',
    'Europe/London',
    'Europe/Luxembourg',
    'Europe/Madrid',
    'Europe/Malta',
    'Europe/Moscow',
    'Europe/Oslo',
    'Europe/Paris',
    'Europe/Prague',
    'Europe/Riga',
    'Europe/Rome',
    'Europe/Stockholm',
    'Europe/Tallinn',
    'Europe/Vienna',
    'Europe/Vilnius',
    'Europe/Warsaw',
    'Europe/Zurich',
    'Pacific/Auckland',
    'Pacific/Honolulu',
  ];
  const TV_TZ_SET = new Set(TRADINGVIEW_SUPPORTED_TIMEZONES);

  const MAJOR_TRADING_TIMEZONES = [
    { tz: 'America/New_York', label: 'New York (COMEX / ICT Reference)' },
    { tz: 'America/Toronto', label: 'Toronto (EST/EDT)' },
    { tz: 'America/Chicago', label: 'Chicago (CME)' },
    { tz: 'America/Los_Angeles', label: 'Los Angeles (PST/PDT)' },
    { tz: 'Europe/London', label: 'London (LBMA Bullion)' },
    { tz: 'Europe/Zurich', label: 'Zurich (Swiss Refining Hub)' },
    { tz: 'Europe/Berlin', label: 'Frankfurt / Berlin (CET/CEST)' },
    { tz: 'Europe/Paris', label: 'Paris (CET/CEST)' },
    { tz: 'Asia/Dubai', label: 'Dubai (DGCX Gold)' },
    { tz: 'Asia/Kolkata', label: 'India — Mumbai / Kolkata (IST)' },
    { tz: 'Asia/Singapore', label: 'Singapore (SGT)' },
    { tz: 'Asia/Hong_Kong', label: 'Hong Kong (HKT)' },
    { tz: 'Asia/Shanghai', label: 'Shanghai (SGE Gold Fix)' },
    { tz: 'Asia/Tokyo', label: 'Tokyo (TOCOM)' },
    { tz: 'Australia/Sydney', label: 'Sydney (AEST/AEDT)' },
    { tz: 'Africa/Johannesburg', label: 'Johannesburg (SAST)' },
    { tz: 'America/Sao_Paulo', label: 'Sao Paulo (BRT)' },
    { tz: 'Etc/UTC', label: 'Coordinated Universal Time (UTC)' },
  ];

  function normalizeTimeZone(rawTz) {
    if (!rawTz || typeof rawTz !== 'string') return '';
    const trimmed = rawTz.trim();
    if (!trimmed) return '';
    return TZ_ALIASES[trimmed] || trimmed;
  }

  function isValidTimeZone(tz) {
    const norm = normalizeTimeZone(tz);
    if (!norm) return false;
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: norm });
      return true;
    } catch (_) {
      return false;
    }
  }

  function validateOrFallbackTz(tz, fallback = FALLBACK_TZ) {
    const norm = normalizeTimeZone(tz);
    return isValidTimeZone(norm) ? norm : fallback;
  }

  function getDeviceTimeZone() {
    try {
      const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const norm = normalizeTimeZone(detected);
      return isValidTimeZone(norm) ? norm : '';
    } catch (_) {
      return '';
    }
  }

  function safeReadStorage(key) {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    } catch (_) {
      return null;
    }
  }

  function safeWriteStorage(key, val) {
    try {
      if (typeof localStorage === 'undefined') return;
      if (val === null || val === undefined || val === '') localStorage.removeItem(key);
      else localStorage.setItem(key, String(val));
    } catch (_) {}
  }

  function getSavedUse24h() {
    const raw = safeReadStorage(USE24H_STORAGE_KEY);
    return raw === null ? true : raw !== 'false';
  }

  function setSavedUse24h(use24h) {
    safeWriteStorage(USE24H_STORAGE_KEY, Boolean(use24h) ? 'true' : 'false');
  }

  function getSavedOverrideTz() {
    const raw = safeReadStorage(OVERRIDE_STORAGE_KEY);
    if (!raw) return null;
    if (raw === '__IP__') return '__IP__';
    return isValidTimeZone(raw) ? normalizeTimeZone(raw) : null;
  }

  function setSavedOverrideTz(tzOrMode) {
    if (!tzOrMode || tzOrMode === 'auto') {
      safeWriteStorage(OVERRIDE_STORAGE_KEY, null);
      return;
    }
    if (tzOrMode === '__IP__') {
      safeWriteStorage(OVERRIDE_STORAGE_KEY, '__IP__');
      return;
    }
    const norm = normalizeTimeZone(tzOrMode);
    if (isValidTimeZone(norm)) {
      safeWriteStorage(OVERRIDE_STORAGE_KEY, norm);
    }
  }

  function extractTzParam(hashStr, searchStr) {
    try {
      const h = String(hashStr || (typeof window !== 'undefined' ? window.location.hash : '') || '');
      const qIdx = h.indexOf('?');
      if (qIdx >= 0) {
        const hp = new URLSearchParams(h.slice(qIdx + 1));
        if (hp.has('tz')) return hp.get('tz');
      }
      const s = String(searchStr || (typeof window !== 'undefined' ? window.location.search : '') || '');
      if (s) {
        const sp = new URLSearchParams(s.replace(/^\?/, ''));
        if (sp.has('tz')) return sp.get('tz');
      }
    } catch (_) {}
    return null;
  }

  /**
   * Synchronous resolver prioritizing:
   * 1. Explicit URL `?tz=<IANA>`
   * 2. Saved manual override (`localStorage[goldusd_tz_override]`)
   * 3. Browser OS timezone (`Intl.DateTimeFormat().resolvedOptions().timeZone`)
   * 4. Safe fallback `Etc/UTC` (upgrades asynchronously via /api/geo when OS TZ unavailable)
   */
  function resolveTimezoneState({ hashStr, searchStr } = {}) {
    const osTz = getDeviceTimeZone();
    const urlRaw = extractTzParam(hashStr, searchStr);
    const overrideRaw = getSavedOverrideTz();

    if (urlRaw && isValidTimeZone(urlRaw)) {
      return {
        timezone: normalizeTimeZone(urlRaw),
        mode: 'url',
        osTimezone: osTz || null,
        needsIpAdopt: false,
      };
    }

    if (overrideRaw && overrideRaw !== '__IP__' && isValidTimeZone(overrideRaw)) {
      return {
        timezone: overrideRaw,
        mode: 'manual',
        osTimezone: osTz || null,
        needsIpAdopt: false,
      };
    }

    if (overrideRaw === '__IP__') {
      return {
        timezone: osTz || FALLBACK_TZ,
        mode: 'ip',
        osTimezone: osTz || null,
        needsIpAdopt: true,
      };
    }

    if (osTz && osTz !== 'Etc/UTC') {
      return {
        timezone: osTz,
        mode: 'auto',
        osTimezone: osTz,
        needsIpAdopt: false,
      };
    }

    return {
      timezone: osTz || FALLBACK_TZ,
      mode: 'auto',
      osTimezone: osTz || null,
      needsIpAdopt: true,
    };
  }

  function getWallClockParts(targetTz = FALLBACK_TZ, refDate = new Date()) {
    const tz = validateOrFallbackTz(targetTz);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(refDate);

    const readNum = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
    const year = readNum('year');
    const month = readNum('month');
    const day = readNum('day');
    const hour = readNum('hour') % 24;
    const minute = readNum('minute');
    const second = readNum('second');

    return {
      year,
      month,
      day,
      hour,
      minute,
      second,
      minutesOfDay: hour * 60 + minute,
      secondsOfDay: hour * 3600 + minute * 60 + second,
    };
  }

  function getCurrentOffsetMinutes(targetTz, refDate = new Date()) {
    const tz = validateOrFallbackTz(targetTz);
    const p = getWallClockParts(tz, refDate);
    const asUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return Math.round((asUtcMs - refDate.getTime()) / 60_000);
  }

  function formatUtcOffsetLabel(targetTz, refDate = new Date()) {
    const mins = getCurrentOffsetMinutes(targetTz, refDate);
    const sign = mins >= 0 ? '+' : '-';
    const abs = Math.abs(mins);
    const h = String(Math.floor(abs / 60)).padStart(2, '0');
    const m = String(abs % 60).padStart(2, '0');
    return `UTC${sign}${h}:${m}`;
  }

  function getShortTzName(targetTz = FALLBACK_TZ, refDate = new Date()) {
    const tz = validateOrFallbackTz(targetTz);
    try {
      const locale = tz === 'Europe/London' ? 'en-GB' : 'en-US';
      const parts = new Intl.DateTimeFormat(locale, {
        timeZone: tz,
        timeZoneName: 'short',
      }).formatToParts(refDate);
      const raw = parts.find((p) => p.type === 'timeZoneName')?.value || '';
      if (tz === 'Europe/London' && raw === 'GMT+1') return 'BST';
      if (raw && !/^GMT[+-]/.test(raw)) {
        if (tz === 'Etc/UTC' && raw === 'GMT') return 'UTC';
        return raw;
      }
      if (SHORT_TZ_OVERRIDES[tz]) return SHORT_TZ_OVERRIDES[tz];
      return raw || 'UTC';
    } catch (_) {
      return SHORT_TZ_OVERRIDES[tz] || 'UTC';
    }
  }

  function mapToTradingViewTimezone(ianaTz) {
    const norm = normalizeTimeZone(ianaTz);
    if (!norm || !isValidTimeZone(norm)) return FALLBACK_TZ;
    if (TV_TZ_SET.has(norm)) return norm;

    const winterRef = new Date(Date.UTC(new Date().getUTCFullYear(), 0, 15, 12, 0, 0));
    const summerRef = new Date(Date.UTC(new Date().getUTCFullYear(), 6, 15, 12, 0, 0));
    const targetWin = getCurrentOffsetMinutes(norm, winterRef);
    const targetSum = getCurrentOffsetMinutes(norm, summerRef);

    // Check major trading hubs first so hubs with identical DST rules win over non-DST locales
    const orderedCandidates = [
      ...MAJOR_TRADING_TIMEZONES.map((h) => h.tz).filter((t) => TV_TZ_SET.has(t)),
      ...TRADINGVIEW_SUPPORTED_TIMEZONES,
    ];

    let bestTz = FALLBACK_TZ;
    let bestScore = Infinity;
    for (const candidate of orderedCandidates) {
      const score = Math.abs(getCurrentOffsetMinutes(candidate, winterRef) - targetWin)
        + Math.abs(getCurrentOffsetMinutes(candidate, summerRef) - targetSum);
      if (score === 0) return candidate;
      if (score < bestScore) {
        bestScore = score;
        bestTz = candidate;
      }
    }
    return bestTz;
  }

  function formatLocalTimestamp(isoString, targetTz = FALLBACK_TZ, use24h = true) {
    if (!isoString) return '—';
    const dt = isoString instanceof Date ? isoString : new Date(isoString);
    if (Number.isNaN(dt.getTime())) return String(isoString);

    const tz = validateOrFallbackTz(targetTz);
    const p = getWallClockParts(tz, dt);
    const datePart = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    const shortTz = getShortTzName(tz, dt);

    if (use24h) {
      return `${datePart} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ${shortTz}`;
    }
    const period = p.hour >= 12 ? 'PM' : 'AM';
    const h12 = p.hour % 12 || 12;
    return `${datePart} ${String(h12).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ${period} ${shortTz}`;
  }

  function formatLocalTimeOnly(dateOrIso, targetTz = FALLBACK_TZ, use24h = true, includeSeconds = false) {
    const dt = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso || Date.now());
    if (Number.isNaN(dt.getTime())) return '—';
    const tz = validateOrFallbackTz(targetTz);
    const p = getWallClockParts(tz, dt);
    const shortTz = getShortTzName(tz, dt);
    const secStr = includeSeconds ? `:${String(p.second).padStart(2, '0')}` : '';

    if (use24h) {
      return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}${secStr} ${shortTz}`;
    }
    const period = p.hour >= 12 ? 'PM' : 'AM';
    const h12 = p.hour % 12 || 12;
    return `${String(h12).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}${secStr} ${period} ${shortTz}`;
  }

  function formatInstitutionalTooltip(isoString, targetTz = FALLBACK_TZ, use24h = true) {
    if (!isoString) return '';
    const dt = isoString instanceof Date ? isoString : new Date(isoString);
    if (Number.isNaN(dt.getTime())) return '';
    const nyStr = formatLocalTimestamp(dt, 'America/New_York', use24h);
    const utcStr = dt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    if (targetTz === 'America/New_York') return `UTC: ${utcStr}`;
    if (targetTz === 'Etc/UTC') return `New York: ${nyStr}`;
    return `New York: ${nyStr} | UTC: ${utcStr}`;
  }

  /**
   * Solves today's exact UTC Date corresponding to `(hour, minute)` in `sourceTz`
   * (handles both US and UK/EU DST switches cleanly).
   */
  function wallClockToUtcDate(sourceTz, targetHour, targetMinute = 0, refDate = new Date()) {
    const tz = validateOrFallbackTz(sourceTz);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(refDate);

    const y = Number(parts.find((p) => p.type === 'year')?.value || refDate.getUTCFullYear());
    const m = Number(parts.find((p) => p.type === 'month')?.value || (refDate.getUTCMonth() + 1));
    const d = Number(parts.find((p) => p.type === 'day')?.value || refDate.getUTCDate());

    let utcMs = Date.UTC(y, m - 1, d, targetHour, targetMinute, 0);
    for (let i = 0; i < 2; i += 1) {
      const rendered = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date(utcMs));

      const ry = Number(rendered.find((p) => p.type === 'year')?.value);
      const rm = Number(rendered.find((p) => p.type === 'month')?.value);
      const rd = Number(rendered.find((p) => p.type === 'day')?.value);
      const rh = Number(rendered.find((p) => p.type === 'hour')?.value) % 24;
      const rmin = Number(rendered.find((p) => p.type === 'minute')?.value);

      const diffMs = Date.UTC(y, m - 1, d, targetHour, targetMinute) - Date.UTC(ry, rm - 1, rd, rh, rmin);
      utcMs += diffMs;
    }
    return new Date(utcMs);
  }

  function nyWallClockToUtcDate(nyHour, nyMinute = 0, refDate = new Date()) {
    return wallClockToUtcDate('America/New_York', nyHour, nyMinute, refDate);
  }

  function formatWallClockWindowInLocalTz(sourceTz, startHour, startMin, endHour, endMin, targetTz = FALLBACK_TZ, use24h = true, refDate = new Date()) {
    const startUtc = wallClockToUtcDate(sourceTz, startHour, startMin, refDate);
    const endUtc = wallClockToUtcDate(sourceTz, endHour, endMin, refDate);
    const tz = validateOrFallbackTz(targetTz);

    const formatClock = (dt) => {
      const p = getWallClockParts(tz, dt);
      if (use24h) return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
      const period = p.hour >= 12 ? 'PM' : 'AM';
      const h12 = p.hour % 12 || 12;
      return `${String(h12).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}${period}`;
    };

    const shortTz = getShortTzName(tz, startUtc);
    return `${formatClock(startUtc)}–${formatClock(endUtc)} ${shortTz}`;
  }

  function formatNyWindowInLocalTz(startNyHour, startNyMin, endNyHour, endNyMin, targetTz = FALLBACK_TZ, use24h = true, refDate = new Date()) {
    return formatWallClockWindowInLocalTz('America/New_York', startNyHour, startNyMin, endNyHour, endNyMin, targetTz, use24h, refDate);
  }

  function nextNyWallClockDate(nyHour, nyMinute = 0, minOffsetDays = 0, refDate = new Date()) {
    const refPlusDays = new Date(refDate.getTime() + minOffsetDays * 86_400_000);
    let dt = nyWallClockToUtcDate(nyHour, nyMinute, refPlusDays);
    if (dt.getTime() <= refDate.getTime() + 300_000) {
      dt = nyWallClockToUtcDate(nyHour, nyMinute, new Date(refPlusDays.getTime() + 86_400_000));
    }
    return dt;
  }

  return {
    OVERRIDE_STORAGE_KEY,
    USE24H_STORAGE_KEY,
    FALLBACK_TZ,
    TRADINGVIEW_SUPPORTED_TIMEZONES,
    MAJOR_TRADING_TIMEZONES,
    normalizeTimeZone,
    isValidTimeZone,
    validateOrFallbackTz,
    getDeviceTimeZone,
    getSavedUse24h,
    setSavedUse24h,
    getSavedOverrideTz,
    setSavedOverrideTz,
    resolveTimezoneState,
    getWallClockParts,
    getCurrentOffsetMinutes,
    formatUtcOffsetLabel,
    getShortTzName,
    mapToTradingViewTimezone,
    formatLocalTimestamp,
    formatLocalTimeOnly,
    formatInstitutionalTooltip,
    wallClockToUtcDate,
    nyWallClockToUtcDate,
    formatWallClockWindowInLocalTz,
    formatNyWindowInLocalTz,
    nextNyWallClockDate,
  };
});
