const RegimeOverlay = require('../regime-overlay');
const { RiskEngine } = require('../risk-engine');
const config = require('../config');

describe('Task 3: Regime Overlay (Funding + OI)', () => {
  let overlay;
  let engine;

  beforeEach(() => {
    config.FEATURES.USE_REGIME_OVERLAY = true;
    config.REGIME_OVERLAY.OI_HISTORY_MIN_TICKS = 10;
    config.REGIME_OVERLAY.CROWDED_OI_PERCENTILE = 0.8;
    config.REGIME_OVERLAY.EXTREME_OI_PERCENTILE = 0.9;
    config.REGIME_OVERLAY.CROWDED_FUNDING_ANNUALIZED = 0.20;
    config.REGIME_OVERLAY.EXTREME_FUNDING_ANNUALIZED = 0.50;

    overlay = new RegimeOverlay();
    engine = new RiskEngine({
      equity: 100000,
      maxDrawdown: 1.0,
      perTradeRiskMax: 1.0,
      portRiskMax: 1.0
    });
    engine.taxReserves = 0;
    engine.tdsLocked = 0;
  });

  test('Unit test: Insufficient history returns NEUTRAL', () => {
    // Only 5 ticks
    for (let i=0; i<5; i++) overlay.updateMetrics('BTC', 0.0001, 100);
    expect(overlay.getRegime('BTC')).toBe('NEUTRAL');
  });

  test('Unit test: High OI + High Funding triggers CROWDED_LONG and scales down risk', () => {
    // Fill history with low OI
    for (let i=0; i<15; i++) overlay.updateMetrics('BTC', 0.00001, 100);
    
    // Latest tick: High OI (1000, 100th percentile) and high funding (0.0003 per 8h = ~32.8% annualized)
    // 0.0003 * 3 * 365 = 0.328 (> 0.20 but < 0.50)
    overlay.updateMetrics('BTC', 0.0003, 1000);
    
    expect(overlay.getRegime('BTC')).toBe('CROWDED_LONG');

    const baseSignal = {
      coin: 'BTC',
      group: 'majors',
      entry: 50000,
      stop: 48000,
      target: 56000,
      winProb: 0.5,
      avgWinR: 2,
      avgLossR: 1,
      direction: 'LONG'
    };

    // Size without overlay
    config.FEATURES.USE_REGIME_OVERLAY = false;
    const normalSized = engine.sizePosition(baseSignal, overlay);

    // Size with overlay
    config.FEATURES.USE_REGIME_OVERLAY = true;
    const crowdedSized = engine.sizePosition(baseSignal, overlay);

    expect(crowdedSized.approved).toBe(true);
    // Should be exactly halved!
    expect(crowdedSized.qty).toBeCloseTo(normalSized.qty * 0.5, 4);
    expect(crowdedSized.riskCash).toBeCloseTo(normalSized.riskCash * 0.5, 4);
  });

  test('Unit test: EXTREME_SHORT vetoes short positions', () => {
    for (let i=0; i<15; i++) overlay.updateMetrics('ETH', 0.0, 100);
    
    // Very negative funding (-0.0005 per 8h = -54.7% annualized) and high OI
    overlay.updateMetrics('ETH', -0.0005, 5000);
    
    expect(overlay.getRegime('ETH')).toBe('EXTREME_SHORT');

    const shortSignal = {
      coin: 'ETH',
      group: 'majors',
      entry: 3000,
      stop: 3100,
      target: 2700,
      winProb: 0.5,
      avgWinR: 2,
      avgLossR: 1,
      direction: 'SHORT'
    };

    const sized = engine.sizePosition(shortSignal, overlay);
    expect(sized.approved).toBe(false);
    expect(sized.reason).toContain('VETO');
  });
});
