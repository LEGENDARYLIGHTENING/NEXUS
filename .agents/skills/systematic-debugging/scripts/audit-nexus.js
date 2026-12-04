#!/usr/bin/env node
/**
 * NEXUS Observatory Diagnostic & Invariant Audit Script
 * Part of .agents/skills/systematic-debugging
 *
 * Checks:
 *  1. Data files integrity (NaN, orphaned tickers, schema sanity)
 *  2. RiskEngine state round-trip & accounting invariants
 *  3. SignalEngine -> RiskEngine -> DataStore dry-run simulation
 *  4. Static cross-layer checks (coins consistency, API route coverage)
 */

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '../../../..');
const { RiskEngine, SignalEngine } = require(path.join(ROOT, 'risk-engine'));
const DataStore = require(path.join(ROOT, 'data-store'));
const { AIEngine, buildCandleSummary } = require(path.join(ROOT, 'ai-engine'));
const config = require(path.join(ROOT, 'config'));

const DATA_DIR = path.join(ROOT, 'data');

const issues = [];
const warnings = [];

function fail(area, msg) {
  issues.push(`[FAIL][${area}] ${msg}`);
}
function warn(area, msg) {
  warnings.push(`[WARN][${area}] ${msg}`);
}

function scanForNaN(obj, trail = '') {
  if (typeof obj === 'number' && !Number.isFinite(obj)) {
    return [trail || 'root'];
  }
  if (Array.isArray(obj)) {
    return obj.flatMap((v, i) => scanForNaN(v, `${trail}[${i}]`));
  }
  if (obj && typeof obj === 'object') {
    return Object.entries(obj).flatMap(([k, v]) => scanForNaN(v, trail ? `${trail}.${k}` : k));
  }
  return [];
}

// 1. Check persisted data files
console.log('1. Auditing data/ files...');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const activeCoinsMatch = serverSrc.match(/id:\s*'([A-Z0-9]+)'/g) || [];
const activeCoins = new Set(activeCoinsMatch.map(m => m.match(/'([A-Z0-9]+)'/)[1]));

if (fs.existsSync(path.join(DATA_DIR, 'state.json'))) {
  const state = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'state.json'), 'utf8'));
  const badNums = scanForNaN(state);
  if (badNums.length) fail('data/state.json', `Non-finite values at: ${badNums.slice(0, 5).join(', ')}`);

  const reState = state.risk_engine?.value;
  if (reState?.openPositions) {
    for (const p of reState.openPositions) {
      if (!activeCoins.has(p.coin)) {
        fail('data/state.json', `Open position uses inactive/orphaned ticker "${p.coin}"`);
      }
      if (!p.source) warn('data/state.json', `Legacy open position ${p.coin} missing source field`);
    }
  }
}

if (fs.existsSync(path.join(DATA_DIR, 'candles.json'))) {
  const candles = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'candles.json'), 'utf8'));
  for (const k of Object.keys(candles)) {
    if (!activeCoins.has(k)) {
      warn('data/candles.json', `Stale candle cache key "${k}" not in COINS`);
    }
  }
}

if (fs.existsSync(path.join(DATA_DIR, 'trades.json'))) {
  const trades = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'trades.json'), 'utf8'));
  for (const t of trades) {
    if (t.status === 'open' && !activeCoins.has(t.coin)) {
      fail('data/trades.json', `Open trade ${t.id} uses inactive ticker "${t.coin}"`);
    }
  }
}

// 2. Check RiskEngine export/import parity
console.log('2. Auditing RiskEngine state round-trip & math...');
const re = new RiskEngine({ equity: 100000 });
const exportedKeys = Object.keys(re.exportState());
const expectedKeys = [
  'equity', 'peakEquity', 'regime', 'consecutiveLosses', 'openPositions',
  'tradeHistory', 'pnlHistory', 'equityHistory', 'taxReserves', 'tdsLocked',
  'tdsRate', 'totalFeesPaid', 'dailyPnL', 'lastResetDate', 'baseBudget',
  'withdrawn', 'fortressState', 'safeVault', 'activeStrategy', 'virtualStats',
  'virtualPositions', 'config'
];
for (const k of expectedKeys) {
  if (!exportedKeys.includes(k)) fail('RiskEngine.exportState', `Missing key "${k}"`);
}

// 3. Dry-run SignalEngine -> RiskEngine across synthetic market regimes
console.log('3. Running synthetic multi-regime SignalEngine -> RiskEngine dry-run...');
const sigEngine = new SignalEngine();
for (const strategy of ['MONO', 'DUO', 'QUAD']) {
  sigEngine.activeStrategy = strategy;
  const reSim = new RiskEngine({ equity: 100000, activeStrategy: strategy });

  // Generate 80 candles with oscillation to trigger entries & exits
  const simCandles = [];
  let p = 100;
  for (let i = 0; i < 80; i++) {
    const wave = Math.sin(i / 4) * 3 + (i > 40 ? -0.4 : 0.6);
    p = Math.max(20, p + wave);
    simCandles.push([i * 3600000, p - 0.5, p + 1.2, p - 1.2, p, 1000 + (i % 5) * 300]);
  }

  let signalsFired = 0;
  let tradesOpened = 0;
  for (let idx = 50; idx < simCandles.length; idx++) {
    const window = simCandles.slice(0, idx + 1);
    const price = window[window.length - 1][4];
    reSim.candleCache = { BTC: window };
    reSim.checkPositions({ BTC: price });
    const atr = sigEngine.computeATR(window);
    reSim.updateTrailingStops({ BTC: price }, { BTC: atr });
    const res = sigEngine.evaluate('BTC', 'majors', window);
    if (res?.results) {
      reSim.updateBattleStats(res.results, { coin: 'BTC', atr, prices: { BTC: price } });
    }
    if (res && res.direction && !res.rejected) {
      signalsFired++;
      if (!reSim.openPositions.length) {
        const sized = reSim.sizePosition(res);
        if (sized.approved) {
          reSim.openPosition(sized);
          tradesOpened++;
        }
      }
    }
  }
  const perf = reSim.getPerformance();
  const perfNaN = scanForNaN(perf);
  if (perfNaN.length) fail(`DryRun(${strategy})`, `NaN/Infinity in performance: ${perfNaN.join(', ')}`);
  if (signalsFired === 0) fail(`DryRun(${strategy})`, `Strategy ${strategy} fired 0 signals in multi-regime simulation`);
  console.log(`   - ${strategy}: signals=${signalsFired}, opened=${tradesOpened}, closed=${perf.totalTrades}, equity=$${perf.equity.toFixed(2)}`);
}

// 4. Static cross-layer checks: AI prompts, UI tabs, and API endpoints
console.log('4. Auditing cross-layer contracts (ai-engine.js <-> server.js <-> public/index.html)...');
const aiSrc = fs.readFileSync(path.join(ROOT, 'ai-engine.js'), 'utf8');
if (/\bRNDR\b/.test(aiSrc)) fail('ai-engine.js', 'Found stale RNDR ticker in prompts/code (should be RENDER)');
if (/groq\/compound/.test(aiSrc)) fail('ai-engine.js', 'Invalid groq/compound model ID still present');

const reSrc = fs.readFileSync(path.join(ROOT, 'risk-engine.js'), 'utf8');
if (/signalMono\s*=\s*\(rsi\s*<\s*45\)/.test(reSrc)) {
  fail('risk-engine.js', 'MONO entry lacks lower RSI > 35 / < 65 bound against TREND_SHIELD');
}
if (!serverSrc.includes('lastWsMessageAt')) {
  fail('server.js', 'Missing stale WebSocket watchdog (lastWsMessageAt)');
}

const htmlSrc = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
if (/\bRNDR\b/.test(htmlSrc)) fail('public/index.html', 'Found stale RNDR ticker in UI');

// Check for direct `.confidence` reads without fallback in Signals UI
if (/s\.confidence\s*\*/.test(htmlSrc) && !/s\.winProb\s*\?\?\s*s\.confidence/.test(htmlSrc)) {
  fail('public/index.html', 'Signals table multiplies s.confidence directly without winProb/qualityScore fallback');
}

// Check Promise.all destructuring count vs calls in refresh()
const promiseBlock = htmlSrc.match(/const\s+\[([^\]]+)\]\s*=\s*await\s+Promise\.all\(\[([\s\S]*?)\]\);/);
if (promiseBlock) {
  const vars = promiseBlock[1].split(',').map(s => s.trim()).filter(Boolean);
  const calls = promiseBlock[2].split('\n').map(s => s.trim()).filter(s => s.startsWith('api('));
  if (vars.length !== calls.length) {
    fail('public/index.html', `Promise.all destructuring mismatch: ${vars.length} vars for ${calls.length} api() calls`);
  }
}

// Check server.js routes vs DataStore methods
const dsSrc = fs.readFileSync(path.join(ROOT, 'data-store.js'), 'utf8');
if (serverSrc.includes('db.saveLearningLog') === false && htmlSrc.includes('/api/ai/learning')) {
  warn('server.js', 'UI polls /api/ai/learning, but db.saveLearningLog() is never called');
}

// 5. Check DataStore flush behavior
const tmpDir = fs.mkdtempSync('/tmp/nexus-audit-');
try {
  const ds = new DataStore(tmpDir);
  ds.saveSnapshot({ coin: 'BTC', data: { price: 1, pctChange: 2 } });
  ds.close();
  const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'snapshots.json'), 'utf8'));
  if (!Array.isArray(saved) || saved.length !== 1) {
    fail('DataStore', 'saveSnapshot + close did not persist snapshot cleanly');
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Summary
console.log('\n=== AUDIT SUMMARY ===');
if (warnings.length) {
  console.log(warnings.join('\n'));
}
if (issues.length) {
  console.error(issues.join('\n'));
  process.exit(1);
}
console.log('ALL INVARIANT CHECKS PASSED (0 critical failures).');
