# NEXUS Observatory — V2 Architecture Handoff

This document contains the core architecture, mathematical models, and AI orchestration logic of the **NEXUS Observatory** trading bot. It is designed to be shared with Claude (or any AI) to help build a superior V2 of the system.

---

## 1. High-Level Architecture

NEXUS is a Node.js-based autonomous trading system that paper-trades crypto futures/spot based on technicals and AI-driven macro/quant analysis.

- **`server.js`**: The central orchestrator. It maintains a 1-hour Binance WebSocket connection to stream live `kline` (candlestick) data. It runs a `botTick()` loop every 5 minutes to evaluate signals, manage trailing stops, and handle API requests from the React frontend.
- **`risk-engine.js`**: The mathematical heart. Responsible for computing True Liquid Capital, executing Fractional Kelly position sizing, computing technical indicators (Wilder's RSI, SMA, ATR), and tracking PnL/taxes.
- **`ai-engine.js`**: A multi-agent LLM orchestration layer. It uses Groq (Llama-3/Mixtral) for fast macro/geopolitical narrative analysis, Google Gemini for deep quant/statistical analysis, and a final "Synthesizer" LLM call to merge them into a daily trading plan.
- **`data-store.js`**: A custom, dependency-free JSON file database (`trades.json`, `state.json`, etc.) that handles state persistence and automatic flushing.
- **`public/index.html`**: A React Single Page Application (SPA) served via CDN links for the UI dashboard.

---

## 2. Core Mathematical Models (Important Code)

### True Liquid Capital & Kelly Position Sizing
In India, crypto taxes do not allow loss offsets, meaning 30% of profits must be locked away. The bot calculates risk strictly on **Liquid Equity**, preventing insolvency during drawdowns.

```javascript
// risk-engine.js -> sizePosition()
sizePosition(signal) {
    const { winProb, avgWinR, avgLossR } = signal;

    // 1. Calculate True Liquid Capital
    const liquidEquity = Math.max(0, this.equity - this.taxReserves - this.tdsLocked);
    
    // 2. Risk Sub-account (e.g., Max Drawdown 25%)
    const riskEquity = liquidEquity * this.maxDrawdown;

    // 3. Fractional Kelly Formula
    // p = winProb, q = 1 - p
    // Kelly = (p / avgLoss) - (q / avgWin)
    const q = 1 - winProb;
    let fullKelly = (winProb / avgLossR) - (q / avgWinR);
    fullKelly = Math.max(0, fullKelly);
    
    // Multiply by Kelly Fraction (e.g., 0.25 for Quarter-Kelly)
    const fk = this.kellyFraction * fullKelly;
    let riskCash = fk * riskEquity;

    // 4. Apply Hard Caps (Elder's 2% per trade, 6% portfolio)
    const perTradeCap = this.perTradeRiskMax * liquidEquity;
    riskCash = Math.min(riskCash, perTradeCap);

    return { approved: true, riskCash, qty: riskCash / Math.abs(signal.entry - signal.stop) };
}
```

### The "Trend Shield" (Momentum Invalidation)
The bot actively evaluates open positions against Wilder's RSI to exit early if momentum collapses, overriding fixed stops.

```javascript
// risk-engine.js -> checkTrendInvalidation()
checkTrendInvalidation(pos, candles) {
    const closes = candles.map(c => c[4]);
    const rsi = this.computeRSI(closes, 14); // Uses Wilder's Exponential Smoothing

    // EXIT LONG if RSI drops below 40 (momentum collapse)
    if (pos.direction === 'LONG' && rsi < 40) return 'TREND_REVERSAL_DOWN';
    // EXIT SHORT if RSI rises above 60 (momentum spike)
    if (pos.direction === 'SHORT' && rsi > 60) return 'TREND_REVERSAL_UP';

    return null;
}
```

### Dynamic Trailing Stops (ATR-Based)
Stops trail aggressively based on the Average True Range (ATR).

```javascript
// risk-engine.js -> updateTrailingStops()
updateTrailingStops(prices, atrValues) {
    for (const pos of this.openPositions) {
        const price = prices[pos.coin];
        const atr = atrValues[pos.coin];

        if (pos.direction === 'LONG') {
            const newStop = price - 2.5 * atr;
            if (newStop > pos.stop) pos.stop = newStop;
        } else {
            const newStop = price + 2.5 * atr;
            if (newStop < pos.stop) pos.stop = newStop;
        }
    }
}
```

---

## 3. The AI Orchestration Pipeline

The AI engine triggers once a day. It uses a 3-step pipeline:

1. **Groq Analyzer**: Fed recent headlines and sentiment scores. Outputs a JSON assessing geopolitical events, macro alerts, and narrative strength for sectors (Majors, L1, AI, DeFi).
2. **Gemini Analyzer**: Fed win rates, drawdown metrics, consecutive losses, and current technicals. Outputs a JSON assessing the statistical edge, recommending risk reductions if the strategy is failing.
3. **The Synthesizer**:

```javascript
// ai-engine.js -> buildSynthesizerPrompt()
function buildSynthesizerPrompt(groqOutput, gemmaOutput, currentConfig) {
  return `
YOU ARE: The synthesis layer of NEXUS.
YOUR JOB: Reconcile analysis from two AI layers:
1. GROQ MACRO LAYER (Geopolitical/Narrative)
2. GEMMA QUANT LAYER (Statistical/Risk)

CONFLICT RESOLUTION RULES:
- If regime conflict: Macro layer (Groq) wins on regime direction, Quant layer (Gemma) wins on position sizing.
- If strategy conflict: Defer to Quant layer unless Macro signals extreme risk-off (regime=0), then force MONO (simplest strategy).
- Always apply the MORE conservative risk parameter if they differ.

REQUIRED OUTPUT FORMAT (JSON):
{
  "final_regime": <0 | 1 | 2>,
  "final_strategy": "<MONO | DUO | QUAD>",
  "final_risk_params": {
    "kelly_fraction": <decimal>,
    "per_trade_risk_pct": <percentage>,
    "portfolio_risk_cap_pct": <percentage>
  },
  "coins_to_watch_today": [...],
  "coins_to_avoid_today": [...]
}
  `;
}
```

---

## 4. "God Mode" Fixes applied to V1 (Lessons for V2)

If Claude is building V2, ensure these bugs from V1 are avoided:

1. **Trailing Stop PnL Bug**: In V1, if a trailing stop was hit, the system hardcoded the PnL to `-1R` (a full loss), ignoring the fact that the stop had trailed into profit. *Fix applied in V1: Calculate PnL dynamically as `(exitPrice - pos.entry) * qty`.*
2. **WebSocket Stale Data**: V1 ignored incoming Binance WebSocket ticks until the 1-hour candle was completely closed (`k.x === true`). The bot ran on stale 1-hour old data. *Fix applied in V1: Continuously push and update the current forming candle in the cache, only writing to the database on candle close.*
3. **Gross vs Liquid Equity Risk**: V1 calculated risk off Gross Equity. *Fix applied in V1: Subtract `taxReserves` (30% of all profits) before applying `maxDrawdown` risk sizing.*
4. **API Security**: V1 exposed `/api/config` and `/api/reset` to the public internet. *Fix applied in V1: Added an `x-nexus-key` auth middleware to protect POST routes.*
5. **RSI Math**: V1 used a Simple Moving Average (SMA) for RSI, causing highly erratic momentum signals. *Fix applied in V1: Rewrote RSI to use J. Welles Wilder's Exponential Smoothing (RMA).*
