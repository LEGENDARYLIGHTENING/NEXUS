const { RiskEngine, SignalEngine } = require('../risk-engine');
const { AIEngine } = require('../ai-engine');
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

describe('Bug fixes: RiskEngine & SignalEngine integrity', () => {
  test('Fortress baseBudget defaults to initial equity and state round-trip preserves fields & migrates RNDR', () => {
    const engine = new RiskEngine({ equity: 100000 });
    expect(engine.baseBudget).toBe(100000);
    expect(engine.tdsRate).toBe(0);

    engine.taxReserves = 300;
    engine.tdsLocked = 50;
    engine.totalFeesPaid = 12;
    engine.fortressState = 'HOUSE_MONEY';
    engine.openPositions.push({ coin: 'RNDR', group: 'AI', direction: 'LONG', entry: 7, stop: 6.5, target: 8, qty: 100, riskCash: 50, notional: 700, status: 'open' });

    const exported = engine.exportState();
    const restored = new RiskEngine();
    restored.importState(exported);

    expect(restored.taxReserves).toBe(300);
    expect(restored.tdsLocked).toBe(50);
    expect(restored.totalFeesPaid).toBe(12);
    expect(restored.fortressState).toBe('HOUSE_MONEY');
    expect(restored.baseBudget).toBe(100000);
    expect(restored.openPositions[0].coin).toBe('RENDER');
  });

  test('liquidEquity does not double-count TDS and uses liquidEquity for caps', () => {
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    config.FEATURES.USE_DTL_CONSTRAINT = false;
    config.FEATURES.USE_REGIME_OVERLAY = false;

    const engine = new RiskEngine({ equity: 100000, tdsRate: 0.01 });
    engine.taxReserves = 10000;
    engine.tdsLocked = 5000; // already deducted from equity on close

    const sized = engine.sizePosition({
      coin: 'BTC',
      group: 'majors',
      direction: 'LONG',
      entry: 50000,
      stop: 48000,
      target: 56000,
      winProb: 0.6,
      avgWinR: 2.0,
      avgLossR: 1.0,
    });

    // liquidEquity = 100000 - 10000 = 90000 (not 85000), perTradeCap = 2% * 90000 = 1800
    expect(sized.approved).toBe(true);
    expect(sized.riskCash).toBeCloseTo(1800, 2);
  });

  test('updateBattleStats never produces NaN and settles virtual positions', () => {
    const engine = new RiskEngine({ equity: 100000 });
    engine.updateBattleStats({ MONO: { signal: true }, DUO: { signal: false }, QUAD: { signal: false } });
    expect(Number.isNaN(engine.virtualStats.MONO.pnl)).toBe(false);
    expect(engine.virtualStats.MONO.pnl).toBe(0);

    // Virtual trade open and hit target
    engine.updateBattleStats(
      { MONO: { signal: true, direction: 'LONG' } },
      { coin: 'BTC', atr: 100, prices: { BTC: 50000 } }
    );
    engine.updateBattleStats(
      { MONO: { signal: false } },
      { coin: 'BTC', atr: 100, prices: { BTC: 50600 } }
    );
    expect(engine.virtualStats.MONO.trades).toBe(1);
    expect(engine.virtualStats.MONO.wins).toBe(1);
    expect(engine.virtualStats.MONO.pnl).toBeCloseTo(200, 2);
  });

  test('SignalEngine MONO pullback LONG does not get penalized to 0 momentum points and trend shield holds winners above RSI 60', () => {
    const sig = new SignalEngine();
    // Build 60 hourly candles: uptrend then pullback so RSI < 45
    const candles = [];
    let price = 100;
    for (let i = 0; i < 50; i++) {
      price += 0.8;
      candles.push([i * 3600000, price - 0.5, price + 0.6, price - 0.7, price, 1000]);
    }
    for (let i = 50; i < 60; i++) {
      price -= 1.4;
      candles.push([i * 3600000, price + 0.5, price + 0.7, price - 0.6, price, 1800]);
    }

    const closes = candles.map(c => c[4]);
    const rsi = sig.computeRSI(closes);
    expect(rsi).toBeLessThan(45);

    const score = sig.scoreSignal('LONG', candles, { score: 0.5 });
    expect(score.breakdown.momentum).toBe(20);

    // Trend shield should NOT exit LONG when RSI rises to 62 (winner running)
    const engine = new RiskEngine();
    const bullCandles = Array.from({ length: 30 }, (_, i) => [i, 100 + i, 101 + i, 99 + i, 100 + i, 1000]);
    expect(engine.checkTrendInvalidation({ direction: 'LONG' }, bullCandles)).toBeNull();
  });

  test('source propagates through sizePosition/openPosition and reset() clears all accounting state', () => {
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    config.FEATURES.USE_DTL_CONSTRAINT = false;
    config.FEATURES.USE_REGIME_OVERLAY = false;

    const engine = new RiskEngine({ equity: 100000 });
    const sized = engine.sizePosition({
      coin: 'ETH', group: 'majors', direction: 'LONG', source: 'RESEARCH',
      entry: 2000, stop: 1900, target: 2300, winProb: 0.6, avgWinR: 2, avgLossR: 1,
    });
    const pos = engine.openPosition(sized);
    expect(pos.source).toBe('RESEARCH');

    engine.taxReserves = 500;
    engine.tdsLocked = 100;
    engine.totalFeesPaid = 25;
    engine.fortressState = 'HOUSE_MONEY';
    engine.safeVault = 1000;
    engine.reset(50000);

    expect(engine.equity).toBe(50000);
    expect(engine.baseBudget).toBe(50000);
    expect(engine.openPositions).toHaveLength(0);
    expect(engine.taxReserves).toBe(0);
    expect(engine.tdsLocked).toBe(0);
    expect(engine.totalFeesPaid).toBe(0);
    expect(engine.fortressState).toBe('INITIAL');
    expect(engine.safeVault).toBe(0);
  });

  test('sizePosition approves exact 2.0 R:R despite IEEE-754 floating-point precision', () => {
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    config.FEATURES.USE_DTL_CONSTRAINT = false;
    config.FEATURES.USE_REGIME_OVERLAY = false;

    const engine = new RiskEngine({ equity: 100000, minRR: 2.0 });
    const entry = 2143.17;
    const atr = 17.31;
    const sized = engine.sizePosition({
      coin: 'ETH',
      group: 'majors',
      direction: 'LONG',
      entry,
      stop: entry - 2.5 * atr,
      target: entry + 5 * atr,
      winProb: 0.55,
      avgWinR: 2.5,
      avgLossR: 1.0,
    });
    expect(sized.approved).toBe(true);
    expect(sized.rr).toBeGreaterThanOrEqual(2.0 - 1e-9);
  });

  test('MONO signal does not overlap TREND_SHIELD exit zones and AIEngine uses valid defaults + 15m fallback retry', () => {
    const sig = new SignalEngine();
    sig.activeStrategy = 'MONO';
    // Strongly overbought candles (RSI > 65) should NOT open MONO SHORT (which TREND_SHIELD immediately exits)
    const overbought = Array.from({ length: 60 }, (_, i) => [i * 3600000, 100 + i * 2, 102 + i * 2, 99 + i * 2, 101 + i * 2, 1500]);
    const evalOB = sig.evaluate('RENDER', 'AI', overbought);
    expect(evalOB.results.MONO.signal).toBe(false);

    // Strongly oversold candles (RSI < 35) should NOT open MONO LONG
    const oversold = Array.from({ length: 60 }, (_, i) => [i * 3600000, 200 - i * 2, 201 - i * 2, 198 - i * 2, 199 - i * 2, 1500]);
    const evalOS = sig.evaluate('RENDER', 'AI', oversold);
    expect(evalOS.results.MONO.signal).toBe(false);

    const ai = new AIEngine();
    expect(ai.groqModel).toBe('openai/gpt-oss-120b');
    ai.lastPlan = ai.buildFallbackPlan('test');
    ai.lastPlanAt = Date.now() - (20 * 60 * 1000); // 20 mins ago
    expect(ai.needsRefresh(12)).toBe(true);

    ai.lastPlan = { plan_version: 'hybrid-v2', confidence_overall: 0.8 };
    ai.lastPlanAt = Date.now() - (20 * 60 * 1000);
    expect(ai.needsRefresh(12)).toBe(false);
  });

  test('SignalEngine.evaluate scales target to dynamic minRR >= 2.5 so RiskEngine does not deadlock', () => {
    config.FEATURES.USE_BAYESIAN_KELLY = false;
    config.FEATURES.USE_DTL_CONSTRAINT = false;
    config.FEATURES.USE_REGIME_OVERLAY = false;

    const sig = new SignalEngine();
    sig.activeStrategy = 'MONO';
    sig.minQualityScore = 40;
    const candles = [];
    let p = 100;
    for (let i = 0; i < 50; i++) {
      p += 0.8;
      candles.push([i * 3600000, p - 0.5, p + 0.6, p - 0.7, p, 1000]);
    }
    for (let i = 50; i < 60; i++) {
      p -= 1.2;
      candles.push([i * 3600000, p + 0.5, p + 0.7, p - 0.6, p, 1500]);
    }

    const res = sig.evaluate('FET', 'AI', candles, 2.5);
    expect(res.direction).toBe('LONG');
    const engine = new RiskEngine({ equity: 100000, minRR: 2.5 });
    const sized = engine.sizePosition(res);
    expect(sized.approved).toBe(true);
    expect(sized.rr).toBeGreaterThanOrEqual(2.5 - 1e-9);
  });

  test('V3 delayed trailing activates at +1R, trend_shield defaults off, and stop slippage applies adversely', () => {
    const engine = new RiskEngine({ equity: 100000, slippageRate: 0.001, useDelayedTrailing: true, useTrendShield: false });
    const pos = engine.openPosition({
      approved: true, coin: 'BTC', group: 'majors', direction: 'LONG', source: 'TECHNICAL',
      entry: 50000, stop: 49000, target: 52500, qty: 0.5, riskCash: 500, notional: 25000, rr: 2.5,
    });
    expect(pos.initialStop).toBe(49000);

    // +1.0R move (51000) should NOT move stop yet under 1.5R delayed trailing
    engine.updateTrailingStops({ BTC: 51000 }, { BTC: 400 });
    expect(pos.stop).toBe(49000);

    // +1.6R move (51600) activates trailing & locks at least breakeven + fee buffer
    engine.updateTrailingStops({ BTC: 51600 }, { BTC: 400 });
    expect(pos.stop).toBeGreaterThanOrEqual(50000 * 1.0015);

    // Trend shield disabled by default -> no exit when RSI < 35 unless stop/target hit
    const bearCandles = Array.from({ length: 30 }, (_, i) => [i, 50000 - i * 500, 50100 - i * 500, 49900 - i * 500, 50000 - i * 500, 1000]);
    engine.candleCache = { BTC: bearCandles };
    const noClose = engine.checkPositions({ BTC: 50800 });
    expect(noClose).toHaveLength(0);

    // Hit trailed stop -> adverse slippage reduces exitPrice
    const stopClose = engine.checkPositions({ BTC: pos.stop });
    expect(stopClose).toHaveLength(1);
    expect(stopClose[0].exitPrice).toBeCloseTo(pos.stop * 0.999, 2);
  });

  test('V3 SignalEngine synthesizes 4h HTF trend and confirmResearchSignal blocks overbought/bear chases', () => {
    const sig = new SignalEngine();
    // 100 hourly candles in strong downtrend -> 4h HTF bias should be BEAR
    const down = Array.from({ length: 100 }, (_, i) => [i * 3600000, 200 - i, 201 - i, 199 - i, 200 - i, 1000]);
    expect(sig.getHTFTrend(down).bias).toBe('BEAR');
    expect(sig.confirmResearchSignal('ETH', 'LONG', down)).toBe(false);

    // 100 hourly candles in strong uptrend -> RSI > 65 overbought LONG chased blocked
    const up = Array.from({ length: 100 }, (_, i) => [i * 3600000, 100 + i, 101 + i, 99 + i, 100 + i, 1000]);
    expect(sig.getHTFTrend(up).bias).toBe('BULL');
    expect(sig.confirmResearchSignal('ETH', 'LONG', up)).toBe(false);
  });
});
