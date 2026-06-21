module.exports = {
  // V2 Feature Flags
  FEATURES: {
    USE_BAYESIAN_KELLY: false,
    USE_DTL_CONSTRAINT: false,
    USE_REGIME_OVERLAY: false,
    USE_CONFIDENCE_WEIGHTING: false,
  },
  
  // Bayesian Kelly Params
  BAYESIAN_KELLY: {
    KAPPA: 25,
    MIN_RISK_FRACTION: 0.05, // 5% of normal Kelly fraction as cold-start floor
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
