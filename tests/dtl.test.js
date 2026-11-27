const { RiskEngine } = require('../risk-engine');
const config = require('../config');

describe('Task 2: Distance-to-Liquidation (DTL) hard constraint', () => {
  let engine;

  beforeEach(() => {
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    config.FEATURES.USE_REGIME_OVERLAY = false;
    config.FEATURES.USE_DTL_CONSTRAINT = true;
    config.DTL.MIN_LIQUIDATION_BUFFER_PCT = 0.15;
    config.DTL.DEFAULT_MAINTENANCE_MARGIN = 0.005;

    engine = new RiskEngine({
      equity: 100000,
      maxDrawdown: 1.0, // Removing drawdown cap to test extreme leverage
      perTradeRiskMax: 1.0, // Removing elder cap
      portRiskMax: 1.0
    });
    engine.taxReserves = 0;
    engine.tdsLocked = 0;
    engine.groupCaps = { 'L1': 1.0 }; // Remove group cap
    engine.regime = 2; // RISK-ON (regimeScalar = 1.0)
  });

  const baseSignal = {
    coin: 'SOL',
    group: 'L1',
    entry: 100,
    stop: 98,  // 2% stop distance
    target: 106,
    winProb: 0.5,
    avgWinR: 2,
    avgLossR: 1,
    direction: 'LONG'
  };
  
  // With stop at 98, distance is 2.
  // Risk equity = 100,000. fk = 0.25 * (0.5/1 - 0.5/2) = 0.0625.
  // riskCash = 6250.
  // qty = 6250 / 2 = 3125.
  // notional = 3125 * 100 = 312,500.
  // Leverage = 312500 / 6250 = 50x.
  // P_liq = entry - (riskCash - notional * MM) / qty 
  // = 100 - (6250 - 312500 * 0.005) / 3125 = 100 - (6250 - 1562.5) / 3125 = 100 - 4687.5 / 3125 = 100 - 1.5 = 98.5.
  // DTL distance = 1.5%. This is MUCH less than 15% buffer (0.15).
  // So qty should be scaled down!

  test('Unit test: position gets rejected/capped when leverage pushes liquidation distance below buffer', () => {
    const sized = engine.sizePosition(baseSignal);
    
    expect(sized.approved).toBe(true);
    // Buffer = 15%. Max qty = riskCash / (entry * (0.15 + 0.005))
    // Max qty = 6250 / (100 * 0.155) = 6250 / 15.5 = 403.225
    expect(sized.qty).toBeCloseTo(403.2258, 3);
    
    // Original qty would have been 3125. DTL scaled it down by almost 8x!
    expect(sized.qty).toBeLessThan(3125);
    
    // Let's verify the actual liquidation price with this new qty
    const notional = sized.qty * 100;
    const pLiq = 100 - (sized.riskCash - notional * 0.005) / sized.qty;
    // Liquidation distance should be exactly 15% (i.e. P_liq = 85)
    expect(pLiq).toBeCloseTo(85.0, 2);
  });

  test('Unit test: low leverage position where DTL is not binding passes unchanged', () => {
    // 50% stop distance -> leverage 2x -> DTL distance 50%.
    const lowLevSignal = { ...baseSignal, stop: 50, target: 200 };
    
    const sized = engine.sizePosition(lowLevSignal);
    
    if (!sized.approved) console.log(sized.reason);
    
    expect(sized.approved).toBe(true);
    // qty = 6250 / 50 = 125
    expect(sized.qty).toBe(125); // Unchanged!
  });
});
