// ═══════════════════════════════════════════════════════════════
// NEXUS DATA STORE — JSON file persistence
// No native deps, works on any Node.js environment
// ═══════════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');

class DataStore {
  constructor(dataDir) {
    this.dir = dataDir || path.join(__dirname, 'data');
    if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });

    this.files = {
      trades: path.join(this.dir, 'trades.json'),
      equity: path.join(this.dir, 'equity.json'),
      signals: path.join(this.dir, 'signals.json'),
      state: path.join(this.dir, 'state.json'),
      candles: path.join(this.dir, 'candles.json'),
      sentiment: path.join(this.dir, 'sentiment.json'),
      snapshots: path.join(this.dir, 'snapshots.json'),
      future_plans: path.join(this.dir, 'plans.json'),
      learning_logs: path.join(this.dir, 'learning.json'),
      synthesizer_decisions: path.join(this.dir, 'synthesizer_decisions.json'),
    };

    this._trades = this._load(this.files.trades, []);
    this._equity = this._load(this.files.equity, []);
    this._signals = this._load(this.files.signals, []);
    this._state = this._load(this.files.state, {});
    this._candles = this._load(this.files.candles, {});
    this._sentiment = this._load(this.files.sentiment, []);
    this._snapshots = this._load(this.files.snapshots, []);
    this._future_plans = this._load(this.files.future_plans, []);
    this._learning_logs = this._load(this.files.learning_logs, []);
    this._synthesizer_decisions = this._load(this.files.synthesizer_decisions, []);

    this._dirty = new Set();
    this._saveTimer = null;
  }

  _load(file, fallback) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) { console.error(`Failed to load ${file}:`, e.message); }
    return fallback;
  }

  _markDirty(key) {
    this._dirty.add(key);
    if (!this._saveTimer) {
      this._saveTimer = setTimeout(() => this._flush(), 2000);
    }
  }

  _flush() {
    this._saveTimer = null;
    for (const key of this._dirty) {
      try {
        const data = key === 'trades' ? this._trades
          : key === 'equity' ? this._equity
          : key === 'signals' ? this._signals
          : key === 'state' ? this._state
          : key === 'candles' ? this._candles : null;
        if (data !== null) {
          fs.writeFileSync(this.files[key], JSON.stringify(data), 'utf8');
        }
        if (key === 'sentiment') fs.writeFileSync(this.files.sentiment, JSON.stringify(this._sentiment, null, 2));
        if (key === 'snapshots') fs.writeFileSync(this.files.snapshots, JSON.stringify(this._snapshots, null, 2));
        if (key === 'future_plans') fs.writeFileSync(this.files.future_plans, JSON.stringify(this._future_plans, null, 2));
        if (key === 'learning_logs') fs.writeFileSync(this.files.learning_logs, JSON.stringify(this._learning_logs, null, 2));
        if (key === 'synthesizer_decisions') fs.writeFileSync(this.files.synthesizer_decisions, JSON.stringify(this._synthesizer_decisions, null, 2));
      } catch (e) { console.error(`Failed to save ${key}:`, e.message); }
    }
    this._dirty.clear();
  }

  saveCandles(coin, candles) {
    this._candles[coin] = candles.slice(-150);
    this._markDirty('candles');
  }

  getCandles(coin, limit = 100) {
    return (this._candles[coin] || []).slice(-limit);
  }

  saveTrade(trade) {
    const idx = this._trades.findIndex(t => t.id === trade.id);
    if (idx >= 0) this._trades[idx] = trade;
    else this._trades.unshift(trade);
    if (this._trades.length > 2000) this._trades = this._trades.slice(0, 2000);
    this._markDirty('trades');
  }

  getTrades(limit = 100, status = null) {
    let data = this._trades;
    if (status) data = data.filter(t => t.status === status);
    return data.slice(0, limit);
  }

  saveEquity(equity, peakEquity, drawdown) {
    this._equity.push({ equity, peak_equity: peakEquity, drawdown, timestamp: Date.now() });
    if (this._equity.length > 5000) this._equity = this._equity.slice(-5000);
    this._markDirty('equity');
  }

  getEquityHistory(limit = 500) {
    return this._equity.slice(-limit);
  }

  saveSignal(signal, executed = false, rejectReason = null) {
    this._signals.unshift({ ...signal, executed, reject_reason: rejectReason, timestamp: signal.timestamp || Date.now() });
    if (this._signals.length > 1000) this._signals = this._signals.slice(0, 1000);
    this._markDirty('signals');
  }

  getSignals(limit = 50) {
    return this._signals.slice(0, limit);
  }

  saveSentiment(coin, score, text = '', source = 'X') {
    this._sentiment.unshift({ coin, score, text, source, timestamp: Date.now() });
    if (this._sentiment.length > 5000) this._sentiment = this._sentiment.slice(0, 5000);
    this._markDirty('sentiment');
  }

  getSentiment(limit = 100) {
    return this._sentiment.slice(0, limit);
  }

  saveSnapshot(snapshot) {
    this._snapshots.unshift(snapshot);
    if (this._snapshots.length > 30) this._snapshots = this._snapshots.slice(0, 30);
    this._markDirty('snapshots');
  }

  saveSynthesizerDecision(decision) {
    this._synthesizer_decisions.unshift(decision);
    if (this._synthesizer_decisions.length > 500) this._synthesizer_decisions = this._synthesizer_decisions.slice(0, 500);
    this._markDirty('synthesizer_decisions');
  }

  saveFuturePlan(plan) {
    this._future_plans.unshift({ ...plan, timestamp: Date.now() });
    if (this._future_plans.length > 100) this._future_plans = this._future_plans.slice(0, 100);
    this._markDirty('future_plans');
  }

  getFuturePlans(limit = 10) {
    return this._future_plans.slice(0, limit);
  }

  getSnapshots(limit = 50) {
    return this._snapshots.slice(0, limit);
  }

  saveLearningLog(log) {
    this._learning_logs.unshift({ ...log, timestamp: Date.now() });
    if (this._learning_logs.length > 500) this._learning_logs = this._learning_logs.slice(0, 500);
    this._markDirty('learning_logs');
  }

  getLearningLogs(limit = 50) {
    return this._learning_logs.slice(0, limit);
  }

  getLearningStats() {
    const total = this._learning_logs.length;
    const successes = this._learning_logs.filter(l => l.status === 'SUCCESS').length;
    return {
      total,
      successRate: total > 0 ? (successes / total) * 100 : 0
    };
  }

  setState(key, value) {
    this._state[key] = { value, updated_at: Date.now() };
    this._markDirty('state');
  }

  getState(key) {
    const entry = this._state[key];
    return entry ? entry.value : null;
  }

  getStats() {
    const trades = this._trades.filter(t => t.status === 'closed');
    const wins = trades.filter(t => t.pnl > 0);
    return {
      totalTrades: trades.length,
      wins: wins.length,
      losses: trades.length - wins.length,
      winRate: trades.length > 0 ? (wins.length / trades.length * 100) : 0,
      totalPnl: trades.reduce((s, t) => s + (t.pnl || 0), 0),
      avgR: trades.length > 0 ? trades.reduce((s, t) => s + (t.rResult || 0), 0) / trades.length : 0,
    };
  }

  saveTrainingPair(pair) {
    const fs = require('fs');
    const path = require('path');
    const filePath = path.join(this.dir, 'dataset_10k.jsonl');
    const line = JSON.stringify(pair) + '\n';
    fs.appendFileSync(filePath, line);
    
    // Track stats
    const statsPath = path.join(this.dir, 'dataset_stats.json');
    let stats = { count: 0 };
    try {
      if (fs.existsSync(statsPath)) stats = JSON.parse(fs.readFileSync(statsPath));
    } catch (e) {}
    stats.count++;
    fs.writeFileSync(statsPath, JSON.stringify(stats));
  }

  getDatasetStats() {
    const fs = require('fs');
    const path = require('path');
    const statsPath = path.join(this.dir, 'dataset_stats.json');
    try {
      if (fs.existsSync(statsPath)) return JSON.parse(fs.readFileSync(statsPath));
    } catch (e) {}
    return { count: 0 };
  }

  close() { this._flush(); }
}

module.exports = DataStore;
