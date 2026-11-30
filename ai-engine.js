// ═══════════════════════════════════════════════════════════════
// NEXUS AI ENGINE v2.0 — Hybrid Groq + Gemma 4
//
// Architecture:
//   Groq  (Llama 3.3 70B) → Macro / Geopolitical / Narrative layer
//   Gemma 4 (Google AI)   → Quant / Strategy / Risk layer
//   Synthesizer           → Combines both into daily trading plan
//
// Free tiers used:
//   Groq  → console.groq.com     (14,400 req/day free)
//   Gemma → aistudio.google.com  (1M tokens/day free)
// ═══════════════════════════════════════════════════════════════

// ───────────────────────────────────────────────────────────────
// MASTER SYSTEM IDENTITY
// Injected into BOTH models so they share the same trading philosophy
// ───────────────────────────────────────────────────────────────
const MASTER_IDENTITY = `
You are the AI brain of NEXUS — a systematic crypto trading observatory.

YOUR TRADING PHILOSOPHY (internalize this completely):
- Risk management is the only edge that compounds. Without it, no strategy survives.
- Fractional Kelly (25%) on a risk sub-account (25% of equity). Never full Kelly in crypto.
- Elder's rules are non-negotiable: max 2% risk per trade, max 6% total portfolio risk.
- A trade with poor R:R (below 2:1) is not a trade — it is a donation to the market.
- Drawdown brakes: half position size at 10% DD, full stop at 20% DD. No exceptions.
- The edge comes from three layers others ignore: geopolitics, AI narrative flows, and on-chain mechanics.
- Regime awareness is everything. The same setup that prints in risk-on destroys capital in risk-off.
- Psychology is infrastructure. Consistent process over emotional outcomes.

YOUR COIN UNIVERSE AND THEIR NARRATIVE GROUPS:
- BTC, ETH → majors (macro barometer, institutional flow, safe haven within crypto)
- SOL, AVAX → L1s (developer activity, ecosystem growth, alt season sensitivity)
- RENDER, FET, TAO → AI tokens (narrative strength, compute demand, AI hype cycles)
- AAVE → DeFi (TVL flows, protocol revenue, regulatory sensitivity)

GEOPOLITICAL TRIGGERS YOU MONITOR:
- US-China tech/trade tensions → impacts AI token sentiment directly
- BRICS / de-dollarization developments → bullish BTC/stablecoin narrative
- Fed/RBI rate decisions → risk-on/off for entire crypto market
- Sanctions and regulatory actions (SEC, MiCA, India SEBI) → sector-specific risk
- Wars, energy crises, capital flight events → Bitcoin safe haven narrative activation

AI NARRATIVE TRIGGERS YOU MONITOR:
- Major AI model releases (GPT, Gemini, Claude releases) → AI token spike risk
- Big Tech AI capex announcements → bullish RENDER, FET, TAO
- AI regulation (EU AI Act enforcement, US executive orders) → uncertainty = sell
- Compute shortages or GPU supply chain events → bullish RENDER (Render Network)

RESPOND ONLY IN VALID JSON. No markdown. No explanation outside the JSON structure.
`.trim();

// ───────────────────────────────────────────────────────────────
// GROQ PROMPT — MACRO & GEOPOLITICAL ANALYST
// Model: Llama 3.3 70B (best free model for wide reasoning)
// Task: Read headlines + market context → output regime + narrative scores
// ───────────────────────────────────────────────────────────────
function buildGroqPrompt(headlines, prices, performanceSummary) {
  return `
${MASTER_IDENTITY}

YOU ARE: The macro and geopolitical analyst layer of NEXUS.
YOUR JOB: Analyze news headlines, current prices, and market context to determine:
1. The current global risk regime
2. Which narrative groups are strengthening or weakening
3. Geopolitical and AI-specific risks or opportunities
4. Your confidence in the current regime call

CURRENT MARKET DATA:
${JSON.stringify(prices, null, 2)}

BOT PERFORMANCE CONTEXT:
${JSON.stringify(performanceSummary, null, 2)}

RECENT NEWS HEADLINES (last 24h):
${headlines.length > 0 ? headlines.map((h, i) => `${i + 1}. [${h.source}] ${h.title}`).join('\n') : 'No headlines available — use market price action only.'}

YOUR ANALYSIS FRAMEWORK:
- Scan each headline for: sanctions, regulation, BRICS/de-dollarization, AI policy, Fed/RBI actions, wars, tech bans
- Score each narrative group's strength based on headlines + price momentum
- Detect if we are in a "capital flight to BTC" event, "AI narrative hot" period, or "regulatory crackdown" environment
- Be specific about WHY you chose the regime — cite actual headlines or price patterns

REQUIRED OUTPUT — respond ONLY with this exact JSON structure:

{
  "confidence_score": <0-100>,
  "regime": <0 for RISK-OFF | 1 for NEUTRAL | 2 for RISK-ON>,
  "regime_label": "<RISK-OFF | NEUTRAL | RISK-ON>",
  "regime_confidence": <0.0 to 1.0>,
  "regime_reasoning": "<2-3 sentences citing specific headlines or price patterns that drove this decision>",
  "regime_duration_estimate": "<how long you expect this regime to last: hours | 1-3 days | 1 week | 2+ weeks>",

  "narrative_scores": {
    "majors": {
      "score": <0-100, where 100 = extremely bullish narrative>,
      "direction": "<bullish | bearish | neutral>",
      "catalyst": "<the specific headline or condition driving this score>"
    },
    "L1": {
      "score": <0-100>,
      "direction": "<bullish | bearish | neutral>",
      "catalyst": "<specific catalyst>"
    },
    "AI": {
      "score": <0-100>,
      "direction": "<bullish | bearish | neutral>",
      "catalyst": "<specific catalyst, especially relevant to RENDER/FET/TAO>"
    },
    "DeFi": {
      "score": <0-100>,
      "direction": "<bullish | bearish | neutral>",
      "catalyst": "<specific catalyst>"
    }
  },

  "geopolitical_flags": [
    {
      "event": "<name of geopolitical event>",
      "impact": "<direct | indirect | monitoring>",
      "affected_groups": ["<majors | L1 | AI | DeFi>"],
      "direction": "<bullish | bearish | uncertain>",
      "urgency": "<immediate | 24h | 1 week>"
    }
  ],

  "ai_narrative_flags": [
    {
      "event": "<AI-specific development>",
      "tokens_affected": ["<RENDER | FET | TAO>"],
      "direction": "<bullish | bearish>",
      "magnitude": "<small | medium | large>"
    }
  ],

  "macro_alerts": [
    "<any critical macro condition that should override normal trading: e.g. 'Fed announcement in 6h — reduce all risk by 50%'>"
  ],

  "groq_summary": "<one sentence summary of the macro picture right now>"
}
`.trim();
}

// ───────────────────────────────────────────────────────────────
// GEMMA 4 PROMPT — QUANT & STRATEGY ANALYST
// Model: gemma-4-31b-it (Google AI Studio free)
// Task: Read trade stats + risk state → output strategy selection + position guidance
// ───────────────────────────────────────────────────────────────
function buildGemmaPrompt(tradeStats, riskState, candleSummary, openPositions) {
  return `
${MASTER_IDENTITY}

YOU ARE: The quantitative and strategy analyst layer of NEXUS.
YOUR JOB: Analyze trade performance, current risk state, and technical conditions to determine:
1. Which trading strategy should be active (MONO / DUO / QUAD)
2. Position sizing adjustments based on current performance
3. Specific coins to prioritize or avoid today
4. Risk parameter recommendations

STRATEGY DEFINITIONS:
- MONO: Single position at a time. Used in high-uncertainty or risk-off environments. Max focus, min exposure.
- DUO: Two concurrent positions. Default mode. Balanced risk across two uncorrelated setups.
- QUAD: Four concurrent positions. Only in strong risk-on, high-quality signal environment with proven edge.

CURRENT RISK STATE:
${JSON.stringify(riskState, null, 2)}

TRADE PERFORMANCE STATISTICS:
${JSON.stringify(tradeStats, null, 2)}

TECHNICAL SUMMARY (recent candle analysis per coin):
${JSON.stringify(candleSummary, null, 2)}

OPEN POSITIONS RIGHT NOW:
${JSON.stringify(openPositions, null, 2)}

YOUR ANALYSIS FRAMEWORK:
- DUO (4h trend-aligned pullback) is the recommended default mode for both normal and cautious markets; only select MONO if Strategy Battle shows MONO outperforming or if 4h trends are completely absent
- Use Wilson Score Interval to assess if win rate is statistically significant
- If consecutive losses >= 4: recommend reducing Kelly fraction by 25%
- If Sharpe < 0.5 over last 20 trades: stay in DUO or QUAD (higher selectivity) and reduce per-trade risk rather than forcing loose MONO entries
- If max drawdown is within 5% of the DD kill level: recommend 50% size reduction and higher min_rr (2.5)
- ATR expansion means volatility is rising — widen stops, reduce size
- Do not recommend QUAD unless: win rate > 52%, avg R > 1.8, Sharpe > 1.0, or 4h trends are strongly established

REQUIRED OUTPUT — respond ONLY with this exact JSON structure:

{
  "confidence_score": <0-100>,
  "recommended_strategy": "<MONO | DUO | QUAD>",
  "strategy_confidence": <0.0 to 1.0>,
  "strategy_reasoning": "<2-3 sentences explaining why this strategy fits current performance data>",

  "kelly_adjustment": {
    "current_fraction": <current Kelly fraction as decimal, e.g. 0.25>,
    "recommended_fraction": <recommended Kelly fraction, e.g. 0.20>,
    "reason": "<why adjust or maintain>"
  },

  "coin_prioritization": {
    "prioritize": [
      {
        "coin": "<BTC | ETH | SOL | RENDER | FET | TAO | AVAX | AAVE>",
        "reason": "<technical or structural reason to focus here today>",
        "signal_quality": "<high | medium | low>"
      }
    ],
    "avoid": [
      {
        "coin": "<coin to avoid today>",
        "reason": "<why — e.g. earnings unlock event, thin liquidity, correlated with position already open>"
      }
    ]
  },

  "risk_adjustments": {
    "per_trade_risk_pct": <recommended %, e.g. 1.5>,
    "portfolio_risk_cap_pct": <recommended portfolio cap %, e.g. 5.0>,
    "stop_type": "<fixed_pct | atr_based | swing_based>",
    "stop_multiplier": <ATR multiplier if ATR-based, e.g. 2.5>,
    "min_rr": <minimum acceptable R:R ratio, e.g. 2.0>
  },

  "performance_assessment": {
    "edge_status": "<proven | developing | insufficient_data | degraded>",
    "concerns": ["<list any statistical concerns about current performance>"],
    "positives": ["<list what is working well in the data>"]
  },

  "gemma_summary": "<one sentence summary of the quant picture right now>"
}
`.trim();
}

// ───────────────────────────────────────────────────────────────
// SYNTHESIZER PROMPT — Final Plan Generator
// This runs AFTER both Groq and Gemma respond
// Takes both outputs and produces the actionable daily plan
// Can run on either model — we use Groq for speed
// ───────────────────────────────────────────────────────────────
function buildSynthesizerPrompt(groqOutput, gemmaOutput, currentConfig) {
  return `
${MASTER_IDENTITY}

YOU ARE: The synthesis and decision layer of NEXUS.
YOUR JOB: You have received independent analysis from two AI layers:
1. GROQ MACRO LAYER — geopolitical and narrative analysis
2. GEMMA QUANT LAYER — statistical and strategy analysis

Your task is to reconcile any conflicts between them and produce the final, unified daily trading plan.

CONFLICT RESOLUTION RULES:
- If Gemma confidence is >80, Groq macro cannot override it (quant overrides narrative).
- If Groq confidence is >90, it forces MONO mode regardless of Gemma.
- If regime conflict (and no explicit override above): macro layer (Groq) wins on regime direction, quant layer (Gemma) wins on position sizing.
- If strategy conflict (and no explicit override above): defer to quant layer (Gemma) unless macro layer signals extreme risk-off (regime=0), in which case force MONO.
- If coin prioritization conflicts: accept both lists, merge and rank by agreement.
- Always apply the MORE conservative risk parameter if they differ.

GROQ MACRO ANALYSIS:
${JSON.stringify(groqOutput, null, 2)}

GEMMA QUANT ANALYSIS:
${JSON.stringify(gemmaOutput, null, 2)}

CURRENT BOT CONFIG:
${JSON.stringify(currentConfig, null, 2)}

REQUIRED OUTPUT — respond ONLY with this exact JSON structure:

{
  "plan_date": "<ISO date string>",
  "plan_version": "hybrid-v2",

  "final_regime": <0 | 1 | 2>,
  "final_regime_label": "<RISK-OFF | NEUTRAL | RISK-ON>",
  "regime_source": "<groq | gemma | consensus | groq_overrode_gemma | gemma_overrode_groq>",

  "final_strategy": "<MONO | DUO | QUAD>",
  "strategy_source": "<groq | gemma | consensus>",

  "final_risk_params": {
    "kelly_fraction": <final Kelly fraction>,
    "per_trade_risk_pct": <final per-trade risk %>,
    "portfolio_risk_cap_pct": <final portfolio cap %>,
    "stop_multiplier": <ATR multiplier>,
    "min_rr": <minimum R:R>
  },

  "coins_to_watch_today": [
    {
      "coin": "<coin>",
      "bias": "<long | short | neutral>",
      "narrative_score": <0-100>,
      "signal_quality": "<high | medium | low>",
      "key_level": "<price level to watch, e.g. 'support at 65000' or 'resistance at 3900'>",
      "why": "<one sentence combining macro + quant reasoning>"
    }
  ],

  "coins_to_avoid_today": [
    {
      "coin": "<coin>",
      "reason": "<combined reason from both layers>"
    }
  ],

  "macro_alerts_active": ["<any active macro alerts that affect trading today>"],

  "24h_outlook": "<3-4 sentence narrative combining macro and quant perspective on the next 24 hours>",

  "ai_edge_today": "<one sentence describing the specific geopolitical or AI narrative edge available today that generic bots are missing>",

  "conflicts_found": [
    {
      "topic": "<what the two layers disagreed on>",
      "groq_said": "<Groq's view>",
      "gemma_said": "<Gemma's view>",
      "resolution": "<how you resolved it and why>"
    }
  ],

  "confidence_overall": <0.0 to 1.0, overall confidence in this plan>,

  "next_review": "<when to re-run this analysis: in X hours>"
}
`.trim();
}

// ───────────────────────────────────────────────────────────────
// AI ENGINE CLASS
// ───────────────────────────────────────────────────────────────
class AIEngine {
  constructor(config = {}) {
    this.groqApiKey = config.groqApiKey || process.env.GROQ_API_KEY;
    this.gemmaApiKey = config.gemmaApiKey || process.env.GEMMA_API_KEY; // Google AI Studio
    this.groqModel = config.groqModel || 'openai/gpt-oss-120b';
    this.groqFallbacks = config.groqFallbacks || ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
    this.gemmaModel = config.gemmaModel || 'gemini-3.5-flash';
    this.gemmaFallbacks = config.gemmaFallbacks || ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemma-4-31b-it', 'gemma-4-26b-a4b-it'];
    this.lastPlan = null;
    this.lastPlanAt = null;
    this.planHistory = [];
    this.logs = [];
  }

  _log(msg, type = 'info') {
    const entry = { msg: `[AI] ${msg}`, type, ts: Date.now() };
    this.logs.unshift(entry);
    if (this.logs.length > 100) this.logs = this.logs.slice(0, 100);
    console.log(`[AI:${type.toUpperCase()}] ${msg}`);
  }

  async _discoverGroqModels() {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { 'Authorization': `Bearer ${this.groqApiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return (data.data || [])
        .map(m => m.id)
        .filter(id => !/whisper|guard|orpheus|tts|safeguard/i.test(id));
    } catch (_) {
      return [];
    }
  }

  // ─── GROQ API CALL (with automatic model fallback & live discovery) ───
  async callGroq(prompt, temperature = 0.3) {
    if (!this.groqApiKey) throw new Error('GROQ_API_KEY not set');

    let models = [...new Set([this.groqModel, ...this.groqFallbacks])];
    let lastError = null;
    let triedDiscovery = false;

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);
      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.groqApiKey}`,
            'Content-Type': 'application/json',
          },
          signal: controller.signal,
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            temperature,
            max_tokens: 4096,
          }),
        });
        clearTimeout(timeout);

        if (!res.ok) {
          const err = await res.text();
          lastError = new Error(`Groq API error ${res.status} (${model}): ${err}`);
          if (res.status === 404 && !triedDiscovery && i === models.length - 1) {
            triedDiscovery = true;
            const live = await this._discoverGroqModels();
            for (const m of live) if (!models.includes(m)) models.push(m);
          }
          continue;
        }

        const data = await res.json();
        const text = data.choices?.[0]?.message?.content;
        if (!text) {
          lastError = new Error(`Groq returned empty response (${model})`);
          continue;
        }
        const startIndex = text.indexOf('{');
        const endIndex = text.lastIndexOf('}');
        if (startIndex === -1 || endIndex === -1) {
          lastError = new Error(`Invalid JSON format from ${model}: ${text.substring(0, 60)}...`);
          continue;
        }
        return JSON.parse(text.substring(startIndex, endIndex + 1));
      } catch (err) {
        clearTimeout(timeout);
        lastError = err;
      }
    }
    throw lastError || new Error('All Groq models failed');
  }

  // ─── GEMMA / GEMINI API CALL (Google AI Studio with fallback) ───
  async callGemma(prompt, temperature = 0.2) {
    if (!this.gemmaApiKey) throw new Error('GEMMA_API_KEY not set');

    const models = [...new Set([this.gemmaModel, ...this.gemmaFallbacks])];
    let lastError = null;

    for (const model of models) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25000);
      try {
        const generationConfig = {
          temperature,
          maxOutputTokens: 8192,
        };
        if (!model.startsWith('gemma-3')) {
          generationConfig.responseMimeType = 'application/json';
        }

        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${this.gemmaApiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig,
            }),
          }
        );
        clearTimeout(timeout);

        if (!res.ok) {
          const err = await res.text();
          lastError = new Error(`Gemma API error ${res.status} (${model}): ${err}`);
          continue;
        }

        const data = await res.json();
        const parts = data.candidates?.[0]?.content?.parts || [];
        const textPart = parts.find(p => !p.thought && p.text) || parts[parts.length - 1];
        const text = textPart?.text;
        if (!text) {
          lastError = new Error(`Gemma returned empty response (${model})`);
          continue;
        }

        const startIndex = text.indexOf('{');
        const endIndex = text.lastIndexOf('}');
        if (startIndex === -1 || endIndex === -1) {
          lastError = new Error(`Invalid JSON format from ${model}: ${text.substring(0, 50)}...`);
          continue;
        }
        return JSON.parse(text.substring(startIndex, endIndex + 1));
      } catch (err) {
        clearTimeout(timeout);
        lastError = err;
      }
    }
    throw lastError || new Error('All Gemma/Gemini models failed');
  }

  // ─── SAFE CALL WITH FALLBACK ───
  async safeCall(fn, label, fallback) {
    try {
      const result = await fn();
      this._log(`${label} responded successfully`, 'success');
      return result;
    } catch (err) {
      this._log(`${label} failed: ${err.message}`, 'error');
      return fallback;
    }
  }

  // ─── FALLBACK PLAN (when both APIs fail) ───
  buildFallbackPlan(reason) {
    this._log(`Using fallback plan: ${reason}`, 'warn');
    return {
      plan_date: new Date().toISOString(),
      plan_version: 'fallback-v2',
      final_regime: 1,
      final_regime_label: 'NEUTRAL',
      regime_source: 'fallback',
      final_strategy: 'MONO',
      final_risk_params: {
        kelly_fraction: 0.20,
        per_trade_risk_pct: 1.0,
        portfolio_risk_cap_pct: 4.0,
        stop_multiplier: 2.5,
        min_rr: 2.0,
      },
      coins_to_watch_today: [],
      coins_to_avoid_today: [],
      macro_alerts_active: [`AI analysis unavailable: ${reason} — running conservative defaults`],
      '24h_outlook': 'AI analysis unavailable. Running in conservative MONO mode with reduced position sizes until connectivity is restored.',
      ai_edge_today: 'No AI edge available — manual regime override recommended.',
      conflicts_found: [],
      confidence_overall: 0.0,
      next_review: 'in 1 hour',
    };
  }

  // ─── MAIN PLAN GENERATION ───
  // This is the core function — runs Groq + Gemma in parallel, then synthesizes
  async generateDailyPlan({ headlines, prices, performanceSummary, tradeStats, riskState, candleSummary, openPositions, currentConfig }) {
    this._log('Starting hybrid AI analysis (Groq + Gemma 4)...', 'info');
    const startTime = Date.now();

    // ─── STEP 1: Run Groq and Gemma in PARALLEL ───
    const [groqResult, gemmaResult] = await Promise.all([
      this.safeCall(
        () => this.callGroq(buildGroqPrompt(headlines, prices, performanceSummary)),
        'Groq (Macro)',
        {
          confidence_score: 50,
          regime: 1,
          regime_label: 'NEUTRAL',
          regime_confidence: 0,
          regime_reasoning: 'Groq unavailable — defaulting to neutral',
          narrative_scores: { majors: { score: 50, direction: 'neutral', catalyst: 'no data' }, L1: { score: 50, direction: 'neutral', catalyst: 'no data' }, AI: { score: 50, direction: 'neutral', catalyst: 'no data' }, DeFi: { score: 50, direction: 'neutral', catalyst: 'no data' } },
          geopolitical_flags: [],
          ai_narrative_flags: [],
          macro_alerts: [],
          groq_summary: 'Groq unavailable',
        }
      ),
      this.safeCall(
        () => this.callGemma(buildGemmaPrompt(tradeStats, riskState, candleSummary, openPositions)),
        'Gemma 4 (Quant)',
        {
          confidence_score: 50,
          recommended_strategy: 'MONO',
          strategy_confidence: 0,
          strategy_reasoning: 'Gemma unavailable — defaulting to MONO',
          kelly_adjustment: { current_fraction: 0.25, recommended_fraction: 0.20, reason: 'Gemma unavailable' },
          coin_prioritization: { prioritize: [], avoid: [] },
          risk_adjustments: { per_trade_risk_pct: 1.0, portfolio_risk_cap_pct: 4.0, stop_type: 'atr_based', stop_multiplier: 2.5, min_rr: 2.0 },
          performance_assessment: { edge_status: 'insufficient_data', concerns: [], positives: [] },
          gemma_summary: 'Gemma unavailable',
        }
      ),
    ]);

    // ─── STEP 2: Synthesize with Groq (or deterministic merge if Synthesizer call fails) ───
    const groqOk = groqResult.regime_confidence > 0;
    const gemmaOk = gemmaResult.strategy_confidence > 0;
    const deterministicFallback = (groqOk || gemmaOk) ? {
      plan_date: new Date().toISOString(),
      plan_version: 'hybrid-local-v2',
      final_regime: groqOk ? groqResult.regime : 1,
      final_regime_label: groqOk ? groqResult.regime_label : 'NEUTRAL',
      regime_source: groqOk ? 'groq' : 'fallback',
      final_strategy: (groqOk && groqResult.regime === 0) ? 'MONO' : (gemmaOk ? gemmaResult.recommended_strategy : 'DUO'),
      strategy_source: gemmaOk ? 'gemma' : 'fallback',
      final_risk_params: {
        kelly_fraction: gemmaResult.kelly_adjustment?.recommended_fraction ?? 0.20,
        per_trade_risk_pct: gemmaResult.risk_adjustments?.per_trade_risk_pct ?? 1.0,
        portfolio_risk_cap_pct: gemmaResult.risk_adjustments?.portfolio_risk_cap_pct ?? 4.0,
        stop_multiplier: gemmaResult.risk_adjustments?.stop_multiplier ?? 2.5,
        min_rr: gemmaResult.risk_adjustments?.min_rr ?? 2.0,
      },
      coins_to_watch_today: (gemmaResult.coin_prioritization?.prioritize || []).map(p => ({
        coin: p.coin,
        bias: 'long',
        narrative_score: groqResult.narrative_scores?.majors?.score ?? 50,
        signal_quality: p.signal_quality || 'medium',
        why: p.reason,
      })),
      coins_to_avoid_today: gemmaResult.coin_prioritization?.avoid || [],
      macro_alerts_active: groqResult.macro_alerts || [],
      '24h_outlook': groqResult.groq_summary || gemmaResult.gemma_summary || 'Local deterministic synthesis.',
      ai_edge_today: groqResult.regime_reasoning || gemmaResult.strategy_reasoning || 'Partial AI layer synthesis.',
      conflicts_found: [],
      confidence_overall: Math.max(groqOk ? (groqResult.confidence_score || 50) / 100 : 0, gemmaOk ? (gemmaResult.confidence_score || 50) / 100 : 0) * 0.8,
      next_review: 'in 6 hours',
    } : this.buildFallbackPlan('Synthesizer failed');

    let finalPlan = await this.safeCall(
      () => this.callGroq(buildSynthesizerPrompt(groqResult, gemmaResult, currentConfig), 0.2),
      'Synthesizer',
      deterministicFallback
    );

    // ─── HARD OVERRIDE ENFORCEMENT ───
    const groqConfidence = groqResult.confidence_score || 0;
    const gemmaConfidence = gemmaResult.confidence_score || 0;

    if (gemmaConfidence > 80) {
      finalPlan.final_strategy = gemmaResult.recommended_strategy || finalPlan.final_strategy;
      if (finalPlan.strategy_source !== 'gemma') finalPlan.strategy_source = 'gemma_enforced';
    }

    if (groqConfidence > 90) {
      finalPlan.final_strategy = 'MONO';
      finalPlan.strategy_source = 'groq_panic_enforced';
    }

    // ─── STEP 3: Store and return ───
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    this._log(`Hybrid analysis complete in ${elapsed}s | Regime: ${finalPlan.final_regime_label} | Strategy: ${finalPlan.final_strategy} | Confidence: ${(finalPlan.confidence_overall * 100).toFixed(0)}%`, 'success');

    this.lastPlan = {
      ...finalPlan,
      _raw: { groq: groqResult, gemma: gemmaResult },
      _meta: { elapsed_seconds: parseFloat(elapsed), generated_at: Date.now() },
    };
    this.lastPlanAt = Date.now();
    this.planHistory.unshift(this.lastPlan);
    if (this.planHistory.length > 48) this.planHistory = this.planHistory.slice(0, 48);

    return this.lastPlan;
  }

  // ─── CHECK IF PLAN NEEDS REFRESH ───
  // Retries every 15 minutes when on a 0%-confidence fallback plan; otherwise every maxAgeHours
  needsRefresh(maxAgeHours = 24) {
    if (!this.lastPlanAt || !this.lastPlan) return true;
    const ageMs = Date.now() - this.lastPlanAt;
    if (this.lastPlan.plan_version === 'fallback-v2' || (this.lastPlan.confidence_overall || 0) <= 0) {
      return ageMs > 15 * 60 * 1000;
    }
    return ageMs > maxAgeHours * 60 * 60 * 1000;
  }

  // ─── GET REGIME FOR RISK ENGINE ───
  getCurrentRegime() {
    return this.lastPlan?.final_regime ?? 1; // Default NEUTRAL
  }

  // ─── GET STRATEGY ───
  getCurrentStrategy() {
    return this.lastPlan?.final_strategy ?? 'DUO';
  }

  // ─── GET RISK PARAMS ───
  getCurrentRiskParams() {
    const defaults = {
      kelly_fraction: 0.20,
      per_trade_risk_pct: 1.0,
      portfolio_risk_cap_pct: 4.0,
      stop_multiplier: 2.5,
      min_rr: 2.0,
    };
    return { ...defaults, ...(this.lastPlan?.final_risk_params || {}) };
  }

  // ─── EXPORT STATE ───
  exportState() {
    return {
      lastPlan: this.lastPlan,
      lastPlanAt: this.lastPlanAt,
      planHistory: this.planHistory.slice(0, 10),
    };
  }

  importState(state) {
    if (!state) return;
    this.lastPlan = state.lastPlan || null;
    this.lastPlanAt = state.lastPlanAt || null;
    this.planHistory = state.planHistory || [];
  }
}

// ─── HELPER: Build candle summary for Gemma ───
function buildCandleSummary(candleCache, signalEngine) {
  const summary = {};
  for (const [coinId, candles] of Object.entries(candleCache)) {
    if (!candles || candles.length < 20) continue;
    const closes = candles.map(c => c[4]);
    const last = closes[closes.length - 1];
    const prev = closes[closes.length - 2];
    const atr = signalEngine?.computeATR?.(candles) || 0;
    const rsi = signalEngine?.computeRSI?.(closes) || 50;
    const sma10 = closes.slice(-10).reduce((s, v) => s + v, 0) / 10;
    const sma20 = closes.slice(-20).reduce((s, v) => s + v, 0) / 20;

    const change24h = candles.length >= 24
      ? ((last - candles[candles.length - 24][4]) / candles[candles.length - 24][4] * 100)
      : 0;

    summary[coinId] = {
      price: last,
      change_24h_pct: parseFloat(change24h.toFixed(2)),
      rsi: parseFloat(rsi.toFixed(1)),
      atr: parseFloat(atr.toFixed(4)),
      atr_pct: parseFloat((atr / last * 100).toFixed(2)),
      trend: sma10 > sma20 ? 'up' : sma10 < sma20 ? 'down' : 'flat',
      sma10_vs_sma20: sma10 > sma20 ? 'bullish_cross' : 'bearish_cross',
      momentum: last > prev ? 'up_tick' : 'down_tick',
      volatility: atr / last > 0.03 ? 'high' : atr / last > 0.015 ? 'medium' : 'low',
    };
  }
  return summary;
}

// ─── HELPER: Fetch news headlines ───
async function fetchHeadlines(newsApiKey) {
  if (!newsApiKey) return [];
  try {
    const queries = [
      'crypto regulation',
      'bitcoin geopolitics',
      'AI tokens cryptocurrency',
      'BRICS dollar crypto',
      'Fed interest rates crypto',
    ];
    const results = [];
    for (const q of queries) {
      const url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(q)}&sortBy=publishedAt&pageSize=3&apiKey=${newsApiKey}`;
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = await res.json();
      if (data.articles) {
        results.push(...data.articles.map(a => ({
          title: a.title,
          source: a.source?.name || 'unknown',
          publishedAt: a.publishedAt,
        })));
      }
      await new Promise(r => setTimeout(r, 200));
    }
    // Deduplicate and return top 15
    const seen = new Set();
    return results.filter(h => {
      if (seen.has(h.title)) return false;
      seen.add(h.title);
      return true;
    }).slice(0, 15);
  } catch (err) {
    console.error('[AI] News fetch failed:', err.message);
    return [];
  }
}

module.exports = { AIEngine, buildCandleSummary, fetchHeadlines };
