---
name: systematic-debugging
description: >-
  Use this skill whenever investigating bugs, unexpected PnL or risk sizing,
  stale data collection, AI pipeline failures, or UI mismatches in NEXUS
  Observatory. Enforces root-cause tracing, multi-layer defense-in-depth, and
  automated invariant auditing before making fixes.
---

# Systematic Debugging (Tuned for NEXUS Observatory)

Adapted from the `obra/superpowers` systematic-debugging methodology and tuned
for NEXUS's Node.js trading pipeline (`server.js` -> `SignalEngine` ->
`RiskEngine` -> `AIEngine` -> `DataStore` -> `public/index.html`).

> **IRON LAW**: No fixes without root-cause investigation first. Never patch a
> downstream symptom without tracing where the bad value or state originated.

## Phase 1: Automated Evidence & Invariant Audit

Before guessing, run the project's diagnostic audit script and test suite:

1. Run the NEXUS invariant audit script:
   `node .agents/skills/systematic-debugging/scripts/audit-nexus.js`
2. Run the unit test suite:
   `npm test`
3. Inspect recent logs or persisted `data/*.json` anomalies (`NaN`, orphaned
   tickers, stale timestamps, unclosed positions, or empty snapshots).

## Phase 2: Backward Root-Cause Tracing

Trace bad values backward through the exact NEXUS data flow (see
[root-cause-tracing.md](./references/root-cause-tracing.md)):

- **Market Data**: Binance REST/WS -> `candleCache` / `livePrices` -> `db.saveCandles`
- **Signals**: `candleCache` -> `SignalEngine.evaluate()` -> `scoreSignal()` -> `botTick()`
- **Risk & Accounting**: `RiskEngine.sizePosition()` -> `openPosition()` -> `checkPositions()` -> `exportState()` / `importState()`
- **AI Plan**: `fetchHeadlines` / `buildCandleSummary` -> `callGroq` / `callGemma` -> Synthesizer -> `aiEngine.lastPlan`
- **Persistence & UI**: `DataStore` (`_markDirty` / `_flush`) -> Express `/api/*` -> `public/index.html`

Check `git log -n 5 -p` for recent edits that changed thresholds or schemas on
one side of a boundary without updating the other side.

## Phase 3: Single-Hypothesis Verification

Form one falsifiable hypothesis (e.g., *"Function X passes `undefined` for `Y`, causing `NaN` in `Z`"*). Write a minimal failing reproduction test in `tests/` or run a targeted Node dry-run before editing production code.

**Stopping Rule**: If 3 consecutive fix attempts fail to resolve an issue, stop
editing and re-examine the underlying architecture or state assumptions with the
user.

## Phase 4: Root-Cause Fix & Defense-in-Depth

Apply the fix at the origin, add multi-layer guards (see
[defense-in-depth.md](./references/defense-in-depth.md)), add a permanent
regression test in `tests/`, and verify with:

```bash
node .agents/skills/systematic-debugging/scripts/audit-nexus.js && npm test
```
