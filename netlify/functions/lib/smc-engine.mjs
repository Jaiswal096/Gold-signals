/**
 * Re-export shim for Netlify Functions & backend modules.
 * Canonical pure SMC + Price Action + EMA 9/15 engine lives in src/bots/core/smcEngine.mjs
 * so both backend endpoints and the browser 90-Day Replay Simulator execute identical math.
 */
export * from '../../../src/bots/core/smcEngine.mjs';
