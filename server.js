// ═══════════════════════════════════════════════════════════════
// NEXUS OBSERVATORY v2.0 — Main Server
// Hybrid AI Brain: Groq (Macro) + Gemma 4 (Quant)
// ═══════════════════════════════════════════════════════════════
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');
const path = require('path');
const { RiskEngine, SignalEngine } = require('./risk-engine');
const DataStore = require('./data-store');
const { AIEngine, buildCandleSummary, fetchHeadlines } = require('./ai-engine');

// ─── CONFIG ───
const PORT = process.env.PORT || 3000;
const BINANCE_WS_ENDPOINTS = [
  'wss://data-stream.binance.vision/stream',
  'wss://stream.binance.com:9443/stream',
  'wss://stream.binance.com:443/stream',
];
const BINANCE_REST = 'https://data-api.binance.vision/api/v3';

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

// ─── INIT ───
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = new DataStore(path.join(__dirname, 'data'));
const riskEngine = new RiskEngine();
const signalEngine = new SignalEngine();
const aiEngine = new AIEngine();
const RegimeOverlay = require('./regime-overlay');
const regimeOverlay = new RegimeOverlay();

// ─── RESTORE STATE ───
const savedState = db.getState('risk_engine');
if (savedState) {
  riskEngine.importState(savedState);
  console.log(`[NEXUS] Restored state: equity=$${riskEngine.equity.toFixed(0)}, ${riskEngine.tradeHistory.length} trades`);
}
const savedAI = db.getState('ai_engine');
if (savedAI) {
  aiEngine.importState(savedAI);
  console.log(`[NEXUS] Restored AI state: strategy=${aiEngine.getCurrentStrategy()}, regime=${aiEngine.getCurrentRegime()}`);
}

// ─── SENTIMENT TRACKER (server-managed, feeds signal quality scorer) ───
let currentSentiment = {};
function injectSentiment(coinId, score, text, source = 'User') {
  currentSentiment[coinId] = { score, text, timestamp: Date.now(), source };
  db.saveSentiment(coinId, score, text, source);
}

// ─── TRAINING DATA HARVESTER (10K dataset, moved from old ai-engine) ───
const _harvestSeen = new Map();
const _harvestStats = { accepted: 0, rejected: 0, byQuality: { high: 0, medium: 0, low: 0 } };

function harvestTrainingData(coinId, outcome, trade) {
  const sentiment = currentSentiment[coinId] || { score: 0, text: 'Neutral', source: 'System' };
  const pctOrPnl = typeof trade.pnl === 'number' ? trade.pnl : 0;
  const isRealTrade = trade.reason && trade.reason !== 'volatility_spike' && trade.reason !== 'ai_verification';
  const isSynthetic = sentiment.source === 'X-Simulated';
  if (isSynthetic && !isRealTrade) { _harvestStats.rejected++; return; }
  if (trade.reason === 'volatility_spike' && Math.abs(pctOrPnl) < 1.5) { _harvestStats.rejected++; return; }
  const dedupeKey = (isRealTrade && trade.id)
    ? `trade|${trade.id}`
    : `${coinId}|${sentiment.text}|${trade.direction || ''}`;
  const lastSeen = _harvestSeen.get(dedupeKey) || 0;
  if (Date.now() - lastSeen < 10 * 60 * 1000) { _harvestStats.rejected++; return; }
  _harvestSeen.set(dedupeKey, Date.now());
  if (_harvestSeen.size > 500) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [k, v] of _harvestSeen) if (v < cutoff) _harvestSeen.delete(k);
  }
  const absR = Math.abs(trade.rResult || 0);
  let quality = 'low';
  if (isRealTrade && absR >= 2 && !isSynthetic) quality = 'high';
  else if (isRealTrade && absR >= 1) quality = 'medium';
  const pair = {
    instruction: 'Analyze the market reaction to sentiment and evaluate the trading decision.',
    input: `Sentiment: "${sentiment.text}" (Impact: ${sentiment.score}, Source: ${sentiment.source}). Action: ${trade.direction} on ${coinId}.`,
    output: `Result: ${outcome}. PnL: ${pctOrPnl > 0 ? '+' : ''}${pctOrPnl.toFixed(2)}. R: ${(trade.rResult || 0).toFixed(2)}.`,
    metadata: { coin: coinId, type: trade.reason, quality, rResult: trade.rResult || 0, ts: Date.now() }
  };
  db.saveTrainingPair(pair);
  _harvestStats.accepted++;
  _harvestStats.byQuality[quality]++;
}

// ─── LIVE PRICES ───
let livePrices = {};
let candleCache = {};  // { coinId: [ [ts, o, h, l, c, v], ... ] }
let botRunning = false;
let botInterval = null;
let wsConnection = null;
let wsReconnectTimer = null;
let wsPingTimer = null;
let wsEndpointIndex = 0;
let wsFailures = 0;
let wsConnected = false;
let wsConnectedAt = 0;
let lastWsMessageAt = 0;
let restPollTimer = null;
let logs = [];
let lastOverlayPoll = 0;
let lastKlineRetry = 0;
let manualRegimeOverride = null; // { level, setAt } — respected until next AI plan refresh
let lastEquitySaved = { equity: null, dd: null, ts: 0 };
const snapshotCooldowns = {}; // { coinId: timestamp }
const SNAPSHOT_COOLDOWN_MS = 15 * 60 * 1000;
const technicalCooldowns = {}; // { coinId: timestamp } prevent same-tick / rapid whipsaw re-entry
const TECHNICAL_COOLDOWN_MS = 30 * 60 * 1000;
const rejectedSignalCooldowns = {}; // { key: timestamp } prevent flooding signals.json every 60s
const REJECTED_SIGNAL_COOLDOWN_MS = 15 * 60 * 1000;
const researchCooldowns = {}; // { coinId: timestamp } prevent 60s re-entry loops on stopped research trades
const RESEARCH_COOLDOWN_MS = 4 * 60 * 60 * 1000;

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
  const endpoints = [
    `${BINANCE_REST}/klines`,
    'https://api.binance.com/api/v3/klines',
    'https://api1.binance.com/api/v3/klines',
    'https://api2.binance.com/api/v3/klines',
    'https://api3.binance.com/api/v3/klines',
  ];
  for (const base of endpoints) {
    try {
      const url = `${base}?symbol=${symbol}&interval=${interval}&limit=${limit}`;
      const res = await fetch(url, {
        signal: AbortSignal.timeout(10000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        }
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        return data.map(k => [
          k[0],           // timestamp
          parseFloat(k[1]), // open
          parseFloat(k[2]), // high
          parseFloat(k[3]), // low
          parseFloat(k[4]), // close
          parseFloat(k[5]), // volume
        ]);
      }
    } catch (err) {
      // Try next endpoint
    }
  }
  addLog(`Failed to fetch klines for ${symbol} across all endpoints`, 'error');
  return null;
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
 * REST fallback polling when WebSocket is unavailable or stale
 */
async function pollRestCandles() {
  for (const coin of COINS) {
    const existing = candleCache[coin.id];
    const lastTs = existing && existing.length ? existing[existing.length - 1][0] : 0;
    const staleGap = !lastTs || (Date.now() - lastTs) > 2 * 3600 * 1000 || existing.length < 50;
    const latest = await fetchKlines(coin.symbol, '1h', staleGap ? 100 : 3);
    if (!latest || !latest.length) continue;
    const newest = latest[latest.length - 1];
    livePrices[coin.id] = newest[4];
    if (!candleCache[coin.id] || staleGap) {
      candleCache[coin.id] = latest;
      db.saveCandles(coin.id, candleCache[coin.id]);
      continue;
    }
    for (const c of latest) {
      const last = candleCache[coin.id][candleCache[coin.id].length - 1];
      if (last && last[0] === c[0]) {
        candleCache[coin.id][candleCache[coin.id].length - 1] = c;
      } else if (!last || c[0] > last[0]) {
        candleCache[coin.id].push(c);
        if (candleCache[coin.id].length > 150) candleCache[coin.id].shift();
      }
    }
    db.saveCandles(coin.id, candleCache[coin.id]);
  }
}

function ensureRestFallback(enable) {
  if (enable && !restPollTimer) {
    restPollTimer = setInterval(() => {
      if (!wsConnected) pollRestCandles().catch(() => {});
    }, 60 * 1000);
  } else if (!enable && restPollTimer) {
    clearInterval(restPollTimer);
    restPollTimer = null;
  }
}

function cleanupWS() {
  if (wsPingTimer) {
    clearInterval(wsPingTimer);
    wsPingTimer = null;
  }
  if (wsConnection) {
    try { wsConnection.removeAllListeners(); } catch (_) {}
    try { wsConnection.terminate(); } catch (_) {}
    wsConnection = null;
  }
  wsConnected = false;
}

/**
 * Connect to Binance WebSocket for real-time price updates (with mirror, heartbeat, 23h recycle, & REST fallback)
 */
function connectBinanceWS() {
  cleanupWS();
  const streams = COINS.map(c => `${c.symbol.toLowerCase()}@kline_1h`).join('/');
  const baseWs = BINANCE_WS_ENDPOINTS[wsEndpointIndex % BINANCE_WS_ENDPOINTS.length];
  const wsUrl = `${baseWs}?streams=${streams}`;

  try {
    const sock = new WebSocket(wsUrl);
    wsConnection = sock;

    sock.on('open', () => {
      if (wsConnection !== sock) return;
      wsConnected = true;
      wsConnectedAt = Date.now();
      lastWsMessageAt = Date.now();
      wsFailures = 0;
      ensureRestFallback(false);
      addLog(`Connected to Binance WebSocket (${baseWs})`, 'success');

      wsPingTimer = setInterval(() => {
        if (wsConnection === sock && sock.readyState === WebSocket.OPEN) {
          try { sock.ping(); } catch (_) {}
        }
      }, 30 * 1000);
    });

    sock.on('ping', () => {
      if (wsConnection === sock) lastWsMessageAt = Date.now();
    });

    sock.on('pong', () => {
      if (wsConnection === sock) lastWsMessageAt = Date.now();
    });

    sock.on('message', (data) => {
      if (wsConnection !== sock) return;
      lastWsMessageAt = Date.now();
      try {
        const raw = JSON.parse(data);
        // Combined-stream payload wraps the event as { stream, data }
        const msg = raw.data || raw;
        if (msg.e === 'kline') {
          const k = msg.k;
          const coin = COINS.find(c => c.symbol === k.s);
          if (!coin) return;

          const price = parseFloat(k.c);
          livePrices[coin.id] = price;

          // Update candle cache (initialize if REST boot fetch missed this coin)
          if (!candleCache[coin.id]) {
            candleCache[coin.id] = [];
          }
          const lastCandle = candleCache[coin.id][candleCache[coin.id].length - 1];
          if (lastCandle && lastCandle[0] === k.t) {
            // Update current candle
            lastCandle[2] = Math.max(lastCandle[2], parseFloat(k.h));
            lastCandle[3] = Math.min(lastCandle[3], parseFloat(k.l));
            lastCandle[4] = price;
            lastCandle[5] = parseFloat(k.v);
          } else {
            // New candle started
            const candle = [k.t, parseFloat(k.o), parseFloat(k.h), parseFloat(k.l), price, parseFloat(k.v)];
            candleCache[coin.id].push(candle);
            if (candleCache[coin.id].length > 150) candleCache[coin.id].shift();
          }

          // Save to DB only when closed
          if (k.x) {
            db.saveCandles(coin.id, candleCache[coin.id]);
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    sock.on('close', () => {
      if (wsConnection !== sock) return;
      cleanupWS();
      wsFailures++;
      wsEndpointIndex = (wsEndpointIndex + 1) % BINANCE_WS_ENDPOINTS.length;
      ensureRestFallback(true);
      const backoffMs = Math.min(5 * 60 * 1000, 5000 * Math.pow(2, Math.max(0, wsFailures - 1)));
      if (wsFailures <= 3 || wsFailures % 10 === 0) {
        addLog(`Binance WS disconnected — trying next endpoint in ${Math.round(backoffMs / 1000)}s (REST fallback active)`, 'warn');
      }
      if (!wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          connectBinanceWS();
        }, backoffMs);
      }
    });

    sock.on('error', (err) => {
      if (wsConnection !== sock) return;
      if (wsFailures <= 3 || wsFailures % 10 === 0) {
        addLog(`Binance WS error (${baseWs}): ${err.message}`, 'error');
      }
    });
  } catch (err) {
    cleanupWS();
    wsFailures++;
    wsEndpointIndex = (wsEndpointIndex + 1) % BINANCE_WS_ENDPOINTS.length;
    ensureRestFallback(true);
    addLog(`Failed to connect Binance WS: ${err.message}`, 'error');
    if (!wsReconnectTimer) {
      wsReconnectTimer = setTimeout(() => {
        wsReconnectTimer = null;
        connectBinanceWS();
      }, 15000);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// BOT LOOP
// ═══════════════════════════════════════════════════════════════

function botTick() {
  try {
    return _botTickInner();
  } catch (err) {
    addLog(`botTick crashed: ${err.message}`, 'error');
    console.error(err);
  }
}

function _botTickInner() {
  if (!botRunning) return;

  // Watchdog: detect silent/frozen WebSocket (e.g. half-open TCP or 24h Binance limit) and proactively recycle at 23h
  const nowWs = Date.now();
  const wsStale = wsConnected && lastWsMessageAt > 0 && (nowWs - lastWsMessageAt) > 2 * 60 * 1000;
  const wsExpired = wsConnected && wsConnectedAt > 0 && (nowWs - wsConnectedAt) >= 23 * 60 * 60 * 1000;
  if (wsStale || wsExpired) {
    addLog(
      wsStale
        ? 'Binance WS stale (>2m without ticks) — forcing reconnect + REST sync'
        : 'Binance WS 23h proactive recycle — reconnecting cleanly',
      'warn'
    );
    wsEndpointIndex = (wsEndpointIndex + (wsStale ? 1 : 0)) % BINANCE_WS_ENDPOINTS.length;
    ensureRestFallback(true);
    pollRestCandles().catch(() => {});
    connectBinanceWS();
  }

  // Poll Binance Futures for OI/Funding every 5 minutes
  if (Date.now() - lastOverlayPoll >= 5 * 60 * 1000) {
    lastOverlayPoll = Date.now();
    regimeOverlay.pollBinance(COINS).catch(err => console.error(err));
  }

  // Backfill any coin missing historical candles or lagging >2h behind
  if (Date.now() - lastKlineRetry >= 2 * 60 * 1000) {
    const missing = COINS.filter(c => {
      const arr = candleCache[c.id];
      if (!arr || arr.length < 50) return true;
      return (Date.now() - arr[arr.length - 1][0]) > 2 * 3600 * 1000;
    });
    if (missing.length > 0) {
      lastKlineRetry = Date.now();
      (async () => {
        for (const coin of missing) {
          const candles = await fetchKlines(coin.symbol, '1h', 100);
          if (candles) {
            candleCache[coin.id] = candles;
            livePrices[coin.id] = candles[candles.length - 1][4];
            db.saveCandles(coin.id, candles);
            addLog(`Backfilled ${candles.length} candles for ${coin.id} @ $${livePrices[coin.id].toFixed(2)}`, 'info');
          }
          await new Promise(r => setTimeout(r, 250));
        }
      })().catch(() => {});
    }
  }

  // ─── 0. Daily Reset ───
  const today = new Date().toDateString();
  if (riskEngine.lastResetDate !== today) {
    riskEngine.dailyPnL = 0;
    riskEngine.lastResetDate = today;
    addLog('Daily PnL Reset', 'info');
  }

  // ─── 1. Apply AI Brain outputs ───
  riskEngine.candleCache = candleCache;
  signalEngine.currentSentiment = currentSentiment;

  // Strategy + Regime from AI plan (respecting manual regime override until next AI plan)
  const strategy = aiEngine.getCurrentStrategy();
  signalEngine.activeStrategy = strategy;
  riskEngine.activeStrategy = strategy;
  if (manualRegimeOverride && (!aiEngine.lastPlanAt || manualRegimeOverride.setAt > aiEngine.lastPlanAt)) {
    riskEngine.regime = manualRegimeOverride.level;
  } else {
    manualRegimeOverride = null;
    riskEngine.regime = aiEngine.getCurrentRegime();
  }

  // Apply AI-recommended risk params (only if plan exists with confidence)
  const aiParams = aiEngine.getCurrentRiskParams();
  if (aiEngine.lastPlan && aiEngine.lastPlan.confidence_overall > 0) {
    const rawKelly = Number(aiParams.kelly_fraction);
    if (Number.isFinite(rawKelly) && rawKelly > 0) {
      riskEngine.kellyFraction = Math.min(0.50, Math.max(0.05, rawKelly));
    }

    // Scale decimal formats (e.g. 0.02) to percentage format (e.g. 2) and clamp within safe bounds
    let perTrade = Number(aiParams.per_trade_risk_pct);
    if (Number.isFinite(perTrade) && perTrade > 0) {
      if (perTrade <= 0.1) perTrade *= 100;
      riskEngine.perTradeRiskMax = Math.min(0.05, Math.max(0.0025, perTrade / 100));
    }

    let portRisk = Number(aiParams.portfolio_risk_cap_pct);
    if (Number.isFinite(portRisk) && portRisk > 0) {
      if (portRisk <= 0.3) portRisk *= 100;
      riskEngine.portRiskMax = Math.min(0.15, Math.max(0.01, portRisk / 100));
    }

    const rawMinRR = Number(aiParams.min_rr);
    if (Number.isFinite(rawMinRR) && rawMinRR > 0) {
      riskEngine.minRR = Math.min(5.0, Math.max(1.5, rawMinRR));
    }
  }

  // AI avoid list
  const avoidCoins = new Set((aiEngine.lastPlan?.coins_to_avoid_today || []).map(c => c.coin));

  // ─── 2. Check open positions against live prices ───
  const closed = riskEngine.checkPositions(livePrices);
  for (const trade of closed) {
    technicalCooldowns[trade.coin] = Date.now();
    db.saveTrade(trade);
    const emoji = trade.pnl > 0 ? '🟢' : '🔴';
    const r = Number(trade.rResult) || 0;
    const pnl = Number(trade.pnl) || 0;
    addLog(
      `${emoji} ${(trade.reason || '?').toUpperCase()} ${trade.coin} ${trade.direction} | ` +
      `${pnl > 0 ? '+' : ''}$${pnl.toFixed(0)} (${r > 0 ? '+' : ''}${r.toFixed(1)}R)`,
      pnl > 0 ? 'success' : 'error'
    );
    // Harvest training data from closed trades
    harvestTrainingData(trade.coin, pnl > 0 ? 'SUCCESS' : 'FAILURE', trade);
    // Log self-correction feedback for AI learning tab
    db.saveLearningLog({
      status: pnl > 0 ? 'SUCCESS' : 'FAILURE',
      coin: trade.coin,
      source: trade.source || 'TECHNICAL',
      rResult: r,
      evaluation: `${trade.coin} ${trade.direction} (${trade.source || 'TECHNICAL'}) closed via ${trade.reason || 'exit'} at ${r >= 0 ? '+' : ''}${r.toFixed(2)}R (${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}).`
    });
  }

  // ─── 3. Update trailing stops ───
  const atrValues = {};
  for (const coin of COINS) {
    const candles = candleCache[coin.id];
    if (candles) {
      atrValues[coin.id] = signalEngine.computeATR(candles);
    }
  }
  riskEngine.updateTrailingStops(livePrices, atrValues);

  // ─── 4. Scan for new signals ───
  for (const coin of COINS) {
    // Tag significant price moves + harvest volatility data
    const candles = candleCache[coin.id];
    if (candles && candles.length > 2) {
      const prev = candles[candles.length - 2][4];
      const cur = livePrices[coin.id];
      if (prev > 0) {
        const pct = (cur - prev) / prev * 100;
        if (Math.abs(pct) >= 1.5) {
          const now = Date.now();
          if (!snapshotCooldowns[coin.id] || (now - snapshotCooldowns[coin.id]) >= SNAPSHOT_COOLDOWN_MS) {
            snapshotCooldowns[coin.id] = now;
            db.saveSnapshot({
              coin: coin.id,
              data: {
                price: cur, pctChange: pct,
                sentimentScore: (currentSentiment[coin.id] || {}).score || 0,
                sentimentText: (currentSentiment[coin.id] || {}).text || 'Neutral',
                timestamp: now
              }
            });
            addLog(`[AI] Marked ${coin.id} volatility (${pct.toFixed(1)}%)`, 'info');
          }
          harvestTrainingData(coin.id, pct > 0 ? 'BOUNCE' : 'DROP', {
            pnl: pct, direction: pct > 0 ? 'UP' : 'DOWN', reason: 'volatility_spike'
          });
        }
      }
    }

    // Skip AI-flagged avoid coins
    if (avoidCoins.has(coin.id)) continue;

    if (!candles || candles.length < 30) continue;

    const result = signalEngine.evaluate(coin.id, coin.group, candles, riskEngine.minRR, candleCache['BTC']);
    if (!result) continue;

    // Record battle stats for ALL coins every tick so open virtual positions can settle
    if (result.results) {
      riskEngine.updateBattleStats(result.results, {
        coin: coin.id,
        atr: atrValues[coin.id] || result.atr || 0,
        prices: livePrices,
      });
    }

    // Don't open multiple positions on same coin
    if (riskEngine.openPositions.find(p => p.coin === coin.id)) continue;

    // Respect post-close cooldown to prevent same-tick / 60s whipsaw re-entries
    if (technicalCooldowns[coin.id] && (Date.now() - technicalCooldowns[coin.id]) < TECHNICAL_COOLDOWN_MS) continue;

    if (result.rejected) {
      const rejKey = `${coin.id}|${result.direction || ''}|${result.rejectReason || ''}`;
      const nowTs = Date.now();
      if (!rejectedSignalCooldowns[rejKey] || (nowTs - rejectedSignalCooldowns[rejKey]) >= REJECTED_SIGNAL_COOLDOWN_MS) {
        rejectedSignalCooldowns[rejKey] = nowTs;
        db.saveSignal({
          coin: coin.id, group: coin.group, direction: result.direction,
          entry: result.entry, stop: result.stop, rsi: result.rsi,
          timestamp: nowTs, qualityScore: result.qualityScore
        }, false, result.rejectReason);
      }
      continue;
    }

    const signal = result.direction ? result : null;
    if (!signal) continue;
    signal.direction = signal.direction || signal.type.replace('ENTRY_', '');
    const sized = riskEngine.sizePosition(signal, regimeOverlay);

    if (sized.approved) {
      const pos = riskEngine.openPosition(sized);
      if (pos) {
        db.saveTrade(pos);
        db.saveSignal(signal, true);
        addLog(
          `✅ [TECHNICAL] ${pos.direction} ${pos.coin} | Q:${signal.qualityScore} | ` +
          `Entry: $${pos.entry.toFixed(2)} | Stop: $${pos.stop.toFixed(2)} | Target: $${pos.target.toFixed(2)}`,
          'success'
        );
      }
    } else {
      const rejKey = `${signal.coin}|${signal.direction}|${sized.reason || ''}`;
      const nowTs = Date.now();
      if (!rejectedSignalCooldowns[rejKey] || (nowTs - rejectedSignalCooldowns[rejKey]) >= REJECTED_SIGNAL_COOLDOWN_MS) {
        rejectedSignalCooldowns[rejKey] = nowTs;
        db.saveSignal(signal, false, sized.reason);
        addLog(`⚠️ ${signal.coin} ${signal.direction} rejected: ${sized.reason}`, 'warn');
      }
    }
  }

  // ─── 5. Research signals from AI Plan ───
  const plan = aiEngine.lastPlan;
  if (plan && plan.coins_to_watch_today && plan.confidence_overall > 0.3) {
    const now = Date.now();
    for (const watch of plan.coins_to_watch_today) {
      const watchCoinId = watch.coin === 'RNDR' ? 'RENDER' : watch.coin;
      const coin = COINS.find(c => c.id === watchCoinId);
      if (!coin) continue;
      if (avoidCoins.has(coin.id) || avoidCoins.has(watch.coin)) continue;
      if (riskEngine.openPositions.some(p => p.coin === coin.id)) continue;
      if (technicalCooldowns[coin.id] && (now - technicalCooldowns[coin.id]) < TECHNICAL_COOLDOWN_MS) continue;
      if (watch.signal_quality === 'low') continue;
      if (researchCooldowns[coin.id] && (now - researchCooldowns[coin.id]) < RESEARCH_COOLDOWN_MS) continue;

      let direction = null;
      if (watch.bias === 'long') direction = 'LONG';
      else if (watch.bias === 'short') direction = 'SHORT';
      if (!direction) continue;

      const candles = candleCache[coin.id];
      if (!signalEngine.confirmResearchSignal(coin.id, direction, candles, candleCache['BTC'])) continue;
      const atr = candles ? signalEngine.computeATR(candles) : null;
      const lastPrice = livePrices[coin.id];
      if (!atr || !lastPrice) continue;

      const resSignal = {
        coin: coin.id, group: coin.group, direction,
        entry: lastPrice,
        stop: direction === 'LONG' ? lastPrice - 2 * atr : lastPrice + 2 * atr,
        target: direction === 'LONG' ? lastPrice + 6 * atr : lastPrice - 6 * atr,
        atr, price: lastPrice,
        winProb: Math.min(0.70, (plan.confidence_overall * 0.6) + 0.2),
        avgWinR: 3.0, avgLossR: 1.0,
        timestamp: now, source: 'RESEARCH'
      };

      const sized = riskEngine.sizePosition(resSignal, regimeOverlay);
      if (sized.approved) {
        const pos = riskEngine.openPosition(sized);
        if (pos) {
          researchCooldowns[coin.id] = now;
          db.saveTrade(pos);
          db.saveSignal(resSignal, true);
          addLog(`🚀 [RESEARCH] ${pos.coin} ${pos.direction} (AI: ${(plan.confidence_overall * 100).toFixed(0)}%)`, 'success');
        }
      }
    }
  }

  // ─── 6. Save equity snapshot (when changed or every 15m) ───
  const perf = riskEngine.getPerformance();
  const eqNow = Date.now();
  const eqChanged = lastEquitySaved.equity === null || Math.abs(perf.equity - lastEquitySaved.equity) > 0.01;
  if (eqChanged || (eqNow - lastEquitySaved.ts) >= 15 * 60 * 1000) {
    lastEquitySaved = { equity: perf.equity, dd: perf.currentDD, ts: eqNow };
    db.saveEquity(perf.equity, perf.peakEquity, perf.currentDD);
  }

  // ─── 7. Persist state ───
  db.setState('risk_engine', riskEngine.exportState());
  db.setState('ai_engine', aiEngine.exportState());
}

// ═══════════════════════════════════════════════════════════════
// API ROUTES
// ═══════════════════════════════════════════════════════════════

// ─── Dashboard summary ───
app.get('/api/dashboard', (req, res) => {
  const perf = riskEngine.getPerformance();
  res.json({
    ...perf,
    kellyFraction: riskEngine.kellyFraction,
    perTradeRiskMax: riskEngine.perTradeRiskMax,
    portRiskMax: riskEngine.portRiskMax,
    maxDrawdown: riskEngine.maxDrawdown,
    botRunning,
    wsConnected,
    lastWsMessageAt,
    livePrices,
    logs: logs.slice(0, 50),
    coins: COINS.map(c => ({
      ...c,
      price: livePrices[c.id] || 0,
      hasData: !!candleCache[c.id],
    })),
    datasetStats: db.getDatasetStats()
  });
});

// API Authentication Middleware for admin commands
function requireAuth(req, res, next) {
  const token = req.headers['x-nexus-key'];
  if (!token || token !== (process.env.NEXUS_API_KEY || 'godmode')) {
    return res.status(401).json({ error: 'Unauthorized. Missing or invalid x-nexus-key header.' });
  }
  next();
}

app.get('/api/dataset/stats', (req, res) => {
  res.json(db.getDatasetStats());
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

// ─── AI / Sentiment ───
app.get('/api/sentiment', (req, res) => {
  res.json(db.getSentiment(50));
});

app.post('/api/sentiment/inject', requireAuth, (req, res) => {
  const { coin, score, text, source } = req.body;
  if (!coin || score === undefined) return res.status(400).json({ error: 'Missing coin or score' });
  injectSentiment(coin, score, text || 'Manual Entry', source || 'User');
  res.json({ status: 'injected' });
});

app.get('/api/snapshots', (req, res) => {
  res.json(db._snapshots.slice(0, 100));
});

// ─── AI / Hybrid Plan (Groq + Gemma 4) ───
app.get('/api/ai/plan', (req, res) => {
  res.json(aiEngine.lastPlan || null);
});

app.post('/api/ai/plan', requireAuth, async (req, res) => {
  try {
    const result = await refreshAIPlan();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ai/status', (req, res) => {
  res.json({
    hasKey: { groq: !!process.env.GROQ_API_KEY, gemma: !!process.env.GEMMA_API_KEY },
    lastPlanAt: aiEngine.lastPlanAt,
    needsRefresh: aiEngine.needsRefresh(12),
    strategy: aiEngine.getCurrentStrategy(),
    regime: aiEngine.getCurrentRegime(),
    logs: aiEngine.logs.slice(0, 20),
    harvestStats: _harvestStats,
  });
});

app.get('/api/ai/learning', (req, res) => {
  res.json({
    logs: db.getLearningLogs(50),
    stats: db.getLearningStats(),
    harvestStats: _harvestStats,
  });
});

// ─── Bot control ───
function startBotLoop() {
  if (botRunning) return false;
  botRunning = true;
  addLog('▶ Bot started', 'success');
  if (botInterval) clearInterval(botInterval);
  botInterval = setInterval(botTick, 60 * 1000);
  botTick();
  return true;
}

app.post('/api/bot/start', requireAuth, async (req, res) => {
  if (botRunning) return res.json({ status: 'already_running' });
  await initCandleCache();
  startBotLoop();
  res.json({ status: 'started' });
});

app.post('/api/bot/stop', requireAuth, (req, res) => {
  botRunning = false;
  if (botInterval) clearInterval(botInterval);
  addLog('⏹ Bot stopped', 'info');
  db.setState('risk_engine', riskEngine.exportState());
  db.setState('ai_engine', aiEngine.exportState());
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

app.post('/api/config', requireAuth, (req, res) => {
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
app.post('/api/regime/:level', requireAuth, (req, res) => {
  const level = parseInt(req.params.level);
  if (![0, 1, 2].includes(level)) return res.status(400).json({ error: 'Invalid regime: 0, 1, or 2' });
  manualRegimeOverride = { level, setAt: Date.now() };
  riskEngine.regime = level;
  const labels = { 0: 'RISK-OFF', 1: 'NEUTRAL', 2: 'RISK-ON' };
  addLog(`Regime changed to ${labels[level]} (×${riskEngine.regimeScalars[level]})`, 'info');
  db.setState('risk_engine', riskEngine.exportState());
  res.json({ regime: level, label: labels[level] });
});

// ─── Reset ───
app.post('/api/reset', requireAuth, (req, res) => {
  botRunning = false;
  if (botInterval) clearInterval(botInterval);
  const newEquity = req.body.equity || 100000;
  riskEngine.reset(newEquity);
  Object.keys(researchCooldowns).forEach(k => delete researchCooldowns[k]);
  Object.keys(technicalCooldowns).forEach(k => delete technicalCooldowns[k]);
  Object.keys(rejectedSignalCooldowns).forEach(k => delete rejectedSignalCooldowns[k]);
  Object.keys(snapshotCooldowns).forEach(k => delete snapshotCooldowns[k]);
  lastEquitySaved = { equity: null, dd: null, ts: 0 };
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
// AI PLAN REFRESH
// ═══════════════════════════════════════════════════════════════

async function refreshAIPlan() {
  addLog('🧠 Generating AI plan (Groq + Gemma 4)...', 'info');
  const perf = riskEngine.getPerformance();
  const headlines = await fetchHeadlines(process.env.NEWS_API_KEY);
  const result = await aiEngine.generateDailyPlan({
    headlines,
    prices: livePrices,
    performanceSummary: {
      equity: perf.equity, totalTrades: perf.totalTrades,
      winRate: perf.winRate, avgR: perf.avgR, sharpe: perf.sharpe,
      currentDD: perf.currentDD, maxDD: perf.maxDD,
      regime: perf.regime, activeStrategy: perf.activeStrategy,
      consecutiveLosses: perf.consecutiveLosses, fortress: perf.fortress,
    },
    tradeStats: db.getStats(),
    riskState: {
      equity: riskEngine.equity, peakEquity: riskEngine.peakEquity,
      regime: riskEngine.regime, consecutiveLosses: riskEngine.consecutiveLosses,
      openPositions: riskEngine.openPositions.length,
      kellyFraction: riskEngine.kellyFraction,
      perTradeRiskMax: riskEngine.perTradeRiskMax,
      portRiskMax: riskEngine.portRiskMax,
    },
    candleSummary: buildCandleSummary(candleCache, signalEngine),
    openPositions: riskEngine.openPositions,
    currentConfig: {
      kellyFraction: riskEngine.kellyFraction,
      perTradeRiskMax: riskEngine.perTradeRiskMax,
      portRiskMax: riskEngine.portRiskMax,
      minRR: riskEngine.minRR,
      regime: riskEngine.regime,
      activeStrategy: riskEngine.activeStrategy,
    },
  });
  db.saveSynthesizerDecision(result);
  db.saveFuturePlan(result);
  db.setState('ai_engine', aiEngine.exportState());
  addLog(`🧠 AI Plan: ${result.final_regime_label} / ${result.final_strategy} (${(result.confidence_overall * 100).toFixed(0)}%)`, 'success');
  return result;
}

// ═══════════════════════════════════════════════════════════════
// STARTUP
// ═══════════════════════════════════════════════════════════════

async function start() {
  console.log(`
  ╔══════════════════════════════════════════╗
  ║     ◈ NEXUS OBSERVATORY v2.0            ║
  ║     Hybrid AI: Groq + Gemma 4           ║
  ║     Paper Trading · Real Data           ║
  ╚══════════════════════════════════════════╝
  `);

  // Check API keys
  if (!process.env.GROQ_API_KEY) console.warn('  ⚠️  GROQ_API_KEY not set — macro analysis disabled');
  if (!process.env.GEMMA_API_KEY) console.warn('  ⚠️  GEMMA_API_KEY not set — quant analysis disabled');

  // Bind HTTP port immediately so cloud health checks never time out during candle init
  app.listen(PORT, '0.0.0.0', () => {
    addLog(`Nexus Observatory v2.0 running on port ${PORT}`, 'success');
    console.log(`\n  Dashboard: http://localhost:${PORT}\n`);
  });

  // Fetch initial data
  await initCandleCache();

  // Connect WebSocket for live updates
  connectBinanceWS();

  // Generate initial AI plan (non-blocking)
  if (process.env.GROQ_API_KEY || process.env.GEMMA_API_KEY) {
    refreshAIPlan().catch(err => addLog(`Initial AI plan failed: ${err.message}`, 'error'));
  }

  // AI Plan refresh check every 15 minutes (auto-recovers fallback plans in 15m; full refresh every 12h)
  setInterval(async () => {
    if (aiEngine.needsRefresh(12)) {
      await refreshAIPlan().catch(err => addLog(`AI plan refresh failed: ${err.message}`, 'error'));
    }
  }, 15 * 60 * 1000);

  // Auto-start bot loop on startup unless explicitly disabled
  if (process.env.AUTO_START_BOT !== 'false') {
    startBotLoop();
  }
}

function shutdown(signal) {
  addLog(`Received ${signal} — flushing state before exit`, 'info');
  botRunning = false;
  if (botInterval) clearInterval(botInterval);
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  cleanupWS();
  ensureRestFallback(false);
  db.setState('risk_engine', riskEngine.exportState());
  db.setState('ai_engine', aiEngine.exportState());
  db.close();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start().catch(err => {
  console.error('Startup failed:', err);
  process.exit(1);
});
