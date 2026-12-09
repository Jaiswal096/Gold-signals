/* ==========================================================================
   Gold USD — XAU/USD Live Signal Engine & Strategy Terminal
   Strictly binds to serverless endpoints:
     - GET /api/spot?tf=<tf>&include_candles=true
     - GET /api/signals/live?tf=<tf>
     - GET /api/signals/history?source=AUTO
     - GET/POST/DELETE /api/drawings
   Zero silent fake/demo signals disguised as live data.
   Hash-query routing (#terminal?tf=M5, #blueprint?tf=M5, #risk?tf=M5),
   6 Gold-Native Institutional Playbooks, AbortController-backed polling,
   explicit feed state machine (LOADING / LIVE / STALE / ERROR + Demo Mode),
   broker-grade calculateXauRisk() engine, and TradingView Enlarge support.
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

  const tzApi = window.GoldUsdTimezone;
  const initialTzResolved = tzApi
    ? tzApi.resolveTimezoneState()
    : { timezone: 'Etc/UTC', mode: 'auto', osTimezone: null, needsIpAdopt: false };
  const initialUse24h = tzApi ? tzApi.getSavedUse24h() : true;

  const PLAYBOOK_SESSION_WINDOWS_NY = {
    ob_liquidity_sweep: [
      { label: 'London Sweep', startH: 2, startM: 0, endH: 5, endM: 30 },
      { label: 'NY Dist', startH: 7, startM: 30, endH: 11, endM: 0 },
    ],
    fvg_ema_expansion: [
      { label: 'London Trend', startH: 3, startM: 0, endH: 6, endM: 30 },
      { label: 'NY Impulse', startH: 8, startM: 0, endH: 12, endM: 0 },
    ],
    pa_clean_traffic: [
      { label: 'London Breakout', startH: 2, startM: 30, endH: 6, endM: 0 },
      { label: 'NY Corridor', startH: 8, startM: 30, endH: 12, endM: 30 },
    ],
    ema_ribbon_pullback: [
      { label: 'London Flow', startH: 3, startM: 0, endH: 7, endM: 0 },
      { label: 'NY Trend', startH: 8, startM: 30, endH: 13, endM: 0 },
    ],
    silver_bullet_fvg: [
      { label: 'London SB', startH: 3, startM: 0, endH: 4, endM: 0 },
      { label: 'AM SB', startH: 10, startM: 0, endH: 11, endM: 0 },
      { label: 'PM SB', startH: 14, startM: 0, endH: 15, endM: 0 },
    ],
    ny_open_orb_sweep: [
      { label: 'COMEX / Overlap', startH: 7, startM: 0, endH: 11, endM: 0 },
    ],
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
    coreLiveSignals: [],
    coreFutureSetups: [],
    liveSignals: [],
    futureSetups: [],
    allSignals: [],
    signal: null,
    feedState: 'LOADING', // 'LOADING' | 'LIVE' | 'STALE' | 'ERROR'
    lastSignalsSyncAt: null,
    lastSignalsError: null,
    consecutiveSignalErrors: 0,
    feedDirFilter: 'ALL', // 'ALL' | 'BUY' | 'SELL'
    feedBotFilter: 'ALL', // 'ALL' | 'CORE' | 'SWEEP' | 'A_PLUS'
    feedActiveOnly: false,
    feedShowAllTfs: false,
    demoMode: false,
    institutionalContext: null,
    institutionalTelemetry: null,
    paperFundView: null,
    pfLabViewMode: 'LIVE', // 'LIVE' | 'REPLAY'
    paperReplayView: null,
    pfReplayConfig: { days: 90, timeframe: 'H1', governanceMode: 'AUTONOMOUS' },
    pfReplayRunning: false,
    pfJournalTab: 'OPEN',
    pfSelectedCycleNumber: null,
    pfFilterStrategy: 'ALL',
    pfFilterCycle: 'ALL',
    pfFilterOutcome: 'ALL',
    showMutedBots: false,
    tvEnlarged: false,
    botHistory: [],
    botMetrics: null,
    userDrawings: [],
    lwUserDrawingLines: [],
    userPositions: [],
    lwUserPosLines: [],
    userDeviceId: null,
    posStorageMode: null,
    detectedIpKey: null,
    newsEvents: [],
    persistKey: null,
    lwChart: null,
    lwCandleSeries: null,
    lwSeries: {},
    calcSeeded: false,
    calcDirection: 'BUY',
    strategyFilter: 'ALL',
    feedStrategyFilter: null,
    activePlaybookId: null,
    playbookCalTf: null,
    playbookChecklistState: {},
    timezone: initialTzResolved.timezone,
    tzMode: initialTzResolved.mode,
    osTimezone: initialTzResolved.osTimezone,
    needsIpAdopt: Boolean(initialTzResolved.needsIpAdopt),
    use24h: initialUse24h,
    ipGeo: { timezone: null, city: null, countryCode: null, countryName: null, source: 'pending' },
  };

  /* ========================================================================
     1B. 6 GOLD-NATIVE INSTITUTIONAL PLAYBOOKS (Canonical Schema)
     ======================================================================== */
  const GOLD_PLAYBOOKS = [
    {
      id: 'ob_liquidity_sweep',
      shortName: 'OB Sweep (A-M-D)',
      name: 'Order Block & Liquidity Sweep (ICT A-M-D)',
      subtitle: 'Institutional Accumulation–Manipulation–Distribution off fresh Order Blocks',
      category: 'SMC',
      regime: 'REVERSAL_SWEEP',
      badgeTags: ['OB Sweep', 'A-M-D', 'SMC'],
      winRateProfile: 'High R:R',
      targetRR: '1:3.0 – 1:6.0',
      optimalSessionsUTC: '07:00–10:30 UTC (London Sweep) & 12:30–16:00 UTC (NY Distribution)',
      killzoneEST: '02:00–05:30 AM EST & 07:30–11:00 AM EST',
      avoidConditions: 'Thin Asian midday consolidation (<$3 range) & 30m before CPI/NFP/FOMC releases',
      edgeSummary: 'Captures dealer stop-hunts above/below Asia range before repricing from an unmitigated institutional Order Block.',
      timeframeCalibration: {
        M1: { htfBias: 'M15 Structure', typicalSlUsd: '$3.00–$4.20', holdWindow: '15–45m', sampleSlDistance: 3.5, sampleTp1Multiple: 2.5 },
        M5: { htfBias: 'M30 / H1 OB', typicalSlUsd: '$4.50–$6.50', holdWindow: '45m–2h', sampleSlDistance: 5.5, sampleTp1Multiple: 3.0 },
        M15: { htfBias: 'H1 / H4 Structure', typicalSlUsd: '$6.50–$9.50', holdWindow: '2–5h', sampleSlDistance: 8.0, sampleTp1Multiple: 3.0 },
        M30: { htfBias: 'H4 / D1 Swing', typicalSlUsd: '$9.00–$12.50', holdWindow: '4–10h', sampleSlDistance: 10.5, sampleTp1Multiple: 3.5 },
        H1: { htfBias: 'D1 Liquidity Pool', typicalSlUsd: '$12.00–$17.00', holdWindow: '8–24h', sampleSlDistance: 14.0, sampleTp1Multiple: 3.5 },
        H4: { htfBias: 'Weekly High/Low', typicalSlUsd: '$20.00–$28.00', holdWindow: '1–4d', sampleSlDistance: 24.0, sampleTp1Multiple: 4.0 },
      },
      executionSequence: [
        'Mark Asian Session (00:00–08:00 UTC) Equal Highs / Equal Lows as resting liquidity pools.',
        'Wait for London or Early NY spike to sweep stops cleanly beyond the Asian extreme.',
        'Confirm opposing displacement candle creating a Market Structure Shift (CHoCH) + fresh Order Block.',
        'Place limit/market execution at the proximal OB boundary with hard SL beyond the sweep wick.',
      ],
      entryTrigger: 'Sweep of session Hi/Lo followed by CHoCH displacement back inside an untested Order Block.',
      stopLossRule: 'Beyond the liquidity sweep wick extreme + buffer ($1.00–$2.00 on XAU/USD).',
      takeProfitRule: 'Scale 50% at 1:3.0 opposite internal liquidity; trail remainder to NY session HTF pool (1:5.0–1:6.0).',
      invalidationRule: 'Full candle body close beyond the distal edge of the Order Block negates the reversal.',
      preTradeChecklist: [
        'Prior session high/low liquidity pool was visibly swept',
        'Opposing displacement created clear CHoCH/BOS shift',
        'Entry aligns with DXY inverse bias & real-yield direction',
        'No Tier-1 red folder macro release within next 45 minutes',
      ],
    },
    {
      id: 'fvg_ema_expansion',
      shortName: 'FVG + EMA 9/15',
      name: 'Fresh FVG Imbalance + EMA 9/15 Mitigation',
      subtitle: 'Untested Fair Value Gap mitigation aligned with dynamic EMA 9/15 momentum ribbon',
      category: 'SMC',
      regime: 'TREND_EXPANSION',
      badgeTags: ['Fresh FVG', 'EMA 9/15', 'SMC'],
      winRateProfile: 'Balanced',
      targetRR: '1:2.5 – 1:4.5',
      optimalSessionsUTC: '08:00–11:30 UTC (London Trend) & 13:00–17:00 UTC (NY Impulse)',
      killzoneEST: '03:00–06:30 AM EST & 08:00 AM–12:00 PM EST',
      avoidConditions: 'Flat intertwined EMA 9/15 (<$0.60 spread) or pre-rebalanced 100%-filled FVGs',
      edgeSummary: 'Exploits algorithmic repricing back into single-print Fair Value Gaps while institutional order flow trends along EMA 9/15.',
      timeframeCalibration: {
        M1: { htfBias: 'M15 Trend', typicalSlUsd: '$2.80–$4.00', holdWindow: '10–35m', sampleSlDistance: 3.2, sampleTp1Multiple: 2.5 },
        M5: { htfBias: 'M15 / H1 Trend', typicalSlUsd: '$4.20–$6.00', holdWindow: '30m–2h', sampleSlDistance: 5.0, sampleTp1Multiple: 2.5 },
        M15: { htfBias: 'H1 / H4 Impulse', typicalSlUsd: '$6.00–$8.80', holdWindow: '1.5–4h', sampleSlDistance: 7.5, sampleTp1Multiple: 3.0 },
        M30: { htfBias: 'H4 Momentum', typicalSlUsd: '$8.50–$11.50', holdWindow: '3–8h', sampleSlDistance: 10.0, sampleTp1Multiple: 3.0 },
        H1: { htfBias: 'D1 Trend Bias', typicalSlUsd: '$11.50–$15.50', holdWindow: '6–18h', sampleSlDistance: 13.5, sampleTp1Multiple: 3.5 },
        H4: { htfBias: 'Macro Trend Leg', typicalSlUsd: '$18.00–$25.00', holdWindow: '1–3d', sampleSlDistance: 21.0, sampleTp1Multiple: 3.5 },
      },
      executionSequence: [
        'Verify strong directional impulse with EMA 9 cleanly separated above EMA 15 (Long) or below (Short).',
        'Isolate the unmitigated 3-candle Fair Value Gap (FVG) left inside the impulse leg.',
        'Wait for controlled pullback to tap 50% Equilibrium (CE) of the FVG confluencing with EMA 9/15.',
        'Execute on rejection close maintaining ribbon separation without closing past FVG distal boundary.',
      ],
      entryTrigger: 'Price taps untested FVG 50% CE coinciding with dynamic EMA 9/15 ribbon support/resistance.',
      stopLossRule: 'Just beyond the 3-candle FVG origin candle extreme (or 1.4× ATR(14), whichever is tighter/structural).',
      takeProfitRule: 'TP1 50% close at 1:2.5 into the impulse swing high/low; TP2 1:4.0 measured projection.',
      invalidationRule: 'Inverse FVG (IFVG) closure or EMA 9 crossing back against trend setup invalidates continuation.',
      preTradeChecklist: [
        'FVG is 100% fresh (never previously mitigated)',
        'EMA 9 and EMA 15 are fanned in trade direction',
        'Pullback volume / candle bodies show deceleration vs impulse',
        'Minimum 1:2.5 R:R remains clear ahead of next opposing OB',
      ],
    },
    {
      id: 'pa_clean_traffic',
      shortName: 'Clean Traffic PA',
      name: 'Clean Traffic Breakout & Wick Rejection',
      subtitle: 'Unblocked M30/H1 liquidity corridors triggered by engulfing or rejection wick',
      category: 'PRICE_ACTION',
      regime: 'RANGE_BREAKOUT',
      badgeTags: ['Clean Traffic', 'Pin / Engulf', 'Price Action'],
      winRateProfile: 'High Precision',
      targetRR: '1:2.0 – 1:3.5',
      optimalSessionsUTC: '07:30–11:00 UTC & 13:30–17:30 UTC (High Volume Corridors)',
      killzoneEST: '02:30–06:00 AM EST & 08:30 AM–12:30 PM EST',
      avoidConditions: 'Choppy overlapping S/D zones within 20 pips of target ("dirty traffic" clusters)',
      edgeSummary: 'Selects M30/H1 breakout corridors devoid of historical supply/demand friction so Gold travels rapidly once key levels break.',
      timeframeCalibration: {
        M1: { htfBias: 'M15 Key Level', typicalSlUsd: '$3.00–$4.00', holdWindow: '10–30m', sampleSlDistance: 3.5, sampleTp1Multiple: 2.0 },
        M5: { htfBias: 'M30 / H1 Range', typicalSlUsd: '$4.50–$6.20', holdWindow: '30–90m', sampleSlDistance: 5.0, sampleTp1Multiple: 2.0 },
        M15: { htfBias: 'H1 Clean Range', typicalSlUsd: '$6.00–$8.50', holdWindow: '1–3h', sampleSlDistance: 7.0, sampleTp1Multiple: 2.5 },
        M30: { htfBias: 'H4 Corridor', typicalSlUsd: '$8.00–$11.00', holdWindow: '2–6h', sampleSlDistance: 9.5, sampleTp1Multiple: 2.5 },
        H1: { htfBias: 'D1 Corridor', typicalSlUsd: '$11.00–$15.00', holdWindow: '4–12h', sampleSlDistance: 12.5, sampleTp1Multiple: 3.0 },
        H4: { htfBias: 'Weekly Range', typicalSlUsd: '$17.00–$23.00', holdWindow: '12–48h', sampleSlDistance: 20.0, sampleTp1Multiple: 3.0 },
      },
      executionSequence: [
        'Map the nearest M30/H1 structural high/low ceiling or floor with prior rapid candle-body expansion left of price.',
        'Confirm zero historical consolidation pockets ("clean traffic") for at least 20–50 pips past the trigger level.',
        'Wait for decisive candle closure past the zone boundary OR top-wick liquidity rejection + engulfing confirmation.',
        'Enter on weak pullback wick fill; let unobstructed imbalance accelerate price to next opposing swing.',
      ],
      entryTrigger: 'Verified Engulfing, Pin Bar rejection wick (>=60% wick), or strong body close clearing Clean Traffic boundary.',
      stopLossRule: 'Below/above the prior H1/M30 candle flip low/high or 1.2× ATR(14).',
      takeProfitRule: 'TP1 50% at 1:2.0 ($20–$50 XAU corridor step); move SL to breakeven for 1:3.5 next structural pocket.',
      invalidationRule: 'Immediate full-body reclaim back inside the broken range signals false breakout.',
      preTradeChecklist: [
        'Clear minimum $3.00+ empty corridor ahead of entry level',
        'Confirmation candle shows decisive body/wick pressure (not Doji)',
        'Trigger aligns with active London or NY volume surge',
        'Spread <= $0.35 so scalp R:R remains >= 1:2.0 net',
      ],
    },
    {
      id: 'ema_ribbon_pullback',
      shortName: 'EMA 9/15 Ribbon',
      name: 'EMA 9/15 Institutional Trend Pullback',
      subtitle: 'Dynamic trend-continuation entries off EMA 9/15 ribbon with RSI 45–65 momentum filter',
      category: 'EMA_MOMENTUM',
      regime: 'TREND_EXPANSION',
      badgeTags: ['EMA 9/15', 'Trend Flow', 'Momentum'],
      winRateProfile: 'High Precision',
      targetRR: '1:2.0 – 1:4.0',
      optimalSessionsUTC: '08:00–12:00 UTC & 13:30–18:00 UTC (Sustained Trend Days)',
      killzoneEST: '03:00–07:00 AM EST & 08:30 AM–01:00 PM EST',
      avoidConditions: 'ADX/choppy mean-reversion days when EMA 9 and EMA 15 cross repeatedly every 5–10 bars',
      edgeSummary: 'Rides sustained Gold macro trends via shallow pullbacks to the 9/15 EMA dynamic value zone before late-trend exhaustion.',
      timeframeCalibration: {
        M1: { htfBias: 'M5 / M15 EMA Trend', typicalSlUsd: '$2.50–$3.60', holdWindow: '10–30m', sampleSlDistance: 3.0, sampleTp1Multiple: 2.0 },
        M5: { htfBias: 'M15 / M30 EMA Trend', typicalSlUsd: '$4.00–$5.80', holdWindow: '25–90m', sampleSlDistance: 4.5, sampleTp1Multiple: 2.0 },
        M15: { htfBias: 'H1 EMA Stack', typicalSlUsd: '$5.50–$8.00', holdWindow: '1–4h', sampleSlDistance: 6.5, sampleTp1Multiple: 2.5 },
        M30: { htfBias: 'H4 EMA Alignment', typicalSlUsd: '$8.00–$10.50', holdWindow: '3–7h', sampleSlDistance: 9.0, sampleTp1Multiple: 2.5 },
        H1: { htfBias: 'D1 Momentum', typicalSlUsd: '$11.00–$14.50', holdWindow: '6–16h', sampleSlDistance: 12.5, sampleTp1Multiple: 3.0 },
        H4: { htfBias: 'Macro Swing Trend', typicalSlUsd: '$16.00–$22.00', holdWindow: '1–3d', sampleSlDistance: 19.0, sampleTp1Multiple: 3.5 },
      },
      executionSequence: [
        'Confirm EMA 9 > EMA 15 > EMA 50 (Bullish) or EMA 9 < EMA 15 < EMA 50 (Bearish) on both execution TF and +1 HTF.',
        'Ensure RSI(14) holds healthy trend territory (45–68 Long / 32–55 Short) without bearish/bullish divergence.',
        'Wait for mean-reversion wick/pullback to kiss EMA 9 or EMA 15 without breaking prior higher-low/lower-high.',
        'Execute as resumption candle closes cleanly back above EMA 9 (Buy) or below EMA 9 (Sell).',
      ],
      entryTrigger: 'Price pulls back into EMA 9/15 zone and closes strongly back with primary trend slope.',
      stopLossRule: 'Below/above the pullback swing + EMA 15 buffer (approx. 1.2–1.5× ATR(14)).',
      takeProfitRule: 'TP1 50% at 1:2.0; trail runner under/above EMA 15 or exit at 1:3.5–1:4.0 Bollinger extreme.',
      invalidationRule: 'Decisive crossover of EMA 9 through EMA 15 against the trade closes runner.',
      preTradeChecklist: [
        'EMA 9 / 15 / 50 stack is strictly ordered with visible slope',
        'RSI(14) confirms momentum with room before overbought/oversold',
        'Bollinger Band width is expanding rather than contracting',
        'Price has not over-extended >2.5× ATR away from EMA 15',
      ],
    },
    {
      id: 'silver_bullet_fvg',
      shortName: 'Silver Bullet EST',
      name: 'ICT Silver Bullet (10–11 AM & 2–3 PM EST)',
      subtitle: 'Strict EST 60-minute liquidity sweep into 50% FVG retracement execution',
      category: 'KILLZONE',
      regime: 'PRECISION_WINDOW',
      badgeTags: ['Silver Bullet', 'EST Window', 'FVG 50%'],
      winRateProfile: 'High Precision',
      targetRR: '1:2.0 – 1:3.5',
      optimalSessionsUTC: '15:00–16:00 UTC (AM EST) & 19:00–20:00 UTC (PM EST) [Winter EST]',
      killzoneEST: '10:00–11:00 AM EST & 14:00–15:00 EST (Strict Window Only)',
      avoidConditions: 'Zero trades outside the two 60-minute EST windows or after window already delivered 1:3 move',
      edgeSummary: 'Isolates institutional NY morning fix & PM session algorithmic liquidity runs that consistently form clean M1/M5 FVGs.',
      timeframeCalibration: {
        M1: { htfBias: 'M5 / M15 EST High/Low', typicalSlUsd: '$2.50–$3.80', holdWindow: '10–40m', sampleSlDistance: 3.2, sampleTp1Multiple: 2.0 },
        M5: { htfBias: 'M15 / H1 Session Draw', typicalSlUsd: '$4.00–$5.50', holdWindow: '20–60m', sampleSlDistance: 4.8, sampleTp1Multiple: 2.5 },
        M15: { htfBias: 'H1 Session Draw', typicalSlUsd: '$5.50–$7.50', holdWindow: '45m–2h', sampleSlDistance: 6.5, sampleTp1Multiple: 2.5 },
        M30: { htfBias: 'NY Session Range', typicalSlUsd: '$7.50–$10.00', holdWindow: '1.5–4h', sampleSlDistance: 8.5, sampleTp1Multiple: 3.0 },
        H1: { htfBias: 'Intraday Draw on Liq', typicalSlUsd: '$10.00–$14.00', holdWindow: '3–8h', sampleSlDistance: 12.0, sampleTp1Multiple: 3.0 },
        H4: { htfBias: 'HTF NY Close Target', typicalSlUsd: '$15.00–$21.00', holdWindow: '8–24h', sampleSlDistance: 18.0, sampleTp1Multiple: 3.0 },
      },
      executionSequence: [
        'Wait strictly for clock inside 10:00–11:00 AM EST or 14:00–15:00 EST.',
        'Identify the nearest obvious 15m/60m swing high or low liquidity pool acting as magnet.',
        'After the opening sweep inside the hour, spot the first displacement Fair Value Gap (FVG) on M5 or M1.',
        'Enter at 50% FVG retracement targeting opposite session draw on liquidity before hour closes.',
      ],
      entryTrigger: 'M1/M5 FVG fill inside 10–11 AM or 2–3 PM EST immediately after prior short-term sweep.',
      stopLossRule: 'Above/below the FVG displacement origin candle extreme.',
      takeProfitRule: 'TP1 50% at 1:2.0; exit remainder at nearest 15m/1h liquidity pool high/low (up to 1:3.5).',
      invalidationRule: 'Clock exits the 60-minute EST window filled/unfilled with flat displacement.',
      preTradeChecklist: [
        'Clock confirmed inside AM (10–11) or PM (14–15) EST Silver Bullet window',
        'Pre-window high/low was swept inside current hour',
        'Clear M1/M5 displacement FVG formed toward target pool',
        'Target liquidity draw sits at least 2× stop distance away',
      ],
    },
    {
      id: 'ny_open_orb_sweep',
      shortName: 'LDN-NY Overlap',
      name: 'London / NY Overlap Break & Retest Sweep',
      subtitle: 'COMEX Open + London Fix range breakout retest off pre-session high/low liquidity',
      category: 'KILLZONE',
      regime: 'RANGE_BREAKOUT',
      badgeTags: ['LDN-NY Overlap', 'COMEX Open', 'Sweep & Retest'],
      winRateProfile: 'High R:R',
      targetRR: '1:2.5 – 1:5.0',
      optimalSessionsUTC: '12:00–16:00 UTC (COMEX Open 13:20 UTC + LDN-NY Overlap Peak Volume)',
      killzoneEST: '07:00–11:00 AM EST (08:20 AM COMEX Open Peak)',
      avoidConditions: 'US Federal holidays (shallow NY volume) or days where London already completed >1.5× ADR before 12:00 UTC',
      edgeSummary: 'Monetizes COMEX futures open + London PM Fix volume collisions via false-break sweeps and true opening-range breakouts.',
      timeframeCalibration: {
        M1: { htfBias: 'M15 Pre-NY Range', typicalSlUsd: '$3.20–$4.50', holdWindow: '15–45m', sampleSlDistance: 3.8, sampleTp1Multiple: 2.5 },
        M5: { htfBias: 'M30 / H1 Pre-NY High/Low', typicalSlUsd: '$4.80–$6.80', holdWindow: '40m–2.5h', sampleSlDistance: 5.8, sampleTp1Multiple: 2.5 },
        M15: { htfBias: 'H1 London Range', typicalSlUsd: '$6.80–$9.50', holdWindow: '1.5–4.5h', sampleSlDistance: 8.2, sampleTp1Multiple: 3.0 },
        M30: { htfBias: 'H4 ADR Projection', typicalSlUsd: '$9.50–$13.00', holdWindow: '3–8h', sampleSlDistance: 11.0, sampleTp1Multiple: 3.0 },
        H1: { htfBias: 'D1 ADR Expansion', typicalSlUsd: '$13.00–$17.50', holdWindow: '6–18h', sampleSlDistance: 15.0, sampleTp1Multiple: 3.5 },
        H4: { htfBias: 'Weekly Pivot Range', typicalSlUsd: '$19.00–$26.00', holdWindow: '1–3d', sampleSlDistance: 22.0, sampleTp1Multiple: 4.0 },
      },
      executionSequence: [
        'Box the London-morning pre-NY consolidation range (10:00–12:30 UTC High/Low) ahead of COMEX open.',
        'Observe 12:30–14:00 UTC initial COMEX liquidity expansion breaking out of the range.',
        'Wait for retest into the broken range boundary / overlapping breaker block rather than chasing first spike.',
        'Scale out toward daily ADR projection or London session opposing high/low pool.',
      ],
      entryTrigger: 'Retest hold of the COMEX/Overlap opening range break or breaker block with M5/M15 confirmation.',
      stopLossRule: 'Inside the opposite edge of the opening range breaker + $1.00 XAU buffer.',
      takeProfitRule: 'TP1 50% at 1:2.5; trail remainder toward Daily ADR expansion limit (1:4.0–1:5.0).',
      invalidationRule: 'Price re-accepts >50% back inside the pre-NY box for two consecutive M5/M15 closes.',
      preTradeChecklist: [
        'Pre-NY consolidation range cleanly boxed prior to 12:30 UTC',
        'Daily Gold ADR consumed < 75% (expansion fuel remains)',
        'Wait completed for first retest rather than chasing spike',
        'COMEX + DXY correlation confirms directional flow',
      ],
    },
  ];
  window.GOLD_PLAYBOOKS = GOLD_PLAYBOOKS;

  function resolveGoldStrategyKey(rawStrategy = '', nowIso = null) {
    const s = String(rawStrategy || '').toUpperCase();
    if (s === 'OB_LIQUIDITY_SWEEP' || s === 'ICT_LIQUIDITY_SWEEP' || s === 'OB_SWEEP') return 'ob_liquidity_sweep';
    if (s === 'FVG_PULLBACK_EMA' || s === 'EMA_9_15_SMC' || s === 'FRESH_SD') return 'fvg_ema_expansion';
    if (s.startsWith('PA_') || s === 'CLEAN_TRAFFIC') return 'pa_clean_traffic';
    if (s === 'EMA_9_15_RIBBON' || s === 'EMA_9_15_PULLBACK') return 'ema_ribbon_pullback';
    if (s.includes('SILVER_BULLET')) return 'silver_bullet_fvg';
    if (s.includes('OVERLAP') || s.includes('ORB')) return 'ny_open_orb_sweep';

    if (nowIso) {
      const dt = new Date(nowIso);
      if (!Number.isNaN(dt.getTime())) {
        const utcH = dt.getUTCHours();
        const estH = (utcH - 5 + 24) % 24;
        if (estH === 10 || estH === 14) return 'silver_bullet_fvg';
        if (utcH >= 12 && utcH < 16) return 'ny_open_orb_sweep';
      }
    }
    return 'fvg_ema_expansion';
  }
  window.resolveGoldStrategyKey = resolveGoldStrategyKey;

  function getPlaybookById(id) {
    return GOLD_PLAYBOOKS.find((p) => p.id === id) || GOLD_PLAYBOOKS[0];
  }

  function formatPlaybookLocalSessions(pb) {
    const wins = PLAYBOOK_SESSION_WINDOWS_NY[pb?.id] || [];
    if (!wins.length) return pb?.optimalSessionsUTC || '—';
    if (!tzApi) return pb?.optimalSessionsUTC || '—';
    return wins
      .map((w) => `${tzApi.formatNyWindowInLocalTz(w.startH, w.startM, w.endH, w.endM, state.timezone, state.use24h)} (${w.label})`)
      .join(' & ');
  }

  let spotPollTimerId = null;
  let signalsPollTimerId = null;
  let historyPollTimerId = null;
  let historyPruneTimerId = null;
  let healthTickTimerId = null;
  let lastLivePayload = null;
  let lastBotHistoryRows = [];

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
    'paper-fund': 'paper-fund',
    paperfund: 'paper-fund',
    'paper_fund': 'paper-fund',
    allocator: 'paper-fund',
    'ai-allocator': 'paper-fund',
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
    if (!params.has('tz') && searchStr) {
      const searchParams = new URLSearchParams(searchStr);
      if (searchParams.has('tz')) params.set('tz', searchParams.get('tz'));
    }

    const rawTf = (params.get('tf') || DEFAULT_TF).trim().toUpperCase();
    const tfWasValid = VALID_TFS.includes(rawTf);
    const tf = tfWasValid ? rawTf : DEFAULT_TF;

    const rawTz = (params.get('tz') || '').trim();
    const tzWasValid = Boolean(rawTz && tzApi?.isValidTimeZone(rawTz));
    const tz = tzWasValid ? tzApi.normalizeTimeZone(rawTz) : null;

    const requestedRoute = routePath || (params.get('tab') || '').trim().toLowerCase() || 'terminal';
    const route = resolveRoute(requestedRoute);

    return {
      route,
      requestedRoute,
      tf,
      tfWasValid,
      tz,
      tzWasValid,
      tvInterval: TV_INTERVAL_MAP[tf] || TV_INTERVAL_MAP[DEFAULT_TF],
      params,
    };
  }

  function parseHashRoute(hashStr = window.location.hash, searchStr = window.location.search) {
    return parseHashUrl(hashStr, searchStr);
  }
  window.parseHashUrl = parseHashUrl;

  function buildCanonicalHash({ route, tf, tz, playbook } = {}) {
    const r = route || state.currentTab || 'terminal';
    const t = tf || state.timeframe || DEFAULT_TF;
    const z = tz || state.timezone || 'Etc/UTC';
    return `#${r}?tf=${t}&tz=${z}${playbook ? `&playbook=${encodeURIComponent(playbook)}` : ''}`;
  }

  function computeUtcMarketSession(now = new Date()) {
    if (!tzApi) {
      const h = now.getUTCHours();
      if (h >= 8 && h < 13) return { label: 'LONDON', cls: 'session-london' };
      if (h >= 13 && h < 16) return { label: 'LDN-NY OVERLAP', cls: 'session-overlap' };
      if (h >= 16 && h < 22) return { label: 'NEW YORK', cls: 'session-ny' };
      return { label: 'ASIAN', cls: 'session-asian' };
    }
    const ldn = tzApi.getWallClockParts('Europe/London', now).minutesOfDay;
    const ny = tzApi.getWallClockParts('America/New_York', now).minutesOfDay;
    const ldnOpen = ldn >= 8 * 60 && ldn < 16 * 60 + 30;
    const nyOpen = ny >= 8 * 60 && ny < 17 * 60;
    if (ldnOpen && nyOpen) return { label: 'LDN-NY OVERLAP', cls: 'session-overlap' };
    if (ldnOpen) return { label: 'LONDON', cls: 'session-london' };
    if (nyOpen) return { label: 'NEW YORK', cls: 'session-ny' };
    return { label: 'ASIAN', cls: 'session-asian' };
  }

  function updateSessionBadge() {
    if (!tcbSessionEl) return;
    const sess = computeUtcMarketSession();
    if (tcbSessionEl.textContent !== sess.label) {
      tcbSessionEl.textContent = sess.label;
    }
    tcbSessionEl.className = `tcb-session-badge ${sess.cls}`;
    if (tzApi) {
      const ldnWin = tzApi.formatWallClockWindowInLocalTz('Europe/London', 8, 0, 16, 30, state.timezone, state.use24h);
      const nyWin = tzApi.formatNyWindowInLocalTz(8, 0, 17, 0, state.timezone, state.use24h);
      tcbSessionEl.title = `London: ${ldnWin} | NY: ${nyWin} (DST-aware)`;
    }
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

  function formatLocalTimestamp(iso) {
    if (!iso) return '—';
    if (tzApi) return tzApi.formatLocalTimestamp(iso, state.timezone, state.use24h);
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  function formatUtcTimestamp(iso) {
    return formatLocalTimestamp(iso);
  }

  function formatTzTooltip(iso) {
    return tzApi ? tzApi.formatInstitutionalTooltip(iso, state.timezone, state.use24h) : '';
  }

  function showHttpErrorBanner(context, message) {
    console.error('[Gold USD]', context, message);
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

  function showNotification(message, variant = 'default') {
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
        z-index: 10005; transition: all 0.3s ease; max-width: 420px; line-height: 1.4;
      `;
      document.body.appendChild(toast);
    }
    toast.classList.toggle('toast-error', variant === 'error');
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
      console.warn('[Gold USD] initPersistence', err.message);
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
      console.warn('[Gold USD] savePersistence', err.message);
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
    renderUserPositionsOverlay();

    if (state.coreLiveSignals.length > 0 || state.coreFutureSetups.length > 0) {
      applyInstitutionalOverlayToState().then(() => {
        if (state.feedState !== 'LOADING' && state.feedState !== 'ERROR') {
          renderSignalFeed();
          renderFutureSetups();
          updateHeroSignalUI();
        }
      });
    } else {
      applyInstitutionalOverlayToState({ telemetryOnly: true });
    }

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
    const t = state.lastFetchTime
      ? (tzApi ? tzApi.formatLocalTimeOnly(state.lastFetchTime, state.timezone, state.use24h, true) : state.lastFetchTime.toISOString().slice(11, 19) + ' UTC')
      : '';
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
      const timeStr = tzApi
        ? tzApi.formatLocalTimeOnly(state.lastFetchTime, state.timezone, state.use24h, true)
        : state.lastFetchTime.toISOString().slice(11, 19) + ' UTC';
      const ageColor = age > 90 ? '#ef4444' : age > 45 ? '#f5c242' : '#10b981';
      labelEl.innerHTML = `Data: <strong>${escapeHtml(provider || state.dataProvider || '—')}</strong> (${state.timeframe}) | Candles: ${state.ohlcHistory.length} | Updated: ${escapeHtml(timeStr)} | Freshness: <span style="color:${ageColor}">${age}s</span>`;
    }
  }

  /* ========================================================================
     7. LIVE SIGNALS FEED STATE MACHINE (LOADING / LIVE / STALE / ERROR + DEMO)
     ======================================================================== */
  /**
   * Normalizes any raw signal payload into the canonical SignalItem shape.
   */
  function validateSignalRRClient(signal, minRRFloor = 2.0) {
    if (window.GoldUsdDynamicRR && typeof window.GoldUsdDynamicRR.validateSignalTakeProfits === 'function') {
      return window.GoldUsdDynamicRR.validateSignalTakeProfits(signal, minRRFloor);
    }
    if (!signal || typeof signal !== 'object') return { valid: false, reason: 'Invalid signal' };
    const dir = String(signal.direction || '').toUpperCase();
    const isBuy = dir === 'BUY' || dir === 'LONG';
    const entry = Number(signal.entry ?? signal.entry_price ?? 0);
    const stopLoss = Number(signal.stopLoss ?? signal.stop_loss ?? 0);
    const riskDist = Math.abs(entry - stopLoss);
    if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || entry <= 0 || riskDist <= 0) {
      return { valid: false, reason: 'Invalid price or risk distance' };
    }
    if ((isBuy && stopLoss >= entry) || (!isBuy && stopLoss <= entry)) {
      return { valid: false, reason: 'Stop loss violates direction' };
    }
    const rawTps = Array.isArray(signal.takeProfits) && signal.takeProfits.length > 0
      ? signal.takeProfits
      : [
          signal.tp1 != null ? { level: 1, price: Number(signal.tp1), source: 'SWING_LIQUIDITY', label: 'TP1 Target' } : null,
          signal.tp2 != null ? { level: 2, price: Number(signal.tp2), source: 'SWING_LIQUIDITY', label: 'TP2 Target' } : null,
          signal.tp3 != null ? { level: 3, price: Number(signal.tp3), source: 'SWING_LIQUIDITY', label: 'TP3 Target' } : null,
        ].filter(Boolean);

    const qualified = rawTps
      .map((tp) => {
        const price = Number(tp?.price);
        if (!Number.isFinite(price) || price <= 0) return null;
        const dist = isBuy ? (price - entry) : (entry - price);
        if (dist <= 0) return null;
        const rr = Number((dist / riskDist).toFixed(2));
        if (rr < minRRFloor) return null;
        return {
          price: Number(price.toFixed(2)),
          rr,
          distanceUsd: Number(dist.toFixed(2)),
          source: tp.source || 'SWING_LIQUIDITY',
          label: tp.label || 'Structural Target',
          partialClosePct: tp.partialClosePct,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.rr - b.rr);

    const progressive = [];
    for (const tp of qualified) {
      const prev = progressive[progressive.length - 1];
      if (!prev || tp.rr > prev.rr) progressive.push(tp);
    }
    if (progressive.length === 0) return { valid: false, reason: 'No target clears minimum R:R floor' };

    const splits = progressive.length === 1 ? [100] : progressive.length === 2 ? [50, 50] : [40, 35, 25];
    const takeProfits = progressive.slice(0, 3).map((tp, idx) => ({
      ...tp,
      level: idx + 1,
      partialClosePct: tp.partialClosePct ?? splits[idx],
    }));
    const minRR = takeProfits[0].rr;
    const maxRR = takeProfits[takeProfits.length - 1].rr;
    const riskRewardDisplay = (takeProfits.length === 1 || minRR === maxRR) ? `1:${maxRR}` : `1:${minRR} – 1:${maxRR}`;
    return { valid: true, minRR, maxRR, riskRewardDisplay, takeProfits };
  }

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
    const ind = raw.indicators_json || raw.indicators || {};

    let rawTakeProfits;
    if (Array.isArray(raw.takeProfits) && raw.takeProfits.length > 0) {
      rawTakeProfits = raw.takeProfits;
    } else if (Array.isArray(ind.take_profits) && ind.take_profits.length > 0) {
      rawTakeProfits = ind.take_profits;
    } else {
      rawTakeProfits = [
        raw.tp1 != null ? { level: 1, price: Number(raw.tp1), source: 'SWING_LIQUIDITY', label: 'TP1 Target' } : null,
        raw.tp2 != null ? { level: 2, price: Number(raw.tp2), source: 'SWING_LIQUIDITY', label: 'TP2 Target' } : null,
        raw.tp3 != null ? { level: 3, price: Number(raw.tp3), source: 'SWING_LIQUIDITY', label: 'TP3 Target' } : null,
      ].filter(Boolean);
    }

    const rrCheck = validateSignalRRClient({
      direction,
      entry,
      stopLoss,
      takeProfits: rawTakeProfits,
    });
    if (!rrCheck.valid) return null;

    const { takeProfits, minRR, maxRR, riskRewardDisplay } = rrCheck;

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

    const strategyKey = raw.strategyKey || ind.strategy_key || resolveGoldStrategyKey(raw.strategy, raw.createdAt || raw.opened_at);

    return {
      id: String(raw.id),
      symbol: raw.symbol || raw.pair || 'XAU/USD',
      direction,
      timeframe: raw.timeframe || state.timeframe,
      status,
      strategyKey,
      entry,
      ...(entryZone ? { entryZone } : {}),
      stopLoss,
      takeProfits,
      minRR,
      maxRR,
      riskReward: riskRewardDisplay,
      riskRewardDisplay,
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
          { level: 1, price: Number((baseSpot + 15.6).toFixed(2)), source: 'SESSION_EXTREME', label: 'London High', partialClosePct: 40 },
          { level: 2, price: Number((baseSpot + 26.65).toFixed(2)), source: 'OPPOSING_OB', label: 'M15 Supply OB', partialClosePct: 35 },
          { level: 3, price: Number((baseSpot + 44.2).toFixed(2)), source: 'EQH_EQL', label: 'EQH Liquidity', partialClosePct: 25 },
        ],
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
          { level: 1, price: Number((baseSpot - 15.8).toFixed(2)), source: 'SESSION_EXTREME', label: 'Asia Low', partialClosePct: 40 },
          { level: 2, price: Number((baseSpot - 24.9).toFixed(2)), source: 'OPPOSING_FVG', label: 'Bullish FVG', partialClosePct: 35 },
          { level: 3, price: Number((baseSpot - 35.4).toFixed(2)), source: 'SESSION_EXTREME', label: 'PDL Liquidity', partialClosePct: 25 },
        ],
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
          { level: 1, price: Number((baseSpot + 11.65).toFixed(2)), source: 'SWING_LIQUIDITY', label: 'Major Swing High', partialClosePct: 40 },
          { level: 2, price: Number((baseSpot + 27.9).toFixed(2)), source: 'MEASURED_EXTENSION', label: '2.618 Ext', partialClosePct: 35 },
          { level: 3, price: Number((baseSpot + 44.8).toFixed(2)), source: 'SESSION_EXTREME', label: 'Weekly High', partialClosePct: 25 },
        ],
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
          { level: 1, price: Number((baseSpot - 4.2).toFixed(2)), source: 'SESSION_EXTREME', label: 'London Low', partialClosePct: 40 },
          { level: 2, price: Number((baseSpot - 12.6).toFixed(2)), source: 'OPPOSING_OB', label: 'H1 Demand OB', partialClosePct: 35 },
          { level: 3, price: Number((baseSpot - 21.7).toFixed(2)), source: 'EQH_EQL', label: 'EQL Liquidity', partialClosePct: 25 },
        ],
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
    ].filter(Boolean);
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
      state.coreLiveSignals = demoCards.filter((s) => s.status === 'ACTIVE');
      state.coreFutureSetups = demoCards.filter((s) => s.status === 'PENDING');
      state.liveSignals = [...state.coreLiveSignals];
      state.futureSetups = [...state.coreFutureSetups];
      state.allSignals = demoCards;
      state.signal = demoCards[0];
      updateFeedHealthUI();
      renderFeedStateBanner();
      applyInstitutionalOverlayToState().then(() => {
        renderSignalFeed();
        renderFutureSetups();
        updateHeroSignalUI();
      });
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
    const normalizedLive = data.live_signals.map(normalizeSignalItem).filter(Boolean);
    const normalizedFuture = data.future_setups.map(normalizeSignalItem).filter(Boolean);
    const droppedSub2R = (data.live_signals.length - normalizedLive.length) + (data.future_setups.length - normalizedFuture.length);
    if (droppedSub2R > 0) {
      console.debug(`[Gold USD] Filtered ${droppedSub2R} sub-2R signal(s) cleanly before render.`);
    }
    state.coreLiveSignals = normalizedLive;
    state.coreFutureSetups = normalizedFuture;
    state.liveSignals = [...normalizedLive];
    state.futureSetups = [...normalizedFuture];
    state.allSignals = [...normalizedLive, ...normalizedFuture];
    state.indicators = data.indicators || null;
    state.smcAnalysis = data.smc_analysis || null;
    if (data.macro) state.macro = data.macro;

    if (typeof data.spot_price === 'number' && !state.goldPrice) {
      state.goldPrice = data.spot_price;
      state.dataProvider = data.provider || 'Server OHLCV';
      state.lastFetchTime = new Date();
      updateTopTickerUI(null);
    }

    await applyInstitutionalOverlayToState();

    const matchingSelection = state.signal && state.allSignals.find((s) => s.id === state.signal.id);
    if (matchingSelection) {
      state.signal = matchingSelection;
    } else if (state.liveSignals.length > 0) {
      state.signal = state.liveSignals[0];
    } else {
      state.signal = state.futureSetups[0] || state.allSignals[0] || null;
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

    // Playbook strategy filter (1-to-1 strategyKey match when invoked from Strategy Library)
    if (state.feedStrategyFilter) {
      items = items.filter((sig) => sig.strategyKey === state.feedStrategyFilter);
    }

    // Institutional Meta-Bot Layer filter
    if (state.feedBotFilter === 'CORE') {
      items = items.filter((sig) => (sig.botSource || 'CORE_BOT') === 'CORE_BOT' || sig.botSource === 'HYBRID_CONFLUENCE');
    } else if (state.feedBotFilter === 'SWEEP') {
      items = items.filter((sig) => sig.botSource === 'INSTITUTIONAL_SWEEP_BOT' || sig.botSource === 'HYBRID_CONFLUENCE' || sig.institutionalOverlay?.sweepDetected);
    } else if (state.feedBotFilter === 'A_PLUS') {
      items = items.filter((sig) => {
        const ov = sig.institutionalOverlay;
        return !ov || (ov.overlayScore >= 65 && ov.tier !== 'VETOED');
      });
    }

    // Fail-open Paper Fund Autonomous Governance URL suppression
    let suppressedCount = 0;
    try {
      const pf = state.paperFundView;
      if (pf && pf.settings) {
        const isAuto = pf.settings.governance_mode === 'AUTONOMOUS';
        const allowedArr = Array.isArray(pf.allowedStrategyKeys) ? pf.allowedStrategyKeys : [];
        const govMap = new Map((pf.governance || []).map((g) => [g.strategy_key, g]));
        const ovMap = pf.overrides || {};

        if (allowedArr.length > 0 || govMap.size > 0) {
          const allowedSet = new Set(allowedArr);
          const nextItems = [];
          for (const sig of items) {
            const sk = sig.strategyKey || resolveGoldStrategyKey(sig.strategy, sig.createdAt);
            const g = govMap.get(sk);
            const manualOv = g?.manual_override || 'NONE';
            const stateAllowed =
              manualOv === 'FORCE_KEEP' ||
              (manualOv !== 'FORCE_REMOVE' && (!isAuto || allowedSet.size === 0 || allowedSet.has(sk)));

            const stratOv = { ...(ovMap.ALL_BOTS || {}), ...(ovMap[sk] || {}) };
            const confVal = Number(sig.institutionalOverlay?.overlayScore ?? sig.confidence ?? 0);
            const confBlocked = stratOv.minConfidenceFloor != null && confVal < Number(stratOv.minConfidenceFloor);

            const dt = sig.createdAt ? new Date(sig.createdAt) : new Date();
            const h = dt.getUTCHours();
            const sess = h >= 12 && h < 16 ? 'LDN_NY_OVERLAP' : (h >= 7 && h < 12 ? 'LONDON' : (h >= 16 && h < 21 ? 'NEW_YORK' : (h >= 0 && h < 7 ? 'ASIAN' : 'OFF_HOURS')));
            const sessBlocked = Array.isArray(stratOv.blockedSessions) && stratOv.blockedSessions.includes(sess);

            const isMutedOut = !stateAllowed || confBlocked || sessBlocked;
            if (isMutedOut && !state.showMutedBots) {
              suppressedCount += 1;
              continue;
            }
            nextItems.push(sig);
          }
          items = nextItems;
        }
      }
    } catch (_) {}

    const mutedToggleBtn = document.getElementById('btn-toggle-muted-bots');
    if (mutedToggleBtn) {
      if (suppressedCount > 0 || state.showMutedBots) {
        mutedToggleBtn.style.display = 'inline-flex';
        mutedToggleBtn.classList.toggle('active', state.showMutedBots);
        mutedToggleBtn.setAttribute('aria-pressed', state.showMutedBots ? 'true' : 'false');
        mutedToggleBtn.textContent = state.showMutedBots ? 'Hide Muted' : `Show Muted (${suppressedCount})`;
      } else {
        mutedToggleBtn.style.display = 'none';
      }
    }

    return items;
  }

  let overlaySeq = 0;
  const BOT_FILTER_LS_KEY = 'gold_usd_bot_filter_v1';

  async function fetchInstitutionalContext({ force = false } = {}) {
    const instApi = window.GoldUsdInstitutional;
    try {
      let data = null;
      if (instApi && typeof instApi.fetchCachedInstitutionalContext === 'function') {
        data = await instApi.fetchCachedInstitutionalContext({
          endpoint: '/api/institutional-context?includeMacro=1',
          force,
          timeoutMs: 2400,
        });
      } else {
        const ctrl = new AbortController();
        const tid = setTimeout(() => { try { ctrl.abort('inst_timeout'); } catch (_) {} }, 2400);
        try {
          const res = await fetch('/api/institutional-context?includeMacro=1', { signal: ctrl.signal });
          if (res.ok) data = await res.json();
        } finally {
          clearTimeout(tid);
        }
      }
      if (data && typeof data === 'object') {
        state.institutionalContext = data;
      }
    } catch (_) {
      // Fail-open guarantee: retain null/prior state with zero crashes
    }
    updateInstitutionalTelemetryStrip();
    return state.institutionalContext;
  }

  function updateInstitutionalTelemetryStrip() {
    const t = state.institutionalTelemetry;
    const ctx = state.institutionalContext;
    const vwapEl = document.getElementById('inst-tel-vwap');
    const pocEl = document.getElementById('inst-tel-poc');
    const liqEl = document.getElementById('inst-tel-liq');
    const cotEl = document.getElementById('inst-tel-cot');
    const fixEl = document.getElementById('inst-tel-fix');

    if (vwapEl) vwapEl.textContent = t?.vwap != null ? formatPrice(t.vwap) : '—';
    if (pocEl) pocEl.textContent = t?.poc != null ? formatPrice(t.poc) : '—';
    if (liqEl) {
      const bsl = t?.nearestBsl ? `BSL ${formatPrice(t.nearestBsl.price)}` : null;
      const ssl = t?.nearestSsl ? `SSL ${formatPrice(t.nearestSsl.price)}` : null;
      liqEl.textContent = (bsl || ssl) ? [bsl, ssl].filter(Boolean).join(' / ') : '—';
    }
    if (cotEl) {
      const cot = ctx?.cot;
      if (cot && cot.cotRegime) {
        cotEl.textContent = `${cot.cotRegime} (${cot.cotIndex52w ?? '—'}/100)`;
      } else {
        cotEl.textContent = t?.cotRegime && t.cotRegime !== 'UNAVAILABLE'
          ? `${t.cotRegime} (${t.cotIndex52w ?? '—'}/100)`
          : 'Unavailable';
      }
    }
    if (fixEl) {
      fixEl.style.display = t?.londonFixActive ? 'inline-flex' : 'none';
    }
  }

  async function applyInstitutionalOverlayToState({ telemetryOnly = false } = {}) {
    const seq = ++overlaySeq;
    const rawCore = [...(state.coreLiveSignals || []), ...(state.coreFutureSetups || [])];
    const instApi = window.GoldUsdInstitutional;

    if (!instApi || typeof instApi.runInstitutionalMetaOverlay !== 'function') {
      if (!telemetryOnly && rawCore.length > 0) {
        state.liveSignals = [...state.coreLiveSignals];
        state.futureSetups = [...state.coreFutureSetups];
        state.allSignals = rawCore;
      }
      updateInstitutionalTelemetryStrip();
      return;
    }

    try {
      const mode = state.feedBotFilter === 'A_PLUS' ? 'STRICT_INSTITUTIONAL_ONLY' : 'ENRICH_AND_MERGE';
      const result = await instApi.runInstitutionalMetaOverlay({
        coreSignals: rawCore,
        candles: state.ohlcHistory || [],
        timeframe: state.timeframe,
        mode,
        cotContext: state.institutionalContext?.cot || null,
        macroContext: state.institutionalContext?.macro || null,
        fallbackMacro: state.macro || null,
        cmeOrderFlow: state.institutionalContext?.cmeOrderFlow || null,
      });

      if (seq !== overlaySeq) return;
      if (result?.telemetry) {
        state.institutionalTelemetry = result.telemetry;
      }
      if (!telemetryOnly && Array.isArray(result?.signals)) {
        state.allSignals = result.signals;
        state.liveSignals = result.signals.filter((s) => s.status === 'ACTIVE');
        state.futureSetups = result.signals.filter((s) => s.status === 'PENDING');
      }
    } catch (err) {
      // Fail-open guarantee: core signals remain completely intact
      console.debug('[Gold USD] Institutional overlay fail-open fallback:', err?.message || err);
      if (!telemetryOnly) {
        state.liveSignals = [...state.coreLiveSignals];
        state.futureSetups = [...state.coreFutureSetups];
        state.allSignals = rawCore;
      }
    }

    updateInstitutionalTelemetryStrip();
    syncPaperFundWithLiveState().catch(() => {});
  }

  function buildInstitutionalAuditHtml(sig) {
    const ov = sig?.institutionalOverlay;
    if (!ov) return '';
    const breakdownRows = (ov.scoreBreakdown || [])
      .map((row) => `
        <tr>
          <td title="${escapeHtml(row.detail || '')}">${escapeHtml(row.factor)}</td>
          <td style="color:${row.points > 0 ? 'var(--emerald)' : row.points < 0 ? 'var(--ruby)' : 'var(--text-dim)'};">
            ${row.points >= 0 ? '+' : ''}${row.points} pts
          </td>
        </tr>
      `).join('');

    return `
      <details class="inst-audit-details">
        <summary class="inst-audit-summary">
          <span>H-F-Signals sp Audit (${ov.overlayScore}/100 • ${escapeHtml(ov.tier)})</span>
          <span class="font-mono" style="font-size:10px;color:var(--text-dim);">▼ Expand</span>
        </summary>
        <div class="inst-audit-body">
          <div class="inst-audit-kv-grid">
            <div class="inst-audit-kv">
              <span>Swept Liquidity Pool</span>
              <strong>${escapeHtml(ov.sweepSummary || (ov.sweepDetected ? 'Liquidity sweep confirmed' : 'None triggered'))}</strong>
            </div>
            <div class="inst-audit-kv">
              <span>VWAP &amp; Profile Runway</span>
              <strong>${escapeHtml(ov.vwapAlignment)} • ${escapeHtml(ov.volumeProfileRunway)}</strong>
            </div>
            <div class="inst-audit-kv">
              <span>CFTC Gold COT</span>
              <strong>${escapeHtml(ov.cotRegime)}${ov.cotIndex52w != null ? ` (${ov.cotIndex52w}/100)` : ''}${ov.cotReportDate ? ` • ${escapeHtml(ov.cotReportDate)}` : ''}</strong>
            </div>
            <div class="inst-audit-kv">
              <span>SMT / CME GC Flow</span>
              <strong>${ov.smtConfirmed ? 'SMT Confirmed' : 'SMT Neutral'} • ${escapeHtml(ov.cmeAbsorptionStatus)}</strong>
            </div>
          </div>
          ${(ov.vetoReasons || []).length > 0 ? `<div style="color:var(--ruby);font-size:10.5px;font-weight:700;">Veto Warning: ${escapeHtml(ov.vetoReasons.join(', '))}</div>` : ''}
          <table class="inst-audit-score-table" aria-label="Institutional Score Breakdown">
            <tbody>${breakdownRows}</tbody>
          </table>
        </div>
      </details>
    `;
  }

  function buildDynamicRrDetailHtml(sig) {
    if (!sig || !Array.isArray(sig.takeProfits) || sig.takeProfits.length === 0) return '';
    const maxRr = Number(sig.maxRR || sig.takeProfits[sig.takeProfits.length - 1]?.rr || 2);
    const slWeight = 1;
    // Logarithmic/clamped flex weight prevents high 1:N bars (e.g. 1:10+) from squishing SL segment to 0px
    const rewardWeight = Math.min(6.5, Math.max(1.8, Math.log1p(maxRr) * 1.85));

    const tpRows = sig.takeProfits.map((tp) => `
      <div class="sig-tp-row">
        <span class="sig-tp-lvl">TP${tp.level}</span>
        <span class="sig-tp-price">${formatPrice(tp.price)}</span>
        <span class="sig-tp-mult">+${Number(tp.rr).toFixed(2)}R</span>
        <span class="sig-tp-reason" title="${escapeHtml(tp.label || tp.source || '')}">${escapeHtml(tp.label || tp.source || 'Structural Pool')}</span>
        <span class="sig-tp-split">${tp.partialClosePct ?? 35}%</span>
      </div>
    `).join('');

    return `
      <div class="sig-rr-bar-wrap">
        <div class="sig-rr-bar-head">
          <span>Risk (1R)</span>
          <span class="font-mono text-gold">Reward Expansion (${escapeHtml(sig.riskRewardDisplay || sig.riskReward)})</span>
        </div>
        <div class="sig-rr-bar" aria-label="Proportional Risk to Reward Bar">
          <div class="sig-rr-bar-risk" style="flex:${slWeight} 1 0;"></div>
          <div class="sig-rr-bar-reward" style="flex:${rewardWeight.toFixed(2)} 1 0;"></div>
        </div>
      </div>
      <div class="sig-tp-ladder">${tpRows}</div>
    `;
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
      tp1Lbl: document.getElementById('sig-tp1-lbl'),
      tp1Pips: document.getElementById('sig-tp1-pips'),
      tp2: document.getElementById('sig-tp2'),
      tp2Lbl: document.getElementById('sig-tp2-lbl'),
      tp2Pips: document.getElementById('sig-tp2-pips'),
      tp3: document.getElementById('sig-tp3'),
      tp3Lbl: document.getElementById('sig-tp3-lbl'),
      tp3Pips: document.getElementById('sig-tp3-pips'),
      rr: document.getElementById('sig-rr'),
      rrSub: document.getElementById('sig-rr-sub'),
      rrBarPanel: document.getElementById('hero-dynamic-rr-bar'),
      instAudit: document.getElementById('hero-inst-audit'),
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
      if (els.tp1Lbl) els.tp1Lbl.textContent = 'TP1 Target';
      if (els.tp2Lbl) els.tp2Lbl.textContent = 'TP2 Target';
      if (els.tp3Lbl) els.tp3Lbl.textContent = 'TP3 Target';
      if (els.tp1) els.tp1.textContent = '—';
      if (els.tp1Pips) els.tp1Pips.textContent = 'Dynamic Structural Pool';
      if (els.tp2) els.tp2.textContent = '—';
      if (els.tp2Pips) els.tp2Pips.textContent = 'Expansion Pool';
      if (els.tp3) els.tp3.textContent = '—';
      if (els.tp3Pips) els.tp3Pips.textContent = 'HTF Liquidity Pool';
      if (els.rr) els.rr.textContent = '—';
      if (els.rrSub) els.rrSub.textContent = 'Awaiting Zone Tap';
      if (els.rrBarPanel) els.rrBarPanel.innerHTML = '';
      if (els.instAudit) els.instAudit.innerHTML = '';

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

    if (els.tp1Lbl) els.tp1Lbl.textContent = tp1Obj ? `TP1 (+${tp1Obj.rr}R)` : 'TP1 Target';
    if (els.tp2Lbl) els.tp2Lbl.textContent = tp2Obj ? `TP2 (+${tp2Obj.rr}R)` : 'TP2 Target';
    if (els.tp3Lbl) els.tp3Lbl.textContent = tp3Obj ? `TP3 (+${tp3Obj.rr}R)` : 'TP3 Target';

    const slPips = Math.round(Math.abs(sig.entry - sig.stopLoss) * 10);
    const tp1Pips = tp1Obj ? Math.round(Math.abs(tp1Obj.price - sig.entry) * 10) : null;
    const tp2Pips = tp2Obj ? Math.round(Math.abs(tp2Obj.price - sig.entry) * 10) : null;
    const tp3Pips = tp3Obj ? Math.round(Math.abs(tp3Obj.price - sig.entry) * 10) : null;

    if (els.slPips) els.slPips.textContent = `-${slPips} Pips`;
    if (els.tp1Pips) els.tp1Pips.textContent = tp1Pips != null ? `+${tp1Pips}p • ${tp1Obj.partialClosePct ?? 40}% (${tp1Obj.label || 'Pool'})` : '—';
    if (els.tp2Pips) els.tp2Pips.textContent = tp2Pips != null ? `+${tp2Pips}p • ${tp2Obj.partialClosePct ?? 35}% (${tp2Obj.label || 'Pool'})` : '—';
    if (els.tp3Pips) els.tp3Pips.textContent = tp3Pips != null ? `+${tp3Pips}p • ${tp3Obj.partialClosePct ?? 25}% (${tp3Obj.label || 'Pool'})` : '—';
    if (els.rr) els.rr.textContent = sig.riskRewardDisplay || sig.riskReward || '—';
    if (els.rrSub) els.rrSub.textContent = `ATR(${sig.indicators?.atr14 ?? '14'}) • Max 1:${sig.maxRR ?? sig.takeProfits?.[sig.takeProfits.length - 1]?.rr ?? '—'}`;
    if (els.rrBarPanel) els.rrBarPanel.innerHTML = buildDynamicRrDetailHtml(sig);
    if (els.instAudit) els.instAudit.innerHTML = buildInstitutionalAuditHtml(sig);
    if (els.reason) els.reason.textContent = `${sig.confluences?.smc?.zone || ''} • ${sig.confluences?.priceAction?.pattern || ''} • ${sig.confluences?.ema?.note || ''}`;

    const conf = Number(sig.institutionalOverlay?.overlayScore ?? sig.confidence ?? 0);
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
    const heroTrackLbl = document.getElementById('btn-hero-track-label');
    if (heroTrackLbl) {
      heroTrackLbl.textContent = sig.direction === 'BUY' ? '▲ Track Long' : '▼ Track Short';
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function renderSignalCardHtml(sig, isActive) {
    const isBuy = sig.direction === 'BUY';
    const isPending = sig.status === 'PENDING';
    const dirClass = isBuy ? 'sig-long' : 'sig-short';
    const statusBorderClass = isPending ? 'sig-predictive' : '';
    const badgeClass = isBuy ? 'sig-dir-long' : 'sig-dir-short';
    const ov = sig.institutionalOverlay || null;
    const displayScore = Math.max(0, Math.min(100, Math.round(Number(ov?.overlayScore ?? sig.confidence ?? 0))));
    const confTierClass = (displayScore >= 80 && ov?.tier !== 'VETOED')
      ? 'sig-conf-tier-high'
      : displayScore >= 65
        ? 'sig-conf-tier-med'
        : 'sig-conf-tier-low';
    const topConfPillHtml = `
      <span class="sig-conf-badge sig-conf-top-pill ${confTierClass}" title="Confidence: ${displayScore}%${ov ? ` (${escapeHtml(ov.tier)})` : ''}">
        <span class="sig-conf-dot"></span>
        <span class="tabular-nums">${displayScore}% <span class="sig-conf-label-full">Confidence</span><span class="sig-conf-label-short">CONF</span></span>
      </span>
    `;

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
      const sub = `${tp.partialClosePct ?? 35}% • +${tp.rr}R`;
      return `
        <div class="sig-level-cell" title="${escapeHtml(tp.label || tp.source || '')}">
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
    const tagsHtml = (sig.tags || []).slice(0, 2).map((t) => `<span class="sig-tag-pill">${escapeHtml(t)}</span>`).join('');
    const instBadgesHtml = (ov?.badges || [])
      .slice(0, 2)
      .map((b) => `<span class="sig-tag-pill sig-tag-pill--inst">${escapeHtml(b)}</span>`)
      .join('');
    const isInstSweepStrat = sig.strategyKey === 'institutional_sl_sweep_reclaim';
    const pb = getPlaybookById(isInstSweepStrat ? 'ob_liquidity_sweep' : sig.strategyKey);
    const pbChipHtml = `<button type="button" class="sig-playbook-btn" data-open-playbook="${escapeHtml(pb.id)}" data-pb-tf="${escapeHtml(sig.timeframe)}" title="Open ${escapeHtml(pb.name)} Playbook">${escapeHtml(isInstSweepStrat ? 'H-F-Signals sp' : pb.shortName)} ↗</button>`;
    const trackPosBtnHtml = `<button type="button" class="sig-track-pos-btn ${isBuy ? 'is-long' : 'is-short'}" data-track-signal="${escapeHtml(sig.id)}" title="Place &amp; persist 48h ${isBuy ? 'LONG' : 'SHORT'} position on chart">${isBuy ? '▲ Long' : '▼ Short'}</button>`;
    const botSourcePillHtml = sig.botSource === 'HYBRID_CONFLUENCE'
      ? '<span class="sig-bot-pill sig-bot-pill--hybrid" title="H-F-Signals sp + Core Bot Confluence">H-F-Signals sp <span class="sig-bot-sub">+ Core</span></span>'
      : sig.botSource === 'INSTITUTIONAL_SWEEP_BOT'
        ? '<span class="sig-bot-pill sig-bot-pill--sweep" title="H-F-Signals sp Liquidity Sweep Bot">H-F-Signals sp</span>'
        : '';
    const rrLabel = sig.riskRewardDisplay || sig.riskReward || '—';
    const maxRrVal = Number(sig.maxRR || sig.takeProfits?.[sig.takeProfits.length - 1]?.rr || 0);
    const highRrCls = maxRrVal >= 4.0 ? ' sig-rr--high' : '';
    const detailDrawerRrHtml = buildDynamicRrDetailHtml(sig);
    const instAuditHtml = buildInstitutionalAuditHtml(sig);

    return {
      className: `sig-item sig-rect-card ${dirClass} ${statusBorderClass}${isActive ? ' sig-active' : ''}`,
      html: `
        <div class="sig-item-header">
          <div class="sig-header-badges">
            <span class="sig-dir-badge ${badgeClass}">${isBuy ? '▲ BUY' : '▼ SELL'}</span>
            ${statusBadge}
            <span class="sig-symbol-pill">${escapeHtml(sig.symbol)}</span>
            <button type="button" class="sig-tf-chip" data-switch-tf="${escapeHtml(sig.timeframe)}" title="Sync terminal to ${escapeHtml(sig.timeframe)}">${escapeHtml(sig.timeframe)}</button>
            ${botSourcePillHtml}
          </div>
          <div class="sig-header-right">
            <span class="sig-rr${highRrCls}" title="Dynamic Structural R:R Range">${escapeHtml(rrLabel)} R:R</span>
            ${topConfPillHtml}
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
          ${sig.expiresAt ? `<span class="font-mono" title="${escapeHtml(formatTzTooltip(sig.expiresAt))}">Exp: ${escapeHtml(formatUtcTimestamp(sig.expiresAt))}</span>` : ''}
        </div>

        <div class="sig-footer">
          <div class="sig-tags-row">${tagsHtml}${instBadgesHtml}${pbChipHtml}${trackPosBtnHtml}</div>
          <span class="sig-time" title="${escapeHtml(formatTzTooltip(sig.createdAt))}">${escapeHtml(formatUtcTimestamp(sig.createdAt))}</span>
        </div>

        <div class="sig-expand-btn" onclick="toggleSigExpand(this)">
          <i data-lucide="chevron-down"></i> Dynamic TP Ladder, R:R Bar &amp; Institutional Audit
        </div>
        <div class="sig-expanded-detail" style="display:none;">
          ${detailDrawerRrHtml}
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
          ${instAuditHtml}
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
    const activePbSuffix = state.feedStrategyFilter ? ` • ${getPlaybookById(state.feedStrategyFilter).shortName}` : '';
    if (countEl) {
      if (state.demoMode) {
        countEl.textContent = `${filtered.length} Demo ${filtered.length === 1 ? 'Setup' : 'Setups'}${activePbSuffix}`;
      } else if (state.feedActiveOnly) {
        countEl.textContent = `${filtered.length} Live ${filtered.length === 1 ? 'Trigger' : 'Triggers'}${activePbSuffix}`;
      } else {
        countEl.textContent = `${filtered.length} Active ${filtered.length === 1 ? 'Setup' : 'Setups'}${activePbSuffix}`;
      }
    }

    if (filtered.length === 0) {
      const totalAcrossAllTfs = state.allSignals.length;
      const scopeDesc = state.feedShowAllTfs ? 'all scanned timeframes' : state.timeframe;
      const dirDesc = state.feedDirFilter === 'ALL' ? '' : `${state.feedDirFilter} `;
      const statusDesc = state.feedActiveOnly ? 'LIVE triggered ' : '';

      const pbDesc = state.feedStrategyFilter ? ` matching <strong>${escapeHtml(getPlaybookById(state.feedStrategyFilter).shortName)}</strong>` : '';

      container.innerHTML = `
        <div class="feed-empty-state">
          <div class="feed-empty-msg">
            No ${escapeHtml(statusDesc)}${escapeHtml(dirDesc)}setups${pbDesc} matched on <strong>${escapeHtml(scopeDesc)}</strong> at ${formatPrice(state.goldPrice)}.
            ${totalAcrossAllTfs > 0 ? `<span style="color:var(--text-secondary);">(${totalAcrossAllTfs} setup${totalAcrossAllTfs === 1 ? '' : 's'} available across multi-TF / all filters)</span>` : ''}
          </div>
          <div class="feed-empty-actions">
            ${state.feedBotFilter !== 'ALL' ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-bots">All Bots</button>` : ''}
            ${state.feedStrategyFilter ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-playbooks">All Playbooks</button>` : ''}
            ${state.feedDirFilter !== 'ALL' ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-dir">Show All Directions</button>` : ''}
            ${state.feedActiveOnly ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-include-pending">Include Queued Setups</button>` : ''}
            ${!state.feedShowAllTfs && totalAcrossAllTfs > 0 ? `<button type="button" class="btn btn-outline btn-xs" id="btn-empty-all-tfs">Show All TFs (${totalAcrossAllTfs})</button>` : ''}
            <button type="button" class="btn btn-gold btn-xs" id="btn-empty-rescan">Scan Now</button>
          </div>
        </div>
      `;

      document.getElementById('btn-empty-all-bots')?.addEventListener('click', () => setFeedBotFilter('ALL'));
      document.getElementById('btn-empty-all-playbooks')?.addEventListener('click', () => {
        state.feedStrategyFilter = null;
        renderSignalFeed();
      });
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

      // Playbook drawer quick open from Live Signals Feed card
      card.querySelectorAll('[data-open-playbook]').forEach((pbBtn) => {
        pbBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const pbId = pbBtn.getAttribute('data-open-playbook');
          const pbTf = pbBtn.getAttribute('data-pb-tf') || state.timeframe;
          if (pbId) openPlaybookDrawer(pbId, pbTf);
        });
      });

      // Place persistent 48h chart position directly from signal card
      card.querySelectorAll('[data-track-signal]').forEach((trackBtn) => {
        trackBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          placeUserPositionFromSignal(sig);
        });
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('.sig-expand-btn') || e.target.closest('.sig-expanded-detail') || e.target.closest('.inst-audit-details') || e.target.closest('[data-switch-tf]') || e.target.closest('[data-open-playbook]') || e.target.closest('[data-track-signal]')) return;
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
    if (state.feedDirFilter === 'ALL') state.feedStrategyFilter = null;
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

  function setFeedBotFilter(botFilter, { persist = true, reRun = true } = {}) {
    const allowed = new Set(['ALL', 'CORE', 'SWEEP', 'A_PLUS']);
    const next = allowed.has(botFilter) ? botFilter : 'ALL';
    const prev = state.feedBotFilter;
    state.feedBotFilter = next;

    if (persist) {
      try { localStorage.setItem(BOT_FILTER_LS_KEY, next); } catch (_) {}
    }

    document.querySelectorAll('#feed-bot-filters .bot-filter-pill').forEach((btn) => {
      const active = btn.getAttribute('data-bot') === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    if (reRun && (prev === 'A_PLUS' || next === 'A_PLUS') && (state.coreLiveSignals.length > 0 || state.coreFutureSetups.length > 0)) {
      applyInstitutionalOverlayToState().then(() => {
        renderSignalFeed();
        updateHeroSignalUI();
      });
    } else {
      renderSignalFeed();
    }
  }

  function initFeedFilterControls() {
    document.querySelectorAll('#feed-bot-filters .bot-filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => setFeedBotFilter(btn.getAttribute('data-bot')));
    });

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

    document.getElementById('btn-toggle-muted-bots')?.addEventListener('click', () => {
      state.showMutedBots = !state.showMutedBots;
      renderSignalFeed();
    });

    let savedBotFilter = 'ALL';
    try {
      const stored = localStorage.getItem(BOT_FILTER_LS_KEY);
      if (['ALL', 'CORE', 'SWEEP', 'A_PLUS'].includes(stored)) savedBotFilter = stored;
    } catch (_) {}

    setFeedBotFilter(savedBotFilter, { persist: false, reRun: false });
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
     10. HISTORICAL / PAST SIGNALS LOG (48h Live-Time Rolling Auto-Delete)
     ======================================================================== */
  const PAST_SIGNALS_LS_KEY = 'gold_usd_past_signals_v1';
  const PAST_SIGNALS_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

  function pruneOlderSignalsClient(rows, nowMs = Date.now()) {
    if (!Array.isArray(rows)) return [];
    const ext = window.GoldUsdPruneOlderSignals;
    if (ext && typeof ext.pruneExpiredOlderSignals === 'function') {
      return ext.pruneExpiredOlderSignals(rows, nowMs);
    }
    const parseTs = (raw) => {
      if (raw == null) return null;
      if (typeof raw === 'number') return (!Number.isFinite(raw) || raw <= 0) ? null : (raw < 1e12 ? raw * 1000 : raw);
      const p = Date.parse(String(raw));
      return Number.isNaN(p) ? null : p;
    };
    return rows.filter((sig) => {
      if (!sig || typeof sig !== 'object') return false;
      const ts =
        parseTs(sig.closedAt) ??
        parseTs(sig.closed_at) ??
        parseTs(sig.updatedAt) ??
        parseTs(sig.updated_at) ??
        parseTs(sig.createdAt) ??
        parseTs(sig.created_at) ??
        parseTs(sig.opened_at) ??
        parseTs(sig.timestamp);
      return ts === null ? true : nowMs - ts <= PAST_SIGNALS_MAX_AGE_MS;
    });
  }

  function syncPastSignalsStorage(rows) {
    try {
      const pruned = pruneOlderSignalsClient(rows, Date.now());
      localStorage.setItem(PAST_SIGNALS_LS_KEY, JSON.stringify(pruned));
    } catch (_) {}
  }

  function loadAndPruneCachedPastSignals() {
    try {
      const raw = localStorage.getItem(PAST_SIGNALS_LS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const pruned = pruneOlderSignalsClient(parsed, Date.now());
      if (pruned.length < parsed.length) {
        localStorage.setItem(PAST_SIGNALS_LS_KEY, JSON.stringify(pruned));
      }
      return pruned;
    } catch (_) {
      return [];
    }
  }

  function renderEmptyHistoryState(activeSource = 'SMC_ENGINE', message = null) {
    const banner = document.getElementById('history-status-banner');
    if (banner && message) {
      banner.style.display = 'block';
      banner.innerHTML = `<div class="bot-history-notice"><strong>${escapeHtml(activeSource)} Signal History Ready</strong> — ${escapeHtml(message)}</div>`;
    }
    if (historyBody) {
      historyBody.innerHTML = `
        <tr>
          <td colspan="14" style="text-align:center;color:var(--text-dim);padding:20px;">
            0 closed ${escapeHtml(activeSource)} trades in the past 48 hours.
          </td>
        </tr>
      `;
    }
  }

  function runLiveHistoryPruneCycle() {
    if (!Array.isArray(state.botHistory) || state.botHistory.length === 0) {
      loadAndPruneCachedPastSignals();
      return;
    }
    const fresh = pruneOlderSignalsClient(state.botHistory, Date.now());
    if (fresh.length < state.botHistory.length) {
      state.botHistory = fresh;
      syncPastSignalsStorage(fresh);
      if (fresh.length === 0) {
        lastBotHistoryRows = [];
        renderEmptyHistoryState('SMC_ENGINE');
      } else {
        renderBotHistoryRows(fresh);
      }
    }
  }

  function startHistoryPruneLoop() {
    if (historyPruneTimerId) clearInterval(historyPruneTimerId);
    loadAndPruneCachedPastSignals();
    historyPruneTimerId = setInterval(() => {
      runLiveHistoryPruneCycle();
      pruneAndRefreshUserPositionsClock();
    }, 60_000);
  }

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

    const rawHistory = Array.isArray(data.history) ? data.history : [];
    state.botHistory = pruneOlderSignalsClient(rawHistory, Date.now());
    syncPastSignalsStorage(state.botHistory);
    state.botMetrics = data.metrics || null;
    updateHistoryKPIs(state.botMetrics);

    if (state.botHistory.length === 0) {
      const setupHint = !data.supabase_configured
        ? 'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Netlify Environment Variables to track & resolve live SMC_ENGINE trades automatically.'
        : (data.message || 'No closed signals recorded within the past 48 hours.');
      renderEmptyHistoryState(activeSource, setupHint);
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
    lastBotHistoryRows = Array.isArray(rows) ? rows : [];
    const shortTz = tzApi ? tzApi.getShortTzName(state.timezone) : 'UTC';
    const thOpen = document.getElementById('th-open-tz');
    const thClose = document.getElementById('th-close-tz');
    const subFmt = `YYYY-MM-DD ${state.use24h ? 'HH:MM' : 'hh:mm'} ${shortTz}`;
    if (thOpen) thOpen.textContent = subFmt;
    if (thClose) thClose.textContent = subFmt;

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
        <td class="font-mono ts-cell" title="${escapeHtml(formatTzTooltip(item.opened_at))}">${escapeHtml(formatUtcTimestamp(item.opened_at))}</td>
        <td class="font-mono ts-cell ${isOpen ? 'text-gold' : ''}" title="${escapeHtml(item.closed_at ? formatTzTooltip(item.closed_at) : '')}">${item.closed_at ? escapeHtml(formatUtcTimestamp(item.closed_at)) : (isOpen ? 'OPEN' : '—')}</td>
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
      localization: {
        timeFormatter: (unixSec) => (tzApi && typeof unixSec === 'number'
          ? tzApi.formatLocalTimestamp(new Date(unixSec * 1000), state.timezone, state.use24h)
          : String(unixSec)),
      },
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
    renderUserPositionsOnLwChart();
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
      updateHeaderClockUI();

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

  function getPlaybookChecklistChecked(pbId, idx) {
    return Boolean(state.playbookChecklistState?.[pbId]?.[idx]);
  }

  function countPlaybookChecklistDone(pb) {
    const total = pb.preTradeChecklist?.length || 0;
    let done = 0;
    for (let i = 0; i < total; i += 1) {
      if (getPlaybookChecklistChecked(pb.id, i)) done += 1;
    }
    return { done, total };
  }

  function renderDrawerCalibrationStats(pb, tf) {
    const normTf = VALID_TFS.includes(String(tf || '').toUpperCase()) ? String(tf).toUpperCase() : (state.timeframe || DEFAULT_TF);
    state.playbookCalTf = normTf;
    const cal = pb.timeframeCalibration?.[normTf] || pb.timeframeCalibration?.[DEFAULT_TF];

    document.querySelectorAll('#pb-drawer-tfs .pb-cal-tf-btn').forEach((btn) => {
      const active = btn.getAttribute('data-cal-tf') === normTf;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const setEl = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    if (cal) {
      setEl('pb-cal-bias', cal.htfBias);
      setEl('pb-cal-sl', cal.typicalSlUsd);
      setEl('pb-cal-hold', cal.holdWindow);
      setEl('pb-cal-tp1', `1:${Number(cal.sampleTp1Multiple).toFixed(1)} (${formatPrice(cal.sampleSlDistance)} SL)`);
    }
  }

  function renderDrawerChecklist(pb) {
    const listEl = document.getElementById('pb-drawer-checklist');
    const scoreEl = document.getElementById('pb-checklist-score');
    const { done, total } = countPlaybookChecklistDone(pb);

    if (scoreEl) {
      scoreEl.textContent = `${done} / ${total} Ready`;
      scoreEl.className = `badge-tag font-mono ${done === total && total > 0 ? 'calc-status-buy' : ''}`;
    }

    if (!listEl) return;
    listEl.innerHTML = (pb.preTradeChecklist || []).map((item, idx) => {
      const checked = getPlaybookChecklistChecked(pb.id, idx);
      return `
        <label class="pb-check-item ${checked ? 'is-checked' : ''}">
          <input type="checkbox" class="pb-check-input" data-pb-id="${escapeHtml(pb.id)}" data-check-idx="${idx}" ${checked ? 'checked' : ''} />
          <span>${escapeHtml(item)}</span>
        </label>
      `;
    }).join('');

    listEl.querySelectorAll('.pb-check-input').forEach((inp) => {
      inp.addEventListener('change', () => {
        const idx = Number(inp.getAttribute('data-check-idx'));
        if (!state.playbookChecklistState[pb.id]) state.playbookChecklistState[pb.id] = {};
        state.playbookChecklistState[pb.id][idx] = inp.checked;
        renderDrawerChecklist(pb);
        renderGoldPlaybooks();
      });
    });
  }

  function openPlaybookDrawer(playbookId, tf = state.timeframe) {
    const pb = getPlaybookById(playbookId);
    const backdrop = document.getElementById('playbook-drawer-backdrop');
    if (!pb || !backdrop) return;

    state.activePlaybookId = pb.id;
    const setEl = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    const badgesEl = document.getElementById('pb-drawer-badges');
    if (badgesEl) {
      badgesEl.innerHTML = [
        `<span class="pb-cat-pill pb-cat-${escapeHtml(pb.category.toLowerCase())}">${escapeHtml(pb.category.replace('_', ' '))}</span>`,
        `<span class="pb-regime-pill">${escapeHtml(pb.regime.replace('_', ' '))}</span>`,
        `<span class="pb-rr-pill font-mono">${escapeHtml(pb.targetRR)}</span>`,
        `<span class="pb-profile-pill">${escapeHtml(pb.winRateProfile)}</span>`,
      ].join('');
    }

    setEl('pb-drawer-title', pb.name);
    setEl('pb-drawer-subtitle', pb.subtitle);
    setEl('pb-drawer-edge', pb.edgeSummary);
    setEl('pb-drawer-utc', formatPlaybookLocalSessions(pb));
    setEl('pb-drawer-est', pb.killzoneEST);
    setEl('pb-drawer-avoid', pb.avoidConditions);
    setEl('pb-drawer-entry', pb.entryTrigger);
    setEl('pb-drawer-sl-rule', pb.stopLossRule);
    setEl('pb-drawer-tp-rule', pb.takeProfitRule);
    setEl('pb-drawer-invalidation', pb.invalidationRule);

    const tfsEl = document.getElementById('pb-drawer-tfs');
    if (tfsEl) {
      tfsEl.innerHTML = VALID_TFS.map((t) => `<button type="button" class="strat-tf pb-cal-tf-btn" data-cal-tf="${t}">${t}</button>`).join('');
      tfsEl.querySelectorAll('.pb-cal-tf-btn').forEach((btn) => {
        btn.addEventListener('click', () => renderDrawerCalibrationStats(pb, btn.getAttribute('data-cal-tf')));
      });
    }
    renderDrawerCalibrationStats(pb, tf);

    const seqEl = document.getElementById('pb-drawer-sequence');
    if (seqEl) {
      seqEl.innerHTML = (pb.executionSequence || []).map((step) => `<li>${escapeHtml(step)}</li>`).join('');
    }

    renderDrawerChecklist(pb);

    backdrop.style.display = 'flex';
    backdrop.setAttribute('aria-hidden', 'false');
    if (window.lucide) window.lucide.createIcons();
  }

  function closePlaybookDrawer() {
    const backdrop = document.getElementById('playbook-drawer-backdrop');
    if (!backdrop) return;
    backdrop.style.display = 'none';
    backdrop.setAttribute('aria-hidden', 'true');
  }

  function sendPlaybookToRiskCalc(playbookId, tf = state.timeframe) {
    const pb = getPlaybookById(playbookId);
    const normTf = VALID_TFS.includes(String(tf || '').toUpperCase()) ? String(tf).toUpperCase() : DEFAULT_TF;
    const cal = pb.timeframeCalibration?.[normTf] || pb.timeframeCalibration?.[DEFAULT_TF];
    closePlaybookDrawer();
    switchTab('calculator', true);
    if (typeof window.__manusLoadPlaybookCalc === 'function') {
      window.__manusLoadPlaybookCalc({ playbook: pb, cal, tf: normTf });
    }
  }

  function renderGoldPlaybooks() {
    const tf = state.timeframe || DEFAULT_TF;
    const mode = String(state.strategyFilter || 'ALL').toUpperCase();
    const signalMatchCounts = {};
    (state.allSignals || []).forEach((s) => {
      const k = s.strategyKey || resolveGoldStrategyKey(s.strategy, s.createdAt);
      signalMatchCounts[k] = (signalMatchCounts[k] || 0) + 1;
    });

    const filteredPlaybooks = mode === 'ALL' || mode === 'TF_MATCH'
      ? GOLD_PLAYBOOKS
      : GOLD_PLAYBOOKS.filter((pb) => pb.category === mode);

    const gridEl = document.getElementById('strategy-lib-grid');
    if (gridEl) {
      gridEl.innerHTML = filteredPlaybooks.map((pb, idx) => {
        const cal = pb.timeframeCalibration?.[tf] || pb.timeframeCalibration?.[DEFAULT_TF];
        const { done, total } = countPlaybookChecklistDone(pb);
        const matchCount = signalMatchCounts[pb.id] || 0;
        const pillsHtml = (pb.badgeTags || []).slice(0, 3).map((tag) => `<span class="pb-tag-pill">${escapeHtml(tag)}</span>`).join('');
        const tfBtnsHtml = VALID_TFS.map((t) => `<button type="button" class="strat-tf strat-tf-btn ${t === tf ? 'active' : ''}" data-tf="${t}" aria-pressed="${t === tf ? 'true' : 'false'}">${t}</button>`).join('');

        return `
          <article class="strategy-lib-card pb-card" data-playbook-id="${escapeHtml(pb.id)}" data-strat-cats="${escapeHtml(pb.category)}">
            <div class="strat-header pb-card-head">
              <div class="pb-index-badge font-mono">0${idx + 1}</div>
              <div class="strat-title-group">
                <div class="pb-top-meta">
                  <span class="pb-cat-pill pb-cat-${escapeHtml(pb.category.toLowerCase())}">${escapeHtml(pb.category.replace('_', ' '))}</span>
                  <span class="pb-regime-pill">${escapeHtml(pb.regime.replace('_', ' '))}</span>
                  <span class="pb-profile-pill">${escapeHtml(pb.winRateProfile)}</span>
                </div>
                <div class="strat-name">${escapeHtml(pb.name)}</div>
                <div class="strat-source">${escapeHtml(pb.subtitle)}</div>
              </div>
            </div>

            <div class="pb-card-tags-row">
              <div class="pb-tags-list">${pillsHtml}</div>
              <span class="pb-rr-pill font-mono">RR ${escapeHtml(pb.targetRR)}</span>
            </div>

            <p class="pb-edge-line">${escapeHtml(pb.edgeSummary)}</p>

            <div class="pb-card-cal-strip">
              <div class="pb-cal-cell">
                <span>${escapeHtml(tf)} Bias</span>
                <strong>${escapeHtml(cal.htfBias)}</strong>
              </div>
              <div class="pb-cal-cell">
                <span>Typical SL</span>
                <strong class="font-mono text-ruby">${escapeHtml(cal.typicalSlUsd)}</strong>
              </div>
              <div class="pb-cal-cell">
                <span>Hold Window</span>
                <strong class="font-mono text-gold">${escapeHtml(cal.holdWindow)}</strong>
              </div>
              <div class="pb-cal-cell">
                <span>Live Matches</span>
                <strong class="font-mono ${matchCount > 0 ? 'text-emerald' : ''}">${matchCount} Setup${matchCount === 1 ? '' : 's'}</strong>
              </div>
            </div>

            <div class="pb-card-session-row">
              <span><strong>Local Windows:</strong> ${escapeHtml(formatPlaybookLocalSessions(pb))}</span>
              <span><strong>Gate:</strong> <em class="font-mono">${done}/${total} Checked</em></span>
            </div>

            <div class="strat-tf-tags pb-tf-switcher-row">${tfBtnsHtml}</div>

            <div class="strat-card-footer">
              <button type="button" class="btn btn-outline btn-xs pb-open-drawer-btn" data-playbook-id="${escapeHtml(pb.id)}">
                <i data-lucide="list-checks"></i> Inspect &amp; Checklist
              </button>
              <div class="strat-card-actions">
                <button type="button" class="btn btn-outline btn-xs strat-apply-term" data-playbook-id="${escapeHtml(pb.id)}" data-pref-tf="${escapeHtml(tf)}">Scan Signals</button>
                <button type="button" class="btn btn-gold btn-xs strat-send-calc" data-playbook-id="${escapeHtml(pb.id)}" data-pref-tf="${escapeHtml(tf)}">Size (${escapeHtml(formatPrice(cal.sampleSlDistance))} SL)</button>
              </div>
            </div>
          </article>
        `;
      }).join('');

      bindPlaybookContainerEvents(gridEl);
    }

    // Mirror all 6 Gold-Native Playbooks inside #blueprint?tf=M5 interactive matrix
    const bpMatrixEl = document.getElementById('bp-strategy-matrix');
    if (bpMatrixEl) {
      bpMatrixEl.innerHTML = GOLD_PLAYBOOKS.map((pb, idx) => {
        const cal = pb.timeframeCalibration?.[tf] || pb.timeframeCalibration?.[DEFAULT_TF];
        const matchCount = signalMatchCounts[pb.id] || 0;
        const { done, total } = countPlaybookChecklistDone(pb);
        return `
          <div class="bp-strat-chip bp-playbook-card" data-playbook-id="${escapeHtml(pb.id)}">
            <div class="bp-chip-top">
              <span class="bp-strat-title text-gold font-mono">0${idx + 1} • ${escapeHtml(pb.shortName)}</span>
              <span class="pb-cat-pill pb-cat-${escapeHtml(pb.category.toLowerCase())}">${escapeHtml(pb.category.replace('_', ' '))}</span>
            </div>
            <span class="bp-strat-desc">${escapeHtml(pb.edgeSummary)}</span>
            <div class="bp-chip-stats font-mono">
              <span>${escapeHtml(tf)} SL: <strong>${escapeHtml(cal.typicalSlUsd)}</strong></span>
              <span>RR: <strong>${escapeHtml(pb.targetRR)}</strong></span>
              <span>Gate: <strong>${done}/${total}</strong></span>
              <span>Signals: <strong>${matchCount}</strong></span>
            </div>
            <div class="bp-chip-actions">
              <button type="button" class="btn btn-outline btn-xs pb-open-drawer-btn" data-playbook-id="${escapeHtml(pb.id)}">Playbook &amp; Checklist</button>
              <button type="button" class="btn btn-gold btn-xs strat-send-calc" data-playbook-id="${escapeHtml(pb.id)}" data-pref-tf="${escapeHtml(tf)}">Size SL</button>
            </div>
          </div>
        `;
      }).join('');

      bindPlaybookContainerEvents(bpMatrixEl);
    }

    if (window.lucide) window.lucide.createIcons();
  }

  function bindPlaybookContainerEvents(rootEl) {
    if (!rootEl) return;

    rootEl.querySelectorAll('.strat-tf-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const tf = btn.getAttribute('data-tf');
        if (tf) setTimeframe(tf, true, true);
      });
    });

    rootEl.querySelectorAll('.pb-open-drawer-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pbId = btn.getAttribute('data-playbook-id');
        if (pbId) openPlaybookDrawer(pbId, state.timeframe);
      });
    });

    rootEl.querySelectorAll('.strat-apply-term').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pbId = btn.getAttribute('data-playbook-id') || null;
        const prefTf = btn.getAttribute('data-pref-tf') || state.timeframe;
        state.feedStrategyFilter = pbId;
        switchTab('terminal', true);
        if (prefTf !== state.timeframe) {
          setTimeframe(prefTf, true, true);
        } else {
          renderSignalFeed();
        }
        setTimeout(() => {
          const feedEl = document.getElementById('live-signals-section');
          if (feedEl) feedEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      });
    });

    rootEl.querySelectorAll('.strat-send-calc').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const pbId = btn.getAttribute('data-playbook-id');
        const prefTf = btn.getAttribute('data-pref-tf') || state.timeframe;
        if (pbId) sendPlaybookToRiskCalc(pbId, prefTf);
      });
    });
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

    const tz = state.timezone || 'Etc/UTC';
    const jumpBp = document.getElementById('btn-jump-blueprint');
    if (jumpBp) jumpBp.setAttribute('href', buildCanonicalHash({ route: 'blueprint', tf, tz }));
    const bpStrat = document.getElementById('btn-bp-open-strategies');
    if (bpStrat) bpStrat.setAttribute('href', buildCanonicalHash({ route: 'strategies', tf, tz }));
    const bpCalc = document.getElementById('btn-bp-open-calc');
    if (bpCalc) bpCalc.setAttribute('href', buildCanonicalHash({ route: 'risk', tf, tz }));

    document.querySelectorAll('#strat-cat-filters [data-strat-filter]').forEach((btn) => {
      const active = btn.getAttribute('data-strat-filter') === (state.strategyFilter || 'ALL');
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    renderGoldPlaybooks();
    updateSilverBulletWindows();
  }

  function applyStrategyFilter(filterMode = 'ALL') {
    const mode = String(filterMode || 'ALL').toUpperCase();
    state.strategyFilter = mode;
    syncStrategiesAndBlueprintView();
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
      const newHash = buildCanonicalHash({ route: target });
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
    } else if (target === 'paper-fund') {
      renderPaperFundPage();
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

    // 6. Sync URL hash (`#<tab>?tf=<TF>&tz=<IANA>`)
    if (updateUrl) {
      const newHash = buildCanonicalHash({ tf });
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
    const prevTz = state.timezone;

    if (parsed.tzWasValid && parsed.tz) {
      state.timezone = parsed.tz;
      state.tzMode = 'url';
      state.needsIpAdopt = false;
    }

    switchTab(parsed.route, false);

    // Explicitly prefer valid hash ?tf=, otherwise fallback M5; preserve &tz=<IANA>
    const targetTf = parsed.tfWasValid ? parsed.tf : DEFAULT_TF;
    const hashRoute = ROUTE_ALIASES[parsed.requestedRoute] ? parsed.requestedRoute : parsed.route;
    const pbParam = parsed.params.get('playbook');
    const canonicalHash = buildCanonicalHash({
      route: hashRoute,
      tf: targetTf,
      tz: state.timezone,
      playbook: pbParam,
    });
    if (window.location.hash !== canonicalHash) {
      history.replaceState(null, '', canonicalHash);
    }

    const shouldFetch = Boolean(fetchImmediately && targetTf !== prevTf);
    setTimeframe(targetTf, false, shouldFetch);

    if (state.timezone !== prevTz) {
      applyTimezoneChange(state.timezone, {
        mode: parsed.tzWasValid ? 'url' : state.tzMode,
        updateUrl: false,
        updateTV: fetchImmediately,
        persist: false,
      });
    } else {
      updateHeaderClockUI();
      updateSilverBulletWindows();
    }

    if (pbParam && GOLD_PLAYBOOKS.some((p) => p.id === pbParam)) {
      openPlaybookDrawer(pbParam, targetTf);
    }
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
     13. KILLZONE, SILVER BULLET, AMD, NEWS & HEADER TIMEZONE ENGINE
     ======================================================================== */
  function buildUpcomingNewsSchedule() {
    const now = Date.now();
    const resolveNyRelease = (nyHour, nyMin, fallbackUtcHour, minOffsetDays = 0) => {
      if (tzApi) return tzApi.nextNyWallClockDate(nyHour, nyMin, minOffsetDays, new Date(now));
      const d = new Date(now + minOffsetDays * 86_400_000);
      d.setUTCHours(fallbackUtcHour, 30, 0, 0);
      if (d.getTime() <= now + 300_000) d.setUTCDate(d.getUTCDate() + 1);
      return d;
    };
    const templates = [
      { name: 'US Core PCE / Macro Release', folder: 'red', impactPct: 88, volPips: '70-130', bias: 'Event-Driven', confClass: 'news-conf-high', conf: 'HIGH', dt: resolveNyRelease(8, 30, 13, 0), histConf: 'HIGH — Volatility spike expected on 08:30 NY release' },
      { name: 'US Initial Jobless Claims', folder: 'orange', impactPct: 68, volPips: '40-75', bias: 'Data-Dependent', confClass: 'news-conf-med', conf: 'MEDIUM', dt: resolveNyRelease(8, 30, 13, 1), histConf: 'MEDIUM — USD reaction on surprise' },
      { name: 'US ISM Manufacturing / Services PMI', folder: 'red', impactPct: 82, volPips: '60-110', bias: 'Data-Dependent', confClass: 'news-conf-high', conf: 'HIGH', dt: resolveNyRelease(10, 0, 15, 2), histConf: 'HIGH — Strong correlation with DXY & 10Y yields' },
      { name: 'US Non-Farm Payrolls (NFP Window)', folder: 'red', impactPct: 95, volPips: '120-250', bias: 'High Two-Way Vol', confClass: 'news-conf-high', conf: 'HIGH', dt: resolveNyRelease(8, 30, 13, 4), histConf: 'HIGH — Reduce size before 08:30 NY print' },
      { name: 'FOMC Rate / Minutes Window', folder: 'red', impactPct: 92, volPips: '100-180', bias: 'Yield-Sensitive', confClass: 'news-conf-high', conf: 'HIGH', dt: resolveNyRelease(14, 0, 19, 6), histConf: 'HIGH — Watch real yield & DXY reaction' },
    ];
    return templates
      .map((t) => ({
        ...t,
        iso: t.dt.toISOString(),
        time: formatLocalTimestamp(t.dt.toISOString()),
        targetMs: t.dt.getTime(),
        hoursUntil: Math.max(0, (t.dt.getTime() - now) / 3_600_000),
      }))
      .sort((a, b) => a.targetMs - b.targetMs);
  }

  function formatCountdown(totalSeconds) {
    if (totalSeconds <= 0) return '00:00:00';
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function updateKillzoneDisplay() {
    const nowDate = new Date();
    const nowMs = nowDate.getTime();
    const shortTz = tzApi ? tzApi.getShortTzName(state.timezone, nowDate) : 'UTC';

    const headerTitleEl = document.getElementById('kz-header-title');
    if (headerTitleEl) headerTitleEl.textContent = `Killzone Sessions (${shortTz})`;
    const kzTzBadge = document.getElementById('kz-tz-badge');
    if (kzTzBadge) kzTzBadge.textContent = shortTz;

    const getEpochPair = (srcTz, sh, sm, eh, em) => {
      if (tzApi) {
        return {
          startMs: tzApi.wallClockToUtcDate(srcTz, sh, sm, nowDate).getTime(),
          endMs: tzApi.wallClockToUtcDate(srcTz, eh, em, nowDate).getTime(),
          rangeText: tzApi.formatWallClockWindowInLocalTz(srcTz, sh, sm, eh, em, state.timezone, state.use24h, nowDate),
        };
      }
      const d = new Date(nowDate);
      const s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), sh, sm, 0);
      const e = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), eh, em, 0);
      return { startMs: s, endMs: e, rangeText: `${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}–${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')} UTC` };
    };

    const asia = getEpochPair('Asia/Tokyo', 9, 0, 17, 0);
    const london = getEpochPair('Europe/London', 8, 0, 11, 0);
    const ny = getEpochPair('America/New_York', 8, 0, 11, 0);

    const asiaRangeEl = document.getElementById('kz-asia-range');
    if (asiaRangeEl) asiaRangeEl.textContent = asia.rangeText;
    const ldnRangeEl = document.getElementById('kz-london-range');
    if (ldnRangeEl) ldnRangeEl.textContent = london.rangeText;
    const nyRangeEl = document.getElementById('kz-ny-range');
    if (nyRangeEl) nyRangeEl.textContent = ny.rangeText;

    const updateSess = (elId, chipId, countId, labelId, sess, activeLbl, doneLbl) => {
      const box = document.getElementById(elId);
      const chip = document.getElementById(chipId);
      const count = document.getElementById(countId);
      const label = document.getElementById(labelId);
      if (nowMs >= sess.startMs && nowMs < sess.endMs) {
        if (count) count.textContent = formatCountdown(Math.round((sess.endMs - nowMs) / 1000));
        if (label) label.textContent = activeLbl;
        if (chip) { chip.textContent = 'ACTIVE'; chip.className = 'kz-status-chip kz-chip-active'; }
        if (box) box.classList.add('kz-active');
      } else if (nowMs < sess.startMs) {
        if (count) count.textContent = formatCountdown(Math.round((sess.startMs - nowMs) / 1000));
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

    updateSess('kz-london', 'kz-london-chip', 'kz-london-countdown', 'kz-london-label', london, 'ACTIVE — CLOSES IN', 'MANIPULATION PHASE DONE');
    updateSess('kz-ny', 'kz-ny-chip', 'kz-ny-countdown', 'kz-ny-label', ny, 'ACTIVE — CLOSES IN', 'DISTRIBUTION PHASE DONE');

    const asiaChip = document.getElementById('kz-asia-chip');
    if (asiaChip) {
      const asiaActive = nowMs >= asia.startMs && nowMs < asia.endMs;
      asiaChip.textContent = asiaActive ? 'ACTIVE' : 'CLOSED';
      asiaChip.className = `kz-status-chip ${asiaActive ? 'kz-chip-active' : 'kz-chip-done'}`;
    }

    const tteEl = document.getElementById('tte-display');
    const heroTTEEl = document.getElementById('hero-tte');
    if (tteEl) {
      let tte = 'Off-Killzone — Monitoring Next Session';
      if (nowMs >= london.startMs && nowMs < london.endMs) tte = 'London Killzone LIVE (~15m window)';
      else if (nowMs >= ny.startMs && nowMs < ny.endMs) tte = 'NY Killzone LIVE (~20m window)';
      else if (nowMs < london.startMs) tte = `~${Math.round((london.startMs - nowMs) / 60_000)}m to London Open`;
      else if (nowMs < ny.startMs) tte = `~${Math.round((ny.startMs - nowMs) / 60_000)}m to NY Open`;
      else tte = 'Post-NY Session — Preparing Asia Open';
      tteEl.textContent = tte;
      if (heroTTEEl) heroTTEEl.textContent = tte;
    }

    updateSilverBulletTicker();
  }

  function initKillzoneTimer() {
    updateKillzoneDisplay();
    setInterval(updateKillzoneDisplay, 1000);
  }

  function getSBStatus(nowDate = new Date()) {
    const nyMin = tzApi
      ? tzApi.getWallClockParts('America/New_York', nowDate).minutesOfDay
      : (((nowDate.getUTCHours() - 5 + 24) % 24) * 60 + nowDate.getUTCMinutes());
    const windows = [
      { id: 0, start: 180, end: 240, label: '03–04 NY' },
      { id: 1, start: 600, end: 660, label: '10–11 NY' },
      { id: 2, start: 840, end: 900, label: '14–15 NY' },
    ];
    for (const w of windows) {
      if (nyMin >= w.start && nyMin < w.end) {
        return { window: w.id, active: true, minsLeft: w.end - nyMin };
      }
    }
    const nextWin = windows.find((w) => nyMin < w.start);
    if (nextWin) {
      return { window: nextWin.id, active: false, minsTo: nextWin.start - nyMin, pastWindows: windows.filter((w) => nyMin >= w.end).map((w) => w.id) };
    }
    return { window: 0, active: false, minsTo: (1440 - nyMin) + windows[0].start, pastWindows: [0, 1, 2] };
  }

  function updateSilverBulletWindows() {
    const nowDate = new Date();
    const sb = getSBStatus(nowDate);
    const shortTz = tzApi ? tzApi.getShortTzName(state.timezone, nowDate) : 'UTC';

    const local0 = tzApi ? tzApi.formatNyWindowInLocalTz(3, 0, 4, 0, state.timezone, state.use24h, nowDate) : '03:00–04:00 NY';
    const local1 = tzApi ? tzApi.formatNyWindowInLocalTz(10, 0, 11, 0, state.timezone, state.use24h, nowDate) : '10:00–11:00 NY';
    const local2 = tzApi ? tzApi.formatNyWindowInLocalTz(14, 0, 15, 0, state.timezone, state.use24h, nowDate) : '14:00–15:00 NY';

    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };
    setTxt('sb-w0-lbl', `${local0} (03–04 NY)`);
    setTxt('sb-w1-lbl', `${local1} (10–11 NY)`);
    setTxt('sb-w2-lbl', `${local2} (14–15 NY)`);
    setTxt('bp-kz-tz', `${state.timezone} • ${shortTz}`);
    setTxt('bp-sb-0', `LDN: ${local0} (03:00–04:00 NY)`);
    setTxt('bp-sb-1', `AM: ${local1} (10:00–11:00 NY)`);
    setTxt('bp-sb-2', `PM: ${local2} (14:00–15:00 NY)`);

    [0, 1, 2].forEach((idx) => {
      const wEl = document.getElementById(`sb-window-${idx}`);
      const chipEl = document.getElementById(`sb-chip-${idx}`);
      const isAct = sb.active && sb.window === idx;
      const isDone = !isAct && Array.isArray(sb.pastWindows) && sb.pastWindows.includes(idx);
      if (wEl) wEl.classList.toggle('sb-active', isAct);
      if (chipEl) {
        if (isAct) {
          chipEl.textContent = `LIVE ${sb.minsLeft}m`;
          chipEl.className = 'sb-status sb-status-active';
        } else {
          chipEl.textContent = isDone ? 'DONE' : 'WAITING';
          chipEl.className = 'sb-status sb-status-waiting';
        }
      }
    });

    const overallStatus = document.getElementById('sb-overall-status');
    if (overallStatus) {
      if (sb.active) overallStatus.innerHTML = `<i data-lucide="zap"></i> WINDOW ${sb.window + 1} ACTIVE (${sb.minsLeft}m left)`;
      else overallStatus.innerHTML = `<i data-lucide="clock"></i> Next Window in ~${sb.minsTo || '?'}m`;
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function updateSilverBulletTicker() {
    const sb = getSBStatus(new Date());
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
      const el = document.getElementById('amd-current-phase');
      if (!el) return;
      const sess = computeUtcMarketSession();
      if (sess.label === 'ASIAN') el.textContent = 'Phase: ACCUMULATION (Asia)';
      else if (sess.label === 'LONDON') el.textContent = 'Phase: MANIPULATION (London Sweep)';
      else if (sess.label === 'LDN-NY OVERLAP' || sess.label === 'NEW YORK') el.textContent = 'Phase: DISTRIBUTION (NY Impulse)';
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
    const localTime = ev.iso ? formatLocalTimestamp(ev.iso) : ev.time;
    set('news-next-event-name', ev.name);
    set('news-next-event-time', `In ${ev.hoursUntil.toFixed(1)}h • ${localTime}`);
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
      ev.time = ev.iso ? formatLocalTimestamp(ev.iso) : ev.time;
      const isUpcoming = ev.hoursUntil <= 2;
      const row = document.createElement('div');
      row.className = `news-event-row${isUpcoming ? ' news-upcoming' : ''}`;
      const timeStr = ev.hoursUntil < 1 ? `${Math.round(ev.hoursUntil * 60)}m` : `${ev.hoursUntil.toFixed(1)}h`;
      row.innerHTML = `
        <div>
          <div class="news-time" title="${escapeHtml(formatTzTooltip(ev.iso))}">${escapeHtml(ev.time)}</div>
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
    state.newsEvents = buildUpcomingNewsSchedule();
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
    window.__manusLoadPlaybookCalc = ({ playbook, cal, tf } = {}) => {
      if (!playbook || !cal) return;
      const matchedSig = (state.allSignals || []).find((s) => s.strategyKey === playbook.id && s.timeframe === tf)
        || (state.allSignals || []).find((s) => s.strategyKey === playbook.id);
      const refEntry = Number(matchedSig?.entry || state.goldPrice || state.ohlcHistory?.[state.ohlcHistory.length - 1]?.close || 0);
      const dir = matchedSig ? (matchedSig.direction === 'SELL' ? 'SELL' : 'BUY') : (state.calcDirection || 'BUY');

      setCalcDirection(dir, { mirrorSl: false, recalc: false });

      if (refEntry > 0) {
        const slDist = Number(cal.sampleSlDistance || 5.0);
        const tp1Mult = Number(cal.sampleTp1Multiple || 2.5);
        const slPrice = dir === 'BUY' ? refEntry - slDist : refEntry + slDist;
        const tp1Price = dir === 'BUY' ? refEntry + slDist * tp1Mult : refEntry - slDist * tp1Mult;

        fields.entry.value = refEntry.toFixed(2);
        fields.sl.value = slPrice.toFixed(2);
        if (fields.tp1) fields.tp1.value = tp1Price.toFixed(2);
        if (fields.tp2) fields.tp2.value = '';
        if (fields.tp3) fields.tp3.value = '';
        if (fields.atr && state.indicators?.atr14) fields.atr.value = Number(state.indicators.atr14).toFixed(2);
        state.calcSeeded = true;
        calc();
        showNotification(`Loaded ${playbook.shortName} (${tf}): ${dir} @ ${formatPrice(refEntry)} • $${slDist.toFixed(2)} SL • 1:${tp1Mult} TP1`);
      } else {
        if (fields.atr && state.indicators?.atr14) fields.atr.value = Number(state.indicators.atr14).toFixed(2);
        calc();
        showNotification(`Waiting for live spot — enter Entry manually for ${playbook.shortName} ($${Number(cal.sampleSlDistance).toFixed(2)} SL model)`);
      }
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

    const backdrop = document.getElementById('playbook-drawer-backdrop');
    document.getElementById('btn-close-playbook-drawer')?.addEventListener('click', closePlaybookDrawer);
    backdrop?.addEventListener('click', (e) => {
      if (e.target === backdrop) closePlaybookDrawer();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && backdrop && backdrop.style.display === 'flex') {
        closePlaybookDrawer();
      }
    });

    document.getElementById('btn-drawer-scan-terminal')?.addEventListener('click', () => {
      const pbId = state.activePlaybookId || GOLD_PLAYBOOKS[0].id;
      const targetTf = state.playbookCalTf || state.timeframe;
      state.feedStrategyFilter = pbId;
      closePlaybookDrawer();
      switchTab('terminal', true);
      if (targetTf !== state.timeframe) {
        setTimeframe(targetTf, true, true);
      } else {
        renderSignalFeed();
      }
      setTimeout(() => {
        const feedEl = document.getElementById('live-signals-section');
        if (feedEl) feedEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 80);
    });

    document.getElementById('btn-drawer-send-calc')?.addEventListener('click', () => {
      const pbId = state.activePlaybookId || GOLD_PLAYBOOKS[0].id;
      const targetTf = state.playbookCalTf || state.timeframe;
      sendPlaybookToRiskCalc(pbId, targetTf);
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
      console.warn('[Gold USD] loadDrawingsFromBackend deferred:', err.message);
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
     16D. 48-HOUR USER CHART POSITION PERSISTENCE (/api/user-positions)
     Dual-key Device ID + SHA-256 IP Hash + Optimistic Cache + LW Chart Sync
     ======================================================================== */
  const USER_DEVICE_ID_LS_KEY = 'goldusd_device_id';
  const USER_POSITIONS_CACHE_LS_KEY = 'goldusd_user_positions_cache';
  const USER_POS_RETENTION_MS = 48 * 60 * 60 * 1000;

  function readCookieValue(name) {
    try {
      const m = (document.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
      return m ? decodeURIComponent(m[1]) : null;
    } catch (_) {
      return null;
    }
  }

  function createClientUuid() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (_) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function getOrCreateDeviceId() {
    if (state.userDeviceId && state.userDeviceId.length >= 8) return state.userDeviceId;
    try {
      const fromLs = localStorage.getItem(USER_DEVICE_ID_LS_KEY);
      if (fromLs && fromLs.length >= 8) {
        state.userDeviceId = fromLs;
        return fromLs;
      }
    } catch (_) {}
    const fromCookie = readCookieValue(USER_DEVICE_ID_LS_KEY);
    if (fromCookie && fromCookie.length >= 8) {
      state.userDeviceId = fromCookie;
      try { localStorage.setItem(USER_DEVICE_ID_LS_KEY, fromCookie); } catch (_) {}
      return fromCookie;
    }
    const created = createClientUuid();
    state.userDeviceId = created;
    try { localStorage.setItem(USER_DEVICE_ID_LS_KEY, created); } catch (_) {}
    return created;
  }

  function getClientDeviceId() {
    return getOrCreateDeviceId();
  }

  function mirrorDeviceId(deviceId) {
    if (!deviceId || String(deviceId).length < 8) return;
    state.userDeviceId = String(deviceId);
    try {
      localStorage.setItem(USER_DEVICE_ID_LS_KEY, state.userDeviceId);
    } catch (_) {}
    const badge = document.getElementById('pos-device-badge');
    if (badge) {
      const modeLabel = state.posStorageMode === 'supabase_relational'
        ? 'Supabase SQL'
        : state.posStorageMode === 'supabase_ohlcv_fallback'
          ? 'Supabase Sync'
          : '48h Cache';
      badge.textContent = `Device ${state.userDeviceId.slice(0, 8)} • ${modeLabel}`;
    }
  }

  function pruneUserPositionsByUtcExpiry(list = [], nowMs = Date.now()) {
    if (!Array.isArray(list)) return [];
    return list.filter((p) => {
      if (!p) return false;
      const exp = p.expires_at ? Date.parse(p.expires_at) : (p.opened_at ? Date.parse(p.opened_at) + USER_POS_RETENTION_MS : NaN);
      return Number.isFinite(exp) && exp > nowMs;
    });
  }

  function saveCachedUserPositions(list) {
    const clean = pruneUserPositionsByUtcExpiry(list, Date.now());
    try {
      localStorage.setItem(USER_POSITIONS_CACHE_LS_KEY, JSON.stringify(clean));
    } catch (_) {}
    return clean;
  }

  function loadCachedUserPositions() {
    try {
      const raw = localStorage.getItem(USER_POSITIONS_CACHE_LS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const valid = pruneUserPositionsByUtcExpiry(parsed, Date.now());
      if (valid.length !== (Array.isArray(parsed) ? parsed.length : 0)) {
        saveCachedUserPositions(valid);
      }
      state.userPositions = valid;
      return valid;
    } catch (_) {
      return [];
    }
  }

  function formatRemaining48h(expiresIso, nowMs = Date.now()) {
    const expMs = Date.parse(expiresIso || '');
    if (!Number.isFinite(expMs)) return '48h TTL';
    const remMs = Math.max(0, expMs - nowMs);
    if (remMs <= 60_000) return '< 1m left';
    const totalMin = Math.floor(remMs / 60_000);
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return `${hrs}h ${mins}m left`;
  }

  function computePositionLivePnl(pos, spotPrice = state.goldPrice) {
    const entry = Number(pos.entry_price || 0);
    const sl = pos.stop_loss != null ? Number(pos.stop_loss) : null;
    const lots = Number(pos.lot_size || 0.01) || 0.01;
    const refPrice = Number(spotPrice);
    if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(refPrice) || refPrice <= 0) {
      return { valid: false, pnlUsd: 0, rMult: 0 };
    }
    const isLong = pos.direction === 'LONG';
    const diffUsd = isLong ? (refPrice - entry) : (entry - refPrice);
    const pnlUsd = Number((diffUsd * 100 * lots).toFixed(2));
    const slDist = sl && sl > 0 ? Math.abs(entry - sl) : 0;
    const rMult = slDist > 0 ? Number((diffUsd / slDist).toFixed(2)) : 0;
    return { valid: true, pnlUsd, rMult };
  }

  function renderUserPositionsOnLwChart() {
    const series = state.lwCandleSeries;
    if (!series || !window.LightweightCharts) return;

    (state.lwUserPosLines || []).forEach((line) => {
      try { series.removePriceLine(line); } catch (_) {}
    });
    state.lwUserPosLines = [];

    const openPositions = pruneUserPositionsByUtcExpiry(state.userPositions, Date.now())
      .filter((p) => p.status === 'OPEN');

    openPositions.forEach((p) => {
      const isLong = p.direction === 'LONG';
      const entry = Number(p.entry_price);
      if (Number.isFinite(entry) && entry > 0) {
        state.lwUserPosLines.push(series.createPriceLine({
          price: entry,
          color: isLong ? '#10b981' : '#ef4444',
          lineWidth: 2,
          lineStyle: window.LightweightCharts.LineStyle.Solid,
          axisLabelVisible: true,
          title: `MY ${p.direction} ${formatPrice(entry)}`,
        }));
      }
      const sl = Number(p.stop_loss);
      if (Number.isFinite(sl) && sl > 0) {
        state.lwUserPosLines.push(series.createPriceLine({
          price: sl,
          color: '#f87171',
          lineWidth: 1,
          lineStyle: window.LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true,
          title: `MY SL ${formatPrice(sl)}`,
        }));
      }
      const tp1 = Number(p.tp1);
      if (Number.isFinite(tp1) && tp1 > 0) {
        state.lwUserPosLines.push(series.createPriceLine({
          price: tp1,
          color: '#34d399',
          lineWidth: 1,
          lineStyle: window.LightweightCharts.LineStyle.Dotted,
          axisLabelVisible: true,
          title: `MY TP1 ${formatPrice(tp1)}`,
        }));
      }
    });
  }

  function renderUserPositionsOverlay() {
    const nowMs = Date.now();
    const activeAll = pruneUserPositionsByUtcExpiry(state.userPositions, nowMs);
    const openPositions = activeAll.filter((p) => p.status === 'OPEN');

    const activeCntEl = document.getElementById('tv-pos-active-count');
    if (activeCntEl) activeCntEl.textContent = String(openPositions.length);

    const activeListEl = document.getElementById('tv-pos-active-list');
    if (activeListEl) {
      if (openPositions.length === 0) {
        activeListEl.innerHTML = '<span class="tv-pos-empty font-mono">No open chart positions. Click &quot;▲ Long / ▼ Short&quot; on any signal or above to track with 48h Supabase persistence.</span>';
      } else {
        activeListEl.innerHTML = openPositions.map((p) => {
          const isLong = p.direction === 'LONG';
          const pnl = computePositionLivePnl(p);
          const pnlCls = pnl.pnlUsd >= 0 ? 'text-emerald' : 'text-ruby';
          const pnlText = pnl.valid
            ? `${pnl.pnlUsd >= 0 ? '+' : ''}$${pnl.pnlUsd.toFixed(2)} (${pnl.rMult >= 0 ? '+' : ''}${pnl.rMult.toFixed(2)}R)`
            : 'Syncing spot...';
          const remStr = formatRemaining48h(p.expires_at, nowMs);
          return `
            <div class="tv-pos-pill ${isLong ? 'is-long' : 'is-short'} font-mono">
              <span class="tv-pos-dir">${escapeHtml(p.direction)}</span>
              <span>${escapeHtml(p.symbol || 'XAU/USD')} ${escapeHtml(p.timeframe || 'M5')}</span>
              <span class="tv-pos-levels">Entry ${formatPrice(p.entry_price)}${p.stop_loss ? ` • SL ${formatPrice(p.stop_loss)}` : ''}${p.tp1 ? ` • TP1 ${formatPrice(p.tp1)}` : ''}</span>
              <span class="tv-pos-pnl ${pnlCls}">${escapeHtml(pnlText)}</span>
              <span class="tv-pos-ttl">${escapeHtml(remStr)}</span>
              <button type="button" class="tv-pos-act-btn" data-pos-close="${escapeHtml(p.id)}" title="Close Position (Keep in 48h History)">Close</button>
              <button type="button" class="tv-pos-act-btn is-del" data-pos-del="${escapeHtml(p.id)}" title="Remove Position">✕</button>
            </div>
          `;
        }).join('');
      }
    }

    const histCntEl = document.getElementById('pos-history-count');
    if (histCntEl) histCntEl.textContent = String(activeAll.length);

    const histListEl = document.getElementById('pos-history-list');
    if (histListEl) {
      if (activeAll.length === 0) {
        histListEl.innerHTML = '<div class="pf-empty-note">No chart positions placed in the last 48 hours.</div>';
      } else {
        histListEl.innerHTML = activeAll.map((p) => {
          const isOpen = p.status === 'OPEN';
          const isLong = p.direction === 'LONG';
          const pnl = isOpen ? computePositionLivePnl(p) : { valid: false, pnlUsd: 0, rMult: 0 };
          const timeLocal = formatLocalTimestamp(p.opened_at);
          const timeTip = formatTzTooltip(p.opened_at);
          const remStr = formatRemaining48h(p.expires_at, nowMs);
          return `
            <div class="pos-hist-row ${isOpen ? 'is-open' : ''} font-mono">
              <div>
                <span class="${isLong ? 'text-emerald' : 'text-ruby'}" style="font-weight:800;">${escapeHtml(p.direction)}</span>
                <strong>${escapeHtml(p.symbol || 'XAU/USD')}</strong>
                <span class="badge-tag">${escapeHtml(p.timeframe || 'M5')}</span>
                ${p.strategy_name ? `<span style="color:var(--text-dim);">• ${escapeHtml(p.strategy_name)}</span>` : ''}
                <span title="${escapeHtml(timeTip)}" style="color:var(--text-dim);margin-left:6px;">${escapeHtml(timeLocal)}</span>
              </div>
              <div style="display:flex;align-items:center;flex-wrap:wrap;gap:8px;">
                <span>Entry ${formatPrice(p.entry_price)}${p.stop_loss ? ` / SL ${formatPrice(p.stop_loss)}` : ''}${p.tp1 ? ` / TP1 ${formatPrice(p.tp1)}` : ''}</span>
                ${isOpen && pnl.valid ? `<span class="${pnl.pnlUsd >= 0 ? 'text-emerald' : 'text-ruby'}">${pnl.pnlUsd >= 0 ? '+' : ''}$${pnl.pnlUsd.toFixed(2)} (${pnl.rMult >= 0 ? '+' : ''}${pnl.rMult.toFixed(2)}R)</span>` : ''}
                <span class="badge-tag">${escapeHtml(p.status)}</span>
                <span class="tv-pos-ttl" title="Remaining until automatic 48h UTC Supabase deletion">${escapeHtml(remStr)}</span>
                ${isOpen ? `<button type="button" class="tv-pos-act-btn" data-pos-close="${escapeHtml(p.id)}">Close</button>` : ''}
                <button type="button" class="tv-pos-act-btn is-del" data-pos-del="${escapeHtml(p.id)}">Remove</button>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    document.querySelectorAll('[data-pos-close]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-pos-close');
        if (id) closeUserPosition(id);
      });
    });
    document.querySelectorAll('[data-pos-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-pos-del');
        if (id) deleteUserPosition(id);
      });
    });

    if (state.userDeviceId) mirrorDeviceId(state.userDeviceId);
    renderUserPositionsOnLwChart();
  }

  function pruneAndRefreshUserPositionsClock() {
    const beforeLen = state.userPositions.length;
    const fresh = pruneUserPositionsByUtcExpiry(state.userPositions, Date.now());
    if (fresh.length !== beforeLen) {
      state.userPositions = fresh;
      saveCachedUserPositions(fresh);
    }
    if (fresh.length > 0 || beforeLen > 0) {
      renderUserPositionsOverlay();
    }
  }

  async function hydrateUserPositionsFromServer() {
    try {
      const devId = getClientDeviceId();
      const headers = devId ? { 'x-device-id': devId } : {};
      const res = await fetch('/api/user-positions', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (json.storage_mode) state.posStorageMode = json.storage_mode;
      if (json.deviceId) mirrorDeviceId(json.deviceId);
      if (Array.isArray(json.positions)) {
        const pendingOptimistic = state.userPositions.filter((p) => p._optimistic);
        const merged = [
          ...pendingOptimistic,
          ...pruneUserPositionsByUtcExpiry(json.positions, Date.now()),
        ];
        state.userPositions = merged;
        saveCachedUserPositions(merged);
        renderUserPositionsOverlay();
      }
      return json;
    } catch (err) {
      console.warn('[Gold USD] hydrateUserPositionsFromServer deferred:', err?.message || err);
      return null;
    }
  }

  async function placeUserChartPosition(posInput) {
    const rawDir = String(posInput?.direction || '').trim().toUpperCase();
    const direction = (rawDir === 'BUY' || rawDir === 'LONG') ? 'LONG' : (rawDir === 'SELL' || rawDir === 'SHORT') ? 'SHORT' : null;
    const entry = Number(posInput?.entry_price ?? posInput?.entry);
    if (!direction || !Number.isFinite(entry) || entry <= 0) {
      showNotification('Invalid entry price or direction for chart position.', 'error');
      return null;
    }

    const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + USER_POS_RETENTION_MS).toISOString();
    const devId = getClientDeviceId();

    const optimisticPos = {
      id: optId,
      device_id: devId || 'pending',
      signal_id: posInput.signal_id || null,
      symbol: posInput.symbol || 'XAU/USD',
      timeframe: String(posInput.timeframe || state.timeframe || 'M5').toUpperCase(),
      direction,
      status: 'OPEN',
      entry_price: Number(entry.toFixed(2)),
      stop_loss: posInput.stop_loss != null ? Number(Number(posInput.stop_loss).toFixed(2)) : null,
      tp1: posInput.tp1 != null ? Number(Number(posInput.tp1).toFixed(2)) : null,
      tp2: posInput.tp2 != null ? Number(Number(posInput.tp2).toFixed(2)) : null,
      tp3: posInput.tp3 != null ? Number(Number(posInput.tp3).toFixed(2)) : null,
      lot_size: Number(posInput.lot_size || 0.01),
      strategy_name: posInput.strategy_name || null,
      opened_at: nowIso,
      expires_at: expIso,
      closed_at: null,
      _optimistic: true,
    };

    // 1. Optimistically render immediately on chart overlay
    state.userPositions = [optimisticPos, ...state.userPositions];
    saveCachedUserPositions(state.userPositions);
    renderUserPositionsOverlay();

    try {
      const headers = { 'Content-Type': 'application/json', ...(devId ? { 'x-device-id': devId } : {}) };
      const res = await fetch('/api/user-positions', {
        method: 'POST',
        headers,
        cache: 'no-store',
        body: JSON.stringify({
          direction: optimisticPos.direction,
          entry_price: optimisticPos.entry_price,
          stop_loss: optimisticPos.stop_loss,
          tp1: optimisticPos.tp1,
          tp2: optimisticPos.tp2,
          tp3: optimisticPos.tp3,
          lot_size: optimisticPos.lot_size,
          signal_id: optimisticPos.signal_id,
          symbol: optimisticPos.symbol,
          timeframe: optimisticPos.timeframe,
          strategy_name: optimisticPos.strategy_name,
        }),
        signal: AbortSignal.timeout(6000),
      });

      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok || !json?.position) {
        const codeTag = json?.code ? ` [${json.code}]` : '';
        throw new Error(`HTTP ${res.status}${codeTag}: ${json?.error || res.statusText || 'Supabase write failed'}`);
      }

      if (json.storage_mode) state.posStorageMode = json.storage_mode;
      if (json.deviceId) mirrorDeviceId(json.deviceId);
      const saved = json.position;
      state.userPositions = state.userPositions.map((p) => (p.id === optId ? saved : p));
      saveCachedUserPositions(state.userPositions);
      renderUserPositionsOverlay();
      showNotification(`Pinned ${saved.direction} @ ${formatPrice(saved.entry_price)} to chart (48h Supabase persistence)`);
      return saved;
    } catch (err) {
      // Roll back failed optimistic position and display visible RED error toast (never fail silently)
      state.userPositions = state.userPositions.filter((p) => p.id !== optId);
      saveCachedUserPositions(state.userPositions);
      renderUserPositionsOverlay();
      showNotification(`Failed to persist chart position: ${err?.message || 'Network error'}`, 'error');
      return null;
    }
  }

  function placeUserPositionFromSignal(sig) {
    if (!sig) {
      showNotification('Select or wait for an active signal first.', 'error');
      return Promise.resolve(null);
    }
    return placeUserChartPosition({
      direction: sig.direction,
      entry_price: sig.entry,
      stop_loss: sig.stopLoss,
      tp1: sig.takeProfits?.[0]?.price ?? null,
      tp2: sig.takeProfits?.[1]?.price ?? null,
      tp3: sig.takeProfits?.[2]?.price ?? null,
      lot_size: 0.01,
      signal_id: sig.id,
      symbol: sig.symbol || 'XAU/USD',
      timeframe: sig.timeframe || state.timeframe,
      strategy_name: sig.strategyKey || sig.strategy || sig.confluences?.smc?.structure || 'Signal',
    });
  }

  async function closeUserPosition(id) {
    const prevList = [...state.userPositions];
    const nowIso = new Date().toISOString();
    state.userPositions = state.userPositions.map((p) => (
      p.id === id ? { ...p, status: 'CLOSED_MANUAL', closed_at: nowIso } : p
    ));
    saveCachedUserPositions(state.userPositions);
    renderUserPositionsOverlay();

    if (String(id).startsWith('opt_')) return;
    try {
      const devId = getClientDeviceId();
      const headers = { 'Content-Type': 'application/json', ...(devId ? { 'x-device-id': devId } : {}) };
      const res = await fetch('/api/user-positions', {
        method: 'PATCH',
        headers,
        cache: 'no-store',
        body: JSON.stringify({ id, status: 'CLOSED_MANUAL', closed_at: nowIso }),
        signal: AbortSignal.timeout(5000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        const codeTag = json?.code ? ` [${json.code}]` : '';
        throw new Error(`HTTP ${res.status}${codeTag}: ${json?.error || res.statusText || 'Update failed'}`);
      }
      showNotification('Position closed & retained in 48h history.');
    } catch (err) {
      state.userPositions = prevList;
      saveCachedUserPositions(prevList);
      renderUserPositionsOverlay();
      showNotification(`Failed to close position: ${err?.message || 'Error'}`, 'error');
    }
  }

  async function deleteUserPosition(id) {
    const prevList = [...state.userPositions];
    state.userPositions = state.userPositions.filter((p) => p.id !== id);
    saveCachedUserPositions(state.userPositions);
    renderUserPositionsOverlay();

    if (String(id).startsWith('opt_')) return;
    try {
      const devId = getClientDeviceId();
      const headers = devId ? { 'x-device-id': devId } : {};
      const res = await fetch(`/api/user-positions?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.ok) {
        const codeTag = json?.code ? ` [${json.code}]` : '';
        throw new Error(`HTTP ${res.status}${codeTag}: ${json?.error || res.statusText || 'Update failed'}`);
      }
      showNotification('Position removed from chart.');
    } catch (err) {
      state.userPositions = prevList;
      saveCachedUserPositions(prevList);
      renderUserPositionsOverlay();
      showNotification(`Failed to remove position: ${err?.message || 'Error'}`, 'error');
    }
  }

  function initUserPositionsUI() {
    getClientDeviceId();
    loadCachedUserPositions();
    renderUserPositionsOverlay();

    const placeQuickSpot = (dir) => {
      const spot = Number(state.goldPrice);
      if (!Number.isFinite(spot) || spot <= 0) {
        showNotification('Wait for live XAU/USD spot price before placing a quick position.', 'error');
        return;
      }
      const isLong = dir === 'LONG';
      placeUserChartPosition({
        direction: dir,
        entry_price: spot,
        stop_loss: Number((isLong ? spot - 5.0 : spot + 5.0).toFixed(2)),
        tp1: Number((isLong ? spot + 12.0 : spot - 12.0).toFixed(2)),
        lot_size: 0.01,
        symbol: 'XAU/USD',
        timeframe: state.timeframe || 'M5',
        strategy_name: `Spot Quick ${dir}`,
      });
    };

    document.getElementById('btn-pos-quick-long')?.addEventListener('click', () => placeQuickSpot('LONG'));
    document.getElementById('btn-pos-quick-short')?.addEventListener('click', () => placeQuickSpot('SHORT'));
    document.getElementById('btn-hero-track-pos')?.addEventListener('click', () => {
      placeUserPositionFromSignal(state.signal || state.futureSetups[0]);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        hydrateUserPositionsFromServer();
      }
    });
  }

  /* ========================================================================
     16B. HEADER TIMEZONE SWITCHER, CLOCK & /api/geo HYBRID RESOLVER
     ======================================================================== */
  function updateHeaderClockUI() {
    const clockEl = document.getElementById('tcb-tz-clock');
    const modeEl = document.getElementById('tcb-tz-mode-badge');
    const fmtBtn = document.getElementById('btn-tz-format-toggle');

    if (clockEl) {
      clockEl.textContent = tzApi
        ? tzApi.formatLocalTimeOnly(new Date(), state.timezone, state.use24h, false)
        : new Date().toISOString().slice(11, 16) + ' UTC';
      clockEl.title = `${state.timezone} (${tzApi ? tzApi.formatUtcOffsetLabel(state.timezone) : 'UTC'})`;
    }
    if (modeEl) {
      const modeMap = { auto: 'AUTO', ip: 'IP', url: 'URL', manual: 'SET' };
      modeEl.textContent = modeMap[state.tzMode] || 'AUTO';
    }
    if (fmtBtn) {
      fmtBtn.textContent = state.use24h ? '24H' : '12H';
    }
  }

  function renderAllTimezoneViews() {
    updateHeaderClockUI();
    updateSessionBadge();
    updateChartDataLabel();
    if (state.dataProvider) setApiStatusLive(state.dataProvider);
    if (state.feedState && state.feedState !== 'LOADING' && state.feedState !== 'ERROR') {
      renderSignalFeed();
    }
    updateHeroSignalUI();
    renderBotHistoryRows(lastBotHistoryRows);
    renderUserPositionsOverlay();
    if (state.paperFundView) renderPaperFundPage();
    updateKillzoneDisplay();
    updateSilverBulletWindows();
    renderNewsCalendar();
    if (state.newsEvents[0]) updateNewsWidget(state.newsEvents[0]);
    syncStrategiesAndBlueprintView();
    if (state.activePlaybookId) {
      const backdrop = document.getElementById('playbook-drawer-backdrop');
      if (backdrop && backdrop.style.display === 'flex') {
        const pb = getPlaybookById(state.activePlaybookId);
        const utcEl = document.getElementById('pb-drawer-utc');
        if (utcEl) utcEl.textContent = formatPlaybookLocalSessions(pb);
      }
    }
    if (state.lwChart) {
      try {
        state.lwChart.applyOptions({
          localization: {
            timeFormatter: (unixSec) => (tzApi && typeof unixSec === 'number'
              ? tzApi.formatLocalTimestamp(new Date(unixSec * 1000), state.timezone, state.use24h)
              : String(unixSec)),
          },
        });
      } catch (_) {}
    }
    syncTzPopoverDiagnostics();
  }

  function applyTimezoneChange(targetTz, { mode = 'manual', updateUrl = true, updateTV = true, persist = true } = {}) {
    const validTz = tzApi ? tzApi.validateOrFallbackTz(targetTz) : 'Etc/UTC';
    const prevTz = state.timezone;
    state.timezone = validTz;
    state.tzMode = mode;

    if (persist && tzApi) {
      if (mode === 'auto') tzApi.setSavedOverrideTz('auto');
      else if (mode === 'ip') tzApi.setSavedOverrideTz('__IP__');
      else tzApi.setSavedOverrideTz(validTz);
    }

    if (updateUrl) {
      const parsed = parseHashUrl();
      const pbParam = parsed.params.get('playbook');
      const nextHash = buildCanonicalHash({
        route: state.currentTab || parsed.route,
        tf: state.timeframe,
        tz: validTz,
        playbook: pbParam,
      });
      if (window.location.hash !== nextHash) history.replaceState(null, '', nextHash);
    }

    renderAllTimezoneViews();

    if (updateTV && validTz !== prevTz && window.updateTVTimezone) {
      try { window.updateTVTimezone(validTz); } catch (_) {}
    }
  }

  function renderTzHubList(queryStr = '') {
    const listEl = document.getElementById('tz-hub-list');
    if (!listEl || !tzApi) return;
    const q = String(queryStr || '').trim().toLowerCase();
    const hubs = tzApi.MAJOR_TRADING_TIMEZONES.filter((h) => !q || h.tz.toLowerCase().includes(q) || h.label.toLowerCase().includes(q));

    if (!hubs.length) {
      listEl.innerHTML = `<div class="tz-hub-empty">No matching hub found</div>`;
      return;
    }

    listEl.innerHTML = hubs.map((h) => {
      const active = h.tz === state.timezone;
      const sampleTime = tzApi.formatLocalTimeOnly(new Date(), h.tz, state.use24h, false);
      return `
        <button type="button" class="tz-hub-btn ${active ? 'active' : ''}" data-hub-tz="${escapeHtml(h.tz)}">
          <span class="tz-hub-name">${escapeHtml(h.label)}</span>
          <span class="tz-hub-time font-mono">${escapeHtml(sampleTime)}</span>
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('[data-hub-tz]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.getAttribute('data-hub-tz');
        if (chosen) {
          applyTimezoneChange(chosen, { mode: 'manual', updateUrl: true, updateTV: true, persist: true });
          const pop = document.getElementById('tz-popover');
          const trig = document.getElementById('btn-tz-switcher');
          if (pop) pop.style.display = 'none';
          if (trig) trig.setAttribute('aria-expanded', 'false');
          showNotification(`Timezone set to ${chosen}`);
        }
      });
    });
  }

  function syncTzPopoverDiagnostics() {
    const devEl = document.getElementById('tz-diag-device');
    const ipEl = document.getElementById('tz-diag-ip');
    const ipBtn = document.getElementById('btn-tz-preset-ip');
    const vpnEl = document.getElementById('tz-vpn-alert');
    const vpnMsgEl = document.getElementById('tz-vpn-msg');

    if (devEl) devEl.textContent = state.osTimezone || 'Unavailable';

    const geo = state.ipGeo || {};
    if (ipEl) {
      if (geo.source === 'pending') {
        ipEl.textContent = 'Detecting…';
      } else if (geo.timezone) {
        const place = [geo.city, geo.countryCode].filter(Boolean).join(', ');
        ipEl.textContent = place ? `${place} (${geo.timezone})` : geo.timezone;
      } else {
        ipEl.textContent = 'Unavailable (offline/local)';
      }
    }

    if (ipBtn) {
      ipBtn.disabled = !geo.timezone;
    }

    document.querySelectorAll('[data-tz-preset]').forEach((btn) => {
      const preset = btn.getAttribute('data-tz-preset');
      let isActive = false;
      if (preset === 'auto') isActive = state.tzMode === 'auto';
      else if (preset === '__IP__') isActive = state.tzMode === 'ip';
      else isActive = (state.tzMode === 'manual' || state.tzMode === 'url') && state.timezone === preset;
      btn.classList.toggle('active', isActive);
    });

    if (vpnEl) {
      const hasMismatch = Boolean(
        geo.timezone &&
        state.osTimezone &&
        geo.timezone !== state.osTimezone &&
        state.timezone !== geo.timezone
      );
      vpnEl.style.display = hasMismatch ? 'flex' : 'none';
      if (hasMismatch && vpnMsgEl) {
        const place = [geo.city, geo.countryCode].filter(Boolean).join(', ');
        vpnMsgEl.textContent = `IP (${place || geo.timezone}) differs from OS TZ`;
      }
    }

    const searchInp = document.getElementById('tz-search-input');
    renderTzHubList(searchInp?.value || '');
  }

  function initTimezoneControls() {
    const triggerBtn = document.getElementById('btn-tz-switcher');
    const popoverEl = document.getElementById('tz-popover');
    const wrapEl = document.getElementById('tz-switcher-wrap');
    const fmtToggleBtn = document.getElementById('btn-tz-format-toggle');
    const searchInp = document.getElementById('tz-search-input');
    const adoptIpBtn = document.getElementById('btn-tz-adopt-ip-vpn');

    const closePop = () => {
      if (popoverEl) popoverEl.style.display = 'none';
      if (triggerBtn) triggerBtn.setAttribute('aria-expanded', 'false');
    };

    triggerBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!popoverEl) return;
      const isOpen = popoverEl.style.display !== 'none';
      popoverEl.style.display = isOpen ? 'none' : 'flex';
      triggerBtn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
      if (!isOpen) syncTzPopoverDiagnostics();
    });

    document.addEventListener('click', (e) => {
      if (popoverEl && popoverEl.style.display !== 'none' && wrapEl && !wrapEl.contains(e.target)) {
        closePop();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popoverEl && popoverEl.style.display !== 'none') closePop();
    });

    fmtToggleBtn?.addEventListener('click', () => {
      state.use24h = !state.use24h;
      if (tzApi) tzApi.setSavedUse24h(state.use24h);
      renderAllTimezoneViews();
      showNotification(`Clock switched to ${state.use24h ? '24-hour' : '12-hour'} format`);
    });

    document.querySelectorAll('[data-tz-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.getAttribute('data-tz-preset');
        if (preset === 'auto') {
          const osTz = state.osTimezone || state.ipGeo?.timezone || 'Etc/UTC';
          applyTimezoneChange(osTz, { mode: 'auto', updateUrl: true, updateTV: true, persist: true });
          showNotification(`Timezone: Auto (${osTz})`);
          closePop();
        } else if (preset === '__IP__') {
          const ipTz = state.ipGeo?.timezone;
          if (!ipTz) return showNotification('IP timezone unavailable on current host.');
          applyTimezoneChange(ipTz, { mode: 'ip', updateUrl: true, updateTV: true, persist: true });
          showNotification(`Timezone synced to IP Location (${ipTz})`);
          closePop();
        } else if (preset) {
          applyTimezoneChange(preset, { mode: 'manual', updateUrl: true, updateTV: true, persist: true });
          showNotification(`Timezone set to ${preset}`);
          closePop();
        }
      });
    });

    adoptIpBtn?.addEventListener('click', () => {
      const ipTz = state.ipGeo?.timezone;
      if (!ipTz) return;
      applyTimezoneChange(ipTz, { mode: 'ip', updateUrl: true, updateTV: true, persist: true });
      showNotification(`Switched to IP timezone: ${ipTz}`);
      closePop();
    });

    searchInp?.addEventListener('input', () => renderTzHubList(searchInp.value));

    updateHeaderClockUI();
    syncTzPopoverDiagnostics();
  }

  async function fetchIpGeoTimezone() {
    const ctrl = new AbortController();
    const tid = setTimeout(() => {
      try { ctrl.abort('geo_timeout'); } catch (_) {}
    }, 2500);

    try {
      const res = await fetch('/api/geo', {
        signal: ctrl.signal,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const geo = await res.json();
      const validIpTz = geo?.timezone && tzApi?.isValidTimeZone(geo.timezone)
        ? tzApi.normalizeTimeZone(geo.timezone)
        : null;

      state.ipGeo = {
        timezone: validIpTz,
        city: geo?.city || null,
        countryCode: geo?.countryCode || null,
        countryName: geo?.countryName || null,
        source: validIpTz ? (geo?.source || 'netlify-ip-geo') : 'unavailable',
      };

      if (validIpTz && state.needsIpAdopt && state.tzMode !== 'url' && state.tzMode !== 'manual') {
        state.needsIpAdopt = false;
        applyTimezoneChange(validIpTz, {
          mode: state.tzMode === 'ip' ? 'ip' : 'auto',
          updateUrl: true,
          updateTV: true,
          persist: false,
        });
      } else {
        syncTzPopoverDiagnostics();
      }
    } catch (_) {
      state.ipGeo = { timezone: null, city: null, countryCode: null, countryName: null, source: 'unavailable' };
      syncTzPopoverDiagnostics();
    } finally {
      clearTimeout(tid);
    }
  }

  /* ========================================================================
     16C. AUTONOMOUS $10K PAPER FUND & BOT EVOLUTION LAB (#paper-fund)
     ======================================================================== */
  let paperLocalStore = null;
  let paperServerBackend = null;
  let expandedGovKeys = new Set();
  let pfReplayAbortCtrl = null;

  function getLocalPaperStore() {
    if (!paperLocalStore && window.GoldUsdPaperFund?.LocalPaperStore) {
      paperLocalStore = new window.GoldUsdPaperFund.LocalPaperStore();
    }
    return paperLocalStore;
  }

  function getActivePaperView() {
    const pfApi = window.GoldUsdPaperFund;
    if (state.pfLabViewMode === 'REPLAY') {
      if (!state.paperReplayView && pfApi) {
        const stored = pfApi.loadReplayState?.();
        if (stored && Array.isArray(stored.cycles) && Array.isArray(stored.governance)) {
          state.paperReplayView = stored;
        } else {
          const blank = pfApi.createInitialPaperFundState();
          state.paperReplayView = {
            ...pfApi.buildPaperFundUiPayload(blank, state.pfReplayConfig.days),
            isReplay: true,
            persistence_backend: 'replay_sandbox',
            replayMeta: null,
          };
        }
      }
      return state.paperReplayView;
    }

    if (!state.paperFundView && pfApi) {
      const store = getLocalPaperStore();
      if (store) {
        state.paperFundView = {
          ...pfApi.buildPaperFundUiPayload(store.load()),
          persistence_backend: 'local_storage',
        };
      }
    }
    return state.paperFundView;
  }

  function handleReplayScopedAction(action, payload = {}) {
    const cur = state.paperReplayView;
    const pfApi = window.GoldUsdPaperFund;
    if (!cur || !pfApi) return;

    const next = { ...cur };
    const nowIso = new Date().toISOString();
    if (action === 'SET_STRATEGY_OVERRIDE') {
      const { strategyKey, manualOverride } = payload;
      next.governance = (cur.governance || []).map((g) => (
        g.strategy_key === strategyKey ? { ...g, manual_override: manualOverride, last_evaluated_at: nowIso } : g
      ));
    } else if (action === 'APPLY_PROPOSAL') {
      next.proposals = (cur.proposals || []).map((p) => (
        p.id === payload.proposalId ? { ...p, status: 'APPROVED', applied_at: nowIso } : p
      ));
    } else if (action === 'REJECT_PROPOSAL') {
      next.proposals = (cur.proposals || []).map((p) => (
        p.id === payload.proposalId ? { ...p, status: 'REJECTED' } : p
      ));
    } else if (action === 'ROLLBACK_PROPOSAL') {
      next.proposals = (cur.proposals || []).map((p) => (
        p.id === payload.proposalId ? { ...p, status: 'ROLLED_BACK', applied_at: null } : p
      ));
    }

    state.paperReplayView = pfApi.saveReplayState ? pfApi.saveReplayState(next) : next;
    renderPaperFundPage();
  }

  function updateReplayRunButtonUi(isRunning) {
    const btn = document.getElementById('btn-pf-run-replay');
    if (!btn) return;
    if (isRunning) {
      btn.classList.remove('btn-gold');
      btn.classList.add('btn-outline');
      btn.innerHTML = '<i data-lucide="square"></i> Stop Replay';
    } else {
      btn.classList.remove('btn-outline');
      btn.classList.add('btn-gold');
      btn.innerHTML = `<i data-lucide="play"></i> Run ${state.pfReplayConfig.days}-Day XAU/USD Replay`;
    }
    if (window.lucide) window.lucide.createIcons();
  }

  async function runLiveReplaySimulation() {
    if (state.pfReplayRunning && pfReplayAbortCtrl) {
      pfReplayAbortCtrl.abort();
      pfReplayAbortCtrl = null;
      state.pfReplayRunning = false;
      updateReplayRunButtonUi(false);
      showNotification('Replay aborted by user');
      return;
    }

    const pfApi = window.GoldUsdPaperFund;
    if (!pfApi?.runHistoricalReplay) return;

    const cfg = state.pfReplayConfig || { days: 90, timeframe: 'H1', governanceMode: 'AUTONOMOUS' };
    const ctrl = new AbortController();
    pfReplayAbortCtrl = ctrl;
    state.pfReplayRunning = true;
    state.pfLabViewMode = 'REPLAY';
    updateReplayRunButtonUi(true);

    const progWrap = document.getElementById('pf-replay-progress-wrap');
    const progText = document.getElementById('pf-replay-progress-text');
    const progFill = document.getElementById('pf-replay-progress-fill');
    if (progWrap) progWrap.style.display = 'block';
    if (progFill) progFill.style.width = '4%';
    if (progText) progText.textContent = `Fetching ${cfg.days}-day ${cfg.timeframe} XAU/USD candles...`;

    try {
      let candles = [];
      let dataSource = 'SYNTHETIC_GOLD_REGIME';
      let provider = 'Gold USD Deterministic Multi-Regime Fallback';

      try {
        const res = await fetch(`/api/paper-fund-history?days=${cfg.days}&tf=${cfg.timeframe}`, {
          signal: AbortSignal.any ? AbortSignal.any([ctrl.signal, AbortSignal.timeout(12000)]) : ctrl.signal,
        });
        if (res.ok) {
          const histJson = await res.json();
          if (Array.isArray(histJson?.candles) && histJson.candles.length >= 220) {
            candles = histJson.candles;
            dataSource = histJson.dataSource || 'REAL_MARKET_HISTORY';
            provider = histJson.provider || 'Market History';
          }
        }
      } catch (_) {}

      if (ctrl.signal.aborted) return;

      if (candles.length < 220 && pfApi.generateDeterministicGoldHistory) {
        const syn = pfApi.generateDeterministicGoldHistory({
          days: cfg.days,
          timeframe: cfg.timeframe,
          basePrice: Number(state.goldPrice) > 1000 ? Number(state.goldPrice) : 3680,
        });
        candles = syn.candles;
        dataSource = syn.dataSource;
        provider = syn.provider;
      }

      const liveRisk = Number(state.paperFundView?.settings?.base_risk_pct ?? 1.0);
      const replayRes = await pfApi.runHistoricalReplay({
        candles,
        config: {
          days: cfg.days,
          timeframe: cfg.timeframe,
          startingBalance: 10000,
          baseRiskPct: Number.isFinite(liveRisk) ? liveRisk : 1.0,
          governanceMode: cfg.governanceMode,
          enableAutoRenewalLoop: true,
        },
        dataSource,
        provider,
        signal: ctrl.signal,
        onProgress: (p) => {
          const simDay = Math.max(1, Math.min(cfg.days, Math.round((p.currentBar / Math.max(1, p.totalBars)) * cfg.days)));
          if (progFill) progFill.style.width = `${p.percent}%`;
          if (progText) {
            progText.textContent = `Simulating Day ${simDay} / ${cfg.days} • Cycle #${p.activeCycleNumber} • ${p.blowUpsSoFar} Blow-Ups • ${p.totalTradesSoFar} Trades • Equity ${formatPrice(p.currentEquity)}`;
          }
        },
      });

      if (replayRes?.aborted || ctrl.signal.aborted) return;

      state.paperReplayView = replayRes;
      state.pfSelectedCycleNumber = replayRes.activeCycle?.cycle_number ?? 1;
      state.pfFilterCycle = 'ALL';
      renderPaperFundPage();
      const durSec = ((replayRes.replayMeta?.durationMs || 0) / 1000).toFixed(2);
      showNotification(`90-Day Replay complete in ${durSec}s (${replayRes.kpis?.closedSampleCount || 0} closed trades evaluated)`);
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showNotification(`Replay interrupted: ${err?.message || 'Unknown error'}`);
      }
    } finally {
      state.pfReplayRunning = false;
      pfReplayAbortCtrl = null;
      updateReplayRunButtonUi(false);
    }
  }

  async function loadPaperFundFromApi(windowDays = null) {
    const pfApi = window.GoldUsdPaperFund;
    const ctrl = new AbortController();
    const tid = setTimeout(() => { try { ctrl.abort('pf_timeout'); } catch (_) {} }, 5000);
    try {
      const winParam = windowDays != null ? `?window=${windowDays}` : '';
      const res = await fetch(`/api/paper-fund${winParam}`, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      paperServerBackend = data.persistence_backend || 'supabase';
      if (data.persistence_backend === 'unconfigured' && pfApi) {
        return null; // let client LocalPaperStore serve & persist cleanly
      }
      state.paperFundView = data;
      renderPaperFundPage();
      if (state.feedState !== 'LOADING' && state.feedState !== 'ERROR') renderSignalFeed();
      return data;
    } catch (_) {
      return null;
    } finally {
      clearTimeout(tid);
    }
  }

  async function dispatchPaperFundAction(action, payload = {}) {
    const pfApi = window.GoldUsdPaperFund;
    const store = getLocalPaperStore();

    // Try server API first when Supabase is active
    if (paperServerBackend && paperServerBackend !== 'unconfigured') {
      try {
        const res = await fetch('/api/paper-fund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, payload }),
          signal: AbortSignal.timeout(7000),
        });
        if (res.ok) {
          const view = await res.json();
          state.paperFundView = view;
          renderPaperFundPage();
          if (state.feedState !== 'LOADING' && state.feedState !== 'ERROR') renderSignalFeed();
          return view;
        }
      } catch (_) {}
    }

    // Fail-open client LocalPaperStore execution (identical pure-JS engine)
    if (pfApi && store) {
      const curState = store.load();
      const nextState = pfApi.handlePaperFundAction({
        state: curState,
        action,
        payload,
        signals: [...(state.coreLiveSignals || []), ...(state.allSignals || [])].filter((s) => !s.isDemo),
        candles: state.ohlcHistory || [],
        spotPrice: state.goldPrice,
        telemetry: state.institutionalTelemetry || {},
      });
      store.save(nextState);
      state.paperFundView = {
        ...pfApi.buildPaperFundUiPayload(nextState, nextState.settings.evaluation_window_days),
        persistence_backend: 'local_storage',
      };
      renderPaperFundPage();
      if (state.feedState !== 'LOADING' && state.feedState !== 'ERROR') renderSignalFeed();
      return state.paperFundView;
    }
    return null;
  }

  async function syncPaperFundWithLiveState() {
    try {
      const pfApi = window.GoldUsdPaperFund;
      const store = getLocalPaperStore();
      if (!pfApi || !store) return;
      if (state.demoMode) return;

      // Always keep LocalPaperStore synced when backend unconfigured or before server responds
      if (!paperServerBackend || paperServerBackend === 'unconfigured') {
        const curState = store.load();
        const sigs = (state.allSignals || []).filter((s) => !s.isDemo);
        if (sigs.length > 0 || (state.ohlcHistory || []).length > 0) {
          const nextState = pfApi.runPaperFundTick({
            state: curState,
            signals: sigs,
            candles: state.ohlcHistory || [],
            spotPrice: state.goldPrice,
            telemetry: state.institutionalTelemetry || {},
          });
          store.save(nextState);
          if (!state.paperFundView || paperServerBackend === 'unconfigured') {
            state.paperFundView = {
              ...pfApi.buildPaperFundUiPayload(nextState, nextState.settings.evaluation_window_days),
              persistence_backend: 'local_storage',
            };
            if (state.currentTab === 'paper-fund') renderPaperFundPage();
          }
        }
      }
    } catch (_) {}
  }

  function renderPaperEquityCurveSvg(cycle) {
    const svg = document.getElementById('pf-equity-svg');
    if (!svg) return;
    const pts = Array.isArray(cycle?.equity_curve) && cycle.equity_curve.length > 0
      ? cycle.equity_curve
      : [{ time: new Date().toISOString(), equity: cycle?.current_equity ?? 10000, balance: 10000 }];

    const W = 680;
    const H = 230;
    const padX = 48;
    const padY = 20;
    const baseline = Number(cycle?.starting_balance ?? 10000);
    const values = pts.map((p) => Number(p.equity ?? p.balance ?? baseline));
    const minVal = Math.min(baseline * 0.96, ...values) - 50;
    const maxVal = Math.max(baseline * 1.04, ...values) + 50;
    const spanY = Math.max(100, maxVal - minVal);
    const plotW = W - padX - 18;
    const plotH = H - padY * 2;

    const toX = (idx) => (pts.length === 1 ? padX + plotW * 0.5 : padX + (idx / (pts.length - 1)) * plotW);
    const toY = (val) => padY + ((maxVal - val) / spanY) * plotH;

    const baseY = toY(baseline).toFixed(1);
    const coords = pts.map((p, idx) => `${toX(idx).toFixed(1)},${toY(values[idx]).toFixed(1)}`);
    const linePath = pts.length === 1
      ? `M ${padX},${baseY} L ${toX(0).toFixed(1)},${toY(values[0]).toFixed(1)}`
      : `M ${coords.join(' L ')}`;
    const areaPath = pts.length === 1
      ? `${linePath} L ${toX(0).toFixed(1)},${H - padY} L ${padX},${H - padY} Z`
      : `${linePath} L ${toX(pts.length - 1).toFixed(1)},${H - padY} L ${toX(0).toFixed(1)},${H - padY} Z`;

    const lastEq = values[values.length - 1];
    const strokeCol = lastEq >= baseline ? '#10b981' : '#ef4444';
    const fillCol = lastEq >= baseline ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)';

    svg.innerHTML = `
      <line x1="${padX}" y1="${baseY}" x2="${W - 14}" y2="${baseY}" stroke="rgba(245,194,66,0.45)" stroke-dasharray="5,4" stroke-width="1" />
      <text x="4" y="${Number(baseY) + 3}" fill="#f5c242" font-size="10" font-family="JetBrains Mono, monospace">$${(baseline / 1000).toFixed(1)}k</text>
      <text x="4" y="${padY + 6}" fill="rgba(255,255,255,0.45)" font-size="9.5" font-family="JetBrains Mono, monospace">$${Math.round(maxVal)}</text>
      <text x="4" y="${H - padY}" fill="rgba(255,255,255,0.45)" font-size="9.5" font-family="JetBrains Mono, monospace">$${Math.round(minVal)}</text>
      <path d="${areaPath}" fill="${fillCol}" />
      <path d="${linePath}" fill="none" stroke="${strokeCol}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      <circle cx="${toX(pts.length - 1).toFixed(1)}" cy="${toY(lastEq).toFixed(1)}" r="4" fill="${strokeCol}" stroke="#090d16" stroke-width="1.5" />
    `;
  }

  function renderPaperFundPage() {
    const isReplay = state.pfLabViewMode === 'REPLAY';
    const v = getActivePaperView();

    document.querySelectorAll('#pf-lab-mode-switcher [data-pf-lab]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-pf-lab') === (isReplay ? 'REPLAY' : 'LIVE'));
    });

    const replayCard = document.getElementById('pf-replay-control-card');
    if (replayCard) replayCard.style.display = isReplay ? 'block' : 'none';

    const headerCtrls = document.querySelector('#tab-paper-fund .pf-header-controls');
    if (headerCtrls) {
      headerCtrls.style.opacity = isReplay ? '0.45' : '1';
      headerCtrls.style.pointerEvents = isReplay ? 'none' : 'auto';
    }

    const labHint = document.getElementById('pf-lab-isolation-hint');
    if (labHint) {
      labHint.textContent = isReplay
        ? 'Isolated Replay Sandbox active (localStorage goldusd_paper_replay_state — zero live DB mutation)'
        : 'Live 24/7 Fund connected (zero replay pollution)';
    }

    if (isReplay) {
      const rCfg = state.pfReplayConfig || { days: 90, timeframe: 'H1', governanceMode: 'AUTONOMOUS' };
      document.querySelectorAll('#pf-replay-days-switcher [data-rpl-days]').forEach((b) => {
        b.classList.toggle('active', Number(b.getAttribute('data-rpl-days')) === Number(rCfg.days));
      });
      document.querySelectorAll('#pf-replay-tf-switcher [data-rpl-tf]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-rpl-tf') === rCfg.timeframe);
      });
      document.querySelectorAll('#pf-replay-mode-switcher [data-rpl-mode]').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-rpl-mode') === rCfg.governanceMode);
      });
      if (!state.pfReplayRunning) updateReplayRunButtonUi(false);

      const srcBadge = document.getElementById('pf-replay-source-badge');
      const rMeta = v?.replayMeta;
      if (srcBadge) {
        if (rMeta?.dataSource) {
          srcBadge.style.display = 'inline-flex';
          const isReal = rMeta.dataSource === 'REAL_MARKET_HISTORY';
          srcBadge.className = `pf-replay-source-badge font-mono ${isReal ? 'is-real' : 'is-synthetic'}`;
          srcBadge.textContent = isReal
            ? `Real XAU/USD Market History (${rMeta.barsProcessed} bars)`
            : `Synthetic Multi-Regime Replay (${rMeta.barsProcessed} bars)`;
        } else {
          srcBadge.style.display = 'none';
        }
      }
    }

    if (!v) return;

    const setEl = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    const ac = v.activeCycle || {};
    const kpi = v.kpis || {};
    const settings = v.settings || {};

    setEl('pf-cycle-badge', `${isReplay ? 'Replay ' : ''}Cycle #${ac.cycle_number || 1} — ${ac.status || 'ACTIVE'}`);
    setEl('pf-blowup-counter', `${v.blowupCount || 0} Blow-Up${v.blowupCount === 1 ? '' : 's'}`);
    const storBadge = document.getElementById('pf-storage-badge');
    if (storBadge) {
      storBadge.textContent = isReplay
        ? 'REPLAY SANDBOX'
        : v.persistence_backend === 'supabase_relational'
          ? 'SUPABASE SQL'
          : v.persistence_backend === 'supabase_ohlcv_state_fallback'
            ? 'SUPABASE CLOUD'
            : 'LOCAL STORE';
    }

    document.querySelectorAll('#pf-window-switcher [data-pf-window]').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-pf-window')) === Number(v.windowDays ?? 30));
    });
    document.querySelectorAll('#pf-gov-mode-switcher [data-pf-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-pf-mode') === settings.governance_mode);
    });
    const riskSel = document.getElementById('select-pf-risk');
    if (riskSel) riskSel.value = String(settings.base_risk_pct ?? 1);

    // KPIs
    const eq = Number(kpi.equityUsd ?? ac.current_equity ?? 10000);
    const retPct = Number(kpi.returnPct ?? 0);
    const eqEl = document.getElementById('pf-kpi-equity');
    if (eqEl) {
      eqEl.textContent = formatPrice(eq);
      eqEl.className = `pf-kpi-val font-mono tabular-nums ${retPct >= 0 ? 'text-emerald' : 'text-ruby'}`;
    }
    setEl('pf-kpi-return', `${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}% vs ${formatPrice(ac.starting_balance ?? 10000)} start`);
    const ddPct = Number(kpi.maxDrawdownPct ?? ac.max_drawdown_pct ?? 0);
    setEl('pf-kpi-dd', `${ddPct.toFixed(2)}%`);
    const ddBar = document.getElementById('pf-kpi-dd-bar');
    if (ddBar) ddBar.style.width = `${Math.min(100, (ddPct / 90) * 100).toFixed(1)}%`;

    setEl('pf-kpi-bots', `${kpi.activeCount ?? 0} Active • ${kpi.probationCount ?? 0} Probation • ${kpi.mutedCount ?? 0} Muted`);
    const expR = Number(kpi.expectancyR ?? 0);
    setEl('pf-kpi-exp', `${expR >= 0 ? '+' : ''}${expR.toFixed(2)} R • PF ${Number(kpi.profitFactor ?? 1).toFixed(2)}`);
    setEl('pf-kpi-exp-sub', `${kpi.closedSampleCount ?? 0} closed trades (${kpi.winRatePct ?? 0}% WR)`);

    if (kpi.bestBot) {
      setEl('pf-kpi-best-bot', kpi.bestBot.display_name || kpi.bestBot.strategy_key);
      setEl('pf-kpi-best-sub', `WR ${kpi.bestBot.win_rate_pct}% • Net ${kpi.bestBot.net_pnl_usd >= 0 ? '+' : ''}${formatPrice(kpi.bestBot.net_pnl_usd)}`);
    }

    // Cycle selector & SVG Equity Curve
    const cycSel = document.getElementById('select-pf-cycle');
    const cycles = Array.isArray(v.cycles) ? v.cycles : [ac];
    if (cycSel) {
      const selectedNum = state.pfSelectedCycleNumber || ac.cycle_number;
      cycSel.innerHTML = cycles
        .map((c) => `<option value="${c.cycle_number}" ${Number(c.cycle_number) === Number(selectedNum) ? 'selected' : ''}>Cycle #${c.cycle_number} (${c.status})</option>`)
        .join('');
    }
    const curveCycle = cycles.find((c) => Number(c.cycle_number) === Number(state.pfSelectedCycleNumber)) || ac;
    renderPaperEquityCurveSvg(curveCycle);

    // Cycle Archive
    const archList = document.getElementById('pf-cycle-archive-list');
    if (archList) {
      const pastOrAll = cycles.filter((c) => c.status !== 'ACTIVE');
      if (pastOrAll.length === 0) {
        archList.innerHTML = `<div class="pf-empty-note">Cycle #${ac.cycle_number || 1} Active — No Blow-Ups Recorded</div>`;
      } else {
        archList.innerHTML = pastOrAll.map((c) => {
          const culprits = (c.blowup_culprit_strategies || [])
            .slice(0, 3)
            .map((cp) => `${escapeHtml(cp.strategyKey)} (-$${cp.netLossUsd}, ${cp.slHits} SL)`)
            .join(', ');
          return `
            <div class="pf-archive-item ${c.status === 'BLOWN' ? 'is-blown' : ''}">
              <div style="display:flex;justify-content:space-between;font-weight:700;">
                <span>Cycle #${c.cycle_number} — ${escapeHtml(c.status)}</span>
                <span class="font-mono">Peak ${formatPrice(c.peak_equity)} • ${c.max_drawdown_pct}% DD</span>
              </div>
              <div style="color:var(--text-dim);">${escapeHtml(c.blowup_reason || 'Cycle concluded')}</div>
              ${culprits ? `<div class="font-mono" style="color:#fca5a5;font-size:10.5px;">Culprits: ${culprits}</div>` : ''}
            </div>
          `;
        }).join('');
      }
    }

    // Governance Scoreboard
    const govBody = document.getElementById('pf-gov-tbody');
    if (govBody) {
      govBody.innerHTML = '';
      (v.governance || []).forEach((g) => {
        const badgeCls =
          g.lifecycle_state === 'ACTIVE'
            ? 'pf-state-active'
            : g.lifecycle_state === 'PROBATION'
              ? 'pf-state-probation'
              : g.lifecycle_state === 'MUTED_FROM_LIVE'
                ? 'pf-state-muted'
                : 'pf-state-retired';

        const tr = document.createElement('tr');
        tr.className = 'pf-gov-row';
        tr.innerHTML = `
          <td><strong>${escapeHtml(g.display_name)}</strong><br><span class="font-mono" style="font-size:10px;color:var(--text-dim);">${escapeHtml(g.strategy_key)}</span></td>
          <td><span class="pf-state-pill ${badgeCls}">${escapeHtml(g.lifecycle_state)}</span></td>
          <td class="font-mono">${(Number(g.bandit_weight || 0) * 100).toFixed(1)}% <span style="color:var(--text-dim);font-size:10px;">(UCB ${Number(g.ucb_score || 0).toFixed(2)})</span></td>
          <td class="font-mono">${g.rolling_30d_trades} <span style="color:var(--text-dim);font-size:10px;">/ 90d:${g.rolling_90d_trades}</span></td>
          <td class="font-mono">${Number(g.win_rate_pct || 0).toFixed(1)}%</td>
          <td class="font-mono text-ruby">${Number(g.sl_hit_rate_pct || 0).toFixed(1)}%</td>
          <td class="font-mono ${Number(g.expectancy_r) >= 0 ? 'text-emerald' : 'text-ruby'}">${Number(g.expectancy_r) >= 0 ? '+' : ''}${Number(g.expectancy_r || 0).toFixed(2)} R</td>
          <td class="font-mono">${Number(g.profit_factor || 1).toFixed(2)}</td>
          <td class="font-mono ${Number(g.net_pnl_usd) >= 0 ? 'text-emerald' : 'text-ruby'}">${Number(g.net_pnl_usd) >= 0 ? '+' : ''}${formatPrice(g.net_pnl_usd || 0)}</td>
          <td>
            <select class="pf-select font-mono pf-ov-select" data-strategy="${escapeHtml(g.strategy_key)}">
              <option value="NONE" ${g.manual_override === 'NONE' ? 'selected' : ''}>Auto</option>
              <option value="FORCE_KEEP" ${g.manual_override === 'FORCE_KEEP' ? 'selected' : ''}>Force Keep</option>
              <option value="FORCE_REMOVE" ${g.manual_override === 'FORCE_REMOVE' ? 'selected' : ''}>Remove</option>
            </select>
          </td>
        `;

        const detTr = document.createElement('tr');
        detTr.className = 'pf-gov-detail-row';
        detTr.style.display = expandedGovKeys.has(g.strategy_key) ? 'table-row' : 'none';
        const sessEntries = Object.entries(g.session_breakdown || {})
          .map(([sess, st]) => `${sess}: ${st.trades} trades (${st.wins}W/${st.slHits}SL, ${st.expectancyR}R)`)
          .join(' • ') || 'No closed session data yet';
        detTr.innerHTML = `
          <td colspan="10">
            <div><strong>Decision Rationale:</strong> ${escapeHtml(g.auto_decision_reason || '—')}</div>
            <div class="font-mono" style="font-size:10.5px;color:var(--text-dim);margin-top:4px;">
              Avg MFE: +${Number(g.avg_mfe_r || 0).toFixed(2)}R • Avg MAE: -${Number(g.avg_mae_r || 0).toFixed(2)}R • Loss Streak: ${g.current_loss_streak || 0} • Blowup Involvements: ${g.blowup_involvement_count || 0}
            </div>
            <div class="font-mono" style="font-size:10.5px;color:var(--text-secondary);margin-top:3px;">Sessions: ${escapeHtml(sessEntries)}</div>
          </td>
        `;

        tr.addEventListener('click', (e) => {
          if (e.target.closest('.pf-ov-select')) return;
          if (expandedGovKeys.has(g.strategy_key)) expandedGovKeys.delete(g.strategy_key);
          else expandedGovKeys.add(g.strategy_key);
          detTr.style.display = expandedGovKeys.has(g.strategy_key) ? 'table-row' : 'none';
        });

        govBody.appendChild(tr);
        govBody.appendChild(detTr);
      });

      govBody.querySelectorAll('.pf-ov-select').forEach((sel) => {
        sel.addEventListener('change', () => {
          const payload = {
            strategyKey: sel.getAttribute('data-strategy'),
            manualOverride: sel.value,
          };
          if (state.pfLabViewMode === 'REPLAY') handleReplayScopedAction('SET_STRATEGY_OVERRIDE', payload);
          else dispatchPaperFundAction('SET_STRATEGY_OVERRIDE', payload);
        });
      });
    }

    // Supervised + Unsupervised Proposals
    const props = Array.isArray(v.proposals) ? v.proposals : [];
    setEl('pf-prop-count-badge', `${props.length} Proposal${props.length === 1 ? '' : 's'}`);
    const propList = document.getElementById('pf-proposals-list');
    if (propList) {
      if (props.length === 0) {
        propList.innerHTML = isReplay
          ? '<div class="pf-empty-note">Run the 90-Day Replay to generate verified MFE/MAE &amp; cluster proposals across simulated trades.</div>'
          : '<div class="pf-empty-note">Collecting ≥ 20 closed trades per strategy for MFE/MAE &amp; session diagnostics.</div>';
      } else {
        propList.innerHTML = props.map((p) => {
          const isApplied = p.status === 'APPROVED' || p.status === 'AUTO_APPLIED';
          return `
            <div class="pf-prop-card">
              <div class="pf-prop-head">
                <span class="font-mono" style="font-weight:700;font-size:11px;color:var(--gold-bright);">[${escapeHtml(p.severity)}] ${escapeHtml(p.target_strategy_key)} • ${escapeHtml(p.parameter_key)} (N=${Number(p.sample_size || 0)})</span>
                <span class="badge-tag font-mono">${escapeHtml(p.status)} (+${p.expected_accuracy_lift_pct}%)</span>
              </div>
              <p class="pf-prop-evidence">${escapeHtml(p.evidence_summary)}</p>
              <div class="pf-prop-actions">
                ${!isApplied && p.status !== 'REJECTED' ? `<button type="button" class="btn btn-gold btn-xs" data-pf-prop-act="APPLY_PROPOSAL" data-pf-prop-id="${escapeHtml(p.id)}">Apply to Bot</button>` : ''}
                ${p.status === 'PENDING' ? `<button type="button" class="btn btn-outline btn-xs" data-pf-prop-act="REJECT_PROPOSAL" data-pf-prop-id="${escapeHtml(p.id)}">Reject</button>` : ''}
                ${isApplied ? `<button type="button" class="btn btn-outline btn-xs" data-pf-prop-act="ROLLBACK_PROPOSAL" data-pf-prop-id="${escapeHtml(p.id)}">Rollback</button>` : ''}
              </div>
            </div>
          `;
        }).join('');

        propList.querySelectorAll('[data-pf-prop-act]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const act = btn.getAttribute('data-pf-prop-act');
            const payload = { proposalId: btn.getAttribute('data-pf-prop-id') };
            if (state.pfLabViewMode === 'REPLAY') handleReplayScopedAction(act, payload);
            else dispatchPaperFundAction(act, payload);
          });
        });
      }
    }

    const bridgeBar = document.getElementById('pf-replay-bridge-bar');
    const bridgeMeta = document.getElementById('pf-replay-bridge-meta');
    if (bridgeBar) {
      const verifiedProps = props.filter((p) => Number(p.sample_size || 0) >= 25);
      if (isReplay && verifiedProps.length > 0) {
        bridgeBar.style.display = 'flex';
        if (bridgeMeta) {
          bridgeMeta.textContent = `${verifiedProps.length} proposal${verifiedProps.length === 1 ? '' : 's'} verified (N ≥ 25) ready for Live Approval Queue`;
        }
      } else {
        bridgeBar.style.display = 'none';
      }
    }

    // Unsupervised Clusters
    const cm = v.clusterModel || {};
    setEl('pf-cluster-status-badge', cm.status === 'READY' ? `READY (${cm.sampleCount} samples)` : `COLLECTING (${cm.sampleCount || 0}/${cm.requiredSamples || 32})`);
    const clGrid = document.getElementById('pf-clusters-grid');
    if (clGrid) {
      if (cm.status !== 'READY' || !Array.isArray(cm.clusters) || cm.clusters.length === 0) {
        clGrid.innerHTML = `<div class="pf-empty-note" style="grid-column:1/-1;">Collecting samples (${cm.sampleCount || 0}/${cm.requiredSamples || 32}) for Unsupervised Regime Clustering.</div>`;
      } else {
        clGrid.innerHTML = cm.clusters.map((cl) => `
          <div class="pf-cluster-card ${cl.is_toxic ? 'is-toxic' : ''}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <strong>Cluster #${cl.cluster_id}: ${escapeHtml(cl.label)}</strong>
              ${cl.is_toxic ? '<span class="badge-tag font-mono" style="background:rgba(239,68,68,0.2);color:#fca5a5;">TOXIC REGIME VETO</span>' : ''}
            </div>
            <div class="font-mono" style="color:var(--text-dim);">Samples: ${cl.sample_count} • Avg ATR: $${cl.avg_atr14} • VWAP Z: ${cl.avg_vwap_zscore}</div>
            <div class="font-mono">WR ${cl.win_rate_pct}% • SL ${cl.sl_hit_rate_pct}% • Exp <span class="${cl.expectancy_r >= 0 ? 'text-emerald' : 'text-ruby'}">${cl.expectancy_r >= 0 ? '+' : ''}${cl.expectancy_r}R</span></div>
          </div>
        `).join('');
      }
    }

    // Journal Filters & Table
    const openT = v.openLiveTrades || [];
    const closedT = v.closedLiveTrades || [];
    const shadowT = v.shadowTrades || [];
    setEl('pf-jcnt-open', String(openT.length));
    setEl('pf-jcnt-closed', String(closedT.length));
    setEl('pf-jcnt-shadow', String(shadowT.length));

    document.querySelectorAll('#pf-journal-tabs [data-pf-jtab]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-pf-jtab') === state.pfJournalTab);
    });

    const fStratSel = document.getElementById('select-pf-filter-strategy');
    if (fStratSel && fStratSel.options.length <= 1 && (v.governance || []).length > 0) {
      fStratSel.innerHTML = `<option value="ALL">All Strategies</option>` +
        (v.governance || []).map((g) => `<option value="${escapeHtml(g.strategy_key)}">${escapeHtml(g.display_name)}</option>`).join('');
      fStratSel.value = state.pfFilterStrategy || 'ALL';
    }
    const fCycSel = document.getElementById('select-pf-filter-cycle');
    if (fCycSel) {
      const curVal = state.pfFilterCycle || 'ALL';
      fCycSel.innerHTML = `<option value="ALL">All Cycles</option>` +
        cycles.map((c) => `<option value="${escapeHtml(c.id)}">Cycle #${c.cycle_number}</option>`).join('');
      fCycSel.value = curVal;
    }

    let jRows = state.pfJournalTab === 'OPEN' ? openT : (state.pfJournalTab === 'CLOSED' ? closedT : shadowT);
    if (state.pfFilterStrategy && state.pfFilterStrategy !== 'ALL') {
      jRows = jRows.filter((t) => t.strategy_key === state.pfFilterStrategy);
    }
    if (state.pfFilterCycle && state.pfFilterCycle !== 'ALL') {
      jRows = jRows.filter((t) => t.cycle_id === state.pfFilterCycle);
    }
    if (state.pfFilterOutcome === 'TP') {
      jRows = jRows.filter((t) => Number(t.realized_r) > 0 || String(t.status).startsWith('TP'));
    } else if (state.pfFilterOutcome === 'SL') {
      jRows = jRows.filter((t) => t.status === 'SL_HIT' || Number(t.net_pnl_usd) < 0);
    }

    const jBody = document.getElementById('pf-journal-tbody');
    if (jBody) {
      if (jRows.length === 0) {
        jBody.innerHTML = `<tr><td colspan="10" style="text-align:center;color:var(--text-dim);padding:18px;">No ${escapeHtml(state.pfJournalTab)} trades recorded yet. Click "Run Eval Tick" or wait for live signal triggers.</td></tr>`;
      } else {
        jBody.innerHTML = jRows.slice(0, 100).map((t) => {
          const pnl = Number(t.net_pnl_usd || 0);
          const rr = Number(t.realized_r || 0);
          const timeStr = formatLocalTimestamp(t.closed_at || t.opened_at);
          return `
            <tr>
              <td class="font-mono" title="${escapeHtml(formatTzTooltip(t.closed_at || t.opened_at))}">${escapeHtml(timeStr)}</td>
              <td><strong>${escapeHtml(t.bot_source)}</strong><br><span class="font-mono" style="font-size:10px;color:var(--text-dim);">${escapeHtml(t.strategy_key)} • ${escapeHtml(t.timeframe)}</span></td>
              <td><span class="status-badge ${t.direction === 'BUY' ? 'badge-win' : 'badge-ruby'}">${escapeHtml(t.direction)}</span></td>
              <td class="font-mono">${formatPrice(t.entry_price)} / ${formatPrice(t.stop_loss)} / ${t.exit_price != null ? formatPrice(t.exit_price) : 'OPEN'}</td>
              <td class="font-mono">${Number(t.lot_size).toFixed(2)}</td>
              <td class="font-mono ${pnl >= 0 ? 'text-emerald' : 'text-ruby'}">${pnl >= 0 ? '+' : ''}${formatPrice(pnl)}</td>
              <td class="font-mono ${rr >= 0 ? 'text-emerald' : 'text-ruby'}">${rr >= 0 ? '+' : ''}${rr.toFixed(2)}R</td>
              <td class="font-mono">+${Number(t.mfe_r || 0).toFixed(2)} / -${Number(t.mae_r || 0).toFixed(2)}</td>
              <td class="font-mono">${t.cluster_id != null ? `C#${t.cluster_id}` : '—'}</td>
              <td><span class="badge-tag font-mono">${escapeHtml(t.status)}</span></td>
            </tr>
          `;
        }).join('');
      }
    }

    if (window.lucide) window.lucide.createIcons();
  }

  function initPaperFundControls() {
    document.querySelectorAll('#pf-window-switcher [data-pf-window]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const w = Number(btn.getAttribute('data-pf-window'));
        dispatchPaperFundAction('UPDATE_SETTINGS', { evaluation_window_days: w });
      });
    });

    document.querySelectorAll('#pf-gov-mode-switcher [data-pf-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        dispatchPaperFundAction('UPDATE_SETTINGS', { governance_mode: btn.getAttribute('data-pf-mode') });
      });
    });

    document.getElementById('select-pf-risk')?.addEventListener('change', (e) => {
      dispatchPaperFundAction('UPDATE_SETTINGS', { base_risk_pct: Number(e.target.value) });
    });

    document.getElementById('btn-pf-run-tick')?.addEventListener('click', async () => {
      await dispatchPaperFundAction('RUN_TICK_NOW');
      showNotification('Paper Fund Evaluation Tick Completed');
    });

    document.getElementById('btn-pf-manual-reset')?.addEventListener('click', async () => {
      await dispatchPaperFundAction('MANUAL_RESET_10K');
      showNotification('Paper Fund Reset to New $10,000 Cycle');
    });

    document.getElementById('select-pf-cycle')?.addEventListener('change', (e) => {
      state.pfSelectedCycleNumber = Number(e.target.value);
      renderPaperFundPage();
    });

    document.querySelectorAll('#pf-journal-tabs [data-pf-jtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pfJournalTab = btn.getAttribute('data-pf-jtab') || 'OPEN';
        renderPaperFundPage();
      });
    });

    document.getElementById('select-pf-filter-strategy')?.addEventListener('change', (e) => {
      state.pfFilterStrategy = e.target.value;
      renderPaperFundPage();
    });
    document.getElementById('select-pf-filter-cycle')?.addEventListener('change', (e) => {
      state.pfFilterCycle = e.target.value;
      renderPaperFundPage();
    });
    document.getElementById('select-pf-filter-outcome')?.addEventListener('change', (e) => {
      state.pfFilterOutcome = e.target.value;
      renderPaperFundPage();
    });

    // 90-Day Replay Lab Controls & Safe Live Bridge
    document.querySelectorAll('#pf-lab-mode-switcher [data-pf-lab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.getAttribute('data-pf-lab') === 'REPLAY' ? 'REPLAY' : 'LIVE';
        state.pfLabViewMode = nextMode;
        state.pfSelectedCycleNumber = null;
        state.pfFilterCycle = 'ALL';
        renderPaperFundPage();
      });
    });

    document.querySelectorAll('#pf-replay-days-switcher [data-rpl-days]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pfReplayConfig.days = Number(btn.getAttribute('data-rpl-days')) || 90;
        renderPaperFundPage();
      });
    });

    document.querySelectorAll('#pf-replay-tf-switcher [data-rpl-tf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pfReplayConfig.timeframe = btn.getAttribute('data-rpl-tf') === 'M15' ? 'M15' : 'H1';
        renderPaperFundPage();
      });
    });

    document.querySelectorAll('#pf-replay-mode-switcher [data-rpl-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.pfReplayConfig.governanceMode =
          btn.getAttribute('data-rpl-mode') === 'SUPERVISED_APPROVAL' ? 'SUPERVISED_APPROVAL' : 'AUTONOMOUS';
        renderPaperFundPage();
      });
    });

    document.getElementById('btn-pf-run-replay')?.addEventListener('click', () => {
      runLiveReplaySimulation();
    });

    document.getElementById('btn-pf-send-replay-proposals')?.addEventListener('click', async () => {
      const verified = (state.paperReplayView?.proposals || []).filter((p) => Number(p.sample_size || 0) >= 25);
      if (verified.length === 0) {
        showNotification('No replay proposals meet minimum 25-trade sample size yet');
        return;
      }
      await dispatchPaperFundAction('IMPORT_REPLAY_PROPOSALS', { proposals: verified });
      showNotification(`Sent ${verified.length} verified proposal(s) to Live Approval Queue as PENDING`);
    });
  }

  /* ========================================================================
     17. SAFE BOOT SEQUENCE (Executed last after all declarations)
     ======================================================================== */
  async function boot() {
    if (window.lucide) {
      try { window.lucide.createIcons(); } catch (_) {}
    }

    initPersistence();
    initTimezoneControls();
    fetchIpGeoTimezone();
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
    initUserPositionsUI();
    initPaperFundControls();

    startHealthTickLoop();
    startHistoryPruneLoop();
    window.addEventListener('beforeunload', () => {
      if (historyPruneTimerId) clearInterval(historyPruneTimerId);
    });
    transitionFeedState('LOADING', { errorMessage: null });

    await Promise.all([
      fetchSpotAndCandles(state.timeframe, { forceRefresh: false }),
      fetchLiveSignals({ forceRefresh: false, showSkeleton: true }),
      fetchInstitutionalContext(),
      fetchBotHistory(),
      loadDrawingsFromBackend(),
      hydrateUserPositionsFromServer(),
      loadPaperFundFromApi(),
    ]);

    window.addEventListener('goldusd:paperfund-ready', () => {
      syncPaperFundWithLiveState();
      if (state.currentTab === 'paper-fund') renderPaperFundPage();
    });

    window.addEventListener('goldusd:institutional-ready', () => {
      if (state.coreLiveSignals.length > 0 || state.coreFutureSetups.length > 0 || state.ohlcHistory.length > 0) {
        applyInstitutionalOverlayToState().then(() => {
          if (state.feedState !== 'LOADING' && state.feedState !== 'ERROR') {
            renderSignalFeed();
            renderFutureSetups();
            updateHeroSignalUI();
          }
        });
      }
    });

    restartPollingTimers();
    console.log('[Gold USD] Booted with hybrid DST-safe Timezone engine, 6 GoldPlaybooks, calculateXauRisk(), and TV sync.');
  }

  boot();
});
