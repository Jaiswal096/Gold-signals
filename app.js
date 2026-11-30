/* ==========================================================================
   MANUS MAX AI 6.0 — XAU/USD Live Signal Engine
   Strictly binds to serverless endpoints:
     - GET /api/spot?tf=<tf>&include_candles=true
     - GET /api/signals/live?tf=<tf>
     - GET /api/signals/history?source=AUTO
     - GET/POST/DELETE /api/drawings
   Zero silent fake/demo signals disguised as live data.
   Hash-query routing (#terminal?tf=M5), AbortController-backed polling,
   explicit feed state machine (LOADING / LIVE / STALE / ERROR + Demo Mode),
   2-column rectangular feed grid, and TradingView Full-Size Enlarge support.
   ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  /* ========================================================================
     1. TOP-LEVEL STATE & CONFIGURATION (Initialized before any function call)
     ======================================================================== */
  const TV_INTERVAL_MAP = {
    M1: '1',
    M5: '5',
    M15: '15',
    M30: '30',
    H1: '60',
    H4: '240',
  };
  const VALID_TFS = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4'];
  const DEFAULT_TF = 'M5';
  const POLL_INTERVAL_BY_TF = {
    M1: 15_000,
    M5: 30_000,
    M15: 30_000,
    M30: 30_000,
    H1: 45_000,
    H4: 60_000,
  };

  const state = {
    currentTab: 'terminal',
    timeframe: DEFAULT_TF,
    pollIntervalMs: POLL_INTERVAL_BY_TF[DEFAULT_TF],
    showIndicators: true,
    goldPrice: null,
    goldChangePts: null,
    goldChangePct: null,
    dataProvider: null,
    lastFetchTime: null,
    macro: null,
    indicators: null,
    smcAnalysis: null,
    ohlcHistory: [],
    liveSignals: [],
    futureSetups: [],
    allSignals: [],
    signal: null,
    feedState: 'LOADING', // 'LOADING' | 'LIVE' | 'STALE' | 'ERROR'
    lastSignalsSyncAt: null,
    lastSignalsError: null,
    consecutiveSignalErrors: 0,
    feedDirFilter: 'ALL', // 'ALL' | 'BUY' | 'SELL'
    feedActiveOnly: false,
    feedShowAllTfs: false,
    demoMode: false,
    tvEnlarged: false,
    botHistory: [],
    botMetrics: null,
    userDrawings: [],
    lwUserDrawingLines: [],
    detectedIpKey: null,
    newsEvents: buildUpcomingNewsSchedule(),
    persistKey: null,
    lwChart: null,
    lwCandleSeries: null,
    lwSeries: {},
    calcSeeded: false,
    calcDirection: 'BUY',
    strategyFilter: 'ALL',
  };

  let spotPollTimerId = null;
  let signalsPollTimerId = null;
  let historyPollTimerId = null;
  let healthTickTimerId = null;
  let lastLivePayload = null;

  let spotAbortCtrl = null;
  let signalsAbortCtrl = null;
  let historyAbortCtrl = null;

  const navTabs = document.querySelectorAll('.nav-tab');
  const tabContents = document.querySelectorAll('.tab-content');
  const livePriceEl = document.getElementById('live-gold-price');
  const liveChangeEl = document.getElementById('live-gold-change');
  const tcbPriceEl = document.getElementById('tcb-live-price');
  const tcbChangeEl = document.getElementById('tcb-live-change');
  const tcbSessionEl = document.getElementById('tcb-session-badge');
  const liveCurrentEl = document.getElementById('sig-current-live');
  const historyBody = document.getElementById('history-table-body');
  const apiStatusText = document.getElementById('api-status-text');

  /* ========================================================================
     2. HASH-QUERY ROUTE PARSER & TIMEFRAME MAPPING
     ======================================================================== */
  const ROUTE_ALIASES = {
    terminal: 'terminal',
    strategies: 'strategies',
    'strategy-library': 'strategies',
    library: 'strategies',
    engine: 'engine',
    calculator: 'calculator',
    risk: 'calculator',
    calc: 'calculator',
    'risk-calculator': 'calculator',
    'risk-sl-tp': 'calculator',
    'sl-tp': 'calculator',
    blueprint: 'blueprint',
    roadmap: 'blueprint',
    api: 'blueprint',
  };

  function resolveRoute(candidate) {
    const clean = String(candidate || '').trim().toLowerCase();
    const mapped = ROUTE_ALIASES[clean] || clean || 'terminal';
    return document.getElementById(`tab-${mapped}`) ? mapped : 'terminal';
  }

  /**
   * Centralized Hash-Query parser (`#blueprint?tf=M5`, `#risk?tf=H1`, `#terminal?tf=M5`).
   * Extracts route, canonical timeframe, TradingView interval, and URLSearchParams
   * cleanly even when `window.location.search` is empty.
   */
  function parseHashUrl(hashStr = window.location.hash, searchStr = window.location.search) {
    const clean = String(hashStr || '#terminal').replace(/^#\/?/, '');
    const [routeSegment = '', queryString = ''] = clean.split('?');
    const routePath = routeSegment.trim().toLowerCase();
    const params = new URLSearchParams(queryString);

    if (!params.has('tf') && searchStr) {
      const searchParams = new URLSearchParams(searchStr);
      if (searchParams.has('tf')) params.set('tf', searchParams.get('tf'));
      if (!routePath && searchParams.has('tab')) params.set('tab', searchParams.get('tab'));
    }

    const rawTf = (params.get('tf') || DEFAULT_TF).trim().toUpperCase();
    const tfWasValid = VALID_TFS.includes(rawTf);
    const tf = tfWasValid ? rawTf : DEFAULT_TF;

    const requestedRoute = routePath || (params.get('tab') || '').trim().toLowerCase() || 'terminal';
    const route = resolveRoute(requestedRoute);

    return {
      route,
      requestedRoute,
      tf,
      tfWasValid,
      tvInterval: TV_INTERVAL_MAP[tf] || TV_INTERVAL_MAP[DEFAULT_TF],
      params,
    };
  }

  function parseHashRoute(hashStr = window.location.hash, searchStr = window.location.search) {
    return parseHashUrl(hashStr, searchStr);
  }
  window.parseHashUrl = parseHashUrl;

  function computeUtcMarketSession(now = new Date()) {
    const h = now.getUTCHours();
    if (h >= 8 && h < 13) return { label: 'LONDON', cls: 'session-london' };
    if (h >= 13 && h < 16) return { label: 'LDN-NY OVERLAP', cls: 'session-overlap' };
    if (h >= 16 && h < 22) return { label: 'NEW YORK', cls: 'session-ny' };
    return { label: 'ASIAN', cls: 'session-asian' };
  }

  function updateSessionBadge() {
    if (!tcbSessionEl) return;
    const sess = computeUtcMarketSession();
    if (tcbSessionEl.textContent !== sess.label) {
      tcbSessionEl.textContent = sess.label;
    }
    tcbSessionEl.className = `tcb-session-badge ${sess.cls}`;
  }

  /* ========================================================================
     3. UTILITIES & ERROR REPORTING
     ======================================================================== */
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatPrice(price) {
    if (price === null || price === undefined || Number.isNaN(Number(price))) return '—';
    return '$' + Number(price).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatUtcTimestamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  function showHttpErrorBanner(context, message) {
    console.error('[MANUS MAX]', context, message);
    const terminal = document.getElementById('tab-terminal');
    if (!terminal) return;
    let bar = document.getElementById('http-error-banner');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'http-error-banner';
      bar.className = 'http-error-banner';
      const controlBar = document.getElementById('terminal-control-bar');
      if (controlBar && controlBar.nextSibling) {
        terminal.insertBefore(bar, controlBar.nextSibling);
      } else {
        terminal.insertBefore(bar, terminal.firstChild);
      }
    }
    bar.style.display = 'flex';
    bar.innerHTML = `
      <span>⚠ <strong>[${escapeHtml(context)}]</strong> ${escapeHtml(message)}</span>
      <div style="display:flex;gap:8px;align-items:center;">
        <button class="btn btn-outline btn-xs" id="btn-retry-http-err" style="padding:2px 8px;font-size:10px;">Retry</button>
        <button class="btn btn-outline btn-xs" id="btn-dismiss-http-err" style="padding:2px 8px;font-size:10px;">Dismiss</button>
      </div>
    `;
    document.getElementById('btn-dismiss-http-err')?.addEventListener('click', () => {
      bar.style.display = 'none';
    });
    document.getElementById('btn-retry-http-err')?.addEventListener('click', () => {
      triggerFullRefresh();
    });
  }

  function clearHttpErrorBanner() {
    const bar = document.getElementById('http-error-banner');
    if (bar) bar.style.display = 'none';
  }

  function showNotification(message) {
    let toast = document.getElementById('app-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'app-toast';
      toast.style.cssText = `
        position: fixed; bottom: 24px; right: 24px;
        background: linear-gradient(135deg, #f5c242, #eab308);
        color: #090d16; padding: 12px 20px; border-radius: 8px;
        font-weight: 800; font-size: 13px;
        box-shadow: 0 8px 24px rgba(245,194,66,0.4);
        z-index: 9999; transition: all 0.3s ease; max-width: 420px; line-height: 1.4;
      `;
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
    setTimeout(() => {
      if (toast) {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(10px)';
      }
    }, 3500);
  }

  /* ========================================================================
     4. PERSISTENCE (User UI Preferences Only)
     ======================================================================== */
  function initPersistence() {
    try {
      const fingerprint = btoa(navigator.userAgent + screen.width + screen.height).slice(0, 16);
      state.persistKey = `manus_max_v64_${fingerprint}`;
      const saved = localStorage.getItem(state.persistKey);
      if (saved) {
        const data = JSON.parse(saved);
        if (data.timeframe && VALID_TFS.includes(data.timeframe)) state.timeframe = data.timeframe;
        if (typeof data.showIndicators === 'boolean') state.showIndicators = data.showIndicators;
      }
    } catch (err) {
      console.warn('[MANUS MAX] initPersistence', err.message);
    }
  }

  function savePersistence() {
    try {
      if (!state.persistKey) return;
      localStorage.setItem(state.persistKey, JSON.stringify({
        timeframe: state.timeframe,
        showIndicators: state.showIndicators,
        lastSaved: new Date().toISOString(),
      }));
    } catch (err) {
      console.warn('[MANUS MAX] savePersistence', err.message);
    }
  }

  /* ========================================================================
     5. ABORT-CONTROLLED FETCH HELPER
     ======================================================================== */
  async function fetchJsonWithAbort(url, prevCtrl, timeoutMs = 12_000) {
    if (prevCtrl) {
      try { prevCtrl.abort('superseded'); } catch (_) {}
    }
    const ctrl = new AbortController();
    let timedOut = false;
    const timerId = setTimeout(() => {
      timedOut = true;
      try { ctrl.abort('timeout'); } catch (_) {}
    }, timeoutMs);

    try {
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timerId);
      const data = await res.json().catch(() => null);
      return { ctrl, aborted: false, timedOut: false, res, data };
    } catch (err) {
      clearTimeout(timerId);
      if (ctrl.signal.aborted && !timedOut) {
        return { ctrl, aborted: true, timedOut: false, res: null, data: null };
      }
      const message = timedOut
        ? `Request timed out (${Math.round(timeoutMs / 1000)}s)`
        : (err?.message || 'Network or CORS request failure');
      return { ctrl, aborted: false, timedOut, res: null, data: null, error: message };
    }
  }

  /* ========================================================================
     6. LIVE SPOT + OHLCV + MACRO ENGINE (/api/spot)
     ======================================================================== */
  async function fetchSpotAndCandles(tf = state.timeframe, { forceRefresh = false } = {}) {
    const requestedTf = VALID_TFS.includes(tf) ? tf : DEFAULT_TF;
    const endpoint = `/api/spot?tf=${encodeURIComponent(requestedTf)}&include_candles=true&limit=200${forceRefresh ? '&refresh=1' : ''}`;

    const prev = spotAbortCtrl;
    const result = await fetchJsonWithAbort(endpoint, prev, 12_000);
    spotAbortCtrl = result.ctrl;

    if (result.aborted) return null;

    if (result.error || !result.res) {
      const msg = result.error || 'Spot feed unreachable';
      setApiStatusError('SPOT FEED UNREACHABLE');
      updatePriceErrorUI('FEED ERR', msg);
      showHttpErrorBanner('/api/spot', msg);
      showChartErrorOverlay(msg);
      return null;
    }

    const { res, data } = result;
    if (!res.ok) {
      const detail = data?.detail || data?.error || res.statusText || 'Unknown error';
      setApiStatusError(`FEED ERROR ${res.status}`);
      updatePriceErrorUI(`ERR ${res.status}`, detail);
      showHttpErrorBanner(`/api/spot HTTP ${res.status}`, detail);
      showChartErrorOverlay(`HTTP ${res.status}: ${detail}`);
      return null;
    }

    if (!data || typeof data.spot !== 'number' || !Array.isArray(data.candles)) {
      const msg = 'Malformed /api/spot payload';
      setApiStatusError('PAYLOAD ERROR');
      showHttpErrorBanner('/api/spot', msg);
      showChartErrorOverlay(msg);
      return null;
    }

    // Ignore stale timeframe payload if user switched while awaiting response
    if (requestedTf !== state.timeframe) return null;

    clearHttpErrorBanner();
    hideChartOverlayMsg();

    const prevPrice = state.goldPrice;
    const tickDir = prevPrice !== null
      ? (data.spot > prevPrice ? 'up' : data.spot < prevPrice ? 'down' : null)
      : null;

    state.goldPrice = data.spot;
    state.goldChangePts = data.change ?? 0;
    state.goldChangePct = data.changePercent ?? 0;
    state.dataProvider = data.provider || 'Server OHLCV';
    state.lastFetchTime = new Date();
    state.ohlcHistory = data.candles;
    if (data.macro) state.macro = data.macro;

    updateTopTickerUI(tickDir);
    updateMacroStreamUI();
    updateChartCandlesAndEMAs(data.candles, requestedTf, data.provider);

    if (!state.calcSeeded) {
      seedCalculatorFromMarket();
    }

    return data;
  }

  function updatePriceErrorUI(codeLabel, detail) {
    if (livePriceEl) livePriceEl.textContent = codeLabel;
    if (tcbPriceEl) tcbPriceEl.textContent = codeLabel;
    if (liveChangeEl) {
      liveChangeEl.textContent = detail;
      liveChangeEl.className = 'ticker-change text-ruby';
    }
    if (tcbChangeEl) {
      tcbChangeEl.textContent = detail;
      tcbChangeEl.className = 'tcb-chg font-mono tabular-nums text-ruby';
    }
  }

  function setApiStatusLive(provider) {
    const t = state.lastFetchTime ? state.lastFetchTime.toISOString().slice(11, 19) + ' UTC' : '';
    if (apiStatusText) {
      apiStatusText.textContent = `LIVE • ${provider} • ${t}`;
      apiStatusText.style.color = '#10b981';
    }
    const dot = document.getElementById('api-status-dot');
    if (dot) dot.style.backgroundColor = '#10b981';
  }

  function setApiStatusError(label) {
    if (apiStatusText) {
      apiStatusText.textContent = `⚠ ${label}`;
      apiStatusText.style.color = '#ef4444';
    }
    const dot = document.getElementById('api-status-dot');
    if (dot) dot.style.backgroundColor = '#ef4444';
  }

  function updateTopTickerUI(tickDir) {
    const formatted = formatPrice(state.goldPrice);
    const pts = Number(state.goldChangePts || 0);
    const pct = Number(state.goldChangePct || 0);
    const isPos = pts >= 0;
    const chgText = `${isPos ? '+' : ''}${pct.toFixed(2)}% (${isPos ? '+' : ''}${pts.toFixed(2)})`;

    const flashTarget = (el) => {
      if (!el) return;
      el.textContent = formatted;
      el.classList.remove('tick-up', 'tick-down', 'price-flash');
      void el.offsetWidth;
      if (tickDir === 'up') el.classList.add('tick-up');
      else if (tickDir === 'down') el.classList.add('tick-down');
      else el.classList.add('price-flash');
      setTimeout(() => el.classList.remove('tick-up', 'tick-down', 'price-flash'), 380);
    };

    flashTarget(livePriceEl);
    flashTarget(tcbPriceEl);

    if (liveCurrentEl) liveCurrentEl.textContent = formatted;
    if (liveChangeEl) {
      liveChangeEl.textContent = chgText;
      liveChangeEl.className = `ticker-change ${isPos ? 'text-emerald' : 'text-ruby'}`;
    }
    if (tcbChangeEl) {
      tcbChangeEl.textContent = chgText;
      tcbChangeEl.className = `tcb-chg font-mono tabular-nums ${isPos ? 'text-emerald' : 'text-ruby'}`;
    }

    document.querySelectorAll('.live-price-ref').forEach((el) => {
      el.textContent = formatted;
    });
    updateDrawingsDistances(state.goldPrice);
    setApiStatusLive(state.dataProvider);

    const m = state.macro || {};
    const dxyEl = document.getElementById('ticker-dxy');
    const dxyChgEl = document.getElementById('ticker-dxy-change');
    if (dxyEl) dxyEl.textContent = m.dxy != null ? m.dxy.toFixed(2) : '—';
    if (dxyChgEl) {
      if (m.dxy_change_pct != null) {
        const up = m.dxy_change_pct >= 0;
        dxyChgEl.textContent = `${up ? '+' : ''}${m.dxy_change_pct.toFixed(2)}%`;
        dxyChgEl.className = `ticker-change ${up ? 'text-emerald' : 'text-ruby'}`;
      } else {
        dxyChgEl.textContent = '—';
      }
    }

    const us10yEl = document.getElementById('ticker-us10y');
    const us10yChgEl = document.getElementById('ticker-us10y-change');
    if (us10yEl) us10yEl.textContent = m.us10y != null ? `${m.us10y.toFixed(2)}%` : '—';
    if (us10yChgEl) {
      if (m.us10y_change_bps != null) {
        const up = m.us10y_change_bps >= 0;
        us10yChgEl.textContent = `${up ? '+' : ''}${m.us10y_change_bps} bps`;
        us10yChgEl.className = `ticker-change ${up ? 'text-ruby' : 'text-emerald'}`;
      } else {
        us10yChgEl.textContent = '—';
      }
    }

    const ryEl = document.getElementById('ticker-realyield');
    const ryBadgeEl = document.getElementById('ticker-realyield-badge');
    if (ryEl) {
      ryEl.textContent = m.real_yield_est != null ? `${m.real_yield_est >= 0 ? '+' : ''}${m.real_yield_est.toFixed(2)}%` : '—';
      ryEl.className = `ticker-val ${m.real_yield_est != null && m.real_yield_est <= 1.5 ? 'text-emerald' : 'text-gold'}`;
    }
    if (ryBadgeEl && m.real_yield_est != null) {
      const bullish = m.real_yield_est <= 2.0;
      ryBadgeEl.textContent = bullish ? 'BULLISH AU' : 'HEADWIND';
      ryBadgeEl.className = `ticker-badge ${bullish ? 'badge-bullish' : 'badge-gold'}`;
    }

    const auAgEl = document.getElementById('ticker-auag');
    const auAgBadgeEl = document.getElementById('ticker-auag-badge');
    if (auAgEl) auAgEl.textContent = m.gold_silver_ratio != null ? m.gold_silver_ratio.toFixed(1) : '—';
    if (auAgBadgeEl && m.gold_silver_ratio != null) {
      auAgBadgeEl.textContent = m.gold_silver_ratio >= 80 ? 'ELEVATED' : 'NORMAL';
    }
  }

  function updateChartDataLabel(provider) {
    let labelEl = document.getElementById('chart-data-label');
    if (!labelEl) {
      const container = document.getElementById('lw-chart-container');
      if (container && container.parentElement) {
        labelEl = document.createElement('div');
        labelEl.id = 'chart-data-label';
        labelEl.style.cssText = `
          font-size:10px;color:rgba(255,255,255,0.6);padding:6px 10px;
          font-family:var(--font-mono, monospace);border-top:1px solid rgba(255,255,255,0.06);
          background: rgba(6, 9, 16, 0.75);
        `;
        container.parentElement.appendChild(labelEl);
      }
    }
    if (labelEl && state.lastFetchTime) {
      const age = Math.max(0, Math.round((Date.now() - state.lastFetchTime.getTime()) / 1000));
      const timeStr = state.lastFetchTime.toISOString().slice(11, 19) + ' UTC';
      const ageColor = age > 90 ? '#ef4444' : age > 45 ? '#f5c242' : '#10b981';
      labelEl.innerHTML = `Data: <strong>${escapeHtml(provider || state.dataProvider || '—')}</strong> (${state.timeframe}) | Candles: ${state.ohlcHistory.length} | Updated: ${timeStr} | Freshness: <span style="color:${ageColor}">${age}s</span>`;
    }
  }

  /* ========================================================================
     7. LIVE SIGNALS FEED STATE MACHINE (LOADING / LIVE / STALE / ERROR + DEMO)
     ======================================================================== */
  /**
   * Normalizes any raw signal payload into the canonical SignalItem shape.
   */
  function normalizeSignalItem(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const dirUpper = String(raw.direction || '').toUpperCase();
    const direction = dirUpper === 'SHORT' || dirUpper === 'SELL' ? 'SELL' : 'BUY';

    const statusMap = {
      LIVE: 'ACTIVE',
      ACTIVE: 'ACTIVE',
      FUTURE_SETUP: 'PENDING',
      PENDING: 'PENDING',
      HIT_TP1: 'TP1_HIT',
      TP1_HIT: 'TP1_HIT',
      HIT_TP2: 'TP2_HIT',
      TP2_HIT: 'TP2_HIT',
      HIT_TP3: 'TP3_HIT',
      TP3_HIT: 'TP3_HIT',
      HIT_SL: 'SL_HIT',
      SL_HIT: 'SL_HIT',
      EXPIRED: 'EXPIRED',
      CLOSED: 'EXPIRED',
    };
    const status = statusMap[String(raw.status || '').toUpperCase()] || 'PENDING';

    const entry = Number(raw.entry ?? raw.entry_price ?? 0);
    const stopLoss = Number(raw.stopLoss ?? raw.stop_loss ?? 0);
    const riskDist = Math.abs(entry - stopLoss);
    const ind = raw.indicators_json || raw.indicators || {};

    const calcRr = (price, fallback) =>
      riskDist > 0 && price != null ? Number((Math.abs(price - entry) / riskDist).toFixed(1)) : fallback;

    let takeProfits;
    if (Array.isArray(raw.takeProfits) && raw.takeProfits.length > 0) {
      takeProfits = raw.takeProfits.map((tp, idx) => ({
        level: tp.level || idx + 1,
        price: Number(tp.price),
        rr: Number(tp.rr ?? calcRr(tp.price, idx === 0 ? 2.0 : idx === 1 ? 3.5 : 6.0)),
        ...(tp.partialClosePct != null ? { partialClosePct: Number(tp.partialClosePct) } : {}),
      }));
    } else {
      const tp1 = raw.tp1 != null ? Number(raw.tp1) : null;
      const tp2 = raw.tp2 != null ? Number(raw.tp2) : null;
      const tp3 = raw.tp3 != null ? Number(raw.tp3) : null;
      takeProfits = [
        tp1 != null ? { level: 1, price: tp1, rr: calcRr(tp1, 2.0), partialClosePct: 50 } : null,
        tp2 != null ? { level: 2, price: tp2, rr: calcRr(tp2, 3.5), partialClosePct: 30 } : null,
        tp3 != null ? { level: 3, price: tp3, rr: calcRr(tp3, 6.0), partialClosePct: 20 } : null,
      ].filter(Boolean);
    }

    const rrNumeric = Number(raw.rr_ratio ?? takeProfits[0]?.rr ?? 2.0);
    const riskReward = raw.riskReward || `1:${rrNumeric.toFixed(1)}`;

    let entryZone;
    const rawZone = raw.entryZone || ind.entry_zone;
    if (Array.isArray(rawZone) && rawZone.length === 2) {
      entryZone = [Number(rawZone[0]), Number(rawZone[1])];
    } else if (Array.isArray(ind.ob) && ind.ob.length === 2) {
      entryZone = [Number(ind.ob[0]), Number(ind.ob[1])];
    } else if (Array.isArray(ind.fvg) && ind.fvg.length === 2) {
      entryZone = [Number(ind.fvg[0]), Number(ind.fvg[1])];
    }

    const defaultBias = direction === 'BUY' ? 'BULLISH' : 'BEARISH';
    const rawConf = raw.confluences || ind.confluences || {};
    const confluences = {
      smc: {
        structure: rawConf.smc?.structure || (ind.choch ? `${direction === 'BUY' ? 'Bullish' : 'Bearish'} CHoCH/BOS @ $${ind.choch.level}` : `${direction === 'BUY' ? 'Bullish' : 'Bearish'} SMC Structure`),
        zone: rawConf.smc?.zone || (entryZone ? `${raw.timeframe || state.timeframe} Zone $${entryZone[0].toFixed(2)}–$${entryZone[1].toFixed(2)}` : `${raw.timeframe || state.timeframe} Entry @ $${entry.toFixed(2)}`),
        ...(rawConf.smc?.liquidity ? { liquidity: rawConf.smc.liquidity } : (ind.swing_low || ind.swing_high ? { liquidity: `Swing Pool @ $${direction === 'BUY' ? (ind.swing_low ?? ind.swing_high) : (ind.swing_high ?? ind.swing_low)}` } : {})),
        bias: rawConf.smc?.bias || (ind.ema_trend === 'BULLISH' || ind.ema_trend === 'BEARISH' ? ind.ema_trend : defaultBias),
      },
      priceAction: {
        pattern: rawConf.priceAction?.pattern || (ind.price_action && ind.price_action !== 'NONE' ? ind.price_action : (raw.reason || 'Zone reaction confirmation')),
        ...(rawConf.priceAction?.keyLevel ? { keyLevel: rawConf.priceAction.keyLevel } : { keyLevel: `$${entry.toFixed(2)}` }),
      },
      ema: {
        alignment: rawConf.ema?.alignment || ind.ema_cross || (ind.ema_trend === 'BULLISH' ? 'BULLISH_TREND' : ind.ema_trend === 'BEARISH' ? 'BEARISH_TREND' : 'FLAT'),
        ...(rawConf.ema?.ema9 != null || ind.ema9 != null ? { ema9: Number(rawConf.ema?.ema9 ?? ind.ema9) } : {}),
        ...(rawConf.ema?.ema15 != null || ind.ema15 != null ? { ema15: Number(rawConf.ema?.ema15 ?? ind.ema15) } : {}),
        note: rawConf.ema?.note || (ind.ema9 != null && ind.ema15 != null ? `EMA 9 ($${ind.ema9}) ${ind.ema9 >= ind.ema15 ? '>' : '<'} EMA 15 ($${ind.ema15})` : 'EMA 9/15 momentum filter'),
      },
    };

    const tags = Array.isArray(raw.tags) && raw.tags.length > 0
      ? raw.tags
      : Array.isArray(ind.tags) && ind.tags.length > 0
        ? ind.tags
        : [raw.strategy || 'SMC', entryZone ? 'OB/FVG' : 'Liq', confluences.ema.alignment.includes('BULLISH') ? 'EMA 9>15' : 'EMA 9<15'];

    const expiresAt = raw.expiresAt || ind.expires_at;
    const invalidationNote = raw.invalidationNote || ind.invalidation_note ||
      `${raw.timeframe || state.timeframe} close ${direction === 'BUY' ? 'below' : 'above'} $${stopLoss.toFixed(2)} invalidates setup`;

    return {
      id: String(raw.id),
      symbol: raw.symbol || raw.pair || 'XAU/USD',
      direction,
      timeframe: raw.timeframe || state.timeframe,
      status,
      entry,
      ...(entryZone ? { entryZone } : {}),
      stopLoss,
      takeProfits,
      riskReward,
      confidence: Number(raw.confidence ?? 75),
      createdAt: raw.createdAt || raw.opened_at || new Date().toISOString(),
      ...(expiresAt ? { expiresAt } : {}),
      invalidationNote,
      confluences,
      tags,
      // Aux display helpers preserved from server response
      isDemo: Boolean(raw.isDemo),
      strategy: raw.strategy || 'SMC_ENGINE',
      reason: raw.reason || '',
      distance_pips: raw.distance_pips != null ? Number(raw.distance_pips) : (state.goldPrice ? Number((Math.abs(entry - state.goldPrice) * 10).toFixed(1)) : 0),
      indicators: ind,
      confidence_inst: raw.confidence_inst != null ? Number(raw.confidence_inst) : Number(raw.confidence ?? 75),
      confidence_macro: raw.confidence_macro != null ? Number(raw.confidence_macro) : Number(raw.confidence ?? 75),
      confidence_tech: raw.confidence_tech != null ? Number(raw.confidence_tech) : Number(raw.confidence ?? 75),
    };
  }

  function buildDemoPreviewSignals(tf) {
    const baseSpot = Number(state.goldPrice || 2650.0);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expSoon = new Date(nowMs + 4 * 3600 * 1000).toISOString();

    return [
      normalizeSignalItem({
        id: `DEMO-${tf}-BUY-1`,
        isDemo: true,
        symbol: 'XAU/USD',
        direction: 'BUY',
        timeframe: tf,
        status: 'ACTIVE',
        strategy: 'EMA_9_15_SMC',
        entry: Number(baseSpot.toFixed(2)),
        entryZone: [Number((baseSpot - 3.2).toFixed(2)), Number((baseSpot + 0.4).toFixed(2))],
        stopLoss: Number((baseSpot - 6.5).toFixed(2)),
        takeProfits: [
          { level: 1, price: Number((baseSpot + 13.0).toFixed(2)), rr: 2.0, partialClosePct: 50 },
          { level: 2, price: Number((baseSpot + 22.75).toFixed(2)), rr: 3.5, partialClosePct: 30 },
          { level: 3, price: Number((baseSpot + 39.0).toFixed(2)), rr: 6.0, partialClosePct: 20 },
        ],
        riskReward: '1:2.0',
        confidence: 88,
        confidence_inst: 90,
        confidence_macro: 84,
        confidence_tech: 89,
        createdAt: nowIso,
        expiresAt: expSoon,
        invalidationNote: `${tf} candle close below $${(baseSpot - 6.5).toFixed(2)} invalidates setup`,
        confluences: {
          smc: {
            structure: `Bullish CHoCH @ $${(baseSpot - 2.1).toFixed(2)}`,
            zone: `${tf} Demand OB $${(baseSpot - 3.2).toFixed(2)}–$${(baseSpot + 0.4).toFixed(2)}`,
            liquidity: `Sell-side Sweep @ $${(baseSpot - 4.5).toFixed(2)}`,
            bias: 'BULLISH',
          },
          priceAction: {
            pattern: 'Bullish Pin Bar rejection off Demand',
            keyLevel: `$${baseSpot.toFixed(2)}`,
          },
          ema: {
            alignment: 'BULLISH_CROSS',
            ema9: Number((baseSpot - 1.2).toFixed(2)),
            ema15: Number((baseSpot - 2.6).toFixed(2)),
            note: `EMA 9 ($${(baseSpot - 1.2).toFixed(2)}) > EMA 15 ($${(baseSpot - 2.6).toFixed(2)})`,
          },
        },
        tags: ['CHoCH', 'OB', 'EMA 9>15', 'Pin Bar'],
        indicators: { ema9: Number((baseSpot - 1.2).toFixed(2)), ema15: Number((baseSpot - 2.6).toFixed(2)), rsi14: 58.4, atr14: 4.3, ob: [Number((baseSpot - 3.2).toFixed(2)), Number((baseSpot + 0.4).toFixed(2))] },
      }),
      normalizeSignalItem({
        id: `DEMO-${tf}-SELL-2`,
        isDemo: true,
        symbol: 'XAU/USD',
        direction: 'SELL',
        timeframe: tf,
        status: 'ACTIVE',
        strategy: 'PA_BEARISH_PIN_BAR',
        entry: Number((baseSpot + 2.4).toFixed(2)),
        entryZone: [Number((baseSpot + 1.8).toFixed(2)), Number((baseSpot + 4.9).toFixed(2))],
        stopLoss: Number((baseSpot + 9.4).toFixed(2)),
        takeProfits: [
          { level: 1, price: Number((baseSpot - 11.6).toFixed(2)), rr: 2.0, partialClosePct: 50 },
          { level: 2, price: Number((baseSpot - 22.1).toFixed(2)), rr: 3.5, partialClosePct: 30 },
          { level: 3, price: Number((baseSpot - 39.6).toFixed(2)), rr: 6.0, partialClosePct: 20 },
        ],
        riskReward: '1:2.0',
        confidence: 82,
        confidence_inst: 84,
        confidence_macro: 78,
        confidence_tech: 83,
        distance_pips: 24.0,
        createdAt: nowIso,
        expiresAt: expSoon,
        invalidationNote: `${tf} candle close above $${(baseSpot + 9.4).toFixed(2)} invalidates setup`,
        confluences: {
          smc: {
            structure: `Bearish BOS @ $${(baseSpot + 0.5).toFixed(2)}`,
            zone: `${tf} Bearish FVG $${(baseSpot + 1.8).toFixed(2)}–$${(baseSpot + 4.9).toFixed(2)}`,
            liquidity: `Buy-side Sweep @ $${(baseSpot + 6.2).toFixed(2)}`,
            bias: 'BEARISH',
          },
          priceAction: {
            pattern: 'Bearish Rejection Wick off Supply FVG',
            keyLevel: `$${(baseSpot + 2.4).toFixed(2)}`,
          },
          ema: {
            alignment: 'BEARISH_CROSS',
            ema9: Number((baseSpot + 0.8).toFixed(2)),
            ema15: Number((baseSpot + 2.1).toFixed(2)),
            note: `EMA 9 ($${(baseSpot + 0.8).toFixed(2)}) < EMA 15 ($${(baseSpot + 2.1).toFixed(2)})`,
          },
        },
        tags: ['BOS', 'FVG', 'Liq Sweep', 'EMA 9<15'],
        indicators: { ema9: Number((baseSpot + 0.8).toFixed(2)), ema15: Number((baseSpot + 2.1).toFixed(2)), rsi14: 64.2, atr14: 4.6, fvg: [Number((baseSpot + 1.8).toFixed(2)), Number((baseSpot + 4.9).toFixed(2))] },
      }),
      normalizeSignalItem({
        id: `DEMO-${tf}-BUY-3`,
        isDemo: true,
        symbol: 'XAU/USD',
        direction: 'BUY',
        timeframe: tf,
        status: 'PENDING',
        strategy: 'OB_Liquidity_Sweep',
        entry: Number((baseSpot - 8.5).toFixed(2)),
        entryZone: [Number((baseSpot - 11.0).toFixed(2)), Number((baseSpot - 8.5).toFixed(2))],
        stopLoss: Number((baseSpot - 15.0).toFixed(2)),
        takeProfits: [
          { level: 1, price: Number((baseSpot + 4.5).toFixed(2)), rr: 2.0, partialClosePct: 50 },
          { level: 2, price: Number((baseSpot + 14.25).toFixed(2)), rr: 3.5, partialClosePct: 30 },
          { level: 3, price: Number((baseSpot + 30.5).toFixed(2)), rr: 6.0, partialClosePct: 20 },
        ],
        riskReward: '1:2.0',
        confidence: 79,
        confidence_inst: 82,
        confidence_macro: 76,
        confidence_tech: 77,
        distance_pips: 85.0,
        createdAt: nowIso,
        expiresAt: expSoon,
        confluences: {
          smc: {
            structure: 'Bullish Order Flow',
            zone: `${tf} Demand OB $${(baseSpot - 11.0).toFixed(2)}–$${(baseSpot - 8.5).toFixed(2)}`,
            liquidity: `Swing Low Pool @ $${(baseSpot - 12.2).toFixed(2)}`,
            bias: 'BULLISH',
          },
          priceAction: {
            pattern: `Awaiting ${tf} Bullish Rejection at OB`,
            keyLevel: `$${(baseSpot - 8.5).toFixed(2)}`,
          },
          ema: {
            alignment: 'BULLISH_TREND',
            ema9: Number((baseSpot - 1.2).toFixed(2)),
            ema15: Number((baseSpot - 2.6).toFixed(2)),
            note: `EMA 9 ($${(baseSpot - 1.2).toFixed(2)}) > EMA 15 ($${(baseSpot - 2.6).toFixed(2)})`,
          },
        },
        tags: ['SMC', 'OB', 'EMA 9>15'],
        indicators: { ema9: Number((baseSpot - 1.2).toFixed(2)), ema15: Number((baseSpot - 2.6).toFixed(2)), rsi14: 48.0, atr14: 4.3 },
      }),
      normalizeSignalItem({
        id: `DEMO-${tf}-SELL-4`,
        isDemo: true,
        symbol: 'XAU/USD',
        direction: 'SELL',
        timeframe: tf,
        status: 'PENDING',
        strategy: 'FVG_Pullback_EMA',
        entry: Number((baseSpot + 11.2).toFixed(2)),
        entryZone: [Number((baseSpot + 9.8).toFixed(2)), Number((baseSpot + 12.6).toFixed(2))],
        stopLoss: Number((baseSpot + 18.2).toFixed(2)),
        takeProfits: [
          { level: 1, price: Number((baseSpot - 2.8).toFixed(2)), rr: 2.0, partialClosePct: 50 },
          { level: 2, price: Number((baseSpot - 13.3).toFixed(2)), rr: 3.5, partialClosePct: 30 },
          { level: 3, price: Number((baseSpot - 30.8).toFixed(2)), rr: 6.0, partialClosePct: 20 },
        ],
        riskReward: '1:2.0',
        confidence: 76,
        confidence_inst: 79,
        confidence_macro: 74,
        confidence_tech: 72,
        distance_pips: 112.0,
        createdAt: nowIso,
        expiresAt: expSoon,
        confluences: {
          smc: {
            structure: 'Bearish Imbalance Retest',
            zone: `${tf} Bearish FVG $${(baseSpot + 9.8).toFixed(2)}–$${(baseSpot + 12.6).toFixed(2)}`,
            liquidity: `Swing High Pool @ $${(baseSpot + 14.0).toFixed(2)}`,
            bias: 'BEARISH',
          },
          priceAction: {
            pattern: `Awaiting ${tf} Engulfing / Wick inside FVG`,
            keyLevel: `$${(baseSpot + 11.2).toFixed(2)}`,
          },
          ema: {
            alignment: 'BEARISH_TREND',
            ema9: Number((baseSpot + 0.8).toFixed(2)),
            ema15: Number((baseSpot + 2.1).toFixed(2)),
            note: `EMA 9 ($${(baseSpot + 0.8).toFixed(2)}) < EMA 15 ($${(baseSpot + 2.1).toFixed(2)})`,
          },
        },
        tags: ['SMC', 'FVG', 'EMA 9<15'],
        indicators: { ema9: Number((baseSpot + 0.8).toFixed(2)), ema15: Number((baseSpot + 2.1).toFixed(2)), rsi14: 61.5, atr14: 4.6 },
      }),
    ];
  }

  function updateFeedHealthUI() {
    const healthBadge = document.getElementById('feed-health-badge');
    const healthText = document.getElementById('feed-health-text');
    const feedBadge = document.getElementById('signal-feed-badge');
    const feedBadgeText = document.getElementById('signal-feed-status-badge');
    const feedDot = document.getElementById('signal-feed-dot');

    if (state.demoMode) {
      if (healthBadge) healthBadge.className = 'feed-health-badge health-demo';
      if (healthText) healthText.textContent = 'DEMO MODE';
      if (feedBadge) feedBadge.className = 'tv-live-badge feed-header-live-pill mode-demo';
      if (feedBadgeText) feedBadgeText.textContent = 'DEMO PREVIEW';
      if (feedDot) feedDot.style.backgroundColor = '#a855f7';
      return;
    }

    const ageSec = state.lastSignalsSyncAt
      ? Math.max(0, Math.floor((Date.now() - state.lastSignalsSyncAt) / 1000))
      : null;

    if (state.feedState === 'LOADING') {
      if (healthBadge) healthBadge.className = 'feed-health-badge health-loading';
      if (healthText) healthText.textContent = `SYNCING ${state.timeframe}...`;
      if (feedBadge) feedBadge.className = 'tv-live-badge feed-header-live-pill mode-loading';
      if (feedBadgeText) feedBadgeText.textContent = 'LOADING';
      if (feedDot) feedDot.style.backgroundColor = '#f5c242';
    } else if (state.feedState === 'STALE') {
      if (healthBadge) healthBadge.className = 'feed-health-badge health-stale';
      if (healthText) healthText.textContent = ageSec != null ? `STALE (${ageSec}s)` : 'STALE';
      if (feedBadge) feedBadge.className = 'tv-live-badge feed-header-live-pill mode-stale';
      if (feedBadgeText) feedBadgeText.textContent = 'STALE — RETRYING';
      if (feedDot) feedDot.style.backgroundColor = '#f59e0b';
    } else if (state.feedState === 'ERROR') {
      if (healthBadge) healthBadge.className = 'feed-health-badge health-error';
      if (healthText) healthText.textContent = 'FEED ERROR';
      if (feedBadge) feedBadge.className = 'tv-live-badge feed-header-live-pill mode-error';
      if (feedBadgeText) feedBadgeText.textContent = 'ERROR';
      if (feedDot) feedDot.style.backgroundColor = '#ef4444';
    } else {
      const label = ageSec != null ? `Synced ${ageSec}s ago` : 'LIVE';
      if (healthBadge) healthBadge.className = 'feed-health-badge health-live';
      if (healthText) healthText.textContent = label;
      if (feedBadge) feedBadge.className = 'tv-live-badge feed-header-live-pill mode-live';
      if (feedBadgeText) feedBadgeText.textContent = `LIVE • ${label}`;
      if (feedDot) feedDot.style.backgroundColor = '#10b981';
    }
  }

  function renderFeedStateBanner() {
    const banner = document.getElementById('feed-state-banner');
    if (!banner) return;

    if (state.demoMode) {
      banner.style.display = 'flex';
      banner.className = 'feed-state-banner banner-demo';
      banner.innerHTML = `
        <div class="banner-msg">
          <i data-lucide="flask-conical"></i>
          <span><strong>DEMO MODE</strong> — Displaying offline simulated sample cards for preview only. Not live market signals.</span>
        </div>
        <button type="button" class="btn btn-outline btn-xs" id="btn-exit-demo-banner">Exit Demo Mode</button>
      `;
      document.getElementById('btn-exit-demo-banner')?.addEventListener('click', () => setDemoMode(false));
      if (window.lucide) window.lucide.createIcons();
      return;
    }

    if (state.feedState === 'STALE') {
      const ageSec = state.lastSignalsSyncAt
        ? Math.max(0, Math.floor((Date.now() - state.lastSignalsSyncAt) / 1000))
        : Math.round((state.pollIntervalMs * 2) / 1000);
      const errNote = state.lastSignalsError ? ` • ${escapeHtml(state.lastSignalsError)}` : '';
      banner.style.display = 'flex';
      banner.className = 'feed-state-banner banner-stale';
      banner.innerHTML = `
        <div class="banner-msg">
          <i data-lucide="alert-triangle"></i>
          <span><strong>Feed Stale — Retrying</strong> (Last synced ${ageSec}s ago${errNote})</span>
        </div>
        <button type="button" class="btn btn-outline btn-xs" id="btn-stale-retry">Retry</button>
      `;
      document.getElementById('btn-stale-retry')?.addEventListener('click', () => {
        fetchLiveSignals({ forceRefresh: true, showSkeleton: false });
      });
      if (window.lucide) window.lucide.createIcons();
      return;
    }

    if (state.feedState === 'ERROR') {
      banner.style.display = 'flex';
      banner.className = 'feed-state-banner banner-error';
      banner.innerHTML = `
        <div class="banner-msg">
          <i data-lucide="x-circle"></i>
          <span><strong>Signal Feed Error:</strong> ${escapeHtml(state.lastSignalsError || 'Unable to reach /api/signals/live')}</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn btn-outline btn-xs" id="btn-banner-retry">Retry</button>
          <button type="button" class="btn btn-outline btn-xs" id="btn-banner-demo">Demo Mode</button>
        </div>
      `;
      document.getElementById('btn-banner-retry')?.addEventListener('click', () => {
        fetchLiveSignals({ forceRefresh: true, showSkeleton: true });
      });
      document.getElementById('btn-banner-demo')?.addEventListener('click', () => setDemoMode(true));
      if (window.lucide) window.lucide.createIcons();
      return;
    }

    banner.style.display = 'none';
    banner.innerHTML = '';
  }

  function renderSkeletonCards() {
    const container = document.getElementById('signal-feed-list');
    if (!container) return;
    container.innerHTML = Array.from({ length: 4 }, (_, i) => `
      <div class="signal-skeleton-card" aria-hidden="true" data-skel="${i}">
        <div class="skel-row-top">
          <div class="skel-pill skel-w-80"></div>
          <div class="skel-pill skel-w-60"></div>
        </div>
        <div class="skel-line skel-w-full"></div>
        <div class="skel-line skel-w-75"></div>
        <div class="skel-chips">
          <div class="skel-pill skel-w-60"></div>
          <div class="skel-pill skel-w-60"></div>
          <div class="skel-pill skel-w-60"></div>
        </div>
        <div class="skel-levels-grid">
          <div class="skel-box"></div>
          <div class="skel-box"></div>
          <div class="skel-box"></div>
          <div class="skel-box"></div>
        </div>
        <div class="skel-row-top" style="margin-top:auto;">
          <div class="skel-pill skel-w-70"></div>
          <div class="skel-pill skel-w-90"></div>
        </div>
      </div>
    `).join('');

    const countEl = document.getElementById('signals-count-badge');
    if (countEl) countEl.textContent = `Loading ${state.timeframe}...`;
  }

  function transitionFeedState(nextState, { errorMessage = null } = {}) {
    state.feedState = nextState;
    if (errorMessage !== undefined) {
      state.lastSignalsError = errorMessage;
    }
    updateFeedHealthUI();
    renderFeedStateBanner();

    if (nextState === 'LOADING') {
      renderSkeletonCards();
    } else if (nextState === 'ERROR') {
      renderSignalFeedErrorCard(errorMessage || state.lastSignalsError || 'Live backend unavailable');
    } else {
      renderSignalFeed();
    }
  }

  function setDemoMode(enabled) {
    state.demoMode = Boolean(enabled);
    const toggleBtn = document.getElementById('btn-demo-mode-toggle');
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', state.demoMode);
      toggleBtn.setAttribute('aria-pressed', state.demoMode ? 'true' : 'false');
    }
    if (state.demoMode) {
      if (signalsAbortCtrl) {
        try { signalsAbortCtrl.abort('demo_mode'); } catch (_) {}
      }
      const demoCards = buildDemoPreviewSignals(state.timeframe);
      state.liveSignals = demoCards.filter((s) => s.status === 'ACTIVE');
      state.futureSetups = demoCards.filter((s) => s.status === 'PENDING');
      state.allSignals = demoCards;
      state.signal = demoCards[0];
      updateFeedHealthUI();
      renderFeedStateBanner();
      renderSignalFeed();
      renderFutureSetups();
      updateHeroSignalUI();
    } else {
      fetchLiveSignals({ forceRefresh: true, showSkeleton: true });
    }
  }

  async function fetchLiveSignals({ forceRefresh = false, showSkeleton = false } = {}) {
    if (state.demoMode) return null;

    const requestedTf = state.timeframe;
    const endpoint = `/api/signals/live?tf=${encodeURIComponent(requestedTf)}${forceRefresh ? '&refresh=1' : ''}`;

    if (showSkeleton || (state.allSignals.length === 0 && !state.lastSignalsSyncAt)) {
      transitionFeedState('LOADING', { errorMessage: null });
    } else {
      updateFeedHealthUI();
    }

    const result = await fetchJsonWithAbort(endpoint, signalsAbortCtrl, 12_000);
    signalsAbortCtrl = result.ctrl;

    if (result.aborted) return null;

    // If user switched TF before this completed, discard quietly
    if (requestedTf !== state.timeframe) return null;

    if (result.error || !result.res) {
      const msg = result.error || 'Network request failed';
      return handleSignalsFailure(msg, forceRefresh || showSkeleton);
    }

    const { res, data } = result;
    if (!res.ok) {
      const detail = data?.detail || data?.error || res.statusText || 'Live signal API error';
      return handleSignalsFailure(`HTTP ${res.status}: ${detail}`, forceRefresh || showSkeleton);
    }

    if (!data || !Array.isArray(data.live_signals) || !Array.isArray(data.future_setups)) {
      return handleSignalsFailure('Invalid /api/signals/live response schema', forceRefresh || showSkeleton);
    }

    lastLivePayload = data;
    state.consecutiveSignalErrors = 0;
    state.lastSignalsSyncAt = Date.now();
    state.lastSignalsError = null;
    state.liveSignals = data.live_signals.map(normalizeSignalItem).filter(Boolean);
    state.futureSetups = data.future_setups.map(normalizeSignalItem).filter(Boolean);
    state.allSignals = [...state.liveSignals, ...state.futureSetups];
    state.indicators = data.indicators || null;
    state.smcAnalysis = data.smc_analysis || null;
    if (data.macro) state.macro = data.macro;

    if (typeof data.spot_price === 'number' && !state.goldPrice) {
      state.goldPrice = data.spot_price;
      state.dataProvider = data.provider || 'Server OHLCV';
      state.lastFetchTime = new Date();
      updateTopTickerUI(null);
    }

    const matchingSelection = state.signal && state.allSignals.find((s) => s.id === state.signal.id);
    if (matchingSelection) {
      state.signal = matchingSelection;
    } else if (state.liveSignals.length > 0) {
      state.signal = state.liveSignals[0];
    } else {
      state.signal = state.futureSetups[0] || null;
    }

    transitionFeedState('LIVE', { errorMessage: null });
    updateHeroSignalUI();
    renderFutureSetups();
    updateMacroStreamUI();
    updateBlueprintJsonPreview(data);
    syncStrategiesAndBlueprintView();
    if (!state.calcSeeded && state.signal) {
      seedCalculatorFromMarket();
    }

    if (state.lwChart && state.lwCandleSeries) {
      drawSMCOverlays();
    }

    const navBadge = document.getElementById('nav-badge-terminal');
    if (navBadge) {
      const count = getFilteredSignals().length;
      navBadge.textContent = count;
      navBadge.style.display = count > 0 ? 'inline-flex' : 'none';
    }

    return data;
  }

  function handleSignalsFailure(reason, hadRequestedFresh) {
    state.consecutiveSignalErrors += 1;
    showHttpErrorBanner('/api/signals/live', reason);

    const hasExistingData = state.allSignals.length > 0 && state.lastSignalsSyncAt;
    if (!hasExistingData || hadRequestedFresh || state.consecutiveSignalErrors >= 2) {
      transitionFeedState('ERROR', { errorMessage: reason });
      renderFutureSetupsError('ERR', reason);
    } else {
      transitionFeedState('STALE', { errorMessage: reason });
    }
    return null;
  }

  function renderSignalFeedErrorCard(reason) {
    const container = document.getElementById('signal-feed-list');
    if (!container) return;

    const countEl = document.getElementById('signals-count-badge');
    if (countEl) countEl.textContent = 'Feed Error';

    container.innerHTML = `
      <div class="feed-error-state">
        <div class="feed-error-icon"><i data-lucide="alert-octagon"></i></div>
        <div class="feed-error-title">Unable to load Live Signals (${escapeHtml(state.timeframe)})</div>
        <p class="feed-error-detail">${escapeHtml(reason)}</p>
        <div class="feed-error-actions">
          <button type="button" class="btn btn-gold btn-sm" id="btn-card-retry">
            <i data-lucide="rotate-cw"></i> Retry Live Scan
          </button>
          <button type="button" class="btn btn-outline btn-sm" id="btn-card-demo">
            <i data-lucide="flask-conical"></i> Enable Demo Mode
          </button>
        </div>
      </div>
    `;

    document.getElementById('btn-card-retry')?.addEventListener('click', () => {
      fetchLiveSignals({ forceRefresh: true, showSkeleton: true });
    });
    document.getElementById('btn-card-demo')?.addEventListener('click', () => setDemoMode(true));

    if (window.lucide) window.lucide.createIcons();
  }

  function getFilteredSignals() {
    let items = Array.isArray(state.allSignals) ? [...state.allSignals] : [];

    // Sync Live Signals Feed filter state with activeTimeframe (unless user expanded to All TFs)
    if (!state.feedShowAllTfs && !state.demoMode) {
      items = items.filter((sig) => String(sig.timeframe || '').toUpperCase() === state.timeframe);
    }

    // Direction filter: All | BUY | SELL
    if (state.feedDirFilter === 'BUY' || state.feedDirFilter === 'SELL') {
      items = items.filter((sig) => sig.direction === state.feedDirFilter);
    }

    // Status toggle: Active Only filters strictly to triggered ACTIVE signals
    if (state.feedActiveOnly) {
      items = items.filter((sig) => sig.status === 'ACTIVE');
    } else {
      items = items.filter((sig) => sig.status === 'ACTIVE' || sig.status === 'PENDING');
    }

    return items;
  }

  function updateHeroSignalUI() {
    const els = {
      badge: document.getElementById('hero-signal-badge'),
      tf1: document.getElementById('hero-tf1'),
      tf2: document.getElementById('hero-tf2'),
      strategy: document.getElementById('hero-strategy'),
      strategySub: document.getElementById('hero-strategy-sub'),
      entry: document.getElementById('sig-entry'),
      spot: document.getElementById('sig-current-live'),
      sl: document.getElementById('sig-sl'),
      slPips: document.getElementById('sig-sl-pips'),
      tp1: document.getElementById('sig-tp1'),
      tp1Pips: document.getElementById('sig-tp1-pips'),
      tp2: document.getElementById('sig-tp2'),
      tp2Pips: document.getElementById('sig-tp2-pips'),
      tp3: document.getElementById('sig-tp3'),
      tp3Pips: document.getElementById('sig-tp3-pips'),
      rr: document.getElementById('sig-rr'),
      rrSub: document.getElementById('sig-rr-sub'),
      reason: document.getElementById('hero-reason'),
      score: document.getElementById('gauge-score-num'),
      gauge: document.getElementById('gauge-circle'),
      valInst: document.getElementById('conf-val-inst'),
      valMacro: document.getElementById('conf-val-macro'),
      valTech: document.getElementById('conf-val-tech'),
      barInst: document.getElementById('conf-bar-inst'),
      barMacro: document.getElementById('conf-bar-macro'),
      barTech: document.getElementById('conf-bar-tech'),
    };

    if (els.spot) els.spot.textContent = formatPrice(state.goldPrice);

    const sig = state.signal;
    if (!sig) {
      if (els.badge) {
        els.badge.className = 'signal-type-badge';
        els.badge.style.cssText = 'background:rgba(245,194,66,0.14);border:1px solid rgba(245,194,66,0.45);color:#f5c242;';
        els.badge.innerHTML = `<i data-lucide="radar"></i> <span id="hero-signal-label">No Active Trigger — Monitoring Next Setup</span>`;
      }
      if (els.tf1) els.tf1.textContent = state.timeframe;
      if (els.tf2) els.tf2.textContent = 'H1/H4';
      if (els.strategy) els.strategy.textContent = 'SMC_STANDBY';
      if (els.strategySub) els.strategySub.textContent = `${state.futureSetups.length} Pending Setups Queued`;
      if (els.entry) els.entry.textContent = '—';
      if (els.sl) els.sl.textContent = '—';
      if (els.slPips) els.slPips.textContent = '— Pips';
      if (els.tp1) els.tp1.textContent = '—';
      if (els.tp1Pips) els.tp1Pips.textContent = 'Min 1:2 RR';
      if (els.tp2) els.tp2.textContent = '—';
      if (els.tp2Pips) els.tp2Pips.textContent = '1:3.5 Runner';
      if (els.tp3) els.tp3.textContent = '—';
      if (els.tp3Pips) els.tp3Pips.textContent = '1:6 Max HTF';
      if (els.rr) els.rr.textContent = '—';
      if (els.rrSub) els.rrSub.textContent = 'Awaiting Zone Tap';

      const nextF = state.futureSetups[0];
      if (els.reason) {
        els.reason.textContent = nextF
          ? `No active trigger at current spot (${formatPrice(state.goldPrice)}). Closest pending zone: ${nextF.timeframe} ${nextF.direction} (${nextF.confluences?.smc?.zone || nextF.strategy}) at ${formatPrice(nextF.entry)} (${nextF.distance_pips} pips away).`
          : `Monitoring ${state.timeframe} & multi-TF OHLCV structure at ${formatPrice(state.goldPrice)} — awaiting OB/FVG/EMA 9-15 confluence.`;
      }
      if (els.score) els.score.textContent = '—';
      if (els.gauge) els.gauge.style.strokeDashoffset = '314';
      if (els.valInst) els.valInst.textContent = '—';
      if (els.valMacro) els.valMacro.textContent = '—';
      if (els.valTech) els.valTech.textContent = '—';
      if (els.barInst) els.barInst.style.width = '0%';
      if (els.barMacro) els.barMacro.style.width = '0%';
      if (els.barTech) els.barTech.style.width = '0%';
      if (window.lucide) window.lucide.createIcons();
      return;
    }

    const isBuy = sig.direction === 'BUY';
    const isPending = sig.status === 'PENDING';
    const tp1Obj = sig.takeProfits?.[0];
    const tp2Obj = sig.takeProfits?.[1];
    const tp3Obj = sig.takeProfits?.[2];

    if (els.badge) {
      els.badge.style.cssText = '';
      if (isPending) {
        els.badge.className = 'signal-type-badge';
        els.badge.style.cssText = 'background:rgba(245,194,66,0.15);border:1px solid rgba(245,194,66,0.45);color:#f5c242;';
        els.badge.innerHTML = `<i data-lucide="clock"></i> <span id="hero-signal-label">${sig.isDemo ? '[DEMO] ' : ''}PENDING ${sig.direction} SETUP (${sig.timeframe}) • ${sig.distance_pips} PIPS AWAY</span>`;
      } else {
        els.badge.className = `signal-type-badge ${isBuy ? 'signal-buy' : 'signal-sell'}`;
        els.badge.innerHTML = `<i data-lucide="${isBuy ? 'trending-up' : 'trending-down'}"></i> <span id="hero-signal-label">${sig.isDemo ? '[DEMO] ' : ''}${sig.status} ${sig.direction} SIGNAL (${sig.timeframe})</span>`;
      }
    }

    if (els.tf1) els.tf1.textContent = sig.timeframe;
    if (els.tf2) els.tf2.textContent = state.timeframe;
    if (els.strategy) els.strategy.textContent = sig.confluences?.smc?.structure || sig.strategy;
    if (els.strategySub) els.strategySub.textContent = isPending ? `Pending Trigger (${sig.distance_pips} pips)` : sig.confluences?.ema?.note || 'Active Confluence Zone';

    if (els.entry) els.entry.textContent = formatPrice(sig.entry);
    if (els.sl) els.sl.textContent = formatPrice(sig.stopLoss);
    if (els.tp1) els.tp1.textContent = formatPrice(tp1Obj?.price);
    if (els.tp2) els.tp2.textContent = formatPrice(tp2Obj?.price);
    if (els.tp3) els.tp3.textContent = formatPrice(tp3Obj?.price);

    const slPips = Math.round(Math.abs(sig.entry - sig.stopLoss) * 10);
    const tp1Pips = tp1Obj ? Math.round(Math.abs(tp1Obj.price - sig.entry) * 10) : null;
    const tp2Pips = tp2Obj ? Math.round(Math.abs(tp2Obj.price - sig.entry) * 10) : null;
    const tp3Pips = tp3Obj ? Math.round(Math.abs(tp3Obj.price - sig.entry) * 10) : null;

    if (els.slPips) els.slPips.textContent = `-${slPips} Pips`;
    if (els.tp1Pips) els.tp1Pips.textContent = tp1Pips != null ? `+${tp1Pips} Pips (Close ${tp1Obj.partialClosePct ?? 50}%)` : '—';
    if (els.tp2Pips) els.tp2Pips.textContent = tp2Pips != null ? `+${tp2Pips} Pips (1:${tp2Obj.rr})` : '—';
    if (els.tp3Pips) els.tp3Pips.textContent = tp3Pips != null ? `+${tp3Pips} Pips (1:${tp3Obj.rr})` : '—';
    if (els.rr) els.rr.textContent = sig.riskReward || '1 : 2.0';
    if (els.rrSub) els.rrSub.textContent = `ATR(${sig.indicators?.atr14 ?? '14'}) Verified`;
    if (els.reason) els.reason.textContent = `${sig.confluences?.smc?.zone || ''} • ${sig.confluences?.priceAction?.pattern || ''} • ${sig.confluences?.ema?.note || ''}`;

    const conf = Number(sig.confidence || 0);
    const inst = Number(sig.confidence_inst ?? conf);
    const macro = Number(sig.confidence_macro ?? conf);
    const tech = Number(sig.confidence_tech ?? conf);

    if (els.score) els.score.textContent = `${conf}%`;
    if (els.gauge) els.gauge.style.strokeDashoffset = (314 * (1 - conf / 100)).toFixed(1);
    if (els.valInst) els.valInst.textContent = `${inst}%`;
    if (els.valMacro) els.valMacro.textContent = `${macro}%`;
    if (els.valTech) els.valTech.textContent = `${tech}%`;

    const contrib = inst * 0.5 + macro * 0.3 + tech * 0.2 || 1;
    if (els.barInst) els.barInst.style.width = `${((inst * 0.5) / contrib) * 92}%`;
    if (els.barMacro) els.barMacro.style.width = `${((macro * 0.3) / contrib) * 92}%`;
    if (els.barTech) els.barTech.style.width = `${((tech * 0.2) / contrib) * 92}%`;

    updateNewsBadges();
    if (window.lucide) window.lucide.createIcons();
  }

  function renderSignalCardHtml(sig, isActive) {
    const isBuy = sig.direction === 'BUY';
    const isPending = sig.status === 'PENDING';
    const dirClass = isBuy ? 'sig-long' : 'sig-short';
    const statusBorderClass = isPending ? 'sig-predictive' : '';
    const badgeClass = isBuy ? 'sig-dir-long' : 'sig-dir-short';
    const confClass = sig.confidence >= 85 ? 'sig-conf-high' : sig.confidence >= 70 ? 'sig-conf-med' : 'sig-conf-low';

    const statusBadge = sig.isDemo
      ? `<span class="badge-demo-tag">DEMO • ${escapeHtml(sig.status)}</span>`
      : isPending
        ? `<span class="badge-future-amber">⏳ PENDING • ${sig.distance_pips}p</span>`
        : `<span class="badge-live-pulse">● ${escapeHtml(sig.status)}</span>`;

    const smcC = sig.confluences?.smc || {};
    const paC = sig.confluences?.priceAction || {};
    const emaC = sig.confluences?.ema || {};
    const biasClass = smcC.bias === 'BULLISH' ? 'bias-bullish' : smcC.bias === 'BEARISH' ? 'bias-bearish' : 'bias-neutral';

    const tpCells = (sig.takeProfits || []).slice(0, 3).map((tp) => {
      const colorStyle = tp.level === 1 ? 'var(--emerald)' : tp.level === 2 ? 'var(--gold-primary)' : 'var(--gold-bright)';
      const sub = tp.partialClosePct ? `Close ${tp.partialClosePct}% • 1:${tp.rr}` : `1:${tp.rr}`;
      return `
        <div class="sig-level-cell">
          <span class="sig-level-label">TP${tp.level}</span>
          <span class="sig-level-val tabular-nums" style="color:${colorStyle};">${formatPrice(tp.price)}</span>
          <span class="sig-zone-sub">${escapeHtml(sub)}</span>
        </div>
      `;
    }).join('');

    const zoneRangeStr = Array.isArray(sig.entryZone) && sig.entryZone.length === 2
      ? `Zone ${Number(sig.entryZone[0]).toFixed(2)}–${Number(sig.entryZone[1]).toFixed(2)}`
      : (isPending ? 'Trigger Zone' : 'Market Execution');

    const inst = sig.confidence_inst ?? sig.confidence;
    const macro = sig.confidence_macro ?? sig.confidence;
    const tech = sig.confidence_tech ?? sig.confidence;
    const tagsHtml = (sig.tags || []).map((t) => `<span class="sig-tag-pill">${escapeHtml(t)}</span>`).join('');

    return {
      className: `sig-item sig-rect-card ${dirClass} ${statusBorderClass}${isActive ? ' sig-active' : ''}`,
      html: `
        <div class="sig-item-header">
          <div class="sig-header-badges">
            <span class="sig-dir-badge ${badgeClass}">${isBuy ? '▲ BUY' : '▼ SELL'}</span>
            ${statusBadge}
            <span class="sig-symbol-pill">${escapeHtml(sig.symbol)}</span>
            <button type="button" class="sig-tf-chip" data-switch-tf="${escapeHtml(sig.timeframe)}" title="Sync terminal to ${escapeHtml(sig.timeframe)}">${escapeHtml(sig.timeframe)}</button>
          </div>
          <div class="sig-header-right">
            <span class="sig-rr">${escapeHtml(sig.riskReward)}</span>
            <span class="sig-conf-badge ${confClass}">${sig.confidence}%</span>
          </div>
        </div>

        <div class="sig-confluences-box">
          <div class="sig-conf-row">
            <span class="sig-conf-pillar pillar-smc">SMC</span>
            <span class="sig-conf-text">
              <span class="sig-bias-pill ${biasClass}">${escapeHtml(smcC.bias || 'NEUTRAL')}</span>
              <strong>${escapeHtml(smcC.structure || '—')}</strong> • ${escapeHtml(smcC.zone || '—')}
              ${smcC.liquidity ? `<span style="color:var(--text-dim);"> (${escapeHtml(smcC.liquidity)})</span>` : ''}
            </span>
          </div>
          <div class="sig-conf-row">
            <span class="sig-conf-pillar pillar-pa">PA</span>
            <span class="sig-conf-text">
              <strong>${escapeHtml(paC.pattern || '—')}</strong>
              ${paC.keyLevel ? ` @ <span class="font-mono">${escapeHtml(paC.keyLevel)}</span>` : ''}
            </span>
          </div>
          <div class="sig-conf-row">
            <span class="sig-conf-pillar pillar-ema">EMA 9/15</span>
            <span class="sig-conf-text">
              <strong>${escapeHtml(emaC.alignment || 'FLAT')}</strong> • ${escapeHtml(emaC.note || '')}
            </span>
          </div>
        </div>

        <div class="sig-levels-grid">
          <div class="sig-level-cell">
            <span class="sig-level-label">${isPending ? 'ENTRY ZONE' : 'ENTRY'}</span>
            <span class="sig-level-val entry-val tabular-nums">${formatPrice(sig.entry)}</span>
            <span class="sig-zone-sub">${escapeHtml(zoneRangeStr)}</span>
          </div>
          <div class="sig-level-cell">
            <span class="sig-level-label">STOP LOSS</span>
            <span class="sig-level-val sl-val tabular-nums">${formatPrice(sig.stopLoss)}</span>
            <span class="sig-zone-sub">-${Math.round(Math.abs(sig.entry - sig.stopLoss) * 10)} pips</span>
          </div>
          ${tpCells}
        </div>

        <div class="sig-meta-strip">
          ${sig.invalidationNote ? `<span class="sig-invalidation-note">⚠ ${escapeHtml(sig.invalidationNote)}</span>` : '<span></span>'}
          ${sig.expiresAt ? `<span class="font-mono">Exp: ${formatUtcTimestamp(sig.expiresAt)}</span>` : ''}
        </div>

        <div class="sig-footer">
          <div class="sig-tags-row">${tagsHtml}</div>
          <span class="sig-time">${formatUtcTimestamp(sig.createdAt)}</span>
        </div>

        <div class="sig-expand-btn" onclick="toggleSigExpand(this)">
          <i data-lucide="chevron-down"></i> 3-Pillar Confidence Breakdown
        </div>
        <div class="sig-expanded-detail" style="display:none;">
          <div class="sig-pillar-row">
            <span class="sig-pillar-label"><span class="conf-seg-dot inst"></span> Institutional (×50%)</span>
            <span class="sig-pillar-val text-purple">${inst}%</span>
            <div class="sig-pillar-bar"><div class="sig-pillar-fill" style="width:${inst}%;background:var(--purple);"></div></div>
          </div>
          <div class="sig-pillar-row">
            <span class="sig-pillar-label"><span class="conf-seg-dot macro"></span> Macro (×30%)</span>
            <span class="sig-pillar-val text-gold">${macro}%</span>
            <div class="sig-pillar-bar"><div class="sig-pillar-fill" style="width:${macro}%;background:var(--gold-primary);"></div></div>
          </div>
          <div class="sig-pillar-row">
            <span class="sig-pillar-label"><span class="conf-seg-dot tech"></span> Technical (×20%)</span>
            <span class="sig-pillar-val text-emerald">${tech}%</span>
            <div class="sig-pillar-bar"><div class="sig-pillar-fill" style="width:${tech}%;background:var(--emerald);"></div></div>
          </div>
        </div>
      `,
    };
  }

  function renderSignalFeed() {
    const container = document.getElementById('signal-feed-list');
    if (!container) return;

    if (state.feedState === 'LOADING' && !state.demoMode) {
      renderSkeletonCards();
      return;
    }

    const futureBadge = document.getElementById('future-setups-badge');
    if (futureBadge) {
      futureBadge.textContent = `${state.futureSetups.length} SETUPS`;
    }

    const filtered = getFilteredSignals();
    const countEl = document.getElementById('signals-count-badge');
    if (countEl) {
      if (state.demoMode) {
        countEl.textContent = `${filtered.length} Demo ${filtered.length === 1 ? 'Setup' : 'Setups'}`;
      } else if (state.feedActiveOnly) {
        countEl.textContent = `${filtered.length} Live ${filtered.length === 1 ? 'Trigger' : 'Triggers'}`;
      } else {
        countEl.textContent = `${filtered.length} Active ${filtered.length === 1 ? 'Setup' : 'Setups'}`;
      }
    }

    if (filtered.length === 0) {
      const totalAcrossAllTfs = state.allSignals.length;
      const scopeDesc = state.feedShowAllTfs ? 'all scanned timeframes' : state.timeframe;
      const dirDesc = state.feedDirFilter === 'ALL' ? '' : `${state.feedDirFilter} `;
      const statusDesc = state.feedActiveOnly ? 'LIVE triggered ' : '';

      container.innerHTML = `
        <div class="feed-empty-state">
          <div class="feed-empty-msg">
            No ${escapeHtml(statusDesc)}${escapeHtml(dirDesc)}setups matched on <strong>${escapeHtml(scopeDesc)}</strong> at ${formatPrice(state.goldPrice)}.
            ${totalAcrossAllTfs > 0 ? `<span style="color:var(--text-secondary);">(${totalAcrossAllTfs} setup${totalAcrossAllTfs === 1 ? '' : 's'} available across multi-TF / all filters)</span>` : ''}
          </div>
          <div class="feed-empty-actions">
            ${state.feedDirFilter !== 'ALL' ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-dir">Show All Directions</button>` : ''}
            ${state.feedActiveOnly ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-include-pending">Include Queued Setups</button>` : ''}
            ${!state.feedShowAllTfs && totalAcrossAllTfs > 0 ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-tfs">Show All TFs (${totalAcrossAllTfs})</button>` : ''}
            <button type="button" class="btn btn-gold btn-xs" id="btn-empty-rescan">Scan Now</button>
          </div>
        </div>
      `;

      document.getElementById('btn-empty-all-dir')?.addEventListener('click', () => setFeedDirectionFilter('ALL'));
      document.getElementById('btn-empty-include-pending')?.addEventListener('click', () => setFeedActiveOnly(false));
      document.getElementById('btn-empty-all-tfs')?.addEventListener('click', () => setFeedTfScope(true));
      document.getElementById('btn-empty-rescan')?.addEventListener('click', () => {
        fetchLiveSignals({ forceRefresh: true, showSkeleton: true });
      });
      return;
    }

    const activeId = state.signal?.id;
    container.innerHTML = '';

    filtered.forEach((sig) => {
      const { className, html } = renderSignalCardHtml(sig, sig.id === activeId);
      const card = document.createElement('article');
      card.className = className;
      card.setAttribute('data-sig-id', sig.id);
      card.innerHTML = html;

      // Bi-directional TF sync: clicking a card's TF chip syncs activeTimeframe
      card.querySelectorAll('[data-switch-tf]').forEach((tfBtn) => {
        tfBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const targetTf = tfBtn.getAttribute('data-switch-tf');
          if (targetTf && VALID_TFS.includes(targetTf)) {
            setTimeframe(targetTf, true, true);
          }
        });
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('.sig-expand-btn') || e.target.closest('.sig-expanded-detail') || e.target.closest('[data-switch-tf]')) return;
        document.querySelectorAll('#signal-feed-list .sig-item').forEach((el) => el.classList.remove('sig-active'));
        card.classList.add('sig-active');
        state.signal = sig;
        updateHeroSignalUI();
        drawSMCOverlays();
      });

      container.appendChild(card);
    });

    if (window.lucide) window.lucide.createIcons();
  }

  function renderFutureSetups() {
    const container = document.getElementById('predictive-list');
    if (!container) return;

    if (!state.futureSetups.length) {
      container.innerHTML = `
        <div class="predictive-item" style="color:var(--text-dim);font-size:12px;text-align:center;padding:16px;">
          No untested OB/FVG future setups within 4.5× ATR of current spot.
        </div>
      `;
      return;
    }

    container.innerHTML = '';
    state.futureSetups.forEach((setup) => {
      const div = document.createElement('div');
      div.className = 'predictive-item';
      div.style.cursor = 'pointer';
      const isBuy = setup.direction === 'BUY';
      const dirColor = isBuy ? 'var(--emerald)' : 'var(--ruby)';
      const tp1Val = setup.takeProfits?.[0]?.price;
      div.innerHTML = `
        <div class="pred-header">
          <span class="pred-alert-tag"><i data-lucide="clock"></i> PENDING SETUP • ${setup.distance_pips} PIPS</span>
          <span class="pred-tf">${escapeHtml(setup.timeframe)}</span>
        </div>
        <div class="pred-desc">${escapeHtml(setup.confluences?.smc?.zone || setup.reason)}</div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:6px;">
          <span class="pred-price" style="color:${dirColor};">${setup.direction} @ ${formatPrice(setup.entry)}</span>
          <span style="font-size:10px;color:var(--text-dim);">SL ${formatPrice(setup.stopLoss)} • TP1 ${formatPrice(tp1Val)}</span>
        </div>
      `;
      div.addEventListener('click', () => {
        state.signal = setup;
        updateHeroSignalUI();
        drawSMCOverlays();
      });
      container.appendChild(div);
    });

    if (window.lucide) window.lucide.createIcons();
  }

  function renderFutureSetupsError(status, detail) {
    const container = document.getElementById('predictive-list');
    if (!container) return;
    container.innerHTML = `
      <div class="http-error-banner">
        <span>⚠ Upcoming Zone Error (${escapeHtml(status)}): ${escapeHtml(detail)}</span>
      </div>
    `;
  }

  window.toggleSigExpand = function (btn) {
    const detail = btn.nextElementSibling;
    const icon = btn.querySelector('i');
    if (detail) {
      const isOpen = detail.style.display !== 'none';
      detail.style.display = isOpen ? 'none' : 'block';
      if (icon) icon.setAttribute('data-lucide', isOpen ? 'chevron-down' : 'chevron-up');
      if (window.lucide) window.lucide.createIcons();
    }
  };

  /* ========================================================================
     8. FEED FILTER CONTROLS & TRADINGVIEW ENLARGE TO FULL SIZE
     ======================================================================== */
  function setFeedDirectionFilter(dir) {
    state.feedDirFilter = ['ALL', 'BUY', 'SELL'].includes(dir) ? dir : 'ALL';
    document.querySelectorAll('#feed-dir-filters .filter-pill').forEach((btn) => {
      const active = btn.getAttribute('data-dir') === state.feedDirFilter;
      btn.classList.toggle('active', active);
    });
    renderSignalFeed();
  }

  function setFeedActiveOnly(activeOnly) {
    state.feedActiveOnly = Boolean(activeOnly);
    const btn = document.getElementById('btn-filter-active-only');
    if (btn) {
      btn.classList.toggle('active', state.feedActiveOnly);
      btn.setAttribute('aria-pressed', state.feedActiveOnly ? 'true' : 'false');
    }
    renderSignalFeed();
  }

  function setFeedTfScope(showAll) {
    state.feedShowAllTfs = Boolean(showAll);
    const btn = document.getElementById('btn-filter-tf-scope');
    const lbl = document.getElementById('feed-tf-scope-label');
    if (btn) {
      btn.classList.toggle('active', !state.feedShowAllTfs);
      btn.setAttribute('aria-pressed', state.feedShowAllTfs ? 'true' : 'false');
    }
    if (lbl) {
      lbl.textContent = state.feedShowAllTfs ? 'All TFs' : `TF: ${state.timeframe}`;
    }
    renderSignalFeed();
  }

  function initFeedFilterControls() {
    document.querySelectorAll('#feed-dir-filters .filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => setFeedDirectionFilter(btn.getAttribute('data-dir')));
    });

    document.getElementById('btn-filter-active-only')?.addEventListener('click', () => {
      setFeedActiveOnly(!state.feedActiveOnly);
    });

    document.getElementById('btn-filter-tf-scope')?.addEventListener('click', () => {
      setFeedTfScope(!state.feedShowAllTfs);
    });

    document.getElementById('btn-demo-mode-toggle')?.addEventListener('click', () => {
      setDemoMode(!state.demoMode);
    });

    setFeedDirectionFilter('ALL');
    setFeedActiveOnly(false);
    setFeedTfScope(false);
  }

  function setTradingViewEnlarged(enlarge) {
    const shell = document.getElementById('tv-chart-shell');
    const btn = document.getElementById('btn-tv-enlarge');
    const label = document.getElementById('btn-tv-enlarge-label');
    if (!shell || !btn) return;

    state.tvEnlarged = Boolean(enlarge);
    shell.classList.toggle('tv-chart-shell--expanded', state.tvEnlarged);
    document.body.classList.toggle('tv-enlarged-lock', state.tvEnlarged);
    btn.setAttribute('aria-expanded', state.tvEnlarged ? 'true' : 'false');

    const icon = btn.querySelector('i');
    if (icon) icon.setAttribute('data-lucide', state.tvEnlarged ? 'minimize-2' : 'maximize-2');
    if (label) label.textContent = state.tvEnlarged ? 'Exit Full Size' : 'Enlarge';

    if (window.lucide) window.lucide.createIcons();

    // Prompt TradingView `autosize: true` iframe to adapt to the new container height/width
    setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
    }, 80);
  }

  function initTradingViewControls() {
    document.getElementById('btn-tv-enlarge')?.addEventListener('click', () => {
      setTradingViewEnlarged(!state.tvEnlarged);
    });

    document.querySelectorAll('#tv-fullscreen-tf-pills .btn-tf-sm').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tf = btn.getAttribute('data-tf');
        if (tf) setTimeframe(tf, true, true);
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.tvEnlarged) {
        setTradingViewEnlarged(false);
      }
    });
  }

  /* ========================================================================
     9. MULTI-LAYER DATA STREAM UI (Dynamic — Zero Static Mock Text)
     ======================================================================== */
  function updateMacroStreamUI() {
    const m = state.macro || {};
    const ind = state.indicators || {};
    const smc = state.smcAnalysis || {};

    const macroStatus = document.getElementById('feed-macro-status');
    const macroDetail = document.getElementById('feed-macro-detail');
    if (macroStatus && macroDetail) {
      if (m.dxy != null || m.us10y != null) {
        const dxyBullish = m.dxy_change_pct != null && m.dxy_change_pct < 0;
        macroStatus.textContent = dxyBullish ? 'DXY Weakening (Bullish Au)' : 'DXY Firm (Mixed Au)';
        macroStatus.className = `feed-status ${dxyBullish ? 'text-emerald' : 'text-gold'}`;
        macroDetail.innerHTML = `DXY <strong class="font-mono">${m.dxy ?? '—'}</strong> (${m.dxy_change_pct != null ? `${m.dxy_change_pct >= 0 ? '+' : ''}${m.dxy_change_pct}%` : '—'}). US 10Y <strong class="font-mono">${m.us10y != null ? `${m.us10y}%` : '—'}</strong>. Real Yield Est: <strong class="font-mono">${m.real_yield_est != null ? `${m.real_yield_est}%` : '—'}</strong>. Au/Ag Ratio: <strong class="font-mono">${m.gold_silver_ratio ?? '—'}</strong>.`;
      }
    }

    const techStatus = document.getElementById('feed-tech-status');
    const techDetail = document.getElementById('feed-tech-detail');
    if (techStatus && techDetail && ind.ema9 != null) {
      techStatus.textContent = `${ind.ema_trend || 'NEUTRAL'} (${state.timeframe})`;
      techStatus.className = `feed-status ${ind.ema_trend === 'BULLISH' ? 'text-emerald' : 'text-ruby'}`;
      techDetail.innerHTML = `EMA9 <strong class="font-mono">$${ind.ema9}</strong> / EMA15 <strong class="font-mono">$${ind.ema15}</strong> / EMA50 <strong class="font-mono">${ind.ema50 ? `$${ind.ema50}` : '—'}</strong>. ATR(14): <strong class="font-mono">${ind.atr14 ?? '—'}</strong>. RSI(14): <strong class="font-mono">${ind.rsi14 ?? '—'}</strong>. BB Width: <strong class="font-mono">${ind.bb_bandwidth_pct != null ? `${ind.bb_bandwidth_pct}%` : '—'}</strong>.`;
    }

    const instStatus = document.getElementById('feed-inst-status');
    const instDetail = document.getElementById('feed-inst-detail');
    if (instStatus && instDetail) {
      const chochText = smc.choch ? `${smc.choch.direction} CHoCH at $${smc.choch.level}` : 'No fresh CHoCH on bar close';
      const obText = smc.ob ? `$${smc.ob[0]}–$${smc.ob[1]}` : 'Scanning';
      const fvgText = smc.fvg ? `$${smc.fvg[0]}–$${smc.fvg[1]}` : 'None unmitigated';
      instStatus.textContent = smc.choch ? `CHoCH ${smc.choch.direction}` : 'Structure Mapped';
      instDetail.textContent = `${chochText}. Active OB: ${obText}. FVG: ${fvgText}. Swing Hi/Lo: $${smc.swing_high ?? '—'} / $${smc.swing_low ?? '—'}.`;
    }
  }

  /* ========================================================================
     10. HISTORICAL / PAST SIGNALS LOG (SMC_ENGINE Resolved Trades / BOT_PROVIDER)
     ======================================================================== */
  async function fetchBotHistory() {
    if (!historyBody) return;
    const banner = document.getElementById('history-status-banner');
    const sourceBadge = document.getElementById('history-source-badge');

    const result = await fetchJsonWithAbort('/api/signals/history?source=AUTO', historyAbortCtrl, 10_000);
    historyAbortCtrl = result.ctrl;

    if (result.aborted) return;

    if (result.error || !result.res) {
      updateHistoryKPIs(null);
      if (banner) {
        banner.style.display = 'block';
        banner.innerHTML = `<div class="http-error-banner"><span>⚠ Signal History Request Error: ${escapeHtml(result.error || 'Network error')}</span></div>`;
      }
      return;
    }

    const { res, data } = result;
    if (!res.ok) {
      const detail = data?.error || data?.detail || res.statusText;
      updateHistoryKPIs(null);
      if (banner) {
        banner.style.display = 'block';
        banner.innerHTML = `<div class="http-error-banner"><span>⚠ /api/signals/history HTTP ${res.status}: ${escapeHtml(detail)}</span></div>`;
      }
      historyBody.innerHTML = '';
      return;
    }

    const activeSource = data.active_source || data.source || 'SMC_ENGINE';
    if (sourceBadge) {
      sourceBadge.textContent = activeSource === 'BOT_PROVIDER'
        ? 'Source: BOT_PROVIDER (/api/signals/history)'
        : `Source: SMC_ENGINE • Built-in Resolved Trades${data.open_live_count ? ` (${data.open_live_count} LIVE tracking)` : ''}`;
    }

    state.botHistory = Array.isArray(data.history) ? data.history : [];
    state.botMetrics = data.metrics || null;
    updateHistoryKPIs(state.botMetrics);

    if (state.botHistory.length === 0) {
      if (banner) {
        banner.style.display = 'block';
        banner.innerHTML = `
          <div class="bot-history-notice">
            <strong>${escapeHtml(activeSource)} Signal History Ready</strong> — ${escapeHtml(data.message || 'No closed signals recorded yet.')}
            ${!data.supabase_configured ? '<br><span style="font-size:11px;color:var(--text-dim);">Set <code>SUPABASE_URL</code> and <code>SUPABASE_SERVICE_ROLE_KEY</code> in Netlify Environment Variables to track &amp; resolve live SMC_ENGINE trades automatically.</span>' : ''}
          </div>
        `;
      }
      historyBody.innerHTML = `
        <tr>
          <td colspan="14" style="text-align:center;color:var(--text-dim);padding:20px;">
            0 closed ${escapeHtml(activeSource)} trades in Supabase yet.
          </td>
        </tr>
      `;
      return;
    }

    if (banner) banner.style.display = 'none';
    renderBotHistoryRows(state.botHistory);
  }

  function updateHistoryKPIs(m) {
    const setEl = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    if (!m || m.total_trades === 0) {
      setEl('perf-winrate', '—');
      setEl('perf-avgr', '—');
      setEl('perf-gain', '—');
      setEl('perf-sigday', '—');
      setEl('perf-dd', '—');
      setEl('perf-sharpe', '—');
      return;
    }

    setEl('perf-winrate', m.win_rate_pct != null ? `${m.win_rate_pct.toFixed(1)}%` : '—');
    setEl('perf-avgr', m.avg_rr != null ? `1 : ${m.avg_rr.toFixed(2)}` : '—');
    setEl('perf-gain', m.total_pips != null ? `${m.total_pips >= 0 ? '+' : ''}${m.total_pips.toFixed(1)} Pips` : '—');
    setEl('perf-sigday', m.signals_per_day != null ? `${m.signals_per_day}` : '—');
    setEl('perf-dd', m.max_drawdown_pips != null ? `${m.max_drawdown_pips.toFixed(1)} Pips` : '—');
    setEl('perf-sharpe', m.sharpe_ratio != null ? `${m.sharpe_ratio.toFixed(2)}` : '—');
  }

  function renderBotHistoryRows(rows) {
    if (!historyBody) return;
    historyBody.innerHTML = '';

    rows.forEach((item) => {
      const tr = document.createElement('tr');
      const isLong = item.direction === 'LONG' || item.direction === 'BUY';
      const status = String(item.status || 'CLOSED');
      const pipsNum = item.pips_result != null ? Number(item.pips_result) : null;
      const isWin = status.startsWith('HIT_TP') || (pipsNum != null && pipsNum > 0);
      const isOpen = status === 'LIVE' || status === 'FUTURE_SETUP';

      const rrNum = item.rr_ratio != null ? Number(item.rr_ratio) : null;
      const rrClass = rrNum == null ? 'rr-badge rr-badge-min' : rrNum >= 3 ? 'rr-badge rr-badge-high' : rrNum >= 2.2 ? 'rr-badge rr-badge-good' : 'rr-badge rr-badge-min';

      const pipsLabel = pipsNum != null
        ? `${pipsNum >= 0 ? '+' : ''}${pipsNum.toFixed(1)}`
        : (isOpen ? 'OPEN' : '—');

      tr.innerHTML = `
        <td class="font-mono" style="color:var(--text-dim);font-size:11px;">${escapeHtml(item.id)}</td>
        <td class="font-mono ts-cell">${formatUtcTimestamp(item.opened_at)}</td>
        <td class="font-mono ts-cell ${isOpen ? 'text-gold' : ''}">${item.closed_at ? formatUtcTimestamp(item.closed_at) : (isOpen ? 'OPEN' : '—')}</td>
        <td><span class="status-badge ${isLong ? 'badge-win' : 'badge-gold'}">${isLong ? '▲ BUY' : '▼ SELL'}</span></td>
        <td>
          <span class="sig-strategy-tag" style="font-size:10px;">${escapeHtml(item.strategy)}</span>
          ${item.timeframe ? `<span class="hist-tf-tag">${escapeHtml(item.timeframe)}</span>` : ''}
        </td>
        <td class="font-mono">${formatPrice(item.entry_price)}</td>
        <td class="text-ruby font-mono">${formatPrice(item.stop_loss)}</td>
        <td class="text-gold font-mono">${formatPrice(item.tp2 ?? item.tp1)}</td>
        <td><span class="${rrClass}">${rrNum != null ? `1 : ${rrNum.toFixed(1)}` : '—'}</span></td>
        <td class="${pipsNum == null ? '' : (pipsNum >= 0 ? 'text-emerald' : 'text-ruby')}" style="font-weight:700;">${pipsLabel}</td>
        <td class="text-gold">${item.confidence != null ? `${item.confidence}%` : '—'}</td>
        <td>${item.news_tag ? `<span class="news-badge">⚠ ${escapeHtml(item.news_tag)}</span>` : '<span style="color:var(--text-dim);font-size:10px;">—</span>'}</td>
        <td><span class="status-badge ${isOpen ? 'badge-tag' : (isWin ? 'badge-win' : 'badge-ruby')}">${escapeHtml(status)}</span></td>
        <td><button class="btn-detail" onclick="showTradeDetail('${escapeHtml(item.id)}')"><i data-lucide="eye"></i></button></td>
      `;
      historyBody.appendChild(tr);

      const detailRow = document.createElement('tr');
      detailRow.id = `detail-${item.id}`;
      detailRow.className = 'trade-detail-row';
      detailRow.style.display = 'none';
      const pnlColor = (pipsNum ?? 0) >= 0 ? 'var(--emerald)' : 'var(--ruby)';
      const exitPrice = item.close_price ?? item.tp1 ?? item.entry_price;
      detailRow.innerHTML = `
        <td colspan="14">
          <div class="trade-detail-panel">
            <div class="trade-detail-header">
              <span><i data-lucide="trending-${isLong ? 'up' : 'down'}"></i> ${escapeHtml(item.id)} — ${escapeHtml(item.source || 'SMC_ENGINE')} Execution</span>
              <span class="trade-pnl-badge" style="color:${pnlColor};background:${(pipsNum ?? 0) >= 0 ? 'rgba(16,185,129,0.1)' : 'rgba(239,68,68,0.1)'};border:1px solid ${(pipsNum ?? 0) >= 0 ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'};">${pipsLabel} Pips (${escapeHtml(status)})</span>
            </div>
            <div class="trade-markers">
              <div class="trade-marker marker-entry"><span class="marker-dot" style="background:var(--gold-primary);"></span><span>ENTRY: ${formatPrice(item.entry_price)}</span></div>
              <div class="trade-arrow">→</div>
              <div class="trade-marker marker-exit" style="color:${pnlColor};"><span class="marker-dot" style="background:${pnlColor};"></span><span>CLOSE/TARGET: ${formatPrice(exitPrice)}</span></div>
            </div>
            <div class="trade-reason" style="font-size:11px;color:var(--text-secondary);margin-top:6px;font-style:italic;">"${escapeHtml(item.reason || 'Signal Engine Execution')}"</div>
          </div>
        </td>
      `;
      historyBody.appendChild(detailRow);
    });

    if (window.lucide) window.lucide.createIcons();
  }

  window.showTradeDetail = function (id) {
    const row = document.getElementById(`detail-${id}`);
    if (row) {
      row.style.display = row.style.display === 'none' ? 'table-row' : 'none';
    }
  };

  /* ========================================================================
     11. LIGHTWEIGHT CHARTS SMC OVERLAY ENGINE
     ======================================================================== */
  function computeClientEMASeries(candles, period) {
    if (!Array.isArray(candles) || candles.length < period) return [];
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += candles[i].close;
    let ema = sum / period;
    const series = [{ time: candles[period - 1].time, value: Number(ema.toFixed(2)) }];
    for (let i = period; i < candles.length; i++) {
      ema = candles[i].close * k + ema * (1 - k);
      if (candles[i].time > series[series.length - 1].time) {
        series.push({ time: candles[i].time, value: Number(ema.toFixed(2)) });
      }
    }
    return series;
  }

  function initLightweightChart() {
    const container = document.getElementById('lw-chart-container');
    if (!container || !window.LightweightCharts) return;

    showChartLoadingState(container);

    const chart = window.LightweightCharts.createChart(container, {
      layout: {
        background: { type: 'solid', color: '#060910' },
        textColor: 'rgba(255,255,255,0.45)',
        fontFamily: "'JetBrains Mono', monospace",
      },
      grid: {
        vertLines: { color: 'rgba(255,255,255,0.04)' },
        horzLines: { color: 'rgba(255,255,255,0.04)' },
      },
      crosshair: {
        mode: window.LightweightCharts.CrosshairMode.Normal,
        vertLine: { color: 'rgba(245,194,66,0.5)', width: 1, style: 1 },
        horzLine: { color: 'rgba(245,194,66,0.5)', width: 1, style: 1 },
      },
      timeScale: { borderColor: 'rgba(255,255,255,0.08)', timeVisible: true, secondsVisible: false },
      rightPriceScale: { borderColor: 'rgba(255,255,255,0.08)' },
      handleScroll: true,
      handleScale: true,
    });

    state.lwChart = chart;
    state.lwCandleSeries = chart.addCandlestickSeries({
      upColor: '#10b981',
      downColor: '#ef4444',
      borderUpColor: '#10b981',
      borderDownColor: '#ef4444',
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
    });

    state.lwSeries.ema9 = chart.addLineSeries({ color: '#06b6d4', lineWidth: 1.5, title: 'EMA 9', priceLineVisible: false });
    state.lwSeries.ema15 = chart.addLineSeries({ color: '#a855f7', lineWidth: 1.5, title: 'EMA 15', priceLineVisible: false });
    state.lwSeries.ema50 = chart.addLineSeries({ color: '#10b981', lineWidth: 1, title: 'EMA 50', priceLineVisible: false });

    const resizeObs = new ResizeObserver(() => {
      chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
    });
    resizeObs.observe(container);
  }

  function updateChartCandlesAndEMAs(candles, tf, provider) {
    if (!state.lwCandleSeries || !Array.isArray(candles) || candles.length === 0) return;
    hideChartLoadingState();
    hideChartOverlayMsg();
    state.lwCandleSeries.setData(candles);

    const show = Boolean(state.showIndicators);
    if (state.lwSeries.ema9) {
      state.lwSeries.ema9.applyOptions({ visible: show });
      state.lwSeries.ema9.setData(show ? computeClientEMASeries(candles, 9) : []);
    }
    if (state.lwSeries.ema15) {
      state.lwSeries.ema15.applyOptions({ visible: show });
      state.lwSeries.ema15.setData(show ? computeClientEMASeries(candles, 15) : []);
    }
    if (state.lwSeries.ema50) {
      state.lwSeries.ema50.applyOptions({ visible: show });
      state.lwSeries.ema50.setData(show ? computeClientEMASeries(candles, 50) : []);
    }

    drawSMCOverlays();
    renderUserDrawingsOnChart();
    updateChartDataLabel(provider);
    if (state.lwChart) state.lwChart.timeScale().fitContent();
  }

  function drawSMCOverlays() {
    const series = state.lwCandleSeries;
    if (!series || !window.LightweightCharts) return;

    const lineKeys = ['entryLine', 'slLine', 'tp1Line', 'tp2Line', 'tp3Line', 'obLine', 'fvgLine', 'liqLine', 'chochLine'];
    lineKeys.forEach((k) => {
      if (state.lwSeries[k]) {
        try { series.removePriceLine(state.lwSeries[k]); } catch (_) {}
        state.lwSeries[k] = null;
      }
    });

    if (!state.showIndicators) return;

    const sig = state.signal || state.futureSetups[0];
    if (sig) {
      const tp1Val = sig.takeProfits?.[0]?.price;
      const tp2Val = sig.takeProfits?.[1]?.price;
      const tp3Val = sig.takeProfits?.[2]?.price;

      state.lwSeries.entryLine = series.createPriceLine({
        price: sig.entry,
        color: '#f5c242',
        lineWidth: 2,
        lineStyle: window.LightweightCharts.LineStyle.Solid,
        axisLabelVisible: true,
        title: `${sig.status === 'PENDING' ? 'PENDING' : 'ENTRY'} ${formatPrice(sig.entry)}`,
      });
      state.lwSeries.slLine = series.createPriceLine({
        price: sig.stopLoss,
        color: '#ef4444',
        lineWidth: 1.5,
        lineStyle: window.LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: `SL ${formatPrice(sig.stopLoss)}`,
      });
      if (tp1Val) {
        state.lwSeries.tp1Line = series.createPriceLine({
          price: tp1Val,
          color: '#10b981',
          lineWidth: 1.5,
          lineStyle: window.LightweightCharts.LineStyle.Dotted,
          axisLabelVisible: true,
          title: `TP1 ${formatPrice(tp1Val)}`,
        });
      }
      if (tp2Val) {
        state.lwSeries.tp2Line = series.createPriceLine({
          price: tp2Val,
          color: '#ffd700',
          lineWidth: 1,
          lineStyle: window.LightweightCharts.LineStyle.Dotted,
          axisLabelVisible: true,
          title: `TP2 ${formatPrice(tp2Val)}`,
        });
      }
      if (tp3Val) {
        state.lwSeries.tp3Line = series.createPriceLine({
          price: tp3Val,
          color: '#fff200',
          lineWidth: 1,
          lineStyle: window.LightweightCharts.LineStyle.LargeDashed,
          axisLabelVisible: true,
          title: `TP3 ${formatPrice(tp3Val)}`,
        });
      }
    }

    const smc = sig?.indicators || state.smcAnalysis || {};
    if (Array.isArray(smc.ob) && smc.ob.length === 2) {
      const obPrice = Number(((smc.ob[0] + smc.ob[1]) / 2).toFixed(2));
      state.lwSeries.obLine = series.createPriceLine({
        price: obPrice,
        color: 'rgba(245,194,66,0.65)',
        lineWidth: 1,
        lineStyle: window.LightweightCharts.LineStyle.Solid,
        axisLabelVisible: true,
        title: `OB ${formatPrice(obPrice)}`,
      });
    }
    if (Array.isArray(smc.fvg) && smc.fvg.length === 2) {
      const fvgPrice = Number(((smc.fvg[0] + smc.fvg[1]) / 2).toFixed(2));
      state.lwSeries.fvgLine = series.createPriceLine({
        price: fvgPrice,
        color: 'rgba(139,92,246,0.7)',
        lineWidth: 1,
        lineStyle: window.LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: `FVG ${formatPrice(fvgPrice)}`,
      });
    }
    const liqLevel = smc.swing_low || smc.swing_high;
    if (liqLevel) {
      state.lwSeries.liqLine = series.createPriceLine({
        price: liqLevel,
        color: 'rgba(6,182,212,0.75)',
        lineWidth: 1,
        lineStyle: window.LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: `Liq ${formatPrice(liqLevel)}`,
      });
    }
    if (smc.choch?.level) {
      state.lwSeries.chochLine = series.createPriceLine({
        price: smc.choch.level,
        color: 'rgba(245,194,66,0.45)',
        lineWidth: 1,
        lineStyle: window.LightweightCharts.LineStyle.SparseDotted,
        axisLabelVisible: true,
        title: `CHoCH ${formatPrice(smc.choch.level)}`,
      });
    }
  }

  function showChartLoadingState(container) {
    if (!container || document.getElementById('lw-chart-loading-indicator')) return;
    const loading = document.createElement('div');
    loading.id = 'lw-chart-loading-indicator';
    loading.style.cssText = `
      position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
      color:rgba(245,194,66,0.85);font-size:12px;font-weight:600;pointer-events:none;z-index:10;
    `;
    loading.textContent = 'Loading OHLCV candles from /api/spot...';
    container.style.position = 'relative';
    container.appendChild(loading);
  }

  function hideChartLoadingState() {
    document.getElementById('lw-chart-loading-indicator')?.remove();
  }

  function showChartErrorOverlay(message) {
    hideChartLoadingState();
    const container = document.getElementById('lw-chart-container');
    if (!container) return;
    let msg = document.getElementById('lw-chart-overlay-msg');
    if (!msg) {
      msg = document.createElement('div');
      msg.id = 'lw-chart-overlay-msg';
      msg.style.cssText = `
        position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
        background:rgba(6,9,16,0.92);border:1px solid rgba(239,68,68,0.45);
        border-radius:8px;padding:14px 20px;text-align:center;color:#ef4444;
        font-size:12px;font-weight:600;z-index:20;pointer-events:none;max-width:85%;
      `;
      container.style.position = 'relative';
      container.appendChild(msg);
    }
    msg.innerHTML = `⚠ MARKET FEED ERROR<br><span style="font-size:10px;color:rgba(255,255,255,0.65);font-weight:400;">${escapeHtml(message)}</span>`;
  }

  function hideChartOverlayMsg() {
    document.getElementById('lw-chart-overlay-msg')?.remove();
  }

  /* ========================================================================
     12. BI-DIRECTIONAL NAVIGATION, TIMEFRAME SYNC & POLLING SCHEDULER
     ======================================================================== */
  function restartPollingTimers() {
    if (spotPollTimerId) clearInterval(spotPollTimerId);
    if (signalsPollTimerId) clearInterval(signalsPollTimerId);
    if (historyPollTimerId) clearInterval(historyPollTimerId);

    const sigInterval = state.pollIntervalMs || POLL_INTERVAL_BY_TF[state.timeframe] || 30_000;
    const spotInterval = Math.min(15_000, sigInterval);

    spotPollTimerId = setInterval(() => {
      if (!state.demoMode) fetchSpotAndCandles(state.timeframe);
    }, spotInterval);

    signalsPollTimerId = setInterval(() => {
      if (!state.demoMode) fetchLiveSignals({ forceRefresh: false, showSkeleton: false });
    }, sigInterval);

    historyPollTimerId = setInterval(() => {
      fetchBotHistory();
    }, 60_000);
  }

  function startHealthTickLoop() {
    if (healthTickTimerId) clearInterval(healthTickTimerId);
    const tick = () => {
      updateSessionBadge();
      updateChartDataLabel();

      if (!state.demoMode && state.feedState === 'LIVE' && state.lastSignalsSyncAt) {
        const ageMs = Date.now() - state.lastSignalsSyncAt;
        if (ageMs > 2 * state.pollIntervalMs) {
          state.feedState = 'STALE';
          renderFeedStateBanner();
        }
      }
      updateFeedHealthUI();
    };
    tick();
    healthTickTimerId = setInterval(tick, 1000);
  }

  function syncStrategiesAndBlueprintView() {
    const tf = state.timeframe || DEFAULT_TF;
    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    setTxt('strat-active-tf', tf);
    setTxt('bp-active-tf', tf);
    setTxt('blueprint-ep-live', `/api/signals/live?tf=${tf}`);
    setTxt('blueprint-ep-spot', `/api/spot?tf=${tf}&include_candles=true`);

    if (state.goldPrice != null) {
      setTxt('strat-live-spot', formatPrice(state.goldPrice));
    }
    const atr = state.indicators?.atr14;
    setTxt('strat-live-atr', atr != null && Number.isFinite(Number(atr)) ? Number(atr).toFixed(2) : '—');

    const jumpBp = document.getElementById('btn-jump-blueprint');
    if (jumpBp) jumpBp.setAttribute('href', `#blueprint?tf=${tf}`);
    const bpStrat = document.getElementById('btn-bp-open-strategies');
    if (bpStrat) bpStrat.setAttribute('href', `#strategies?tf=${tf}`);
    const bpCalc = document.getElementById('btn-bp-open-calc');
    if (bpCalc) bpCalc.setAttribute('href', `#risk?tf=${tf}`);

    document.querySelectorAll('#tab-strategies .strat-tf-btn').forEach((btn) => {
      const active = btn.getAttribute('data-tf') === tf;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    applyStrategyFilter(state.strategyFilter || 'ALL');
  }

  function applyStrategyFilter(filterMode = 'ALL') {
    const mode = String(filterMode || 'ALL').toUpperCase();
    state.strategyFilter = mode;
    const tf = state.timeframe || DEFAULT_TF;

    document.querySelectorAll('#strat-cat-filters [data-strat-filter]').forEach((btn) => {
      const active = btn.getAttribute('data-strat-filter') === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const cards = document.querySelectorAll('#strategy-lib-grid .strategy-lib-card');
    cards.forEach((card) => {
      const cats = (card.getAttribute('data-strat-cats') || '').toUpperCase().split(/\s+/);
      const tfs = (card.getAttribute('data-strat-tfs') || '').toUpperCase().split(/\s+/);
      let visible = true;
      if (mode === 'TF_MATCH') visible = tfs.includes(tf);
      else if (mode !== 'ALL') visible = cats.includes(mode);
      card.style.display = visible ? '' : 'none';
    });
  }

  function switchTab(rawTarget, updateUrl = true) {
    const target = resolveRoute(rawTarget);
    const tabBtn = document.querySelector(`.nav-tab[data-tab="${target}"]`);
    const content = document.getElementById(`tab-${target}`);
    if (!content) return;

    navTabs.forEach((t) => t.classList.remove('active'));
    tabContents.forEach((c) => c.classList.remove('active'));

    if (tabBtn) tabBtn.classList.add('active');
    content.classList.add('active');
    state.currentTab = target;

    if (updateUrl) {
      const newHash = `#${target}?tf=${state.timeframe}`;
      if (window.location.hash !== newHash) history.replaceState(null, '', newHash);
    }

    if (target === 'terminal' && state.lwChart) {
      setTimeout(() => {
        const container = document.getElementById('lw-chart-container');
        if (container && state.lwChart) {
          state.lwChart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
          state.lwChart.timeScale().fitContent();
        }
      }, 50);
    } else if (target === 'strategies' || target === 'blueprint') {
      syncStrategiesAndBlueprintView();
    } else if (target === 'calculator') {
      const badge = document.getElementById('calc-tf-badge');
      if (badge) badge.textContent = `ATR Risk • ${state.timeframe}`;
      if (!state.calcSeeded) seedCalculatorFromMarket();
      if (typeof window.__manusRecalcRisk === 'function') window.__manusRecalcRisk();
    }
    savePersistence();
  }

  function setTimeframe(rawTf, updateUrl = true, fetchImmediately = true) {
    const upper = String(rawTf || DEFAULT_TF).trim().toUpperCase();
    const tf = VALID_TFS.includes(upper) ? upper : DEFAULT_TF;

    // 1. Update internal timeframe & polling cadence
    state.timeframe = tf;
    state.pollIntervalMs = POLL_INTERVAL_BY_TF[tf] || 30_000;
    state.feedShowAllTfs = false;

    // 2. Sync ALL Timeframe Switcher Pills (Sticky Control Bar + TV Fullscreen + LW Overlay)
    document.querySelectorAll('#sticky-tf-switcher .tf-pill, #tv-fullscreen-tf-pills .btn-tf-sm, #chart-tf-buttons .btn-tf').forEach((btn) => {
      const active = btn.getAttribute('data-tf') === tf;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    // 3. Sync Live Signals Feed filter state UI
    const feedTfEl = document.getElementById('feed-tf-indicator');
    if (feedTfEl) feedTfEl.textContent = tf;
    const scopeBtn = document.getElementById('btn-filter-tf-scope');
    if (scopeBtn) {
      scopeBtn.classList.add('active');
      scopeBtn.setAttribute('aria-pressed', 'false');
    }
    const scopeLbl = document.getElementById('feed-tf-scope-label');
    if (scopeLbl) scopeLbl.textContent = `TF: ${tf}`;

    // 4. Sync TradingView widget `interval` property
    if (window.updateTVInterval) {
      try { window.updateTVInterval(tf); } catch (_) {}
    }
    const tvBadge = document.getElementById('tv-active-tf');
    if (tvBadge) tvBadge.textContent = tf;

    // 5. Sync Strategy Library, Blueprint & Calculator timeframe indicators
    const calcBadge = document.getElementById('calc-tf-badge');
    if (calcBadge) calcBadge.textContent = `ATR Risk • ${tf}`;
    syncStrategiesAndBlueprintView();

    savePersistence();

    // 6. Sync URL hash (`#<tab>?tf=<TF>`)
    if (updateUrl) {
      const newHash = `#${state.currentTab || 'terminal'}?tf=${tf}`;
      if (window.location.hash !== newHash) history.replaceState(null, '', newHash);
    }

    if (fetchImmediately) {
      restartPollingTimers();
      if (state.demoMode) {
        setDemoMode(true);
      } else {
        transitionFeedState('LOADING', { errorMessage: null });
        Promise.all([
          fetchSpotAndCandles(tf, { forceRefresh: false }),
          fetchLiveSignals({ forceRefresh: false, showSkeleton: true }),
        ]);
      }
    }
  }

  function syncFromUrl(fetchImmediately = false) {
    const parsed = parseHashUrl();
    const prevTf = state.timeframe;
    switchTab(parsed.route, false);

    // Explicitly prefer valid hash ?tf=, otherwise fallback M5 (per spec)
    const targetTf = parsed.tfWasValid ? parsed.tf : DEFAULT_TF;
    const hashRoute = ROUTE_ALIASES[parsed.requestedRoute] ? parsed.requestedRoute : parsed.route;
    const canonicalHash = `#${hashRoute}?tf=${targetTf}`;
    if (window.location.hash !== canonicalHash) {
      history.replaceState(null, '', canonicalHash);
    }
    const shouldFetch = Boolean(fetchImmediately && targetTf !== prevTf);
    setTimeframe(targetTf, false, shouldFetch);
  }

  function initNavigation() {
    navTabs.forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.getAttribute('data-tab'), true));
    });

    document.querySelectorAll('#sticky-tf-switcher .tf-pill').forEach((btn) => {
      btn.addEventListener('click', () => setTimeframe(btn.getAttribute('data-tf'), true, true));
    });

    document.querySelectorAll('#chart-tf-buttons .btn-tf').forEach((btn) => {
      btn.addEventListener('click', () => setTimeframe(btn.getAttribute('data-tf'), true, true));
    });

    const btnToggle = document.getElementById('btn-toggle-overlay');
    if (btnToggle) {
      btnToggle.classList.toggle('active', state.showIndicators);
      btnToggle.addEventListener('click', () => {
        state.showIndicators = !state.showIndicators;
        btnToggle.classList.toggle('active', state.showIndicators);
        if (state.ohlcHistory.length) {
          updateChartCandlesAndEMAs(state.ohlcHistory, state.timeframe, state.dataProvider);
        }
        savePersistence();
        showNotification(state.showIndicators ? 'SMC & EMA overlays enabled' : 'Overlays hidden');
      });
    }

    window.addEventListener('hashchange', () => syncFromUrl(true));
    syncFromUrl(false);
  }

  /* ========================================================================
     13. KILLZONE, SILVER BULLET, AMD & NEWS CALENDAR (Live UTC Clocks)
     ======================================================================== */
  function buildUpcomingNewsSchedule() {
    const now = Date.now();
    const nextUtcHour = (targetHour, minOffsetDays = 0) => {
      const d = new Date(now + minOffsetDays * 86_400_000);
      d.setUTCHours(targetHour, 30, 0, 0);
      if (d.getTime() <= now + 300_000) d.setUTCDate(d.getUTCDate() + 1);
      return d;
    };
    const templates = [
      { name: 'US Core PCE / Macro Release', folder: 'red', impactPct: 88, volPips: '70-130', bias: 'Event-Driven', confClass: 'news-conf-high', conf: 'HIGH', dt: nextUtcHour(13, 0), histConf: 'HIGH — Volatility spike expected on release' },
      { name: 'US Initial Jobless Claims', folder: 'orange', impactPct: 68, volPips: '40-75', bias: 'Data-Dependent', confClass: 'news-conf-med', conf: 'MEDIUM', dt: nextUtcHour(13, 1), histConf: 'MEDIUM — USD reaction on surprise' },
      { name: 'US ISM Manufacturing / Services PMI', folder: 'red', impactPct: 82, volPips: '60-110', bias: 'Data-Dependent', confClass: 'news-conf-high', conf: 'HIGH', dt: nextUtcHour(15, 2), histConf: 'HIGH — Strong correlation with DXY & 10Y yields' },
      { name: 'US Non-Farm Payrolls (NFP Window)', folder: 'red', impactPct: 95, volPips: '120-250', bias: 'High Two-Way Vol', confClass: 'news-conf-high', conf: 'HIGH', dt: nextUtcHour(13, 4), histConf: 'HIGH — Reduce size before 13:30 UTC print' },
      { name: 'FOMC Rate / Minutes Window', folder: 'red', impactPct: 92, volPips: '100-180', bias: 'Yield-Sensitive', confClass: 'news-conf-high', conf: 'HIGH', dt: nextUtcHour(19, 6), histConf: 'HIGH — Watch real yield & DXY reaction' },
    ];
    return templates
      .map((t) => ({
        ...t,
        time: t.dt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
        targetMs: t.dt.getTime(),
        hoursUntil: Math.max(0, (t.dt.getTime() - now) / 3_600_000),
      }))
      .sort((a, b) => a.targetMs - b.targetMs);
  }

  function getUTCTime() {
    const now = new Date();
    return { h: now.getUTCHours(), m: now.getUTCMinutes(), s: now.getUTCSeconds() };
  }

  function formatCountdown(totalSeconds) {
    if (totalSeconds <= 0) return '00:00:00';
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function updateKillzoneDisplay() {
    const { h, m, s } = getUTCTime();
    const now = h * 3600 + m * 60 + s;
    const sessions = { asia: { start: 0, end: 28800 }, london: { start: 28800, end: 39600 }, ny: { start: 46800, end: 57600 } };

    const updateSess = (elId, chipId, countId, labelId, sess, activeLbl, doneLbl) => {
      const box = document.getElementById(elId);
      const chip = document.getElementById(chipId);
      const count = document.getElementById(countId);
      const label = document.getElementById(labelId);
      if (now >= sess.start && now < sess.end) {
        if (count) count.textContent = formatCountdown(sess.end - now);
        if (label) label.textContent = activeLbl;
        if (chip) { chip.textContent = 'ACTIVE'; chip.className = 'kz-status-chip kz-chip-active'; }
        if (box) box.classList.add('kz-active');
      } else if (now < sess.start) {
        if (count) count.textContent = formatCountdown(sess.start - now);
        if (label) label.textContent = 'OPENS IN';
        if (chip) { chip.textContent = 'NEXT'; chip.className = 'kz-status-chip kz-chip-next'; }
        if (box) box.classList.remove('kz-active');
      } else {
        if (count) count.textContent = 'CLOSED';
        if (label) label.textContent = doneLbl;
        if (chip) { chip.textContent = 'DONE'; chip.className = 'kz-status-chip kz-chip-done'; }
        if (box) box.classList.remove('kz-active');
      }
    };

    updateSess('kz-london', 'kz-london-chip', 'kz-london-countdown', 'kz-london-label', sessions.london, 'ACTIVE — CLOSES IN', 'MANIPULATION PHASE DONE');
    updateSess('kz-ny', 'kz-ny-chip', 'kz-ny-countdown', 'kz-ny-label', sessions.ny, 'ACTIVE — CLOSES IN', 'DISTRIBUTION PHASE DONE');

    const asiaChip = document.getElementById('kz-asia-chip');
    if (asiaChip) {
      const asiaActive = now >= sessions.asia.start && now < sessions.asia.end;
      asiaChip.textContent = asiaActive ? 'ACTIVE' : 'CLOSED';
      asiaChip.className = `kz-status-chip ${asiaActive ? 'kz-chip-active' : 'kz-chip-done'}`;
    }

    const tteEl = document.getElementById('tte-display');
    const heroTTEEl = document.getElementById('hero-tte');
    if (tteEl) {
      let tte = 'Off-Killzone — Monitoring Next Session';
      if (now >= sessions.london.start && now < sessions.london.end) tte = 'London Killzone LIVE (~15m window)';
      else if (now >= sessions.ny.start && now < sessions.ny.end) tte = 'NY Killzone LIVE (~20m window)';
      else if (now < sessions.london.start) tte = `~${Math.round((sessions.london.start - now) / 60)}m to London Open`;
      else if (now < sessions.ny.start) tte = `~${Math.round((sessions.ny.start - now) / 60)}m to NY Open`;
      else tte = `~${Math.round(((86400 - now) + sessions.london.start) / 60)}m to Next Asia/London Cycle`;
      tteEl.textContent = tte;
      if (heroTTEEl) heroTTEEl.textContent = tte;
    }

    updateSilverBulletTicker(h, m);
  }

  function initKillzoneTimer() {
    updateKillzoneDisplay();
    setInterval(updateKillzoneDisplay, 1000);
  }

  function getSBStatus(nowH, nowM) {
    const estH = (nowH - 5 + 24) % 24;
    const timeMin = estH * 60 + nowM;
    const w1Start = 600, w1End = 660, w2Start = 840, w2End = 900;
    if (timeMin >= w1Start && timeMin < w1End) return { window: 1, active: true, minsLeft: w1End - timeMin };
    if (timeMin >= w2Start && timeMin < w2End) return { window: 2, active: true, minsLeft: w2End - timeMin };
    if (timeMin < w1Start) return { window: 1, active: false, minsTo: w1Start - timeMin };
    if (timeMin < w2Start) return { window: 2, active: false, minsTo: w2Start - timeMin };
    return { window: 0, active: false, minsTo: (1440 - timeMin) + w1Start };
  }

  function updateSilverBulletWindows() {
    const { h, m } = getUTCTime();
    const sb = getSBStatus(h, m);
    const w1El = document.getElementById('sb-window-1');
    const w2El = document.getElementById('sb-window-2');
    const chip1 = document.getElementById('sb-chip-1');
    const chip2 = document.getElementById('sb-chip-2');
    const overallStatus = document.getElementById('sb-overall-status');

    if (sb.active && sb.window === 1) {
      if (w1El) w1El.classList.add('sb-active');
      if (w2El) w2El.classList.remove('sb-active');
      if (chip1) { chip1.textContent = `LIVE ${sb.minsLeft}m`; chip1.className = 'sb-status sb-status-active'; }
      if (chip2) { chip2.textContent = 'WAITING'; chip2.className = 'sb-status sb-status-waiting'; }
      if (overallStatus) overallStatus.innerHTML = '<i data-lucide="zap"></i> WINDOW 1 ACTIVE';
    } else if (sb.active && sb.window === 2) {
      if (w2El) w2El.classList.add('sb-active');
      if (w1El) w1El.classList.remove('sb-active');
      if (chip2) { chip2.textContent = `LIVE ${sb.minsLeft}m`; chip2.className = 'sb-status sb-status-active'; }
      if (chip1) { chip1.textContent = 'DONE'; chip1.className = 'sb-status sb-status-waiting'; }
      if (overallStatus) overallStatus.innerHTML = '<i data-lucide="zap"></i> WINDOW 2 ACTIVE';
    } else {
      if (w1El) w1El.classList.remove('sb-active');
      if (w2El) w2El.classList.remove('sb-active');
      if (chip1) { chip1.textContent = 'WAITING'; chip1.className = 'sb-status sb-status-waiting'; }
      if (chip2) { chip2.textContent = 'WAITING'; chip2.className = 'sb-status sb-status-waiting'; }
      if (overallStatus) overallStatus.innerHTML = `<i data-lucide="clock"></i> Next Window in ~${sb.minsTo || '?'}m`;
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function updateSilverBulletTicker(h, m) {
    const sb = getSBStatus(h, m);
    const sbStatusEl = document.getElementById('ticker-sb-status');
    const sbCountEl = document.getElementById('ticker-sb-countdown');
    if (!sbStatusEl) return;
    if (sb.active) {
      sbStatusEl.textContent = 'ACTIVE';
      sbStatusEl.style.color = 'var(--cyan)';
      if (sbCountEl) sbCountEl.textContent = `(${sb.minsLeft}m left)`;
    } else {
      sbStatusEl.textContent = 'WAITING';
      sbStatusEl.style.color = 'var(--purple)';
      if (sbCountEl && sb.minsTo) sbCountEl.textContent = `(in ${sb.minsTo}m)`;
    }
  }

  function initSilverBulletClock() {
    updateSilverBulletWindows();
    setInterval(updateSilverBulletWindows, 15000);
  }

  function initAMDPhase() {
    const update = () => {
      const { h } = getUTCTime();
      const el = document.getElementById('amd-current-phase');
      if (!el) return;
      if (h < 8) el.textContent = 'Phase: ACCUMULATION (Asia)';
      else if (h < 11) el.textContent = 'Phase: MANIPULATION (London Sweep)';
      else if (h >= 13 && h < 16) el.textContent = 'Phase: DISTRIBUTION (NY Trend)';
      else el.textContent = 'Phase: Consolidation / Inter-session';
    };
    update();
    setInterval(update, 30000);
  }

  function hasNewsWithin2h() {
    return state.newsEvents.some((e) => e.hoursUntil <= 2 && e.folder === 'red');
  }

  function updateNewsBadges() {
    const heroBadge = document.getElementById('hero-news-badge');
    if (heroBadge) heroBadge.style.display = hasNewsWithin2h() ? 'flex' : 'none';
  }

  function updateNewsWidget(ev) {
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    set('news-next-event-name', ev.name);
    set('news-next-event-time', `In ${ev.hoursUntil.toFixed(1)}h • ${ev.time}`);
    set('news-vol', `${ev.volPips} pips`);
    set('news-bias', ev.bias);
    set('news-influence', `${ev.impactPct}%`);
    set('news-hist-conf', ev.histConf || '—');
    const meter = document.getElementById('news-meter-fill');
    if (meter) meter.style.width = `${ev.impactPct}%`;
    const chip = document.getElementById('news-conf-chip');
    if (chip) { chip.textContent = `${ev.conf} IMPACT`; chip.className = `news-confidence-chip ${ev.confClass}`; }
  }

  function renderNewsCalendar() {
    const container = document.getElementById('news-calendar-list');
    if (!container) return;
    container.innerHTML = '';
    state.newsEvents.forEach((ev) => {
      const isUpcoming = ev.hoursUntil <= 2;
      const row = document.createElement('div');
      row.className = `news-event-row${isUpcoming ? ' news-upcoming' : ''}`;
      const timeStr = ev.hoursUntil < 1 ? `${Math.round(ev.hoursUntil * 60)}m` : `${ev.hoursUntil.toFixed(1)}h`;
      row.innerHTML = `
        <div>
          <div class="news-time">${escapeHtml(ev.time)}</div>
          <div class="news-time" style="color:${isUpcoming ? 'var(--ruby)' : 'var(--text-dim)'};">In ${timeStr}</div>
        </div>
        <div>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="news-folder-badge folder-${ev.folder}"></span>
            <span class="news-event-name">${escapeHtml(ev.name)}</span>
          </div>
          <div style="font-size:10px;color:var(--text-dim);margin-top:2px;">${escapeHtml(ev.bias)} • ±${escapeHtml(ev.volPips)} pips</div>
        </div>
        <div class="news-impact-col">
          <span class="news-impact-pct">${ev.impactPct}%</span>
          <div class="news-impact-bar-wrap"><div class="news-impact-bar-fill" style="width:${ev.impactPct}%;"></div></div>
          <span class="news-confidence-chip ${ev.confClass}">${ev.conf}</span>
        </div>
      `;
      row.addEventListener('click', () => updateNewsWidget(ev));
      container.appendChild(row);
    });
  }

  function initNewsEngine() {
    renderNewsCalendar();
    if (state.newsEvents[0]) updateNewsWidget(state.newsEvents[0]);
    updateNewsBadges();

    const updateCountdowns = () => {
      const now = Date.now();
      state.newsEvents.forEach((ev) => {
        ev.hoursUntil = Math.max(0, (ev.targetMs - now) / 3_600_000);
      });
      const next = state.newsEvents[0];
      if (!next) return;
      const sec = Math.max(0, Math.round(next.hoursUntil * 3600));
      const timerEl = document.getElementById('news-countdown-timer');
      if (timerEl) timerEl.textContent = formatCountdown(sec);

      const h = Math.floor(next.hoursUntil);
      const m = Math.round((next.hoursUntil - h) * 60);
      const shortLbl = h > 0 ? `${next.name.split(' ')[1] || 'Macro'} in ${h}h ${m}m` : `${next.name.split(' ')[1] || 'Macro'} in ${m}m`;

      const tickerEl = document.getElementById('ticker-news-alert');
      if (tickerEl) {
        tickerEl.textContent = shortLbl;
        tickerEl.style.color = next.hoursUntil <= 2 ? 'var(--ruby)' : 'var(--gold-primary)';
      }

      const feedStatus = document.getElementById('feed-news-status');
      const feedDetail = document.getElementById('feed-news-detail');
      if (feedStatus) feedStatus.textContent = shortLbl;
      if (feedDetail) {
        feedDetail.textContent = `${next.name} (${next.time}) • Expected volatility: ${next.volPips} pips • ${next.histConf}`;
      }
    };

    updateCountdowns();
    setInterval(updateCountdowns, 1000);
    setInterval(renderNewsCalendar, 60000);
  }

  /* ========================================================================
     14. INFERENCE SIMULATOR & RISK CALCULATOR
     ======================================================================== */
  function initSimulator() {
    const inputs = {
      realYield: document.getElementById('sim-input-realyield'),
      dxy: document.getElementById('sim-input-dxy'),
      ema: document.getElementById('sim-input-ema'),
      bb: document.getElementById('sim-input-bb'),
      smc: document.getElementById('sim-input-smc'),
      gpr: document.getElementById('sim-input-gpr'),
    };
    if (!inputs.realYield) return;

    const vals = {
      realYield: document.getElementById('sim-val-realyield'),
      dxy: document.getElementById('sim-val-dxy'),
      ema: document.getElementById('sim-val-ema'),
      bb: document.getElementById('sim-val-bb'),
      smc: document.getElementById('sim-val-smc'),
      gpr: document.getElementById('sim-val-gpr'),
    };

    const calc = () => {
      const smcScores = { choch_ob: 93, fvg: 80, liq_sweep: 88, none: 40 };
      const smcVal = inputs.smc?.value || 'choch_ob';
      const instC = Math.min(98, Math.max(20, smcScores[smcVal] || 50));
      if (vals.smc) vals.smc.textContent = { choch_ob: 'CHOCH + OB', fvg: 'FVG Fill', liq_sweep: 'Liq Sweep', none: 'No Signal' }[smcVal];

      const ryVal = parseFloat(inputs.realYield.value);
      if (vals.realYield) vals.realYield.textContent = `${ryVal.toFixed(2)}% (${ryVal < 0 ? 'Negative / Bullish' : 'Positive / Bearish'})`;
      let macroScore = 50 + (ryVal < 0 ? Math.abs(ryVal) * 22 : -ryVal * 20);

      const dxyVal = inputs.dxy.value;
      if (vals.dxy) vals.dxy.textContent = { weak: 'Weakening (Bullish Au)', flat: 'Neutral', strong: 'Strengthening (Bearish Au)' }[dxyVal];
      if (dxyVal === 'weak') macroScore += 18;
      else if (dxyVal === 'strong') macroScore -= 18;

      const gprVal = parseInt(inputs.gpr.value, 10);
      if (vals.gpr) vals.gpr.textContent = `${gprVal} (${gprVal > 120 ? 'High Risk' : 'Normal'})`;
      macroScore += (gprVal - 100) * 0.12;

      const emaVal = inputs.ema.value;
      if (vals.ema) vals.ema.textContent = { bullish: 'Price > 50 > 200', neutral: 'Between EMAs', bearish: 'Price < 50 < 200' }[emaVal];
      let techScore = 50 + (emaVal === 'bullish' ? 22 : emaVal === 'bearish' ? -22 : 0);

      const bbVal = inputs.bb.value;
      if (vals.bb) vals.bb.textContent = { breakout_up: 'Squeeze + Upper Break', squeeze: 'Squeeze Phase', breakout_down: 'Squeeze + Lower Break', normal: 'Normal Vol' }[bbVal];
      if (bbVal === 'breakout_up') techScore += 18;
      else if (bbVal === 'squeeze') techScore += 8;
      else if (bbVal === 'breakout_down') techScore -= 18;

      const macroC = Math.min(98, Math.max(20, Math.round(macroScore)));
      const techC = Math.min(98, Math.max(20, Math.round(techScore)));
      const total = Math.min(98, Math.max(15, Math.round(instC * 0.5 + macroC * 0.3 + techC * 0.2)));

      const scoreEl = document.getElementById('sim-result-score');
      const badgeEl = document.getElementById('sim-result-badge');
      const textEl = document.getElementById('sim-result-text');
      if (scoreEl) scoreEl.textContent = `${total}%`;
      if (badgeEl && textEl) {
        if (total >= 85) {
          badgeEl.className = 'sim-out-signal signal-buy';
          badgeEl.style.cssText = '';
          badgeEl.innerHTML = '<i data-lucide="check-circle-2"></i> HIGH CONFIDENCE LONG SIGNAL';
        } else if (total >= 70) {
          badgeEl.className = 'sim-out-signal';
          badgeEl.style.cssText = 'background:rgba(245,194,66,0.15);color:#f5c242;border:1px solid rgba(245,194,66,0.4);';
          badgeEl.innerHTML = '<i data-lucide="alert-circle"></i> MEDIUM CONFIDENCE SIGNAL';
        } else {
          badgeEl.className = 'sim-out-signal';
          badgeEl.style.cssText = 'background:rgba(239,68,68,0.15);color:#ef4444;border:1px solid rgba(239,68,68,0.4);';
          badgeEl.innerHTML = '<i data-lucide="x-circle"></i> NO TRADE — FILTERED (< 70%)';
        }
        textEl.textContent = `Inst ${instC}% × 50% + Macro ${macroC}% × 30% + Tech ${techC}% × 20% = ${total}% weighted.`;
        if (window.lucide) window.lucide.createIcons();
      }
    };

    Object.values(inputs).forEach((el) => {
      if (el) { el.addEventListener('input', calc); el.addEventListener('change', calc); }
    });
    calc();
  }

  function toFiniteNumber(val) {
    if (val === '' || val === null || val === undefined) return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Broker-grade XAU/USD Risk, Lot Flooring & Net Profit Engine.
   * Implements RiskInput -> floor to lotStep after spread + commission,
   * directional SL/TP validation, margin utilization %, and net/gross TP projections.
   */
  function calculateXauRisk(input = {}) {
    const direction = String(input.direction || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const balance = toFiniteNumber(input.balance) ?? 0;
    const riskPercent = toFiniteNumber(input.riskPercent) ?? 0;
    const entry = toFiniteNumber(input.entry) ?? 0;
    const stopLoss = toFiniteNumber(input.stopLoss) ?? 0;
    const tp1 = toFiniteNumber(input.tp1);
    const tp2 = toFiniteNumber(input.tp2);
    const tp3 = toFiniteNumber(input.tp3);
    const contractSize = toFiniteNumber(input.contractSize) ?? 100;
    const lotStep = toFiniteNumber(input.lotStep) ?? 0.01;
    const spreadUsd = toFiniteNumber(input.spreadUsd) ?? 0.25;
    const commissionPerLot = toFiniteNumber(input.commissionPerLot) ?? 0;
    const leverage = toFiniteNumber(input.leverage) ?? 100;

    // 1. Directional & Domain Validation
    if (balance <= 0 || entry <= 0 || stopLoss <= 0 || riskPercent <= 0) {
      return { valid: false, error: 'Balance, Risk %, Entry, and Stop Loss must be positive numbers.' };
    }
    if (contractSize <= 0 || lotStep <= 0 || spreadUsd < 0 || commissionPerLot < 0 || leverage < 0) {
      return { valid: false, error: 'Contract Size and Lot Step must be > 0; Spread, Commission, and Leverage cannot be negative.' };
    }
    if (direction === 'BUY' && stopLoss >= entry) {
      return { valid: false, error: 'For a BUY setup, Stop Loss must be below Entry price.' };
    }
    if (direction === 'SELL' && stopLoss <= entry) {
      return { valid: false, error: 'For a SELL setup, Stop Loss must be above Entry price.' };
    }
    for (const [idx, tpVal] of [[1, tp1], [2, tp2], [3, tp3]]) {
      if (tpVal !== null && tpVal > 0) {
        if (direction === 'BUY' && tpVal <= entry) {
          return {
            valid: false,
            error: idx === 1
              ? 'For a BUY setup, Take Profit must be above Entry price.'
              : `For a BUY setup, Take Profit ${idx} must be above Entry price.`,
          };
        }
        if (direction === 'SELL' && tpVal >= entry) {
          return {
            valid: false,
            error: idx === 1
              ? 'For a SELL setup, Take Profit must be below Entry price.'
              : `For a SELL setup, Take Profit ${idx} must be below Entry price.`,
          };
        }
      }
    }

    // 2. Core Gold Math (Measure in exact USD/oz price distance to prevent $0.01 vs $0.10 pip ambiguity)
    const riskBudgetUsd = balance * (riskPercent / 100);
    const slDistanceUsd = Math.abs(entry - stopLoss);
    const slPoints001 = Math.round(slDistanceUsd * 100); // $0.01 = 1 MT5 point
    const slPips010 = +(slDistanceUsd * 10).toFixed(1); // $0.10 = 1 classic gold pip

    // Risk cost per 1.00 standard lot (including spread + round-trip commission)
    const stopLossPerLot = slDistanceUsd * contractSize;
    const spreadCostPerLot = spreadUsd * contractSize;
    const totalRiskPerLot = stopLossPerLot + spreadCostPerLot + commissionPerLot;

    // Always FLOOR down to broker volume step so planned stop-out never exceeds risk budget
    const rawLots = riskBudgetUsd / totalRiskPerLot;
    const lots = Math.floor((rawLots + 1e-9) / lotStep) * lotStep;
    const stepDecimals = (String(lotStep).split('.')[1] || '').length;
    const roundedLots = Number(lots.toFixed(Math.max(2, stepDecimals)));

    const belowMinLot = roundedLots < lotStep;
    const actualRiskUsd = roundedLots * totalRiskPerLot;
    const actualRiskPct = (actualRiskUsd / balance) * 100;
    const ouncesControlled = roundedLots * contractSize;
    const valuePerDollarMove = ouncesControlled; // $1 move = $100 per 1.00 lot

    // Margin required
    const positionNotional = entry * ouncesControlled;
    const requiredMargin = leverage > 0 ? positionNotional / leverage : positionNotional;
    const marginPctOfBalance = (requiredMargin / balance) * 100;

    // Helper for TP projections (net of spread + commission)
    const calcTp = (tpPrice) => {
      if (tpPrice === null || tpPrice === undefined || tpPrice <= 0) return null;
      const rewardDistUsd = direction === 'BUY' ? tpPrice - entry : entry - tpPrice;
      if (rewardDistUsd <= 0) return null;
      const grossProfitUsd = rewardDistUsd * ouncesControlled;
      const netProfitUsd = grossProfitUsd - (roundedLots * (spreadCostPerLot + commissionPerLot));
      const rrRatio = rewardDistUsd / slDistanceUsd;
      return {
        price: tpPrice,
        distanceUsd: +rewardDistUsd.toFixed(2),
        points: Math.round(rewardDistUsd * 100),
        grossProfitUsd: +grossProfitUsd.toFixed(2),
        netProfitUsd: +netProfitUsd.toFixed(2),
        rr: +rrRatio.toFixed(2),
      };
    };

    return {
      valid: true,
      direction,
      belowMinLot,
      warning: belowMinLot
        ? `Risk budget ($${riskBudgetUsd.toFixed(2)}) is too small for the minimum ${lotStep} lot with a $${slDistanceUsd.toFixed(2)} stop. Reduce SL distance or increase risk budget.`
        : (marginPctOfBalance > 50 ? 'High margin utilization (>50% of balance). Consider lowering lot size.' : null),
      lots: roundedLots,
      ouncesControlled: +ouncesControlled.toFixed(2),
      valuePerDollarMove: +valuePerDollarMove.toFixed(2),
      slDistanceUsd: +slDistanceUsd.toFixed(2),
      slPoints001,
      slPips010,
      riskBudgetUsd: +riskBudgetUsd.toFixed(2),
      actualRiskUsd: +actualRiskUsd.toFixed(2),
      actualRiskPct: +actualRiskPct.toFixed(2),
      tradingCostsUsd: +(roundedLots * (spreadCostPerLot + commissionPerLot)).toFixed(2),
      requiredMargin: +requiredMargin.toFixed(2),
      marginPctOfBalance: +marginPctOfBalance.toFixed(1),
      tp1: calcTp(tp1),
      tp2: calcTp(tp2),
      tp3: calcTp(tp3),
    };
  }
  window.calculateXauRisk = calculateXauRisk;

  /**
   * Wrapper keeping backward compatibility for RR-derived callers while using calculateXauRisk.
   */
  function computeRiskLevels({
    balance, riskPct, entry, sl, direction = 'BUY', rrTarget = 4,
    contractSize = 100, lotStep = 0.01, spreadUsd = 0, commissionPerLot = 0, leverage = 100,
  }) {
    const dir = String(direction || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const en = toFiniteNumber(entry);
    const stop = toFiniteNumber(sl);
    const rr = toFiniteNumber(rrTarget);
    const targetRr = rr !== null && rr >= 2 ? rr : 4;
    const tp3RR = Math.min(10, targetRr * 2);

    let tp1;
    let tp2;
    let tp3;
    if (en !== null && en > 0 && stop !== null && stop > 0 && Math.abs(en - stop) > 0) {
      const dist = Math.abs(en - stop);
      const isBuy = dir === 'BUY';
      tp1 = isBuy ? en + dist * 2 : en - dist * 2;
      tp2 = isBuy ? en + dist * targetRr : en - dist * targetRr;
      tp3 = isBuy ? en + dist * tp3RR : en - dist * tp3RR;
    }

    const res = calculateXauRisk({
      direction: dir,
      balance,
      riskPercent: riskPct,
      entry,
      stopLoss: sl,
      tp1,
      tp2,
      tp3,
      contractSize,
      lotStep,
      spreadUsd,
      commissionPerLot,
      leverage,
    });

    if (!res.valid) {
      const b = toFiniteNumber(balance);
      const rp = toFiniteNumber(riskPct);
      return { valid: false, error: res.error, riskAmt: b > 0 && rp > 0 ? b * (rp / 100) : null, direction: dir };
    }

    return {
      ...res,
      riskAmt: res.riskBudgetUsd,
      ounces: res.ouncesControlled,
      priceDist: res.slDistanceUsd,
      pipsDist: res.slPips010,
      rrTarget: targetRr,
      tp3RR,
      tp1Price: res.tp1?.price ?? tp1,
      tp2Price: res.tp2?.price ?? tp2,
      tp3Price: res.tp3?.price ?? tp3,
      tp1Usd: res.tp1?.netProfitUsd ?? 0,
      tp2Usd: res.tp2?.netProfitUsd ?? 0,
      tp3Usd: res.tp3?.netProfitUsd ?? 0,
    };
  }
  window.computeRiskLevels = computeRiskLevels;

  function populateCalculatorFromSource({ preferSignal = true, atrMult = 1.5, rr = null, forceOverwrite = true } = {}) {
    const entryEl = document.getElementById('calc-entry');
    const slEl = document.getElementById('calc-sl');
    const atrEl = document.getElementById('calc-atr');
    const rrEl = document.getElementById('calc-rr-target');
    const tp1El = document.getElementById('calc-tp1');
    const tp2El = document.getElementById('calc-tp2');
    const tp3El = document.getElementById('calc-tp3');
    if (!entryEl || !slEl) return;

    const sig = preferSignal ? (state.signal || state.futureSetups[0]) : null;
    const atr = Number(sig?.indicators?.atr14 || state.indicators?.atr14 || 8.0);
    const canFillEntry = forceOverwrite || !entryEl.value;
    const canFillSl = forceOverwrite || !slEl.value;

    if (sig && Number.isFinite(Number(sig.entry)) && Number.isFinite(Number(sig.stopLoss))) {
      const sigDir = String(sig.direction || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
      if (typeof window.__manusSetCalcDir === 'function') {
        window.__manusSetCalcDir(sigDir, { mirrorSl: false, recalc: false });
      } else {
        state.calcDirection = sigDir;
      }
      if (canFillEntry) entryEl.value = Number(sig.entry).toFixed(2);
      if (canFillSl) slEl.value = Number(sig.stopLoss).toFixed(2);
      if (atrEl && (forceOverwrite || !atrEl.value)) atrEl.value = atr.toFixed(2);

      const getTp = (lvl) => sig.takeProfits?.find((t) => t.level === lvl)?.price ?? sig[`tp${lvl}`] ?? null;
      const t1 = getTp(1);
      const t2 = getTp(2);
      const t3 = getTp(3);
      if (forceOverwrite) {
        if (tp1El) tp1El.value = t1 != null ? Number(t1).toFixed(2) : '';
        if (tp2El) tp2El.value = t2 != null ? Number(t2).toFixed(2) : '';
        if (tp3El) tp3El.value = t3 != null ? Number(t3).toFixed(2) : '';
      }
      state.calcSeeded = true;
    } else if (Number.isFinite(Number(state.goldPrice)) && Number(state.goldPrice) > 0) {
      const spot = Number(state.goldPrice);
      const isSell = state.calcDirection === 'SELL';
      const mult = Number.isFinite(Number(atrMult)) && Number(atrMult) > 0 ? Number(atrMult) : 1.5;
      if (canFillEntry) entryEl.value = spot.toFixed(2);
      if (canFillSl) slEl.value = (isSell ? spot + atr * mult : spot - atr * mult).toFixed(2);
      if (atrEl && (forceOverwrite || !atrEl.value)) atrEl.value = atr.toFixed(2);
      if (forceOverwrite) {
        if (tp1El) tp1El.value = '';
        if (tp2El) tp2El.value = '';
        if (tp3El) tp3El.value = '';
      }
      state.calcSeeded = true;
    }

    if (rr && rrEl) {
      const targetStr = String(rr);
      if ([...rrEl.options].some((o) => o.value === targetStr)) {
        rrEl.value = targetStr;
      }
    }

    if (typeof window.__manusRecalcRisk === 'function') {
      window.__manusRecalcRisk();
    }
  }

  function seedCalculatorFromMarket() {
    populateCalculatorFromSource({ preferSignal: true, forceOverwrite: false });
  }

  function initCalculator() {
    const fields = {
      balance: document.getElementById('calc-balance'),
      riskPct: document.getElementById('calc-risk-pct'),
      entry: document.getElementById('calc-entry'),
      sl: document.getElementById('calc-sl'),
      atr: document.getElementById('calc-atr'),
      rrTarget: document.getElementById('calc-rr-target'),
      tp1: document.getElementById('calc-tp1'),
      tp2: document.getElementById('calc-tp2'),
      tp3: document.getElementById('calc-tp3'),
      contractSize: document.getElementById('calc-contract-size'),
      lotStep: document.getElementById('calc-lot-step'),
      leverage: document.getElementById('calc-leverage'),
      spread: document.getElementById('calc-spread'),
      commission: document.getElementById('calc-commission'),
    };
    if (!fields.balance) return;

    const set = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    const bannerEl = document.getElementById('calc-validation-banner');
    const warningEl = document.getElementById('calc-warning-banner');
    const dirStatusEl = document.getElementById('calc-dir-status-badge');
    const buyBtn = document.getElementById('calc-dir-buy');
    const sellBtn = document.getElementById('calc-dir-sell');

    const syncRiskPresetPills = () => {
      const curr = toFiniteNumber(fields.riskPct?.value);
      document.querySelectorAll('.risk-preset-pill[data-risk-pct]').forEach((btn) => {
        const val = toFiniteNumber(btn.getAttribute('data-risk-pct'));
        const active = curr !== null && val !== null && Math.abs(curr - val) < 0.001;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    };

    const setCalcDirection = (dir, { mirrorSl = true, recalc = true } = {}) => {
      const norm = String(dir || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
      state.calcDirection = norm;

      if (buyBtn) {
        buyBtn.classList.toggle('active', norm === 'BUY');
        buyBtn.setAttribute('aria-pressed', norm === 'BUY' ? 'true' : 'false');
      }
      if (sellBtn) {
        sellBtn.classList.toggle('active', norm === 'SELL');
        sellBtn.setAttribute('aria-pressed', norm === 'SELL' ? 'true' : 'false');
      }
      if (dirStatusEl) {
        dirStatusEl.textContent = `${norm} SETUP`;
        dirStatusEl.className = `badge-tag ${norm === 'SELL' ? 'calc-status-sell' : 'calc-status-buy'}`;
      }

      if (mirrorSl) {
        const en = toFiniteNumber(fields.entry?.value);
        const st = toFiniteNumber(fields.sl?.value);
        if (en !== null && st !== null && Math.abs(en - st) >= 0.01) {
          const dist = Math.abs(en - st);
          if (norm === 'BUY' && st > en) fields.sl.value = (en - dist).toFixed(2);
          else if (norm === 'SELL' && st < en) fields.sl.value = (en + dist).toFixed(2);
        }
        // Clear custom TP overrides when user flips direction so Auto RR mirrors symmetrically
        if (fields.tp1) fields.tp1.value = '';
        if (fields.tp2) fields.tp2.value = '';
        if (fields.tp3) fields.tp3.value = '';
      }

      if (recalc) calc();
    };

    const clearAllOutputs = () => {
      [
        'out-lots', 'out-ounces', 'out-pips', 'out-dist-usd',
        'out-tp1', 'out-tp1-sub', 'out-tp2', 'out-tp2-sub',
        'out-tp3', 'out-tp3-sub', 'out-reward-usd', 'out-reward-sub',
        'out-actual-risk', 'out-trading-costs', 'out-required-margin', 'out-margin-pct',
      ].forEach((id) => set(id, '—'));
    };

    const formatSignedUsd = (v) => `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(2)}`;

    const calc = () => {
      syncRiskPresetPills();
      const bal = toFiniteNumber(fields.balance.value);
      const rPct = toFiniteNumber(fields.riskPct.value);
      const budgetPreview = bal > 0 && rPct > 0 ? bal * (rPct / 100) : null;
      set('calc-risk-amount', budgetPreview !== null ? `$${budgetPreview.toFixed(2)}` : '—');

      const en = toFiniteNumber(fields.entry.value);
      const st = toFiniteNumber(fields.sl.value);
      const targetRr = toFiniteNumber(fields.rrTarget?.value) || 4;
      const tp3Rr = Math.min(10, targetRr * 2);
      const isBuy = state.calcDirection === 'BUY';

      // Derive auto-RR TPs when entry & stop are valid and custom override is blank
      let tp1Input = toFiniteNumber(fields.tp1?.value);
      let tp2Input = toFiniteNumber(fields.tp2?.value);
      let tp3Input = toFiniteNumber(fields.tp3?.value);
      if (en > 0 && st > 0 && Math.abs(en - st) > 0) {
        const d = Math.abs(en - st);
        const auto1 = isBuy ? en + d * 2 : en - d * 2;
        const auto2 = isBuy ? en + d * targetRr : en - d * targetRr;
        const auto3 = isBuy ? en + d * tp3Rr : en - d * tp3Rr;
        if (fields.tp1 && !fields.tp1.value) {
          fields.tp1.placeholder = `Auto ${auto1.toFixed(2)}`;
          tp1Input = auto1;
        }
        if (fields.tp2 && !fields.tp2.value) {
          fields.tp2.placeholder = `Auto ${auto2.toFixed(2)}`;
          tp2Input = auto2;
        }
        if (fields.tp3 && !fields.tp3.value) {
          fields.tp3.placeholder = `Auto ${auto3.toFixed(2)}`;
          tp3Input = auto3;
        }
      }

      const res = calculateXauRisk({
        direction: state.calcDirection,
        balance: bal ?? 0,
        riskPercent: rPct ?? 0,
        entry: en ?? 0,
        stopLoss: st ?? 0,
        tp1: tp1Input ?? undefined,
        tp2: tp2Input ?? undefined,
        tp3: tp3Input ?? undefined,
        contractSize: toFiniteNumber(fields.contractSize?.value) ?? 100,
        lotStep: toFiniteNumber(fields.lotStep?.value) ?? 0.01,
        spreadUsd: toFiniteNumber(fields.spread?.value) ?? 0.25,
        commissionPerLot: toFiniteNumber(fields.commission?.value) ?? 0,
        leverage: toFiniteNumber(fields.leverage?.value) ?? 100,
      });

      if (!res.valid) {
        if (bannerEl) {
          bannerEl.textContent = `⚠ ${res.error}`;
          bannerEl.style.display = 'flex';
        }
        if (warningEl) {
          warningEl.textContent = '';
          warningEl.style.display = 'none';
        }
        clearAllOutputs();
        return;
      }

      if (bannerEl) {
        bannerEl.textContent = '';
        bannerEl.style.display = 'none';
      }
      if (warningEl) {
        if (res.warning) {
          warningEl.textContent = `⚡ ${res.warning}`;
          warningEl.style.display = 'flex';
        } else {
          warningEl.textContent = '';
          warningEl.style.display = 'none';
        }
      }

      set('out-lots', `${res.lots.toFixed(2)} Lots`);
      set('out-ounces', `${res.ouncesControlled.toFixed(2)} oz • $${res.valuePerDollarMove.toFixed(2)}/$1 move`);
      set('out-pips', `${res.slPips010.toFixed(1)} Pips • ${res.slPoints001} pts`);
      set('out-dist-usd', `$${res.slDistanceUsd.toFixed(2)}/oz ($0.01 = 1 pt)`);

      if (res.tp1) {
        set('out-tp1', formatPrice(res.tp1.price));
        set('out-tp1-sub', `Net ${formatSignedUsd(res.tp1.netProfitUsd)} • 1:${res.tp1.rr.toFixed(2)} • ${res.tp1.points} pts`);
      } else {
        set('out-tp1', '—');
        set('out-tp1-sub', '—');
      }

      if (res.tp2) {
        set('out-tp2', formatPrice(res.tp2.price));
        set('out-tp2-sub', `Net ${formatSignedUsd(res.tp2.netProfitUsd)} • 1:${res.tp2.rr.toFixed(2)} • ${res.tp2.points} pts`);
      } else {
        set('out-tp2', '—');
        set('out-tp2-sub', '—');
      }

      if (res.tp3) {
        set('out-tp3', formatPrice(res.tp3.price));
        set('out-tp3-sub', `Net ${formatSignedUsd(res.tp3.netProfitUsd)} • 1:${res.tp3.rr.toFixed(2)} • ${res.tp3.points} pts`);
      } else {
        set('out-tp3', '—');
        set('out-tp3-sub', '—');
      }

      const primaryTp = res.tp2 || res.tp1 || res.tp3;
      if (primaryTp) {
        set('out-reward-usd', formatSignedUsd(primaryTp.netProfitUsd));
        set('out-reward-sub', `Gross ${formatSignedUsd(primaryTp.grossProfitUsd)} − $${res.tradingCostsUsd.toFixed(2)} costs`);
      } else {
        set('out-reward-usd', '—');
        set('out-reward-sub', '—');
      }

      set('out-actual-risk', `$${res.actualRiskUsd.toFixed(2)} (${res.actualRiskPct.toFixed(2)}%)`);
      set('out-trading-costs', `$${res.tradingCostsUsd.toFixed(2)}`);
      set('out-required-margin', `$${res.requiredMargin.toFixed(2)}`);
      set('out-margin-pct', `${res.marginPctOfBalance.toFixed(1)}% of Bal`);
    };

    window.__manusSetCalcDir = setCalcDirection;
    window.__manusRecalcRisk = calc;
    window.__manusLoadCalcProfile = ({ rr, atrMult, stratName } = {}) => {
      populateCalculatorFromSource({ preferSignal: false, atrMult: atrMult || 1.5, rr, forceOverwrite: true });
      if (stratName) showNotification(`Loaded ${stratName} profile (1:${rr || 4} RR, ${atrMult || 1.5}× ATR)`);
    };

    buyBtn?.addEventListener('click', () => setCalcDirection('BUY', { mirrorSl: true, recalc: true }));
    sellBtn?.addEventListener('click', () => setCalcDirection('SELL', { mirrorSl: true, recalc: true }));

    document.querySelectorAll('.risk-preset-pill[data-risk-pct]').forEach((btn) => {
      btn.addEventListener('click', () => {
        fields.riskPct.value = btn.getAttribute('data-risk-pct') || '1.0';
        calc();
      });
    });

    document.getElementById('btn-calc-clear-tps')?.addEventListener('click', () => {
      if (fields.tp1) fields.tp1.value = '';
      if (fields.tp2) fields.tp2.value = '';
      if (fields.tp3) fields.tp3.value = '';
      calc();
    });

    fields.rrTarget?.addEventListener('change', () => {
      if (fields.tp1) fields.tp1.value = '';
      if (fields.tp2) fields.tp2.value = '';
      if (fields.tp3) fields.tp3.value = '';
    });

    document.getElementById('btn-calc-sync-spot')?.addEventListener('click', () => {
      if (!state.goldPrice) {
        showNotification('Waiting for live XAU/USD spot price...');
        return;
      }
      populateCalculatorFromSource({ preferSignal: false, atrMult: 1.5, forceOverwrite: true });
      showNotification(`Calculator synced to spot ${formatPrice(state.goldPrice)}`);
    });

    document.getElementById('btn-calc-load-signal')?.addEventListener('click', () => {
      const sig = state.signal || state.futureSetups[0];
      if (!sig) {
        showNotification('No active setup available on this timeframe yet.');
        return;
      }
      populateCalculatorFromSource({ preferSignal: true, forceOverwrite: true });
      showNotification(`Loaded ${sig.direction} setup @ ${formatPrice(sig.entry)}`);
    });

    document.getElementById('btn-calc-auto-sl')?.addEventListener('click', () => {
      const spot = Number(state.goldPrice || 0);
      const en = toFiniteNumber(fields.entry.value) || (spot > 0 ? spot : null);
      if (en === null || en <= 0) {
        showNotification('Enter an Entry Price or sync live spot first.');
        return;
      }
      if (!fields.entry.value) fields.entry.value = en.toFixed(2);
      const atr = toFiniteNumber(fields.atr?.value) || Number(state.indicators?.atr14 || 8.0);
      if (fields.atr && !fields.atr.value) fields.atr.value = atr.toFixed(2);
      const isSell = state.calcDirection === 'SELL';
      fields.sl.value = (isSell ? en + atr * 1.5 : en - atr * 1.5).toFixed(2);
      calc();
    });

    Object.values(fields).forEach((el) => {
      if (el) {
        el.addEventListener('input', calc);
        el.addEventListener('change', calc);
      }
    });
    document.getElementById('btn-recalc')?.addEventListener('click', calc);

    const badge = document.getElementById('calc-tf-badge');
    if (badge) badge.textContent = `ATR Risk • ${state.timeframe}`;
    setCalcDirection(state.calcDirection || 'BUY', { mirrorSl: false, recalc: false });
    calc();
  }

  function initStrategyLibrary() {
    document.querySelectorAll('#strat-cat-filters [data-strat-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyStrategyFilter(btn.getAttribute('data-strat-filter') || 'ALL');
      });
    });

    document.querySelectorAll('#tab-strategies .strat-tf-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tf = btn.getAttribute('data-tf');
        if (tf) setTimeframe(tf, true, true);
      });
    });

    document.querySelectorAll('#tab-strategies .strat-apply-term').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prefTf = btn.getAttribute('data-pref-tf') || state.timeframe;
        switchTab('terminal', true);
        if (prefTf !== state.timeframe) {
          setTimeframe(prefTf, true, true);
        }
        setTimeout(() => {
          const feedEl = document.getElementById('live-signals-section');
          if (feedEl) feedEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      });
    });

    document.querySelectorAll('#tab-strategies .strat-send-calc').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rr = parseInt(btn.getAttribute('data-rr') || '4', 10);
        const atrMult = parseFloat(btn.getAttribute('data-atr-mult') || '1.5');
        const stratName = btn.getAttribute('data-strat-name') || 'Strategy Preset';
        switchTab('calculator', true);
        if (typeof window.__manusLoadCalcProfile === 'function') {
          window.__manusLoadCalcProfile({ rr, atrMult, stratName });
        }
      });
    });

    syncStrategiesAndBlueprintView();
  }

  function initBlueprintApiExplorer() {
    const testBtn = document.getElementById('btn-test-blueprint-api');
    const statusBadge = document.getElementById('bp-api-status');
    const jsonEl = document.getElementById('json-preview-content');
    if (!testBtn) return;

    testBtn.addEventListener('click', async () => {
      const tf = state.timeframe || DEFAULT_TF;
      const endpoint = `/api/signals/live?tf=${encodeURIComponent(tf)}`;
      testBtn.disabled = true;
      if (statusBadge) {
        statusBadge.textContent = `TESTING ${tf}...`;
        statusBadge.style.color = '#f5c242';
      }
      try {
        const res = await fetch(endpoint, { signal: AbortSignal.timeout(8000) });
        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
        updateBlueprintJsonPreview(payload);
        if (statusBadge) {
          statusBadge.textContent = `200 OK • ${tf}`;
          statusBadge.style.color = '#10b981';
        }
        showNotification(`Blueprint API live check succeeded (${tf})`);
      } catch (err) {
        if (statusBadge) {
          statusBadge.textContent = `ERR • ${tf}`;
          statusBadge.style.color = '#ef4444';
        }
        if (jsonEl) {
          jsonEl.textContent = JSON.stringify({
            endpoint,
            ok: false,
            error: err?.message || 'Network request failed',
          }, null, 2);
        }
        showNotification(`API test failed: ${err?.message || 'Error'}`);
      } finally {
        testBtn.disabled = false;
      }
    });
  }

  /* ========================================================================
     15. ACTION BUTTONS & BLUEPRINT JSON PREVIEW
     ======================================================================== */
  function updateBlueprintJsonPreview(livePayload) {
    const el = document.getElementById('json-preview-content');
    if (!el || !livePayload) return;
    const preview = {
      endpoint: '/api/signals/live',
      spot_price: livePayload.spot_price,
      timeframe: livePayload.timeframe,
      provider: livePayload.provider,
      persistence_mode: livePayload.persistence_mode,
      updated_at: livePayload.updated_at,
      live_signals: livePayload.live_signals.slice(0, 1),
      future_setups: livePayload.future_setups.slice(0, 1),
      macro: livePayload.macro,
    };
    el.textContent = JSON.stringify(preview, null, 2);
  }

  async function triggerFullRefresh() {
    if (state.demoMode) {
      setDemoMode(false);
      return;
    }

    const navBtn = document.getElementById('btn-refresh-signal');
    const stickyBtn = document.getElementById('btn-manual-refresh');

    if (navBtn) {
      navBtn.innerHTML = '<i data-lucide="loader" class="spin"></i> Scanning...';
      navBtn.disabled = true;
    }
    if (stickyBtn) {
      stickyBtn.classList.add('is-spinning');
      stickyBtn.disabled = true;
    }
    if (window.lucide) window.lucide.createIcons();

    restartPollingTimers();
    await Promise.all([
      fetchSpotAndCandles(state.timeframe, { forceRefresh: true }),
      fetchLiveSignals({ forceRefresh: true, showSkeleton: state.allSignals.length === 0 }),
    ]);

    if (navBtn) {
      navBtn.innerHTML = '<i data-lucide="rotate-cw"></i> Run Inference';
      navBtn.disabled = false;
    }
    if (stickyBtn) {
      stickyBtn.classList.remove('is-spinning');
      stickyBtn.disabled = false;
    }
    if (window.lucide) window.lucide.createIcons();

    if (state.goldPrice && state.feedState === 'LIVE') {
      showNotification(`Synced ${state.timeframe} at ${formatPrice(state.goldPrice)} (${state.liveSignals.length} live, ${state.futureSetups.length} future)`);
    }
  }

  function initActionButtons() {
    document.getElementById('btn-refresh-signal')?.addEventListener('click', triggerFullRefresh);
    document.getElementById('btn-manual-refresh')?.addEventListener('click', triggerFullRefresh);

    document.getElementById('btn-quick-signal')?.addEventListener('click', () => {
      switchTab('terminal', true);
      setTimeout(() => {
        const feedSection = document.getElementById('live-signals-section') || document.getElementById('signal-feed-list');
        if (feedSection) {
          feedSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
          feedSection.style.boxShadow = '0 0 24px rgba(245, 194, 66, 0.45)';
          setTimeout(() => { feedSection.style.boxShadow = ''; }, 1000);
        }
      }, 100);
    });

    document.getElementById('btn-copy-signal')?.addEventListener('click', () => {
      const s = state.signal || state.futureSetups[0];
      if (!s) {
        showNotification('No active or queued setup available to copy yet.');
        return;
      }
      navigator.clipboard.writeText(JSON.stringify(s, null, 2)).then(() => {
        showNotification('Signal JSON copied to clipboard.');
      });
    });

    document.getElementById('btn-open-calc')?.addEventListener('click', () => {
      switchTab('calculator', true);
      populateCalculatorFromSource({ preferSignal: true, forceOverwrite: true });
    });

    document.getElementById('btn-copy-json')?.addEventListener('click', () => {
      const el = document.getElementById('json-preview-content');
      const txt = el ? el.textContent : JSON.stringify(lastLivePayload || {}, null, 2);
      navigator.clipboard.writeText(txt).then(() => showNotification('API JSON copied to clipboard.'));
    });
  }

  /* ========================================================================
     16. USER MARKED LEVELS & DRAWINGS (/api/drawings)
     ======================================================================== */
  async function loadDrawingsFromBackend() {
    try {
      const res = await fetch('/api/drawings', { signal: AbortSignal.timeout(4500) });
      if (!res.ok) return;
      const data = await res.json();
      if (data.device_key) {
        state.detectedIpKey = data.device_key;
        const badge = document.getElementById('drawings-ip-badge');
        if (badge) badge.textContent = `Device ${data.device_key.slice(0, 10)}... • 48h Retention`;
      }
      if (Array.isArray(data.drawings)) {
        state.userDrawings = data.drawings;
        renderUserDrawingsList();
        renderUserDrawingsOnChart();
      }
    } catch (err) {
      console.warn('[MANUS MAX] loadDrawingsFromBackend deferred:', err.message);
    }
  }

  async function saveUserDrawing(levelData) {
    try {
      const res = await fetch('/api/drawings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          price_from: levelData.price,
          drawing_type: levelData.type,
          label: levelData.label,
          color: levelData.color,
          timeframe: state.timeframe,
        }),
        signal: AbortSignal.timeout(4500),
      });
      const json = await res.json().catch(() => ({}));
      const saved = json.drawing || {
        id: `local_${Date.now()}`,
        price_from: levelData.price,
        drawing_type: levelData.type,
        label: levelData.label,
        color: levelData.color,
        created_at: new Date().toISOString(),
      };
      state.userDrawings.unshift(saved);
      renderUserDrawingsList();
      renderUserDrawingsOnChart();
      showNotification(`Marked ${levelData.type.toUpperCase()} at ${formatPrice(levelData.price)}`);
    } catch (err) {
      showHttpErrorBanner('/api/drawings', err.message);
    }
  }

  async function deleteUserDrawing(id) {
    state.userDrawings = state.userDrawings.filter((d) => d.id !== id);
    renderUserDrawingsList();
    renderUserDrawingsOnChart();
    if (!String(id).startsWith('local_')) {
      fetch(`/api/drawings?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    }
  }

  function renderUserDrawingsList() {
    const container = document.getElementById('marked-levels-list');
    if (!container) return;
    if (!state.userDrawings.length) {
      container.innerHTML = `<div class="empty-levels-msg" style="color:var(--text-dim);font-size:11px;padding:8px 0;">No custom levels marked in the last 48 hours.</div>`;
      return;
    }

    container.innerHTML = state.userDrawings.map((d) => {
      const p = Number(d.price_from || d.price || 0);
      const type = (d.drawing_type || 'level').toLowerCase();
      const diffStr = state.goldPrice ? `(${p - state.goldPrice >= 0 ? '+' : ''}${(p - state.goldPrice).toFixed(1)} pts)` : '';
      return `
        <div class="level-chip ${escapeHtml(type)}" id="chip-level-${escapeHtml(d.id)}">
          <span class="level-chip-type">${escapeHtml(type.toUpperCase())}</span>
          <span class="level-chip-price">${formatPrice(p)}</span>
          ${diffStr ? `<span class="level-chip-dist">${diffStr}</span>` : ''}
          ${d.label ? `<span class="level-chip-label">${escapeHtml(d.label)}</span>` : ''}
          <span class="level-chip-del" data-del-id="${escapeHtml(d.id)}" title="Delete">✕</span>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.level-chip-del').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteUserDrawing(btn.getAttribute('data-del-id'));
      });
    });
  }

  function updateDrawingsDistances(currentPrice) {
    if (!currentPrice || !state.userDrawings.length) return;
    state.userDrawings.forEach((d) => {
      const distEl = document.getElementById(`chip-level-${d.id}`)?.querySelector('.level-chip-dist');
      if (distEl) {
        const diff = Number(d.price_from || d.price || 0) - currentPrice;
        distEl.textContent = `(${diff >= 0 ? '+' : ''}${diff.toFixed(1)} pts)`;
      }
    });
  }

  function renderUserDrawingsOnChart() {
    if (!state.lwCandleSeries || !window.LightweightCharts) return;
    state.lwUserDrawingLines.forEach((line) => {
      try { state.lwCandleSeries.removePriceLine(line); } catch (_) {}
    });
    state.lwUserDrawingLines = [];
    state.userDrawings.forEach((d) => {
      const p = Number(d.price_from || d.price);
      if (!Number.isFinite(p) || p <= 0) return;
      const line = state.lwCandleSeries.createPriceLine({
        price: p,
        color: d.color || '#f5c242',
        lineWidth: 1.5,
        lineStyle: window.LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: `${(d.drawing_type || 'LEVEL').toUpperCase()} ${formatPrice(p)}`,
      });
      state.lwUserDrawingLines.push(line);
    });
  }

  function initUserDrawingsUI() {
    document.getElementById('btn-quick-support')?.addEventListener('click', () => {
      if (!state.goldPrice) return showNotification('Wait for live spot price first.');
      saveUserDrawing({ price: state.goldPrice, type: 'support', label: 'Support Level', color: '#10b981' });
    });
    document.getElementById('btn-quick-resistance')?.addEventListener('click', () => {
      if (!state.goldPrice) return showNotification('Wait for live spot price first.');
      saveUserDrawing({ price: state.goldPrice, type: 'resistance', label: 'Resistance Level', color: '#ef4444' });
    });
    const inputPrice = document.getElementById('input-draw-price');
    const selectType = document.getElementById('select-draw-type');
    const inputLabel = document.getElementById('input-draw-label');
    const saveCustom = () => {
      const rawP = parseFloat(inputPrice?.value || '');
      if (!Number.isFinite(rawP) || rawP <= 0) return showNotification('Enter a valid price level.');
      const type = selectType?.value || 'key_level';
      const colorMap = { support: '#10b981', resistance: '#ef4444', order_block: '#8b5cf6', fvg: '#06b6d4', target: '#ffd700', key_level: '#f5c242' };
      saveUserDrawing({
        price: rawP,
        type,
        label: inputLabel?.value.trim() || `${type.replace('_', ' ').toUpperCase()} Zone`,
        color: colorMap[type] || '#f5c242',
      });
      if (inputPrice) inputPrice.value = '';
      if (inputLabel) inputLabel.value = '';
    };
    document.getElementById('btn-save-level')?.addEventListener('click', saveCustom);
  }

  /* ========================================================================
     17. SAFE BOOT SEQUENCE (Executed last after all declarations)
     ======================================================================== */
  async function boot() {
    if (window.lucide) {
      try { window.lucide.createIcons(); } catch (_) {}
    }

    initPersistence();
    initLightweightChart();
    initNavigation();
    initFeedFilterControls();
    initTradingViewControls();
    initKillzoneTimer();
    initSilverBulletClock();
    initAMDPhase();
    initNewsEngine();
    initSimulator();
    initCalculator();
    initStrategyLibrary();
    initBlueprintApiExplorer();
    initActionButtons();
    initUserDrawingsUI();

    startHealthTickLoop();
    transitionFeedState('LOADING', { errorMessage: null });

    await Promise.all([
      fetchSpotAndCandles(state.timeframe, { forceRefresh: false }),
      fetchLiveSignals({ forceRefresh: false, showSkeleton: true }),
      fetchBotHistory(),
      loadDrawingsFromBackend(),
    ]);

    restartPollingTimers();
    console.log('[MANUS MAX AI 6.0] Booted with parseHashRoute(), AbortController polling, 2-col card grid, and TV enlarge.');
  }

  boot();
});
