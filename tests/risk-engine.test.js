const { RiskEngine } = require('../risk-engine');
const config = require('../config');

describe('Task 1: Bayesian-shrinkage Kelly sizing', () => {
  let engine;

  beforeEach(() => {
    // Override config for testing
    config.FEATURES.USE_BAYESIAN_KELLY = true;
    config.BAYESIAN_KELLY.KAPPA = 25;
    config.BAYESIAN_KELLY.MIN_RISK_FRACTION = 0.05;

    engine = new RiskEngine({
      equity: 100000,
      maxDrawdown: 0.25,
      kellyFraction: 0.25,
      perTradeRiskMax: 0.02,
      portRiskMax: 0.06
    });
    // Ensure tax and TDS are 0 for pure sizing tests
    engine.taxReserves = 0;
    engine.tdsLocked = 0;
  });

  const mockSignal = {
    coin: 'BTC',
    group: 'majors',
    entry: 50000,
    stop: 48000,
    target: 56000,
    winProb: 0.50, // p=0.5
    avgWinR: 2.0,  // avgWin=2
    avgLossR: 1.0  // avgLoss=1
  };
  // Kelly formula: p/avgLoss - q/avgWin = 0.5/1 - 0.5/2 = 0.5 - 0.25 = 0.25 full Kelly.
  // Base Fractional Kelly: 0.25 * 0.25 = 0.0625.
  // liquidEquity = 100000. riskEquity = 25000.
  // expected flat riskCash (without Bayesian) = 0.0625 * 25000 = 1562.5

  test('Unit test: with zero trade history (cold start), sizing uses MIN_RISK_FRACTION floor', () => {
    engine.tradeHistory = [];
    const sized = engine.sizePosition(mockSignal);
    
    expect(sized.approved).toBe(true);
    // W = n_eff / (n_eff + 25) = 0/25 = 0
    // W floored to 0.05
    expect(sized.W).toBe(0.05);
    expect(sized.n_eff).toBe(0);
    // fk = 0.05 * 0.0625 = 0.003125
    // riskCash = 0.003125 * 25000 = 78.125
    expect(sized.riskCash).toBeCloseTo(78.125, 2);
  });

  test('Unit test: confidence weight approaches 1 as n_eff grows large', () => {
    // Mock 1000 trades
    engine.tradeHistory = Array(1000).fill({ status: 'closed', pnl: 10 });
    const sized = engine.sizePosition(mockSignal);
    
    // W = 1000 / (1000 + 25) = 1000/1025 = ~0.9756
    expect(sized.W).toBeCloseTo(0.9756, 3);
    // riskCash = W * 1562.5 = 1524.39
    expect(sized.riskCash).toBeCloseTo(1524.39, 2);
  });

  test('Unit test: losing streak shrinks sizing relative to flat fractional Kelly', () => {
    // Mock flat kelly size first
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    const flatSized = engine.sizePosition(mockSignal);
    
    config.FEATURES.USE_BAYESIAN_KELLY = true;
    // Mock 5 losses
    engine.tradeHistory = Array(5).fill({ status: 'closed', pnl: -100 });
    const bayesianSized = engine.sizePosition(mockSignal);
    
    // W = 5 / (5 + 25) = 5/30 = 0.1666
    expect(bayesianSized.W).toBeCloseTo(0.1667, 3);
    expect(bayesianSized.riskCash).toBeLessThan(flatSized.riskCash);
    expect(bayesianSized.riskCash).toBeCloseTo(1562.5 * (5/30), 2);
  });
});
