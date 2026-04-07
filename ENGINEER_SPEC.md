# NEXUS FORTRESS & STRATEGY BATTLE: Engineering Specification

This document provides a technical hand-off for the **Nexus AI Autonomous Trading Brain**, focusing on the **Fortress Capital Protection** and **Multi-Indicator Strategy Battle**.

## 1. Fortress Money Management
The bot implements a "Zero-Risk House Money" model to protect initial capital.

### Initial State (Seed Phase)
*   **Base Equity**: $120. (approx 10k INR).
*   **Account Protection**: While `roiComplete = false`, the bot will trigger a hard-halt if equity drops below $120 after a winner was logged (locking the base).

### House Money Phase
*   Once `Equity > Base`, the bot only risks a percentage of the **surplus** for position sizing.

### ROI Completion (Payout Phase)
*   Once `Total Profit >= Base` ($120 profit on top of $120 seed), the system triggers a **Simulated Withdrawal**.
*   The $120 is removed from the wallet balance.
*   The remaining balance is processed through a **50/50 Hybrid Model**:
    *   **50% - Trading Margin**: Reinvested into the active brain.
    *   **50% - Secure Holding**: Moved to a "Safe Vault" (non-tradeable equity) to accumulate long-term gains.

---

## 2. Multi-Indicator Strategy Battle
The bot is not singular; it is an ensemble of three virtual analysts that compete in real-time.

### Virtual Strategies
1.  **Mono (1 Ind)**: **RSI**. High frequency, fast exits. Captures micro-trends.
2.  **Duo (2 Ind)**: **RSI + SMA**. Mid-range filtering. Standard trend-following.
3.  **Quad (4 Ind)**: **RSI + SMA + EMA + MACD**. Ultra-conservative. Filters out "garbage" noise during geopolitical volatility.

### Technical Implementation
*   Every market candle triggers all 3 evaluation flows in `SignalEngine`.
*   Virtual wins/losses are tracked for the 2 strategies currently *not* in control.
*   The system uses **Reinforcement Learning from Market Feedback (RLMF)** to keep the "Maturity Index" current.

---

## 3. The 10k AI Harvester (Gemma Data Pipeline)
The bot is designed to hit 10,000 training events in ~48-72 hours.

### Input Features
*   **Geopolitical News**: Scraped via NewsAPI and filtered for intensity.
*   **Indicator Authenticity**: The AI correlates "which indicator set was right" with the current news cycle.
*   **Volatility Snapshots**: High-fidelity snapshots of market moves > 0.5% in 5 min.

### Output Serialization
*   **Format**: `dataset_10k.jsonl`.
*   **Target**: Local fine-tuning of Gemma to act as a "Calculated Risk Taker."

---

## 4. Engineering Maintenance
Future reviewers should monitor:
1.  `data/dataset_10k.jsonl` growth.
2.  `AIEngine.verifyPastDecisions` success rate.
3.  `RiskEngine.fortressState` transitions.

> [!TIP]
> This architecture is designed for **Regime Switching**. If the market shifts from Trending to Choppy, the AI should auto-switch from **Mono** to **Quad** to preserve the Fortress.
