module.exports = {
  // V2 / V3 Feature Flags
  FEATURES: {
    USE_BAYESIAN_KELLY: true,
    USE_DTL_CONSTRAINT: true,
    USE_REGIME_OVERLAY: true,
    USE_CONFIDENCE_WEIGHTING: false,
    USE_TREND_SHIELD: false,       // Disabled in V3: exit on stop/delayed-trail/target instead of RSI extremes
    USE_DELAYED_TRAILING: true,    // Only trail ATR stop after +1.0R favorable move
    USE_HTF_FILTER: true,          // 4h synthetic trend + BTC macro alignment
  },

  // Execution Realism (Paper Trading)
  EXECUTION: {
    SLIPPAGE_RATE: 0.0005,         // 0.05% adverse slippage on market/stop exits
    TRAILING_ACTIVATE_R: 1.5,      // Activate trailing stop after +1.5R (lets winners run toward target)
    TRAILING_ATR_MULT: 2.5,        // Trail distance once activated
  },
  
  // Bayesian Kelly Params
  BAYESIAN_KELLY: {
    KAPPA: 15,
    MIN_RISK_FRACTION: 0.25, // 25% of normal Kelly fraction as cold-start floor
  },

  // Distance-to-Liquidation (DTL) Constraints
  DTL: {
    MIN_LIQUIDATION_BUFFER_PCT: 0.15, // 15% distance required
    DEFAULT_MAINTENANCE_MARGIN: 0.005, // 0.5% fallback for Binance Futures
  },

  // Regime Overlay (Funding + OI)
  REGIME_OVERLAY: {
    OI_HISTORY_MIN_TICKS: 288, // 24 hours of 5-min ticks
    OI_HISTORY_MAX_TICKS: 2016, // 1 week of 5-min ticks
    CROWDED_OI_PERCENTILE: 0.85, // OI > 85th percentile
    EXTREME_OI_PERCENTILE: 0.95, // OI > 95th percentile
    CROWDED_FUNDING_ANNUALIZED: 0.20, // > 20% annualized funding
    EXTREME_FUNDING_ANNUALIZED: 0.50, // > 50% annualized funding
    SCALE_DOWN_FACTOR: 0.5, // Halve size if crowded
  },
};
