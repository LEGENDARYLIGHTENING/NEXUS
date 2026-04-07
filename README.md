# ◈ NEXUS Observatory

**Crypto trading bot observatory — paper trading with real Binance data.**

Implements your full research framework: Fractional Kelly sizing, Elder/Tharp risk caps, CVaR/Expected Shortfall monitoring, ATR-based stops, regime overlay, group correlation caps, and drawdown circuit breakers.

## What It Does

- Connects to **Binance public API** for real-time price data (WebSocket + REST)
- Runs your **risk engine** against live prices in paper-trade mode
- Tracks **8 coins**: BTC, ETH, SOL, RNDR, FET, TAO, AVAX, AAVE
- Logs every signal, trade, and equity change to **SQLite** (persists across restarts)
- Serves a **React dashboard** with live charts, trade journal, risk metrics

## Architecture

```
Signal Engine (SMA/RSI/ATR)
    ↓
Kelly Sizing (fractional, on risk sub-account)
    ↓
Hard Caps (2% per trade, 6% portfolio — Elder)
    ↓
Group Caps (majors/L1/AI/DeFi isolated)
    ↓
Tail Risk (CVaR/ES monitoring, DD brakes)
    ↓
Regime Overlay (risk-off ×0.15 / neutral ×0.6 / risk-on ×1.0)
    ↓
Execution (paper trade logged to SQLite)
```

## Deploy to Render

### Option 1: Blueprint (Recommended)

1. Push this repo to GitHub
2. Go to [Render Dashboard](https://dashboard.render.com)
3. Click **New** → **Blueprint**
4. Connect your repo — Render reads `render.yaml` automatically
5. Deploy

### Option 2: Manual

1. Push repo to GitHub
2. Render → **New** → **Web Service**
3. Connect your repo
4. Settings:
   - **Build Command**: `npm install`
   - **Start Command**: `node server.js`
   - **Environment**: Node
5. Add a **Disk** (1 GB) mounted at `/opt/render/project/src` for SQLite persistence
6. Deploy

### Local Development

```bash
npm install
node server.js
# Open http://localhost:3000
```

## API Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/api/dashboard` | GET | Full dashboard summary |
| `/api/performance` | GET | Performance metrics |
| `/api/equity?limit=500` | GET | Equity history |
| `/api/trades?limit=100&status=closed` | GET | Trade journal |
| `/api/signals?limit=50` | GET | Signal history |
| `/api/positions` | GET | Open positions |
| `/api/prices` | GET | Live prices |
| `/api/candles/:coin` | GET | Candle data |
| `/api/logs` | GET | Bot activity logs |
| `/api/bot/start` | POST | Start the bot |
| `/api/bot/stop` | POST | Stop the bot |
| `/api/regime/:level` | POST | Set regime (0/1/2) |
| `/api/config` | GET/POST | Read/update config |
| `/api/reset` | POST | Full reset |

## Testing Period

Run for **8–12 weeks minimum** before considering real capital. Track:
- Win rate convergence (needs ~50+ trades)
- Max drawdown vs. design limit (25%)
- Sharpe ratio consistency across regimes
- Signal quality per coin group
- Regime switching effectiveness

## Tech Stack

- **Backend**: Node.js + Express
- **Data**: Binance REST + WebSocket (free, no API key needed)
- **Storage**: SQLite via better-sqlite3
- **Frontend**: React (CDN, no build step)
- **Hosting**: Render Web Service + Disk

## ⚠️ Disclaimer

This is a **paper trading observatory** for strategy testing only. Not financial advice. No real money is involved. Past performance in paper trading does not guarantee future results with real capital.
# nexus-observatory
