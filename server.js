// ═══════════════════════════════════════════════════════════════
// NEXUS OBSERVATORY — Main Server
// Express API + Binance live data + Risk Engine + Dashboard
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');
const path = require('path');
const { RiskEngine, SignalEngine } = require('./risk-engine');
const DataStore = require('./data-store');

// ─── CONFIG ───
const PORT = process.env.PORT || 3000;
const BINANCE_WS = 'wss://stream.binance.com:9443/ws';
const BINANCE_REST = 'https://api.binance.com/api/v3';

const COINS = [
  { id: 'BTC', symbol: 'BTCUSDT', group: 'majors' },
  { id: 'ETH', symbol: 'ETHUSDT', group: 'majors' },
  { id: 'SOL', symbol: 'SOLUSDT', group: 'L1' },
  { id: 'RNDR', symbol: 'RNDRUSDT', group: 'AI' },
  { id: 'FET', symbol: 'FETUSDT', group: 'AI' },
  { id: 'TAO', symbol: 'TAOUSDT', group: 'AI' },
  { id: 'AVAX', symbol: 'AVAXUSDT', group: 'L1' },
  { id: 'AAVE', symbol: 'AAVEUSDT', group: 'DeFi' },
];

// ─── INIT ───
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = new DataStore(path.join(__dirname, 'data'));
const riskEngine = new RiskEngine();
const signalEngine = new SignalEngine();

// ─── RESTORE STATE ───
const savedState = db.getState('risk_engine');
if (savedState) {
  riskEngine.importState(savedState);
  console.log(`[NEXUS] Restored state: equity=$${riskEngine.equity.toFixed(0)}, ${riskEngine.tradeHistory.length} trades`);
}

// ─── LIVE PRICES ───
let livePrices = {};
let candleCache = {};  // { coinId: [ [ts, o, h, l, c, v], ... ] }
let botRunning = false;
let botInterval = null;
let wsConnection = null;
let logs = [];

function addLog(msg, type = 'info') {
  const entry = { msg, type, ts: Date.now() };
  logs.unshift(entry);
  if (logs.length > 300) logs = logs.slice(0, 300);
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

// ═══════════════════════════════════════════════════════════════
// BINANCE DATA FEED
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch historical klines (candles) from Binance REST API
 */
async function fetchKlines(symbol, interval = '1h', limit = 100) {
  try {
    const url = `${BINANCE_REST}/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data.map(k => [
      k[0],           // timestamp
      parseFloat(k[1]), // open
      parseFloat(k[2]), // high
      parseFloat(k[3]), // low
      parseFloat(k[4]), // close
      parseFloat(k[5]), // volume
    ]);
  } catch (err) {
    addLog(`Failed to fetch klines for ${symbol}: ${err.message}`, 'error');
    return null;
  }
}

/**
 * Initialize candle cache with historical data
 */
async function initCandleCache() {
  addLog('Fetching historical candles from Binance...', 'info');
  for (const coin of COINS) {
    const candles = await fetchKlines(coin.symbol, '1h', 100);
    if (candles) {
      candleCache[coin.id] = candles;
      livePrices[coin.id] = candles[candles.length - 1][4];
      db.saveCandles(coin.id, candles);
      addLog(`Loaded ${candles.length} candles for ${coin.id} @ $${livePrices[coin.id].toFixed(2)}`, 'info');
    }
    // Small delay to respect rate limits
    await new Promise(r => setTimeout(r, 200));
  }
}

/**
 * Connect to Binance WebSocket for real-time price updates
 */
function connectBinanceWS() {
  const streams = COINS.map(c => `${c.symbol.toLowerCase()}@kline_1h`).join('/');
  const wsUrl = `${BINANCE_WS}/${streams}`;

  try {
    wsConnection = new WebSocket(wsUrl);

    wsConnection.on('open', () => {
      addLog('Connected to Binance WebSocket', 'success');
    });

    wsConnection.on('message', (data) => {
      try {
        const msg = JSON.parse(data);
        if (msg.e === 'kline') {
          const k = msg.k;
          const coin = COINS.find(c => c.symbol === k.s);
          if (!coin) return;

          const price = parseFloat(k.c);
          livePrices[coin.id] = price;

          // Update candle cache
          if (candleCache[coin.id]) {
            const lastCandle = candleCache[coin.id][candleCache[coin.id].length - 1];
            if (lastCandle && lastCandle[0] === k.t) {
              // Update current candle
              lastCandle[2] = Math.max(lastCandle[2], parseFloat(k.h));
              lastCandle[3] = Math.min(lastCandle[3], parseFloat(k.l));
              lastCandle[4] = price;
              lastCandle[5] = parseFloat(k.v);
            } else if (k.x) {
              // New closed candle
              const candle = [k.t, parseFloat(k.o), parseFloat(k.h), parseFloat(k.l), price, parseFloat(k.v)];
              candleCache[coin.id].push(candle);
              if (candleCache[coin.id].length > 150) candleCache[coin.id].shift();
              db.saveCandles(coin.id, [candle]);
            }
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    wsConnection.on('close', () => {
      addLog('Binance WS disconnected — reconnecting in 5s...', 'warn');
      setTimeout(connectBinanceWS, 5000);
    });

    wsConnection.on('error', (err) => {
      addLog(`Binance WS error: ${err.message}`, 'error');
    });
  } catch (err) {
    addLog(`Failed to connect Binance WS: ${err.message}`, 'error');
    setTimeout(connectBinanceWS, 10000);
  }
}

// ═══════════════════════════════════════════════════════════════
// BOT LOOP
// ═══════════════════════════════════════════════════════════════

function botTick() {
  if (!botRunning) return;

  // ─── 1. Check open positions against live prices ───
  const closed = riskEngine.checkPositions(livePrices);
  for (const trade of closed) {
    db.saveTrade(trade);
    const emoji = trade.pnl > 0 ? '🟢' : '🔴';
    addLog(
      `${emoji} ${trade.reason.toUpperCase()} ${trade.coin} ${trade.direction} | ` +
      `${trade.pnl > 0 ? '+' : ''}$${trade.pnl.toFixed(0)} (${trade.rResult > 0 ? '+' : ''}${trade.rResult.toFixed(1)}R)`,
      trade.pnl > 0 ? 'success' : 'error'
    );
  }

  // ─── 2. Update trailing stops ───
  const atrValues = {};
  for (const coin of COINS) {
    const candles = candleCache[coin.id];
    if (candles) {
      atrValues[coin.id] = signalEngine.computeATR(candles);
    }
  }
  riskEngine.updateTrailingStops(livePrices, atrValues);

  // ─── 3. Scan for new signals ───
  for (const coin of COINS) {
    // Don't open multiple positions on same coin
    if (riskEngine.openPositions.find(p => p.coin === coin.id)) continue;

    const candles = candleCache[coin.id];
    if (!candles || candles.length < 30) continue;

    const signal = signalEngine.evaluate(coin.id, coin.group, candles);
    if (!signal) continue;

    // ─── 4. Size through risk engine ───
    const sized = riskEngine.sizePosition(signal);

    if (sized.approved) {
      const pos = riskEngine.openPosition(sized);
      if (pos) {
        db.saveTrade(pos);
        db.saveSignal(signal, true);
        addLog(
          `✅ ${pos.direction} ${pos.coin} | Entry: $${pos.entry.toFixed(2)} | ` +
          `Stop: $${pos.stop.toFixed(2)} | Target: $${pos.target.toFixed(2)} | ` +
          `Risk: $${pos.riskCash.toFixed(0)} | R:R ${pos.rr.toFixed(1)} | ` +
          `Kelly f=${pos.kellyF.toFixed(4)}`,
          'success'
        );
      }
    } else {
      db.saveSignal(signal, false, sized.reason);
      addLog(`⚠️ ${signal.coin} ${signal.direction} rejected: ${sized.reason}`, 'warn');
    }
  }

  // ─── 5. Save equity snapshot ───
  const perf = riskEngine.getPerformance();
  db.saveEquity(perf.equity, perf.peakEquity, perf.currentDD);

  // ─── 6. Persist state ───
  db.setState('risk_engine', riskEngine.exportState());
}

// ═══════════════════════════════════════════════════════════════
// API ROUTES
// ═══════════════════════════════════════════════════════════════

// ─── Dashboard summary ───
app.get('/api/dashboard', (req, res) => {
  const perf = riskEngine.getPerformance();
  res.json({
    ...perf,
    botRunning,
    livePrices,
    logs: logs.slice(0, 50),
    coins: COINS.map(c => ({
      ...c,
      price: livePrices[c.id] || 0,
      hasData: !!candleCache[c.id],
    })),
  });
});

// ─── Performance metrics ───
app.get('/api/performance', (req, res) => {
  res.json(riskEngine.getPerformance());
});

// ─── Equity history ───
app.get('/api/equity', (req, res) => {
  const limit = parseInt(req.query.limit) || 500;
  res.json(db.getEquityHistory(limit));
});

// ─── Trades ───
app.get('/api/trades', (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const status = req.query.status || null;
  res.json(db.getTrades(limit, status));
});

// ─── Signals ───
app.get('/api/signals', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  res.json(db.getSignals(limit));
});

// ─── Open positions ───
app.get('/api/positions', (req, res) => {
  res.json(riskEngine.openPositions);
});

// ─── Live prices ───
app.get('/api/prices', (req, res) => {
  res.json(livePrices);
});

// ─── Candles ───
app.get('/api/candles/:coin', (req, res) => {
  const coin = req.params.coin.toUpperCase();
  const candles = candleCache[coin] || [];
  res.json(candles);
});

// ─── Logs ───
app.get('/api/logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  res.json(logs.slice(0, limit));
});

// ─── Stats ───
app.get('/api/stats', (req, res) => {
  res.json(db.getStats());
});

// ─── Bot control ───
app.post('/api/bot/start', async (req, res) => {
  if (botRunning) return res.json({ status: 'already_running' });
  botRunning = true;
  addLog('▶ Bot started', 'success');

  // Refresh candle data
  await initCandleCache();

  // Run tick every 60 seconds (1-hour candles, check every minute)
  botInterval = setInterval(botTick, 60 * 1000);
  // Run first tick immediately
  botTick();

  res.json({ status: 'started' });
});

app.post('/api/bot/stop', (req, res) => {
  botRunning = false;
  if (botInterval) clearInterval(botInterval);
  addLog('⏹ Bot stopped', 'info');
  db.setState('risk_engine', riskEngine.exportState());
  res.json({ status: 'stopped' });
});

// ─── Config ───
app.get('/api/config', (req, res) => {
  res.json({
    equity: riskEngine.equity,
    maxDrawdown: riskEngine.maxDrawdown,
    kellyFraction: riskEngine.kellyFraction,
    perTradeRiskMax: riskEngine.perTradeRiskMax,
    portRiskMax: riskEngine.portRiskMax,
    ddBrakeLevel: riskEngine.ddBrakeLevel,
    ddKillLevel: riskEngine.ddKillLevel,
    minRR: riskEngine.minRR,
    groupCaps: riskEngine.groupCaps,
    regime: riskEngine.regime,
    coins: COINS,
  });
});

app.post('/api/config', (req, res) => {
  const c = req.body;
  if (c.equity !== undefined) riskEngine.equity = c.equity;
  if (c.maxDrawdown !== undefined) riskEngine.maxDrawdown = c.maxDrawdown;
  if (c.kellyFraction !== undefined) riskEngine.kellyFraction = c.kellyFraction;
  if (c.perTradeRiskMax !== undefined) riskEngine.perTradeRiskMax = c.perTradeRiskMax;
  if (c.portRiskMax !== undefined) riskEngine.portRiskMax = c.portRiskMax;
  if (c.regime !== undefined) riskEngine.regime = c.regime;
  if (c.groupCaps !== undefined) Object.assign(riskEngine.groupCaps, c.groupCaps);
  db.setState('risk_engine', riskEngine.exportState());
  addLog(`Config updated: ${JSON.stringify(c)}`, 'info');
  res.json({ status: 'updated' });
});

// ─── Regime control ───
app.post('/api/regime/:level', (req, res) => {
  const level = parseInt(req.params.level);
  if (![0, 1, 2].includes(level)) return res.status(400).json({ error: 'Invalid regime: 0, 1, or 2' });
  riskEngine.regime = level;
  const labels = { 0: 'RISK-OFF', 1: 'NEUTRAL', 2: 'RISK-ON' };
  addLog(`Regime changed to ${labels[level]} (×${riskEngine.regimeScalars[level]})`, 'info');
  db.setState('risk_engine', riskEngine.exportState());
  res.json({ regime: level, label: labels[level] });
});

// ─── Reset ───
app.post('/api/reset', (req, res) => {
  botRunning = false;
  if (botInterval) clearInterval(botInterval);
  const newEquity = req.body.equity || 100000;
  riskEngine.equity = newEquity;
  riskEngine.peakEquity = newEquity;
  riskEngine.openPositions = [];
  riskEngine.tradeHistory = [];
  riskEngine.pnlHistory = [];
  riskEngine.equityHistory = [{ equity: newEquity, timestamp: Date.now() }];
  riskEngine.consecutiveLosses = 0;
  logs = [];
  db.setState('risk_engine', riskEngine.exportState());
  addLog(`🔄 Full reset to $${newEquity}`, 'info');
  res.json({ status: 'reset', equity: newEquity });
});

// ─── SPA fallback ───
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ═══════════════════════════════════════════════════════════════
// STARTUP
// ═══════════════════════════════════════════════════════════════

async function start() {
  console.log(`
  ╔══════════════════════════════════════╗
  ║     ◈ NEXUS OBSERVATORY v1.0        ║
  ║     Crypto Risk Engine + Dashboard   ║
  ║     Paper Trading · Real Data        ║
  ╚══════════════════════════════════════╝
  `);

  // Fetch initial data
  await initCandleCache();

  // Connect WebSocket for live updates
  connectBinanceWS();

  // Start server
  app.listen(PORT, '0.0.0.0', () => {
    addLog(`Nexus Observatory running on port ${PORT}`, 'success');
    console.log(`\n  Dashboard: http://localhost:${PORT}\n`);
  });
}

start().catch(err => {
  console.error('Startup failed:', err);
  process.exit(1);
});
