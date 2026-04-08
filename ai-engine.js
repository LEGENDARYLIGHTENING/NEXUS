const axios = require('axios');

class AIEngine {
  constructor(dataStore) {
    this.db = dataStore;
    this.currentSentiment = {}; // { coinId: { score: 0.5, lastUpdate: ts, event: '...' } }
    this.manualEvents = [];
    // Dedupe cache for training pairs: key -> last timestamp
    this._harvestSeen = new Map();
    this._harvestStats = { accepted: 0, rejected: 0, byQuality: { high: 0, medium: 0, low: 0 } };
  }

  /**
   * Inject a geopolitical event (Manual or Automated)
   */
  injectEvent(coinId, score, eventText, source = 'X') {
    this.currentSentiment[coinId] = {
      score,
      text: eventText,
      timestamp: Date.now(),
      source
    };
    this.db.saveSentiment(coinId, score, eventText, source);
    console.log(`[AI-ENGINE] Event Injected: ${coinId} | Score: ${score} | ${eventText}`);
  }

  /**
   * Tag a significant price move with currently active sentiment
   */
  tagPriceMove(coinId, pctChange, currentPrice) {
    const sentiment = this.currentSentiment[coinId] || { score: 0, text: 'Neutral / No Data', source: 'System' };
    
    // Save a high-fidelity snapshot of the market state at the time of the move
    const snapshot = {
      price: currentPrice,
      pctChange,
      sentimentScore: sentiment.score,
      sentimentText: sentiment.text,
      sentimentSource: sentiment.source,
      timestamp: Date.now()
    };

    this.db.saveSnapshot(coinId, snapshot);
    
    // Auto-Harvest Volatility Event
    this.harvestTrainingData(coinId, pctChange > 0 ? 'BOUNCE' : 'DROP', { 
      pnl: pctChange, 
      direction: pctChange > 0 ? 'UP' : 'DOWN', 
      reason: 'volatility_spike' 
    });

    return snapshot;
  }

  /**
   * Simulate "X-Sentiment" for the 8-12 week data generation phase
   * In production, this would be replaced by a real X API scraper
   */
  generateSimulatedAlpha(coins) {
    const triggers = [
      { text: "Geopolitical tensions rising in Middle East", score: -0.8, impact: ['BTC', 'ETH'] },
      { text: "New AI regulation proposed in EU", score: -0.4, impact: ['RNDR', 'TAO', 'FET'] },
      { text: "Large wallet movement detected on Solana", score: -0.2, impact: ['SOL'] },
      { text: "X-Alpha: Bullish divergence on AI sector stocks", score: 0.7, impact: ['RNDR', 'TAO', 'FET'] },
      { text: "Rumor: Major financial institution to buy BTC", score: 0.9, impact: ['BTC'] },
    ];

    // Gated: only runs when explicitly enabled. Synthetic sentiment pollutes training data.
    if (process.env.ENABLE_SIMULATED_ALPHA !== 'true') return;
    if (Math.random() < 0.1) {
      const trigger = triggers[Math.floor(Math.random() * triggers.length)];
      trigger.impact.forEach(coinId => {
        this.injectEvent(coinId, trigger.score, trigger.text, 'X-Simulated');
      });
    }
  }

  /**
   * Fetch latest headlines from NewsAPI for context
   */
  async fetchGeopoliticalNews() {
    const apiKey = process.env.NEWS_API_KEY;
    if (!apiKey) return [];
    const date = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const url = `https://newsapi.org/v2/everything?q=geopolitical+crypto+market&from=${date}&sortBy=relevancy&pageSize=10&apiKey=${apiKey}`;
    try {
      const res = await axios.get(url);
      return (res.data.articles || []).map(a => ({ title: a.title }));
    } catch (e) {
      return [];
    }
  }

  /**
   * Verify if the previous plan was correct based on subsequent price action
   */
  async verifyLatestPlan(trades, candlesMap) {
    const latestPlan = this.db.getFuturePlans(1)[0];
    if (!latestPlan || latestPlan.verified) return null;

    // A plan is successful if trades associated with it (or market moves during its window) were profitable
    // For now, we correlate it with the last 24h PnL
    const dayTrades = trades.filter(t => t.closedAt > latestPlan.timestamp);
    const winRate = dayTrades.length > 0 ? dayTrades.filter(t => t.pnl > 0).length / dayTrades.length : 0;
    
    // Tag the plan as verified
    latestPlan.verified = true;
    
    const status = winRate >= 0.5 ? 'SUCCESS' : dayTrades.length > 0 ? 'FAILURE' : 'NEUTRAL';
    const evaluation = status === 'SUCCESS' 
      ? `The brain correctly identified the regime. Win rate: ${(winRate*100).toFixed(0)}%.` 
      : status === 'FAILURE' 
        ? `The strategy failed. Losses occurred because ${latestPlan.plan} didn't protect against the actual market shift.`
        : 'The market was flat; no significant trades were triggered by this plan.';
    
    const log = {
      planId: latestPlan.timestamp,
      status,
      evaluation,
      timestamp: Date.now()
    };
    
    this.db.saveLearningLog(log);
    this.harvestTrainingData(latestPlan.coin || 'MARKET', status, { pnl: status === 'SUCCESS' ? 1 : -1, direction: 'STRATEGY', reason: 'ai_verification' });
    
    return log;
  }

  /**
   * THE BRAIN: Determine the best strategy (MONO, DUO, QUAD) 
   * based on virtual battle results from RiskEngine
   */
  determineBestStrategy(strategyBattle, currentActive = 'DUO') {
    if (!strategyBattle) return currentActive;

    // Wilson score lower bound (95%) — robust small-sample confidence.
    const wilsonLower = (wins, n, z = 1.96) => {
      if (n === 0) return 0;
      const p = wins / n;
      const denom = 1 + (z * z) / n;
      const center = p + (z * z) / (2 * n);
      const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
      return (center - margin) / denom;
    };

    const MIN_TRADES = 20;
    const SWITCH_THRESHOLD = 0.45; // Wilson lower bound must exceed this to switch

    let best = currentActive;
    let bestLower = -1;
    const report = {};

    for (const [key, stats] of Object.entries(strategyBattle)) {
      const lb = stats.trades >= MIN_TRADES ? wilsonLower(stats.wins, stats.trades) : 0;
      report[key] = { trades: stats.trades, wins: stats.wins, wilsonLB: +lb.toFixed(3) };
      if (stats.trades < MIN_TRADES) continue;
      if (lb > bestLower) {
        bestLower = lb;
        if (lb > SWITCH_THRESHOLD) best = key;
      }
    }

    console.log(`[AI-BRAIN] Strategy gate (min ${MIN_TRADES} trades, Wilson LB > ${SWITCH_THRESHOLD}):`, report, `→ active=${best}`);
    return best;
  }

  /**
   * AI BRAIN (Gemma): Automated Future Planner
   * Runs daily to analyze performance and generate tomorrow's roadmap
   */
  async automatedFuturePlanner(trades, coins, candlesMap) {
    const yesterdayLog = await this.verifyLatestPlan(trades, candlesMap);
    const news = await this.fetchGeopoliticalNews();
    // Rank snapshots by informativeness rather than recency.
    const snapshots = this.getRankedSnapshots(5);

    const best = trades.filter(t => t.pnl > 0).sort((a,b) => b.pnl - a.pnl).slice(0, 3);
    const worst = trades.filter(t => t.pnl < 0).sort((a,b) => a.pnl - b.pnl).slice(0, 3);
    
    const prompt = `You are the NEXUS AI SELF-CORRECTING BRAIN (Gemma 2). 
Your goal is to build a "Bulletproof Machine" by learning from hits and misses.

YESTERDAY'S PERFORMANCE (Your actual trades):
- Result: ${yesterdayLog ? yesterdayLog.status : 'N/A'}
- Evaluation: ${yesterdayLog ? yesterdayLog.evaluation : 'Start of training.'}

TOP SUCCESSES:
${best.map(t => `- ${t.coin} ${t.direction}: +$${t.pnl.toFixed(0)}`).join('\n')}

TOP FAILURES:
${worst.map(t => `- ${t.coin} ${t.direction}: -$${Math.abs(t.pnl).toFixed(0)}`).join('\n')}

OPPORTUNITIES YOU MISSED (Significant market moves you didn't trade):
${snapshots.map(s => `- ${s.coin}: ${s.data.pctChange > 0 ? 'UP' : 'DOWN'} ${Math.abs(s.data.pctChange).toFixed(1)}% | Context: ${s.data.sentimentText}`).join('\n')}

GEOPOLITICAL NEWS (Last 24h):
${news.map(n => `- ${n.title}`).join('\n')}

INSTRUCTIONS:
1. SELF-CORRECTION: If you failed yesterday (Result: FAILURE), what specific "bullshit" (noise) did you believe? If you won, what was the valid signal?
2. MISSED OPPORTUNITIES: Look at the moves you missed. Why didn't your strategy catch them?
3. TOMORROW'S PLAN: Specify 1-2 coins to watch and a directional bias.
4. PRECAUTIONS: What should we avoid tomorrow?

Format your output as a JSON object: { "reasoning": "...", "plan": "...", "advice": "...", "precautions": "...", "confidence": 0-100 }`;

    try {
      const res = await axios.post(`${process.env.OLLAMA_HOST}/api/generate`, {
        model: process.env.OLLAMA_MODEL || 'gemma',
        prompt: prompt,
        stream: false,
        format: 'json'
      });
      
      const result = JSON.parse(res.data.response);
      this.db.saveFuturePlan(result);
      return result;
    } catch (e) {
      console.error('[AI-ENGINE] Ollama Planning Failed:', e.message);
      return { reasoning: 'Ollama Offline', plan: 'Manual Check Required', advice: 'Caution', confidence: 0 };
    }
  }

  /**
   * THE 10K HARVESTER — now with advanced filtration + quality tiers.
   * Discards bullshit data (synthetic, insignificant, duplicates, unverifiable).
   * Quality tiers:
   *   high   — closed real trade, |R| >= 2, non-synthetic sentiment
   *   medium — closed real trade, |R| >= 1
   *   low    — everything else (stored but EXCLUDED from fine-tune export)
   */
  harvestTrainingData(coinId, outcome, trade) {
    const sentiment = this.currentSentiment[coinId] || { score: 0, text: 'Neutral / System Data', source: 'System' };
    const pctOrPnl = typeof trade.pnl === 'number' ? trade.pnl : 0;
    const isRealTrade = trade.reason && trade.reason !== 'volatility_spike' && trade.reason !== 'ai_verification';
    const isSynthetic = sentiment.source === 'X-Simulated';

    // ─── FILTER 1: Reject synthetic sentiment pairs entirely ───
    if (isSynthetic && !isRealTrade) {
      this._harvestStats.rejected++;
      return { accepted: false, reason: 'synthetic_sentiment' };
    }

    // ─── FILTER 2: Reject insignificant volatility spikes (<2%) ───
    if (trade.reason === 'volatility_spike' && Math.abs(pctOrPnl) < 2.0) {
      this._harvestStats.rejected++;
      return { accepted: false, reason: 'insignificant_move' };
    }

    // ─── FILTER 3: Dedupe (same coin + sentiment text within 10 min) ───
    const dedupeKey = `${coinId}|${sentiment.text}|${trade.direction || ''}`;
    const lastSeen = this._harvestSeen.get(dedupeKey) || 0;
    if (Date.now() - lastSeen < 10 * 60 * 1000) {
      this._harvestStats.rejected++;
      return { accepted: false, reason: 'duplicate_window' };
    }
    this._harvestSeen.set(dedupeKey, Date.now());
    // Trim dedupe cache
    if (this._harvestSeen.size > 500) {
      const cutoff = Date.now() - 60 * 60 * 1000;
      for (const [k, v] of this._harvestSeen) if (v < cutoff) this._harvestSeen.delete(k);
    }

    // ─── QUALITY TIER ───
    const absR = Math.abs(trade.rResult || 0);
    let quality = 'low';
    if (isRealTrade && absR >= 2 && !isSynthetic) quality = 'high';
    else if (isRealTrade && absR >= 1) quality = 'medium';

    const pair = {
      instruction: `Analyze the market reaction to sentiment and evaluate the trading decision.`,
      input: `Sentiment: "${sentiment.text}" (Impact: ${sentiment.score}, Source: ${sentiment.source}). Action: ${trade.direction} on ${coinId}.`,
      output: `Result: ${outcome}. PnL: ${pctOrPnl > 0 ? '+' : ''}${pctOrPnl.toFixed(2)}. R: ${(trade.rResult || 0).toFixed(2)}. Sentiment was ${outcome === 'SUCCESS' || outcome === 'BOUNCE' ? 'accurately' : 'incorrectly'} priced.`,
      metadata: {
        coin: coinId,
        type: trade.reason,
        quality,
        rResult: trade.rResult || 0,
        ts: Date.now()
      }
    };

    this.db.saveTrainingPair(pair);
    this._harvestStats.accepted++;
    this._harvestStats.byQuality[quality]++;
    console.log(`[HARVESTER] accepted=${this._harvestStats.accepted} rejected=${this._harvestStats.rejected} | tier=${quality} | ${coinId}/${outcome}`);
    return { accepted: true, quality };
  }

  getHarvestStats() {
    return this._harvestStats;
  }

  /**
   * RANKED SNAPSHOTS — prioritize by |pctChange| × recency × sentiment weight.
   * Surfaces the most informative "missed opportunities" instead of just newest.
   */
  getRankedSnapshots(limit = 5) {
    const raw = this.db.getSnapshots(100);
    const now = Date.now();
    const scored = raw.map(s => {
      const pct = Math.abs(s.data?.pctChange || 0);
      const ageMin = Math.max(1, (now - (s.timestamp || now)) / 60000);
      const recency = 1 / Math.log(1 + ageMin); // decays slowly
      const sentWeight = 1 + Math.abs(s.data?.sentimentScore || 0);
      const rank = pct * recency * sentWeight;
      return { ...s, rank };
    });
    scored.sort((a, b) => b.rank - a.rank);
    return scored.slice(0, limit);
  }
}

module.exports = AIEngine;
