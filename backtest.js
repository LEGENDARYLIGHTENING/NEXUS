#!/usr/bin/env node
/**
 * NEXUS Observatory Historical Backtester
 * Replays SignalEngine + RiskEngine across 1h Binance klines (up to 1000 bars = ~41 days per coin)
 * and compares V2 Baseline vs V3 Upgraded across MONO / DUO / QUAD.
 *
 * Usage: node backtest.js [--limit=1000] [--offline]
 */
const fs = require('fs');
const path = require('path');
const { RiskEngine, SignalEngine } = require('./risk-engine');
const config = require('./config');

const COINS = [
  { id: 'BTC', symbol: 'BTCUSDT', group: 'majors' },
  { id: 'ETH', symbol: 'ETHUSDT', group: 'majors' },
  { id: 'SOL', symbol: 'SOLUSDT', group: 'L1' },
  { id: 'RENDER', symbol: 'RENDERUSDT', group: 'AI' },
  { id: 'FET', symbol: 'FETUSDT', group: 'AI' },
  { id: 'TAO', symbol: 'TAOUSDT', group: 'AI' },
  { id: 'AVAX', symbol: 'AVAXUSDT', group: 'L1' },
  { id: 'AAVE', symbol: 'AAVEUSDT', group: 'DeFi' },
];

async function fetchCandles(symbol, limit = 1000) {
  const endpoints = [
    `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1h&limit=${limit}`,
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=1h&limit=${limit}`,
  ];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) continue;
      const raw = await res.json();
      if (Array.isArray(raw) && raw.length > 0) {
        return raw.map(k => [k[0], +k[1], +k[2], +k[3], +k[4], +k[5]]);
      }
    } catch (_) {}
  }
  return null;
}

async function loadDataset(limit, offline) {
  const data = {};
  const localPath = path.join(__dirname, 'data', 'candles.json');
  const local = fs.existsSync(localPath) ? JSON.parse(fs.readFileSync(localPath, 'utf8')) : {};

  for (const c of COINS) {
    let bars = offline ? null : await fetchCandles(c.symbol, limit);
    if (!bars && local[c.id]) bars = local[c.id];
    if (bars && bars.length >= 60) data[c.id] = bars;
  }
  return data;
}

function runSimulation(candlesByCoin, opts) {
  const prevHTF = config.FEATURES.USE_HTF_FILTER;
  const prevDelayed = config.FEATURES.USE_DELAYED_TRAILING;
  const prevShield = config.FEATURES.USE_TREND_SHIELD;
  const prevBayes = config.FEATURES.USE_BAYESIAN_KELLY;
  const prevDTL = config.FEATURES.USE_DTL_CONSTRAINT;
  const prevOverlay = config.FEATURES.USE_REGIME_OVERLAY;

  config.FEATURES.USE_HTF_FILTER = opts.useHTF;
  config.FEATURES.USE_DELAYED_TRAILING = opts.useDelayedTrailing;
  config.FEATURES.USE_TREND_SHIELD = opts.useTrendShield;
  config.FEATURES.USE_BAYESIAN_KELLY = true;
  config.FEATURES.USE_DTL_CONSTRAINT = true;
  config.FEATURES.USE_REGIME_OVERLAY = false;

  try {
    const engine = new RiskEngine({
      equity: 100000,
      regime: 1,
      activeStrategy: opts.strategy,
      slippageRate: opts.slippageRate,
      useTrendShield: opts.useTrendShield,
      useDelayedTrailing: opts.useDelayedTrailing,
    });
    const sig = new SignalEngine();
    sig.activeStrategy = opts.strategy;
    sig.minQualityScore = 50;

    const minLen = Math.min(...Object.values(candlesByCoin).map(a => a.length));
    const cooldownUntil = {};

    for (let i = 60; i < minLen; i++) {
      const prices = {};
      const atrs = {};
      const windows = {};

      for (const c of COINS) {
        const arr = candlesByCoin[c.id];
        if (!arr) continue;
        const win = arr.slice(Math.max(0, i - 149), i + 1);
        windows[c.id] = win;
        prices[c.id] = win[win.length - 1][4];
        atrs[c.id] = sig.computeATR(win);
      }

      engine.candleCache = windows;
      // Check intrabar highs/lows conservatively against stop/target using close then high/low check
      const closed = engine.checkPositions(prices);
      for (const t of closed) {
        cooldownUntil[t.coin] = i + 1; // 1h bar cooldown
      }
      engine.updateTrailingStops(prices, atrs);

      for (const c of COINS) {
        const win = windows[c.id];
        if (!win) continue;
        if (engine.openPositions.some(p => p.coin === c.id)) continue;
        if (cooldownUntil[c.id] && i < cooldownUntil[c.id]) continue;

        const res = sig.evaluate(c.id, c.group, win, engine.minRR, windows['BTC']);
        if (!res || res.rejected || !res.direction) continue;
        const sized = engine.sizePosition(res);
        if (sized.approved) engine.openPosition(sized);
      }
    }

    const perf = engine.getPerformance();
    const closed = engine.tradeHistory;
    const grossWins = closed.filter(t => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
    const grossLosses = Math.abs(closed.filter(t => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0));
    const profitFactor = grossLosses > 0 ? grossWins / grossLosses : (grossWins > 0 ? Infinity : 0);

    return {
      label: opts.label,
      strategy: opts.strategy,
      bars: minLen,
      trades: perf.totalTrades,
      winRate: perf.winRate,
      avgR: perf.avgR,
      profitFactor,
      netPnl: perf.equity - 100000,
      maxDD: perf.maxDD * 100,
      fees: perf.totalFeesPaid,
    };
  } finally {
    config.FEATURES.USE_HTF_FILTER = prevHTF;
    config.FEATURES.USE_DELAYED_TRAILING = prevDelayed;
    config.FEATURES.USE_TREND_SHIELD = prevShield;
    config.FEATURES.USE_BAYESIAN_KELLY = prevBayes;
    config.FEATURES.USE_DTL_CONSTRAINT = prevDTL;
    config.FEATURES.USE_REGIME_OVERLAY = prevOverlay;
  }
}

(async () => {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? parseInt(limitArg.split('=')[1], 10) : 1000;

  const data = await loadDataset(limit, offline);
  const coinCount = Object.keys(data).length;
  if (coinCount === 0) {
    console.error('No candle data available.');
    process.exit(1);
  }
  const bars = Math.min(...Object.values(data).map(a => a.length));
  console.log(`\nNEXUS Backtest (${coinCount} coins, ${bars} hourly bars = ~${(bars / 24).toFixed(1)} days)\n`);

  const rows = [];
  for (const strategy of ['MONO', 'DUO', 'QUAD']) {
    rows.push(runSimulation(data, {
      label: 'V2 Baseline',
      strategy,
      useHTF: false,
      useDelayedTrailing: false,
      useTrendShield: true,
      slippageRate: 0.0005,
    }));
    rows.push(runSimulation(data, {
      label: 'V3 Upgraded',
      strategy,
      useHTF: true,
      useDelayedTrailing: true,
      useTrendShield: false,
      slippageRate: 0.0005,
    }));
  }

  console.table(rows.map(r => ({
    Mode: r.label,
    Strategy: r.strategy,
    Trades: r.trades,
    'Win %': `${r.winRate.toFixed(1)}%`,
    'Avg R': r.avgR.toFixed(2),
    PF: Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : 'INF',
    'Net PnL ($)': r.netPnl.toFixed(2),
    'Max DD %': `${r.maxDD.toFixed(2)}%`,
    'Fees ($)': r.fees.toFixed(2),
  })));
})();
