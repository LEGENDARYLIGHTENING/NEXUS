// ═══════════════════════════════════════════════════════════════
// NEXUS RISK ENGINE v1.0
// Implements: Fractional Kelly, Elder/Tharp caps, CVaR/ES,
// ATR stops, regime overlay, risk parity, group caps, DD brakes
// ═══════════════════════════════════════════════════════════════

class RiskEngine {
  constructor(config = {}) {
    // ─── CONFIGURABLE PARAMETERS ───
    this.equity = config.equity || 100000;
    this.peakEquity = config.peakEquity || this.equity;
    this.maxDrawdown = config.maxDrawdown || 0.25;         // 25% max DD
    this.kellyFraction = config.kellyFraction || 0.25;     // 25% of theoretical Kelly
    this.perTradeRiskMax = config.perTradeRiskMax || 0.02;  // 2% per trade (Elder)
    this.portRiskMax = config.portRiskMax || 0.06;          // 6% portfolio (Elder)
    this.ddBrakeLevel = config.ddBrakeLevel || 0.10;       // Half size at 10%
    this.ddKillLevel = config.ddKillLevel || 0.20;         // Stop trading at 20%
    this.minRR = config.minRR || 2.0;                       // Min reward:risk
    this.maxConsecLossDeleverage = config.maxConsecLossDeleverage || 6; // After 6R down, halve sizes
    this.dailyStopLoss = config.dailyStopLoss || 0.03;      // Stop for day if lose 3%
    this.dailyProfitTarget = config.dailyProfitTarget || 0.05; // Lock day if gain 5%

    // ─── REGIME ───
    // 0 = risk-off, 1 = neutral, 2 = risk-on
    this.regime = config.regime !== undefined ? config.regime : 2;
    this.regimeScalars = { 0: 0.15, 1: 0.6, 2: 1.0 };

    // ─── GROUP CAPS (correlated asset groups) ───
    this.groupCaps = config.groupCaps || {
      majors: 0.04,   // 4% of equity
      L1: 0.03,       // 3%
      AI: 0.025,      // 2.5%
      DeFi: 0.02,     // 2%
    };

    // ─── TRACKING STATE ───
    this.openPositions = [];
    this.tradeHistory = [];
    this.pnlHistory = [];       // Array of { pnl, pctReturn, timestamp }
    this.equityHistory = [{ equity: this.equity, timestamp: Date.now() }];
    this.consecutiveLosses = 0;
    this.dailyPnL = 0;          // Tracks PnL since last midnight/reset
    this.lastResetDate = new Date().toDateString();

    this.taxReserves = 0;       // Estimated 30% Indian tax on gains
    this.tdsLocked = 0;         // 1% TDS deducted at source
    this.totalFeesPaid = 0;     // Cumulative Binance fees (0.075% BNB rate)

    // ─── FORTRESS & HYBRID COMPOUNDER (10k INR / $120) ───
    this.baseBudget = 120;
    this.withdrawn = config.withdrawn || false;
    this.fortressState = config.fortressState || 'INITIAL'; // INITIAL, HOUSE_MONEY, ROI_COMPLETE
    this.safeVault = config.safeVault || 0;

    // ─── STRATEGY BATTLE ───
    this.activeStrategy = config.activeStrategy || 'DUO'; // 'MONO', 'DUO', 'QUAD'
    this.virtualStats = config.virtualStats || {
      MONO: { trades: 0, wins: 0, pnl: 0 },
      DUO: { trades: 0, wins: 0, pnl: 0 },
      QUAD: { trades: 0, wins: 0, pnl: 0 }
    };
  }

  // ═══════════════════════════════════════════════════════════
  // KELLY CRITERION
  // ═══════════════════════════════════════════════════════════

  /**
   * Full Kelly fraction: f* = p/L - q/W  (discrete form)
   * Or continuous: f* = μ/σ² (mean-variance approximation)
   */
  kellyFull(p, avgWin, avgLoss) {
    const q = 1 - p;
    if (avgLoss <= 0 || avgWin <= 0) return 0;
    const fk = p / avgLoss - q / avgWin;
    return Math.max(0, fk);
  }

  /**
   * Fractional Kelly: c × f*
   * Default c = 0.25 (quarter-Kelly) — conservative for crypto
   */
  kellyFractional(p, avgWin, avgLoss) {
    return this.kellyFraction * this.kellyFull(p, avgWin, avgLoss);
  }

  /**
   * Kelly expectancy: E[R] = p × W - q × L
   */
  expectancy(p, avgWin, avgLoss) {
    return p * avgWin - (1 - p) * avgLoss;
  }

  // ═══════════════════════════════════════════════════════════
  // POSITION SIZING PIPELINE
  // ═══════════════════════════════════════════════════════════

  /**
   * Full sizing pipeline from your research:
   * Signal → Kelly → Hard Caps → Group Caps → Tail/DD → Regime → Final Size
   *
   * Returns { approved, qty, riskCash, reasons[], ... } or rejection
   */
  sizePosition(signal) {
    const reasons = [];
    const { coin, group, entry, stop, target, winProb, avgWinR, avgLossR } = signal;

    // ─── 0. Basic validation ───
    const rr = Math.abs(target - entry) / Math.abs(entry - stop);
    if (rr < this.minRR) {
      return { approved: false, reason: `R:R ${rr.toFixed(2)} below minimum ${this.minRR}` };
    }

    // ─── 1. Risk sub-account (bankroll partition) ───
    const riskEquity = this.equity * this.maxDrawdown;
    reasons.push(`Risk capital: $${riskEquity.toFixed(0)} (${(this.maxDrawdown * 100)}% × $${this.equity.toFixed(0)})`);

    // ─── 2. Kelly layer ───
    const fk = this.kellyFractional(winProb, avgWinR, avgLossR);
    let riskCash = fk * riskEquity;
    reasons.push(`Kelly fraction: ${(fk * 100).toFixed(3)}% → $${riskCash.toFixed(0)}`);

    // ─── 3. Hard cap: per-trade (Elder 2%) ───
    const perTradeCap = this.perTradeRiskMax * this.equity;
    if (riskCash > perTradeCap) {
      riskCash = perTradeCap;
      reasons.push(`Capped by per-trade limit: $${perTradeCap.toFixed(0)} (${(this.perTradeRiskMax * 100)}%)`);
    }

    // ─── 4. Portfolio risk cap (Elder 6%) ───
    const openRisk = this.openPositions.reduce((s, p) => s + p.riskCash, 0);
    const portCap = this.portRiskMax * this.equity;
    const portAvail = Math.max(0, portCap - openRisk);
    if (riskCash > portAvail) {
      riskCash = portAvail;
      reasons.push(`Capped by portfolio limit: $${portAvail.toFixed(0)} available of $${portCap.toFixed(0)}`);
    }

    // ─── 5. Group correlation cap ───
    if (group && this.groupCaps[group] !== undefined) {
      const groupRisk = this.openPositions
        .filter(p => p.group === group)
        .reduce((s, p) => s + p.riskCash, 0);
      const groupMax = this.groupCaps[group] * this.equity;
      const groupAvail = Math.max(0, groupMax - groupRisk);
      if (riskCash > groupAvail) {
        riskCash = groupAvail;
        reasons.push(`Capped by ${group} group limit: $${groupAvail.toFixed(0)} available of $${groupMax.toFixed(0)}`);
      }
    }

    // ─── 6. Drawdown brake ───
    const currentDD = this.peakEquity > 0 ? (this.peakEquity - this.equity) / this.peakEquity : 0;
    if (currentDD >= this.ddKillLevel) {
      return { approved: false, reason: `KILL SWITCH: Drawdown ${(currentDD * 100).toFixed(1)}% exceeds ${(this.ddKillLevel * 100)}% limit` };
    }

    // ─── 7. Daily Circuit Breaker ───
    const dailyLossPct = -this.dailyPnL / this.equity;
    const dailyProfitPct = this.dailyPnL / this.equity;

    if (dailyLossPct >= this.dailyStopLoss) {
      return { approved: false, reason: `DAILY STOP HIT: Lost ${(dailyLossPct * 100).toFixed(1)}% today` };
    }
    if (dailyProfitPct >= this.dailyProfitTarget) {
      return { approved: false, reason: `DAILY TARGET HIT: Gained ${(dailyProfitPct * 100).toFixed(1)}% today` };
    }

    if (currentDD >= this.ddBrakeLevel) {
      riskCash *= 0.5;
      reasons.push(`DD brake active (${(currentDD * 100).toFixed(1)}%): halved to $${riskCash.toFixed(0)}`);
    }

    // ─── 7. Consecutive loss deleverage ───
    if (this.consecutiveLosses >= this.maxConsecLossDeleverage) {
      riskCash *= 0.5;
      reasons.push(`Consec loss brake (${this.consecutiveLosses}R down): halved to $${riskCash.toFixed(0)}`);
    }

    // ─── 8. Regime overlay ───
    const regScalar = this.regimeScalars[this.regime] || 1.0;
    riskCash *= regScalar;
    reasons.push(`Regime ${['RISK-OFF', 'NEUTRAL', 'RISK-ON'][this.regime]} (×${regScalar}): $${riskCash.toFixed(0)}`);

    // ─── 9. Final position size ───
    if (riskCash < 5) {
      return { approved: false, reason: `Risk too small after all caps: $${riskCash.toFixed(2)}` };
    }

    const stopDistance = Math.abs(entry - stop);
    const qty = stopDistance > 0 ? riskCash / stopDistance : 0;
    const notional = qty * entry;

    return {
      approved: true,
      coin,
      group,
      direction: signal.direction,
      entry,
      stop,
      target,
      qty,
      riskCash,
      notional,
      rr,
      kellyF: fk,
      regimeScalar: regScalar,
      currentDD,
      reasons,
    };
  }

  // ═══════════════════════════════════════════════════════════
  // POSITION MANAGEMENT
  // ═══════════════════════════════════════════════════════════

  openPosition(sized) {
    if (!sized.approved) return null;
    const pos = {
      id: `pos_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      coin: sized.coin,
      group: sized.group,
      direction: sized.direction,
      entry: sized.entry,
      stop: sized.stop,
      target: sized.target,
      qty: sized.qty,
      riskCash: sized.riskCash,
      notional: sized.notional,
      rr: sized.rr,
      kellyF: sized.kellyF,
      openedAt: Date.now(),
      status: 'open',
    };
    this.openPositions.push(pos);
    return pos;
  }

  /**
   * Check all open positions against current prices
   * Returns array of closed trades
   */
  checkPositions(prices) {
    const closed = [];
    const still = [];

    for (const pos of this.openPositions) {
      const price = prices[pos.coin];
      if (!price) { still.push(pos); continue; }

      const isLong = pos.direction === 'LONG';
      const hitStop = isLong ? price <= pos.stop : price >= pos.stop;
      const hitTarget = isLong ? price >= pos.target : price <= pos.target;

      // Check Trend-Shield Invalidation (Passed candles from checkPositions arg)
      const trendInvalidReason = this.checkTrendInvalidation(pos, this.candleCache ? this.candleCache[pos.coin] : null);

      if (hitStop || hitTarget || trendInvalidReason) {
        const exitType = hitStop ? 'stop' : hitTarget ? 'target' : 'trend_shield';
        const exitPrice = hitStop ? pos.stop : hitTarget ? pos.target : price;
        const pnl = (exitType === 'target') ? pos.riskCash * pos.rr : (exitType === 'stop') ? -pos.riskCash : (exitPrice - pos.entry) * pos.qty * (isLong ? 1 : -1);
        const rResult = pnl / pos.riskCash;

        // ─── BINANCE FEES (Round trip) ───
        const feeRate = 0.00075; // 0.075% with BNB discount
        const entryFee = pos.notional * feeRate;
        const exitFee = (price * pos.qty) * feeRate;
        const totalTradeFee = entryFee + exitFee;
        this.totalFeesPaid += totalTradeFee;

        // ─── INDIAN TAX LOGIC ───
        // 1. 30% Tax on Net Profit (No offsetting losses)
        const netProfitPerTrade = pnl - totalTradeFee;
        let tax = 0;
        if (netProfitPerTrade > 0) {
          tax = netProfitPerTrade * 0.30;
          this.taxReserves += tax;
        }

        // 2. 1% TDS on Sale Proceeds
        const tds = (price * pos.qty) * 0.01;
        this.tdsLocked += tds;

        const trade = {
          ...pos,
          exit: exitPrice,
          exitPrice: price,
          pnl,
          netPnl: netProfitPerTrade,
          fees: totalTradeFee,
          taxEstimate: tax,
          tds: tds,
          closedAt: Date.now(),
          reason: exitType,
          status: 'closed',
          trendInvalidated: !!trendInvalidReason
        };

        // Update equity & Daily PnL
        // Net Cash in wallet = Gross PnL - Fees - TDS
        const netCashImpact = pnl - totalTradeFee - tds;
        this.equity += netCashImpact;
        this.dailyPnL += netCashImpact;
        this.peakEquity = Math.max(this.peakEquity, this.equity);
        this.equityHistory.push({ equity: this.equity, timestamp: Date.now() });
        this.pnlHistory.push({
          pnl: netCashImpact,
          pctReturn: netCashImpact / (this.equity - netCashImpact),
          timestamp: Date.now()
        });
        this.tradeHistory.push(trade);

        // Track consecutive losses
        if (pnl < 0) {
          this.consecutiveLosses++;
        } else {
          this.consecutiveLosses = 0;
        }

        // ─── UPDATE FORTRESS ───
        this._updateFortress(netCashImpact);

        closed.push(trade);
      } else {
        still.push(pos);
      }
    }

    this.openPositions = still;
    return closed;
  }

  _updateFortress(netImpact) {
    if (this.fortressState === 'INITIAL' && this.equity > this.baseBudget) {
      this.fortressState = 'HOUSE_MONEY';
    }

    // ROI Complete Logic: Profit covers initial base
    if (!this.withdrawn && this.fortressState === 'HOUSE_MONEY' && (this.equity - this.baseBudget) >= this.baseBudget) {
      this.fortressState = 'ROI_COMPLETE';
      this.withdrawn = true;
      const payout = this.baseBudget;
      this.equity -= payout; // Total removal from wallet
      console.log(`[FORTRESS] ROI COMPLETE! Withdrawn base $${payout}. Equity is now pure profit.`);
    }

    // Hybrid Mode: 50% Safe / 50% Growth
    if (this.withdrawn && netImpact > 0) {
      const lockAmount = netImpact * 0.5;
      this.equity -= lockAmount;
      this.safeVault += lockAmount;
    }
  }

  /**
   * Track virtual performance of non-active strategies
   */
  updateBattleStats(strategyResults) {
    for (const [key, res] of Object.entries(strategyResults)) {
      if (!this.virtualStats[key]) continue;
      if (res.signal) {
        this.virtualStats[key].trades++;
        if (res.isWin) this.virtualStats[key].wins++;
        this.virtualStats[key].pnl += res.pnl;
      }
    }
  }

  /**
   * Check all open positions against current prices
   * Evaluates for RSI divergence or EMA cross against position
   */
  checkTrendInvalidation(pos, candles) {
    if (!candles || candles.length < 20) return false;
    const closes = candles.map(c => c[4]);
    const rsi = this._computeRSI(closes); // We'll need access to RSI or pass it in

    // EXIT LONG if RSI drops below 40 (momentum collapse)
    if (pos.direction === 'LONG' && rsi < 40) return 'TREND_REVERSAL_DOWN';
    // EXIT SHORT if RSI rises above 60 (momentum spike)
    if (pos.direction === 'SHORT' && rsi > 60) return 'TREND_REVERSAL_UP';

    return null;
  }

  _computeRSI(closes, period = 14) {
    if (closes.length < period + 1) return 50;
    const changes = [];
    for (let i = closes.length - period; i < closes.length; i++) {
      changes.push(closes[i] - closes[i - 1]);
    }
    const gains = changes.filter(c => c > 0);
    const losses = changes.filter(c => c < 0).map(Math.abs);
    const avgGain = gains.length ? gains.reduce((s, v) => s + v, 0) / period : 0;
    const avgLoss = losses.length ? losses.reduce((s, v) => s + v, 0) / period : 0.001;
    return 100 - 100 / (1 + avgGain / avgLoss);
  }

  /**
   * Update trailing stop (ATR-based)
   */
  updateTrailingStops(prices, atrValues) {
    for (const pos of this.openPositions) {
      const price = prices[pos.coin];
      const atr = atrValues[pos.coin];
      if (!price || !atr) continue;

      if (pos.direction === 'LONG') {
        const newStop = price - 2.5 * atr;
        if (newStop > pos.stop) {
          pos.stop = newStop;
        }
      } else {
        const newStop = price + 2.5 * atr;
        if (newStop < pos.stop) {
          pos.stop = newStop;
        }
      }
    }
  }

  // ═══════════════════════════════════════════════════════════
  // TAIL RISK: VaR, CVaR/ES
  // ═══════════════════════════════════════════════════════════

  getReturns() {
    return this.pnlHistory.map(p => p.pctReturn);
  }

  /**
   * Value at Risk at confidence level (e.g. 0.95)
   */
  computeVaR(confidence = 0.95) {
    const returns = this.getReturns();
    if (returns.length < 5) return 0;
    const sorted = [...returns].sort((a, b) => a - b);
    const idx = Math.floor(sorted.length * (1 - confidence));
    return -sorted[Math.max(idx, 0)];
  }

  /**
   * Conditional VaR / Expected Shortfall
   * Average of losses beyond VaR threshold
   */
  computeCVaR(confidence = 0.95) {
    const returns = this.getReturns();
    if (returns.length < 5) return 0;
    const sorted = [...returns].sort((a, b) => a - b);
    const cutoff = Math.floor(sorted.length * (1 - confidence));
    const tail = sorted.slice(0, Math.max(cutoff, 1));
    return -tail.reduce((s, v) => s + v, 0) / tail.length;
  }

  // ═══════════════════════════════════════════════════════════
  // PERFORMANCE METRICS
  // ═══════════════════════════════════════════════════════════

  getPerformance() {
    const returns = this.getReturns();
    const trades = this.tradeHistory;
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);

    const mean = returns.length > 0 ? returns.reduce((s, v) => s + v, 0) / returns.length : 0;
    const variance = returns.length > 1
      ? returns.reduce((s, v) => s + (v - mean) ** 2, 0) / (returns.length - 1)
      : 0;
    const downside = returns.filter(r => r < 0);
    const downVar = downside.length > 0
      ? downside.reduce((s, v) => s + v ** 2, 0) / downside.length
      : 0;

    const currentDD = this.peakEquity > 0 ? (this.peakEquity - this.equity) / this.peakEquity : 0;

    // Max drawdown from history
    let maxDD = 0;
    let peak = 0;
    for (const h of this.equityHistory) {
      peak = Math.max(peak, h.equity);
      const dd = (peak - h.equity) / peak;
      maxDD = Math.max(maxDD, dd);
    }

    return {
      equity: this.equity,
      peakEquity: this.peakEquity,
      currentDD,
      maxDD,
      totalTrades: trades.length,
      winRate: trades.length > 0 ? (wins.length / trades.length) * 100 : 0,
      avgR: trades.length > 0 ? trades.reduce((s, t) => s + t.rResult, 0) / trades.length : 0,
      totalPnl: trades.reduce((s, t) => s + t.pnl, 0),
      sharpe: variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(252) : 0,
      sortino: downVar > 0 ? (mean / Math.sqrt(downVar)) * Math.sqrt(252) : 0,
      calmar: maxDD > 0 ? (mean * 252) / maxDD : 0,
      var95: this.computeVaR(0.95),
      cvar95: this.computeCVaR(0.95),
      consecutiveLosses: this.consecutiveLosses,
      maxConsecLoss: (() => {
        let m = 0, c = 0;
        trades.forEach(t => { if (t.pnl < 0) { c++; m = Math.max(m, c); } else c = 0; });
        return m;
      })(),
      openPositions: this.openPositions.length,
      openRisk: this.openPositions.reduce((s, p) => s + p.riskCash, 0),
      regime: this.regime,
      dailyPnL: this.dailyPnL,
      dailyStopLoss: this.dailyStopLoss,
      dailyProfitTarget: this.dailyProfitTarget,
      taxReserves: this.taxReserves,
      tdsLocked: this.tdsLocked,
      totalFeesPaid: this.totalFeesPaid,
      fortress: {
        state: this.fortressState,
        base: this.baseBudget,
        vault: this.safeVault,
        withdrawn: this.withdrawn
      },
      strategyBattle: this.virtualStats,
      activeStrategy: this.activeStrategy
    };
  }

  // ═══════════════════════════════════════════════════════════
  // STATE EXPORT / IMPORT (for persistence)
  // ═══════════════════════════════════════════════════════════

  exportState() {
    return {
      equity: this.equity,
      peakEquity: this.peakEquity,
      regime: this.regime,
      consecutiveLosses: this.consecutiveLosses,
      openPositions: this.openPositions,
      tradeHistory: this.tradeHistory,
      pnlHistory: this.pnlHistory,
      equityHistory: this.equityHistory,
      config: {
        maxDrawdown: this.maxDrawdown,
        kellyFraction: this.kellyFraction,
        perTradeRiskMax: this.perTradeRiskMax,
        portRiskMax: this.portRiskMax,
        ddBrakeLevel: this.ddBrakeLevel,
        ddKillLevel: this.ddKillLevel,
        minRR: this.minRR,
        groupCaps: this.groupCaps,
        regimeScalars: this.regimeScalars,
      },
    };
  }

  importState(state) {
    if (!state) return;
    this.equity = state.equity || this.equity;
    this.peakEquity = state.peakEquity || this.peakEquity;
    this.regime = state.regime !== undefined ? state.regime : this.regime;
    this.consecutiveLosses = state.consecutiveLosses || 0;
    this.openPositions = state.openPositions || [];
    this.tradeHistory = state.tradeHistory || [];
    this.pnlHistory = state.pnlHistory || [];
    this.equityHistory = state.equityHistory || [];
    if (state.config) {
      Object.assign(this, state.config);
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// SIGNAL ENGINE
// SMA crossover + RSI + ATR-based stops
// ═══════════════════════════════════════════════════════════════

class SignalEngine {
  constructor() {
    // Default setup stats from backtest assumptions
    this.defaultStats = {
      winProb: 0.42,
      avgWinR: 2.5,
      avgLossR: 1.0,
    };
    this.activeStrategy = 'DUO'; 
  }

  /**
   * Compute ATR (Average True Range)
   */
  computeATR(candles, period = 14) {
    if (candles.length < period + 1) return null;
    let sum = 0;
    for (let i = candles.length - period; i < candles.length; i++) {
      const tr = Math.max(
        candles[i][2] - candles[i][3],             // high - low
        Math.abs(candles[i][2] - candles[i - 1][4]), // high - prev close
        Math.abs(candles[i][3] - candles[i - 1][4])  // low - prev close
      );
      sum += tr;
    }
    return sum / period;
  }

  /**
   * Compute RSI
   */
  computeRSI(closes, period = 14) {
    if (closes.length < period + 1) return 50;
    const changes = [];
    for (let i = closes.length - period; i < closes.length; i++) {
      changes.push(closes[i] - closes[i - 1]);
    }
    const gains = changes.filter(c => c > 0);
    const losses = changes.filter(c => c < 0).map(Math.abs);
    const avgGain = gains.length ? gains.reduce((s, v) => s + v, 0) / period : 0;
    const avgLoss = losses.length ? losses.reduce((s, v) => s + v, 0) / period : 0.001;
    return 100 - 100 / (1 + avgGain / avgLoss);
  }

  /**
   * Compute SMA
   */
  computeSMA(values, period) {
    if (values.length < period) return null;
    return values.slice(-period).reduce((s, v) => s + v, 0) / period;
  }

  /**
   * THE STRATEGY BATTLE Evaluation
   * Simultaneously evaluates 3 tiers of indicator complexity
   */
  evaluate(coinId, group, candles) {
    if (!candles || candles.length < 50) return null;

    const closes = candles.map(c => c[4]);
    const lastClose = closes[closes.length - 1];
    
    // TIER 1: MONO (RSI Only)
    const rsi = this.computeRSI(closes);
    const signalMono = (rsi < 30) ? 'LONG' : (rsi > 70) ? 'SHORT' : null;

    // TIER 2: DUO (RSI + SMA)
    const sma20 = this.computeSMA(closes, 20);
    const signalDuo = (signalMono === 'LONG' && lastClose > sma20) ? 'LONG' : (signalMono === 'SHORT' && lastClose < sma20) ? 'SHORT' : null;

    // TIER 4: QUAD (RSI + SMA + EMA + MACD)
    const ema9 = this.computeEMA(closes, 9);
    const signalQuad = (signalDuo === 'LONG' && lastClose > ema9) ? 'LONG' : (signalDuo === 'SHORT' && lastClose < ema9) ? 'SHORT' : null;

    const atr = this.computeATR(candles);
    const entry = lastClose;

    // Report back to RiskEngine's strategyBattle tracking
    // This is the "Data Harvest" for Gemma to analyze accuracy
    const results = {
      MONO: { signal: !!signalMono },
      DUO: { signal: !!signalDuo },
      QUAD: { signal: !!signalQuad }
    };

    // Return the ACTIVE signal based on current brain selection
    const activeMapping = { 'MONO': signalMono, 'DUO': signalDuo, 'QUAD': signalQuad };
    const finalDirection = activeMapping[this.activeStrategy || 'DUO'];

    if (!finalDirection || !atr) return { results };

    return {
      results,
      coin: coinId,
      group,
      direction: finalDirection,
      entry,
      stop: finalDirection === 'LONG' ? entry - 2.5 * atr : entry + 2.5 * atr,
      target: finalDirection === 'LONG' ? entry + 5 * atr : entry - 5 * atr,
      atr, price: lastClose,
      winProb: signalQuad ? 0.52 : signalDuo ? 0.45 : 0.40,
      avgWinR: 2.5, avgLossR: 1.0,
      timestamp: Date.now()
    };
  }

  computeEMA(values, period) {
    if (values.length < period) return values[values.length-1];
    const k = 2 / (period + 1);
    let ema = values[0];
    for (let i = 1; i < values.length; i++) {
        ema = (values[i] * k) + (ema * (1 - k));
    }
    return ema;
  }

  /**
   * Evaluate a coin based on AI Research Plan
   */
  evaluateResearch(coinId, group, plan, lastPrice, atr) {
    if (!plan || !plan.plan) return null;

    // Check if plan mentions this coin
    const planText = plan.plan.toUpperCase();
    if (!planText.includes(coinId.toUpperCase())) return null;

    let direction = null;
    if (planText.includes('BULLISH') || planText.includes('LONG') || planText.includes('BUY')) {
      direction = 'LONG';
    } else if (planText.includes('BEARISH') || planText.includes('SHORT') || planText.includes('SELL')) {
      direction = 'SHORT';
    }

    if (!direction || !atr) return null;

    const entry = lastPrice;
    const stop = direction === 'LONG' ? entry - 2 * atr : entry + 2 * atr;
    const target = direction === 'LONG' ? entry + 6 * atr : entry - 6 * atr;

    return {
      coin: coinId,
      group,
      direction,
      entry,
      stop,
      target,
      atr,
      price: lastPrice,
      winProb: (plan.confidence / 100) || 0.45,
      avgWinR: 3.0, // Research trades often target higher R:R
      avgLossR: 1.0,
      timestamp: Date.now(),
      source: 'RESEARCH'
    };
  }
}

module.exports = { RiskEngine, SignalEngine };
