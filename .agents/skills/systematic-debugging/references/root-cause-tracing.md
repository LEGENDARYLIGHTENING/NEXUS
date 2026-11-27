# Root-Cause Tracing Guide (NEXUS Observatory)

When a symptom appears (e.g., `NaN` in UI, `0` signals, missing trades, wrong equity):

1. **Identify the bad output** (API response, UI cell, log line, or `data/*.json` field).
2. **Find the immediate producer** (e.g., `RiskEngine.getPerformance()`, `SignalEngine.evaluate()`, `AIEngine.generateDailyPlan()`).
3. **Trace one hop upstream** until you hit where valid data turned invalid or was dropped:
   - Did `SignalEngine` emit a field name that `public/index.html` doesn't read (or vice versa)?
   - Did `sizePosition()` / `openPosition()` strip a property (`source`, `rsi`, `qualityScore`)?
   - Did `exportState()` / `importState()` omit a field across restarts?
   - Did a ticker rename (`RNDR` -> `RENDER`) leave stale entries in `data/*.json` or `ai-engine.js` prompts?
   - Did `botTick()` mutate state in a loop without cooldowns or `avoidCoins` checks?
4. **Fix at the earliest source** where the invariant is violated, not in the UI display layer alone.
