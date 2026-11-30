// ═══════════════════════════════════════════════════════════════
// NEXUS RISK ENGINE v1.0
// Implements: Fractional Kelly, Elder/Tharp caps, CVaR/ES,
// ATR stops, regime overlay, risk parity, group caps, DD brakes
// ═══════════════════════════════════════════════════════════════

const globalConfig = require('./config');
const config = globalConfig;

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
    this.tdsLocked = 0;         // Cumulative 1% TDS deducted (when tdsRate > 0)
    this.tdsRate = config.tdsRate !== undefined ? config.tdsRate : 0; // 0 for futures/perps; 0.01 for spot TDS
    this.totalFeesPaid = 0;     // Cumulative Binance fees (0.075% BNB rate)
    this.slippageRate = config.slippageRate !== undefined
      ? config.slippageRate
      : (globalConfig?.EXECUTION?.SLIPPAGE_RATE ?? 0.0005);
    this.useTrendShield = config.useTrendShield !== undefined
      ? config.useTrendShield
      : (globalConfig?.FEATURES?.USE_TREND_SHIELD ?? false);
    this.useDelayedTrailing = config.useDelayedTrailing !== undefined
      ? config.useDelayedTrailing
      : (globalConfig?.FEATURES?.USE_DELAYED_TRAILING ?? true);

    // ─── FORTRESS & HYBRID COMPOUNDER ───
    this.baseBudget = config.baseBudget !== undefined ? config.baseBudget : this.equity;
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
    this.virtualPositions = config.virtualPositions || {
      MONO: {},
      DUO: {},
      QUAD: {}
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
  sizePosition(signal, regimeOverlay = null) {
    const reasons = [];
    const { coin, group, entry, stop, target, winProb, avgWinR, avgLossR } = signal;

    // ─── 0. Basic validation ───
    const stopDist = Math.abs(entry - stop);
    if (!Number.isFinite(stopDist) || stopDist <= 0) {
      return { approved: false, reason: 'Invalid stop distance (0)' };
    }
    const rr = Math.abs(target - entry) / stopDist;
    // Allow tiny IEEE-754 floating-point rounding tolerance (e.g. 5*atr / 2.5*atr = 1.9999999999999998)
    if (rr + 1e-9 < this.minRR) {
      return { approved: false, reason: `R:R ${rr.toFixed(2)} below minimum ${this.minRR}` };
    }

    // ─── 1. Risk sub-account (bankroll partition) ───
    // TDS is already deducted from wallet equity on trade close, so only subtract unpaid taxReserves.
    const liquidEquity = Math.max(0, this.equity - this.taxReserves);
    const riskEquity = liquidEquity * this.maxDrawdown;
    reasons.push(`Risk capital: $${riskEquity.toFixed(0)} (${(this.maxDrawdown * 100)}% × Liquid $${liquidEquity.toFixed(0)})`);

    // ─── 2. Kelly layer ───
    let fk = this.kellyFractional(winProb, avgWinR, avgLossR);
    let W = 1;
    let n_eff = 0;

    if (config && config.FEATURES && config.FEATURES.USE_BAYESIAN_KELLY) {
      const closedTrades = this.tradeHistory.filter(t => t.status === 'closed');
      const wins = closedTrades.filter(t => t.pnl > 0).length;
      const losses = closedTrades.filter(t => t.pnl <= 0).length;
      
      n_eff = wins + losses;
      const kappa = config.BAYESIAN_KELLY.KAPPA;
      W = n_eff / (n_eff + kappa);
      
      // Cold start edge case: minimum weight
      W = Math.max(config.BAYESIAN_KELLY.MIN_RISK_FRACTION, W);
      fk = W * fk;
      
      reasons.push(`Bayesian Kelly: n_eff=${n_eff}, W=${W.toFixed(3)}, Adjusted fk=${(fk * 100).toFixed(3)}%`);
    } else {
      reasons.push(`Kelly fraction: ${(fk * 100).toFixed(3)}%`);
    }

    let riskCash = fk * riskEquity;
    reasons.push(`Risk cash: $${riskCash.toFixed(0)}`);

    // ─── 3. Hard cap: per-trade (Elder 2% of liquid equity) ───
    const perTradeCap = this.perTradeRiskMax * liquidEquity;
    if (riskCash > perTradeCap) {
      riskCash = perTradeCap;
      reasons.push(`Capped by per-trade limit: $${perTradeCap.toFixed(0)} (${(this.perTradeRiskMax * 100)}%)`);
    }

    // ─── 4. Portfolio risk cap (Elder 6% of liquid equity) ───
    const openRisk = this.openPositions.reduce((s, p) => s + p.riskCash, 0);
    const portCap = this.portRiskMax * liquidEquity;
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
      const groupMax = this.groupCaps[group] * liquidEquity;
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
    let qty = stopDistance > 0 ? riskCash / stopDistance : 0;
    let notional = qty * entry;
    if (config && config.FEATURES && config.FEATURES.USE_DTL_CONSTRAINT) {
      const dtlOpts = {
        bufferPct: config.DTL.MIN_LIQUIDATION_BUFFER_PCT,
        mmRatio: config.DTL.DEFAULT_MAINTENANCE_MARGIN
      };
      
      const dtlResult = this.checkLiquidationDistance(entry, qty, riskCash, signal.direction, dtlOpts);
      
      if (dtlResult.capped) {
        qty = dtlResult.qty;
        notional = dtlResult.notional;
        reasons.push(dtlResult.reason);
      } else {
        reasons.push(`DTL Check: OK (P_liq: ${dtlResult.pLiq.toFixed(2)})`);
      }
    }

    if (config && config.FEATURES && config.FEATURES.USE_REGIME_OVERLAY && regimeOverlay) {
      const crowdRegime = regimeOverlay.getRegime(coin);
      
      if (signal.direction === 'LONG' && crowdRegime === 'EXTREME_LONG') {
         return { approved: false, reason: 'VETO: Market is EXTREMELY crowded long (Funding + OI)' };
      }
      if (signal.direction === 'SHORT' && crowdRegime === 'EXTREME_SHORT') {
         return { approved: false, reason: 'VETO: Market is EXTREMELY crowded short (Funding + OI)' };
      }
      
      if (signal.direction === 'LONG' && crowdRegime === 'CROWDED_LONG') {
         qty *= config.REGIME_OVERLAY.SCALE_DOWN_FACTOR;
         riskCash *= config.REGIME_OVERLAY.SCALE_DOWN_FACTOR;
         notional = qty * entry;
         reasons.push(`Scaled down ${(1 - config.REGIME_OVERLAY.SCALE_DOWN_FACTOR)*100}% due to CROWDED_LONG regime.`);
      } else if (signal.direction === 'SHORT' && crowdRegime === 'CROWDED_SHORT') {
         qty *= config.REGIME_OVERLAY.SCALE_DOWN_FACTOR;
         riskCash *= config.REGIME_OVERLAY.SCALE_DOWN_FACTOR;
         notional = qty * entry;
         reasons.push(`Scaled down ${(1 - config.REGIME_OVERLAY.SCALE_DOWN_FACTOR)*100}% due to CROWDED_SHORT regime.`);
      }
    }

    return {
      approved: true,
      coin,
      group,
      direction: signal.direction,
      source: signal.source || 'TECHNICAL',
      entry,
      stop,
      target,
      qty,
      riskCash,
      notional,
      rr,
      kellyF: fk,
      W,
      n_eff,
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
      source: sized.source || 'TECHNICAL',
      entry: sized.entry,
      stop: sized.stop,
      initialStop: sized.stop,
      target: sized.target,
      qty: sized.qty,
      riskCash: sized.riskCash,
      notional: sized.notional,
      rr: sized.rr,
      kellyF: sized.kellyF,
      W: sized.W,
      n_eff: sized.n_eff,
      openedAt: Date.now(),
      status: 'open',
    };
    this.openPositions.push(pos);
    return pos;
  }

  reset(newEquity = 100000) {
    this.equity = newEquity;
    this.peakEquity = newEquity;
    this.baseBudget = newEquity;
    this.openPositions = [];
    this.tradeHistory = [];
    this.pnlHistory = [];
    this.equityHistory = [{ equity: newEquity, timestamp: Date.now() }];
    this.consecutiveLosses = 0;
    this.dailyPnL = 0;
    this.lastResetDate = new Date().toDateString();
    this.taxReserves = 0;
    this.tdsLocked = 0;
    this.totalFeesPaid = 0;
    this.withdrawn = false;
    this.fortressState = 'INITIAL';
    this.safeVault = 0;
    this.virtualStats = {
      MONO: { trades: 0, wins: 0, pnl: 0 },
      DUO: { trades: 0, wins: 0, pnl: 0 },
      QUAD: { trades: 0, wins: 0, pnl: 0 },
    };
    this.virtualPositions = { MONO: {}, DUO: {}, QUAD: {} };
  }

  // ═══════════════════════════════════════════════════════════
  // PURE RISK FUNCTIONS (Task 2)
  // ═══════════════════════════════════════════════════════════

  /**
   * Distance-to-Liquidation (DTL) hard constraint
   * Pure function to determine if a position's liquidation distance is safe.
   */
  checkLiquidationDistance(entry, qty, riskCash, direction, opts) {
    const { bufferPct, mmRatio } = opts;
    
    // Leverage-aware maximum allowed quantity
    // DTL distance = riskCash/notional - mmRatio >= bufferPct
    // notional <= riskCash / (bufferPct + mmRatio)
    const maxQty = riskCash / (entry * (bufferPct + mmRatio));
    
    if (qty > maxQty) {
      const cappedQty = maxQty;
      const cappedNotional = cappedQty * entry;
      const pLiq = direction === 'LONG' 
        ? entry - (riskCash - cappedNotional * mmRatio) / cappedQty
        : entry + (riskCash - cappedNotional * mmRatio) / cappedQty;
        
      return {
        approved: true,
        capped: true,
        qty: cappedQty,
        notional: cappedNotional,
        pLiq,
        reason: `DTL Cap: Max leverage exceeded. Scaled down qty from ${qty.toFixed(4)} to ${cappedQty.toFixed(4)} to maintain ${bufferPct*100}% liquidation buffer.`
      };
    }
    
    const pLiq = direction === 'LONG' 
      ? entry - (riskCash - (qty * entry) * mmRatio) / qty
      : entry + (riskCash - (qty * entry) * mmRatio) / qty;

    return { approved: true, capped: false, qty, notional: qty * entry, pLiq };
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

      // Optional Trend-Shield Invalidation (disabled by default in V3)
      const trendInvalidReason = this.useTrendShield
        ? this.checkTrendInvalidation(pos, this.candleCache ? this.candleCache[pos.coin] : null)
        : null;

      if (hitStop || hitTarget || trendInvalidReason) {
        const exitType = hitStop ? 'stop' : hitTarget ? 'target' : 'trend_shield';
        const rawExitPrice = hitStop ? pos.stop : hitTarget ? pos.target : price;
        // Apply realistic adverse slippage on market/stop exits; limit target fills at pos.target
        const slip = (exitType === 'target') ? 0 : (this.slippageRate || 0);
        const exitPrice = isLong ? rawExitPrice * (1 - slip) : rawExitPrice * (1 + slip);
        const pnl = (exitPrice - pos.entry) * pos.qty * (isLong ? 1 : -1);
        const rResult = pnl / pos.riskCash;

        // ─── BINANCE FEES (Round trip) ───
        const feeRate = 0.00075; // 0.075% with BNB discount
        const entryFee = pos.notional * feeRate;
        const exitFee = (exitPrice * pos.qty) * feeRate;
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

        // 2. Optional TDS on Sale Proceeds (default 0 for futures/perps, 0.01 for spot)
        const tds = (exitPrice * pos.qty) * (this.tdsRate || 0);
        this.tdsLocked += tds;

        const trade = {
          ...pos,
          exit: exitPrice,
          exitPrice: exitPrice,
          marketPrice: price,
          pnl,
          rResult,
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
        const prevEquity = this.equity;
        this.equity += netCashImpact;
        this.dailyPnL += netCashImpact;
        this.peakEquity = Math.max(this.peakEquity, this.equity);
        this.equityHistory.push({ equity: this.equity, timestamp: Date.now() });
        this.pnlHistory.push({
          pnl: netCashImpact,
          pctReturn: prevEquity > 0 ? netCashImpact / prevEquity : 0,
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
      // Capital withdrawal is not a loss — shift peakEquity down so DD math stays honest
      this.peakEquity = Math.max(this.equity, this.peakEquity - payout);
      console.log(`[FORTRESS] ROI COMPLETE! Withdrawn base $${payout}. Equity is now pure profit.`);
    }

    // Hybrid Mode: 50% Safe / 50% Growth
    if (this.withdrawn && netImpact > 0) {
      const lockAmount = netImpact * 0.5;
      this.equity -= lockAmount;
      this.safeVault += lockAmount;
      // Vault lock is capital relocation, not drawdown — keep peakEquity consistent
      this.peakEquity = Math.max(this.equity, this.peakEquity - lockAmount);
    }
  }

  /**
   * Track virtual performance of strategies (MONO, DUO, QUAD) using simulated 1R trades.
   * Guards against NaN when callers only pass signal flags without settled PnL.
   */
  updateBattleStats(strategyResults, context = null) {
    for (const [key, res] of Object.entries(strategyResults)) {
      if (!this.virtualStats[key] || !res) continue;

      if (context && context.coin && context.prices && context.prices[context.coin]) {
        const price = context.prices[context.coin];
        const vPos = this.virtualPositions[key]?.[context.coin];

        // Settle existing virtual position if stop/target hit
        if (vPos) {
          const isLong = vPos.direction === 'LONG';
          const hitStop = isLong ? price <= vPos.stop : price >= vPos.stop;
          const hitTarget = isLong ? price >= vPos.target : price <= vPos.target;
          if (hitStop || hitTarget) {
            const exitPrice = hitStop ? vPos.stop : vPos.target;
            const rPnl = ((exitPrice - vPos.entry) * (isLong ? 1 : -1)) / vPos.riskDist;
            this.virtualStats[key].trades++;
            if (rPnl > 0) this.virtualStats[key].wins++;
            this.virtualStats[key].pnl += rPnl * 100; // track in normalized $100/R units
            delete this.virtualPositions[key][context.coin];
          }
        }

        // Open new virtual position if strategy fired and none is open for this coin
        if (!this.virtualPositions[key]?.[context.coin] && res.signal && res.direction && context.atr > 0) {
          if (!this.virtualPositions[key]) this.virtualPositions[key] = {};
          const riskDist = 2.5 * context.atr;
          const isLong = res.direction === 'LONG';
          this.virtualPositions[key][context.coin] = {
            direction: res.direction,
            entry: price,
            stop: isLong ? price - riskDist : price + riskDist,
            target: isLong ? price + 5 * context.atr : price - 5 * context.atr,
            riskDist,
          };
        }
        continue;
      }

      if (res.signal && typeof res.pnl === 'number' && !Number.isNaN(res.pnl)) {
        this.virtualStats[key].trades++;
        if (res.isWin) this.virtualStats[key].wins++;
        this.virtualStats[key].pnl += res.pnl;
      }
    }
  }

  /**
   * Check all open positions against current prices
   * Protects against momentum breakdown against the position without cutting winners early
   */
  checkTrendInvalidation(pos, candles) {
    if (!candles || candles.length < 20) return null;
    const closes = candles.map(c => c[4]);
    const rsi = this._computeRSI(closes);

    // EXIT LONG only if momentum collapses well below entry zone (RSI < 35)
    if (pos.direction === 'LONG' && rsi < 35) return 'TREND_REVERSAL_DOWN';
    // EXIT SHORT only if momentum squeezes well above entry zone (RSI > 65)
    if (pos.direction === 'SHORT' && rsi > 65) return 'TREND_REVERSAL_UP';

    return null;
  }

  _computeRSI(closes, period = 14) {
    if (closes.length < period + 1) return 50;
    let sumGain = 0, sumLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff > 0) sumGain += diff;
      else sumLoss -= diff;
    }
    let avgGain = sumGain / period;
    let avgLoss = sumLoss / period;
    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    if (avgLoss === 0) return 100;
    return 100 - (100 / (1 + avgGain / avgLoss));
  }

  /**
   * Update trailing stop (ATR-based, V3: activates after +1.0R favorable move)
   */
  updateTrailingStops(prices, atrValues) {
    const activateR = globalConfig?.EXECUTION?.TRAILING_ACTIVATE_R ?? 1.0;
    const trailMult = globalConfig?.EXECUTION?.TRAILING_ATR_MULT ?? 2.0;

    for (const pos of this.openPositions) {
      const price = prices[pos.coin];
      const atr = atrValues[pos.coin];
      if (!price || !atr) continue;

      const isLong = pos.direction === 'LONG';
      if (this.useDelayedTrailing) {
        const initialRisk = Math.abs(pos.entry - (pos.initialStop ?? pos.stop));
        const favMove = isLong ? (price - pos.entry) : (pos.entry - price);
        if (initialRisk <= 0 || favMove < activateR * initialRisk) {
          continue; // Let trade breathe until +1.0R before tightening stop
        }
        // Once +1.0R is reached, lock in at least breakeven + round-trip fee buffer (0.15%)
        const beStop = isLong ? pos.entry * 1.0015 : pos.entry * 0.9985;
        const atrStop = isLong ? price - trailMult * atr : price + trailMult * atr;
        const candidate = isLong ? Math.max(beStop, atrStop) : Math.min(beStop, atrStop);
        if ((isLong && candidate > pos.stop) || (!isLong && candidate < pos.stop)) {
          pos.stop = candidate;
        }
      } else {
        if (isLong) {
          const newStop = price - 2.5 * atr;
          if (newStop > pos.stop) pos.stop = newStop;
        } else {
          const newStop = price + 2.5 * atr;
          if (newStop < pos.stop) pos.stop = newStop;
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
      taxReserves: this.taxReserves,
      tdsLocked: this.tdsLocked,
      tdsRate: this.tdsRate,
      totalFeesPaid: this.totalFeesPaid,
      dailyPnL: this.dailyPnL,
      lastResetDate: this.lastResetDate,
      baseBudget: this.baseBudget,
      withdrawn: this.withdrawn,
      fortressState: this.fortressState,
      safeVault: this.safeVault,
      activeStrategy: this.activeStrategy,
      virtualStats: this.virtualStats,
      virtualPositions: this.virtualPositions,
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
    this.openPositions = (state.openPositions || []).map(p => (
      p.coin === 'RNDR' ? { ...p, coin: 'RENDER' } : p
    ));
    this.tradeHistory = state.tradeHistory || [];
    this.pnlHistory = state.pnlHistory || [];
    this.equityHistory = state.equityHistory || [];
    this.taxReserves = state.taxReserves || 0;
    this.tdsLocked = state.tdsLocked || 0;
    if (state.tdsRate !== undefined) this.tdsRate = state.tdsRate;
    this.totalFeesPaid = state.totalFeesPaid || 0;
    this.dailyPnL = state.dailyPnL || 0;
    if (state.lastResetDate) this.lastResetDate = state.lastResetDate;
    if (state.baseBudget !== undefined) this.baseBudget = state.baseBudget;
    this.withdrawn = !!state.withdrawn;
    this.fortressState = state.fortressState || 'INITIAL';
    this.safeVault = state.safeVault || 0;
    if (state.activeStrategy) this.activeStrategy = state.activeStrategy;
    if (state.virtualStats) {
      for (const k of ['MONO', 'DUO', 'QUAD']) {
        if (state.virtualStats[k]) {
          this.virtualStats[k] = {
            trades: Number(state.virtualStats[k].trades) || 0,
            wins: Number(state.virtualStats[k].wins) || 0,
            pnl: Number.isFinite(state.virtualStats[k].pnl) ? state.virtualStats[k].pnl : 0,
          };
        }
      }
    }
    if (state.virtualPositions) this.virtualPositions = state.virtualPositions;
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
    this.minQualityScore = 50; // Reject anything below this
    this.currentSentiment = {}; // injected by server each tick
  }

  /**
   * Aggregate 1h candles into higher-timeframe candles (e.g. factor = 4 -> 4h)
   */
  aggregateCandles(candles, factor = 4) {
    if (!candles || candles.length < factor) return [];
    const agg = [];
    for (let i = 0; i + factor <= candles.length; i += factor) {
      const slice = candles.slice(i, i + factor);
      agg.push([
        slice[0][0],
        slice[0][1],
        Math.max(...slice.map(c => c[2])),
        Math.min(...slice.map(c => c[3])),
        slice[slice.length - 1][4],
        slice.reduce((s, c) => s + (c[5] || 0), 0),
      ]);
    }
    return agg;
  }

  /**
   * Compute 4h higher-timeframe trend bias from 1h candles
   */
  getHTFTrend(candles) {
    const htf = this.aggregateCandles(candles, 4);
    if (htf.length < 15) return { bias: 'NEUTRAL', ema9: null, ema21: null, rsi: 50 };
    const closes4h = htf.map(c => c[4]);
    const last4h = closes4h[closes4h.length - 1];
    const ema9 = this.computeEMA(closes4h, 9);
    const ema21 = this.computeEMA(closes4h, Math.min(21, closes4h.length));
    const rsi4h = this.computeRSI(closes4h, Math.min(14, closes4h.length - 1));
    let bias = 'NEUTRAL';
    if (last4h > ema21 && ema9 > ema21) bias = 'BULL';
    else if (last4h < ema21 && ema9 < ema21) bias = 'BEAR';
    return { bias, ema9, ema21, rsi: rsi4h, last4h };
  }

  /**
   * Confirm AI RESEARCH signals against 1h technicals & 4h HTF so LLM picks don't enter blindly
   */
  confirmResearchSignal(coinId, direction, candles, btcCandles = null) {
    if (!candles || candles.length < 30) return false;
    const closes = candles.map(c => c[4]);
    const lastClose = closes[closes.length - 1];
    const rsi = this.computeRSI(closes);
    const sma20 = this.computeSMA(closes, 20);
    const htf = this.getHTFTrend(candles);

    if (direction === 'LONG') {
      if (rsi <= 35 || rsi > 62) return false; // Avoid falling knives (<=35) & overbought spikes (>62)
      if (htf.bias === 'BEAR') return false; // Never fight confirmed 4h bear trend on LLM bias
      if (lastClose < sma20) return false; // Require 1h price above SMA20
      if (coinId !== 'BTC' && btcCandles && btcCandles.length >= 60) {
        const btcHtf = this.getHTFTrend(btcCandles);
        if (btcHtf.bias === 'BEAR' && btcHtf.rsi < 42) return false;
      }
      return true;
    }

    if (direction === 'SHORT') {
      if (rsi >= 65 || rsi < 38) return false; // Avoid shorting squeezes (>=65) & oversold crashes (<38)
      if (htf.bias === 'BULL') return false; // Never fight confirmed 4h bull trend on LLM bias
      if (lastClose > sma20) return false; // Require 1h price below SMA20
      if (coinId !== 'BTC' && btcCandles && btcCandles.length >= 60) {
        const btcHtf = this.getHTFTrend(btcCandles);
        if (btcHtf.bias === 'BULL' && btcHtf.rsi > 58) return false;
      }
      return true;
    }

    return false;
  }

  /**
   * SIGNAL QUALITY SCORE (0–100) — advanced filtration / ranking.
   * Combines: 1h+4h trend alignment, momentum strength, volatility fitness,
   * volume confirmation, structure alignment, sentiment support.
   */
  scoreSignal(direction, candles, sentiment, btcCandles = null) {
    if (!candles || candles.length < 50) return 0;
    const closes = candles.map(c => c[4]);
    const highs  = candles.map(c => c[2]);
    const lows   = candles.map(c => c[3]);
    const vols   = candles.map(c => c[5]);
    const last   = closes[closes.length - 1];
    const isLong = direction === 'LONG';

    // 1. Trend alignment (1h EMA50 + synthetic 4h HTF or slow EMA) — 25 pts
    const ema50 = this.computeEMA(closes, 50);
    const htf = this.getHTFTrend(candles);
    let trendPts = 0;
    if (isLong) {
      if (last > ema50) trendPts += 12.5;
      if (htf.bias === 'BULL') trendPts += 12.5;
      else if (htf.bias === 'NEUTRAL' && ema50 > this.computeEMA(closes, Math.min(100, closes.length - 1))) trendPts += 6.25;
    } else {
      if (last < ema50) trendPts += 12.5;
      if (htf.bias === 'BEAR') trendPts += 12.5;
      else if (htf.bias === 'NEUTRAL' && ema50 < this.computeEMA(closes, Math.min(100, closes.length - 1))) trendPts += 6.25;
    }
    if (btcCandles && btcCandles.length >= 60) {
      const btcHtf = this.getHTFTrend(btcCandles);
      if ((isLong && btcHtf.bias === 'BEAR') || (!isLong && btcHtf.bias === 'BULL')) {
        trendPts = Math.max(0, trendPts - 6);
      }
    }

    // 2. Momentum / RSI room-to-run & pullback fitness — 20 pts
    // Rewards dip-buy pullbacks (RSI <= 45) & non-overbought LONGs (RSI < 70), and vice-versa for SHORTs
    const rsi = this.computeRSI(closes);
    let momPts = 0;
    if (isLong) {
      if (rsi <= 45) momPts = 20;
      else if (rsi < 70) momPts = Math.round(((70 - rsi) / 25) * 20);
    } else {
      if (rsi >= 55) momPts = 20;
      else if (rsi > 30) momPts = Math.round(((rsi - 30) / 25) * 20);
    }

    // 3. Volatility fitness: ATR% in [0.5%, 4%] sweet spot — 15 pts
    const atr = this.computeATR(candles) || 0;
    const atrPct = (atr / last) * 100;
    let volFitPts = 0;
    if (atrPct >= 0.5 && atrPct <= 4) volFitPts = 15;
    else if (atrPct > 4 && atrPct <= 6) volFitPts = 8;
    else if (atrPct >= 0.3 && atrPct < 0.5) volFitPts = 8;

    // 4. Volume confirmation: last bar vol > 1.5× 20-bar mean — 15 pts
    const recentVols = vols.slice(-20);
    const meanVol = recentVols.reduce((s, v) => s + v, 0) / recentVols.length;
    const lastVol = vols[vols.length - 1];
    const volPts = lastVol > 1.5 * meanVol ? 15 : lastVol > meanVol ? 7 : 0;

    // 5. Structure alignment: HH/HL (long) or LH/LL (short) in last 5 bars — 15 pts
    const recentHighs = highs.slice(-5);
    const recentLows  = lows.slice(-5);
    const hh = recentHighs[4] > recentHighs[0];
    const hl = recentLows[4]  > recentLows[0];
    const lh = recentHighs[4] < recentHighs[0];
    const ll = recentLows[4]  < recentLows[0];
    const structPts = isLong ? (hh && hl ? 15 : hh || hl ? 7 : 0)
                             : (lh && ll ? 15 : lh || ll ? 7 : 0);

    // 6. Sentiment support — 10 pts
    let sentPts = 5; // neutral default
    if (sentiment && typeof sentiment.score === 'number') {
      const aligned = isLong ? sentiment.score > 0.2 : sentiment.score < -0.2;
      const opposed = isLong ? sentiment.score < -0.2 : sentiment.score > 0.2;
      if (aligned) sentPts = 10;
      else if (opposed) sentPts = 0;
    }

    const total = trendPts + momPts + volFitPts + volPts + structPts + sentPts;
    return {
      total: Math.round(total),
      breakdown: {
        trend: +trendPts.toFixed(1),
        momentum: +momPts.toFixed(1),
        volatility: +volFitPts.toFixed(1),
        volume: +volPts.toFixed(1),
        structure: +structPts.toFixed(1),
        sentiment: +sentPts.toFixed(1)
      }
    };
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
    let sumGain = 0, sumLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff > 0) sumGain += diff;
      else sumLoss -= diff;
    }
    let avgGain = sumGain / period;
    let avgLoss = sumLoss / period;
    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    if (avgLoss === 0) return 100;
    return 100 - (100 / (1 + avgGain / avgLoss));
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
  evaluate(coinId, group, candles, minRR = 2.0, btcCandles = null) {
    if (!candles || candles.length < 50) return null;

    const closes = candles.map(c => c[4]);
    const lastClose = closes[closes.length - 1];
    const useHTF = globalConfig?.FEATURES?.USE_HTF_FILTER ?? true;
    const htf = useHTF ? this.getHTFTrend(candles) : { bias: 'NEUTRAL', rsi: 50 };
    const btcHtf = (useHTF && coinId !== 'BTC' && btcCandles && btcCandles.length >= 60)
      ? this.getHTFTrend(btcCandles)
      : { bias: 'NEUTRAL', rsi: 50 };

    // TIER 1: MONO (RSI mean-reversion pullback, bounded outside TREND_SHIELD exit zones <=35 / >=65)
    // LONG when 35 < RSI < 45, SHORT when 55 < RSI < 65.
    const rsi = this.computeRSI(closes);
    let signalMono = (rsi > 35 && rsi < 45) ? 'LONG'
                   : (rsi > 55 && rsi < 65) ? 'SHORT' : null;

    // TIER 2: DUO (4h Trend-Aligned Pullback: buy 1h dips in 4h bull, sell 1h rips in 4h bear)
    const sma20 = this.computeSMA(closes, 20);
    let signalDuo = (htf.bias === 'BULL' && rsi > 35 && rsi < 48) ? 'LONG'
                  : (htf.bias === 'BEAR' && rsi < 65 && rsi > 52) ? 'SHORT'
                  : (!useHTF && lastClose > sma20 && rsi >= 48 && rsi <= 68) ? 'LONG'
                  : (!useHTF && lastClose < sma20 && rsi <= 52 && rsi >= 32) ? 'SHORT' : null;

    // TIER 3: QUAD (Strict 4h Trend + 1h EMA50 Value Pullback)
    const ema50 = this.computeEMA(closes, 50);
    let signalQuad = (htf.bias === 'BULL' && lastClose > ema50 && rsi > 38 && rsi < 50) ? 'LONG'
                   : (htf.bias === 'BEAR' && lastClose < ema50 && rsi < 62 && rsi > 50) ? 'SHORT'
                   : (!useHTF && lastClose > ema50 && rsi >= 45 && rsi <= 68) ? 'LONG'
                   : (!useHTF && lastClose < ema50 && rsi <= 55 && rsi >= 32) ? 'SHORT' : null;

    // V3 HTF & BTC macro guardrails: avoid catching falling knives or fighting strong 4h BTC trends
    if (useHTF) {
      const filterDir = (dir, strictHTF) => {
        if (!dir) return null;
        if (dir === 'LONG') {
          if (strictHTF && htf.bias === 'BEAR') return null;
          if (!strictHTF && htf.bias === 'BEAR' && lastClose < ema50 * 0.97) return null;
          if (btcHtf.bias === 'BEAR' && btcHtf.rsi < 42) return null;
        } else {
          if (strictHTF && htf.bias === 'BULL') return null;
          if (!strictHTF && htf.bias === 'BULL' && lastClose > ema50 * 1.03) return null;
          if (btcHtf.bias === 'BULL' && btcHtf.rsi > 58) return null;
        }
        return dir;
      };
      signalMono = filterDir(signalMono, false);
      signalDuo = filterDir(signalDuo, true);
      signalQuad = filterDir(signalQuad, true);
    }

    const atr = this.computeATR(candles);
    const entry = lastClose;

    // Report back to RiskEngine's strategyBattle tracking
    const results = {
      MONO: { signal: !!signalMono, direction: signalMono },
      DUO: { signal: !!signalDuo, direction: signalDuo },
      QUAD: { signal: !!signalQuad, direction: signalQuad }
    };

    // Return the ACTIVE signal based on current brain selection
    const activeMapping = { 'MONO': signalMono, 'DUO': signalDuo, 'QUAD': signalQuad };
    const finalDirection = activeMapping[this.activeStrategy || 'DUO'];

    if (!finalDirection || !atr) return { results };

    // ─── SIGNAL QUALITY SCORE GATE ───
    const sentiment = this.currentSentiment[coinId];
    const quality = this.scoreSignal(finalDirection, candles, sentiment, btcCandles);
    if (quality.total < this.minQualityScore) {
      return {
        results,
        coin: coinId,
        group,
        direction: finalDirection,
        entry,
        stop: finalDirection === 'LONG' ? entry - 2.5 * atr : entry + 2.5 * atr,
        rsi,
        rejected: true,
        rejectReason: `quality_score ${quality.total} < ${this.minQualityScore}`,
        qualityScore: quality.total,
        qualityBreakdown: quality.breakdown
      };
    }

    // Confidence scales with quality (used as winProb floor)
    const baseWin = signalQuad ? 0.52 : signalDuo ? 0.45 : 0.40;
    const qualityBoost = ((quality.total - this.minQualityScore) / 100) * 0.15;
    const winProb = Math.min(0.70, baseWin + Math.max(0, qualityBoost));

    const targetRR = Math.max(2.0, Number(minRR) || 2.0);
    const stopDist = 2.5 * atr;
    const targetDist = stopDist * targetRR;

    return {
      results,
      coin: coinId,
      group,
      direction: finalDirection,
      source: 'TECHNICAL',
      entry,
      stop: finalDirection === 'LONG' ? entry - stopDist : entry + stopDist,
      target: finalDirection === 'LONG' ? entry + targetDist : entry - targetDist,
      atr, rsi, price: lastClose,
      winProb,
      avgWinR: targetRR, avgLossR: 1.0,
      qualityScore: quality.total,
      qualityBreakdown: quality.breakdown,
      timestamp: Date.now()
    };
  }

  computeEMA(values, period) {
    if (!values || values.length === 0) return 0;
    if (values.length < period) return values[values.length - 1];
    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
    for (let i = period; i < values.length; i++) {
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
