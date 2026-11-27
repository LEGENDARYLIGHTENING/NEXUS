# Defense-in-Depth Checklist (NEXUS Observatory)

After fixing a root cause, enforce invariants at multiple layers:

1. **Layer 1 — Input / API Boundary**:
   - Validate and clamp AI-returned risk parameters (`kellyFraction`, `perTradeRiskMax`, `portRiskMax`, `minRR`).
   - Normalize legacy coin aliases (`RNDR` -> `RENDER`) at both `importState()` and AI plan ingestion.
2. **Layer 2 — Core Engine Invariants**:
   - Guard all numeric accumulators against `NaN`, `Infinity`, and division by zero (`equity > 0`, `riskCash > 0`, `stopDistance > 0`).
   - Keep entry logic (`SignalEngine.evaluate`), quality scoring (`scoreSignal`), and exit invalidation (`checkTrendInvalidation`) mathematically aligned.
3. **Layer 3 — Persistence & Lifecycle**:
   - Every state field initialized in `RiskEngine` / `AIEngine` must round-trip through `exportState()` and `importState()` and reset cleanly in `reset()`.
   - Flush `DataStore` on `SIGINT` / `SIGTERM`.
4. **Layer 4 — Regression Tests**:
   - Every bug fixed gets a deterministic Jest unit test in `tests/` that fails without the fix and passes with it.
