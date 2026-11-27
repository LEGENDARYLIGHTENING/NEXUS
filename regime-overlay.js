const config = require('./config');
const https = require('https');

class RegimeOverlay {
  constructor() {
    // Stores history of OI for each coin: { "BTC": [oi1, oi2, ...] }
    this.oiHistory = {};
    
    // Latest metrics: { "BTC": { fundingRate: 0.0001, oi: 50000 } }
    this.latestMetrics = {};
  }

  /**
   * Update metrics for a specific coin. Called every 5 mins.
   */
  updateMetrics(coin, fundingRate, oi) {
    if (!this.oiHistory[coin]) {
      this.oiHistory[coin] = [];
    }
    
    // Store latest
    this.latestMetrics[coin] = { fundingRate, oi };
    
    // Append to history
    this.oiHistory[coin].push(oi);
    
    // Prune old history (max 1 week of 5-min ticks)
    if (this.oiHistory[coin].length > config.REGIME_OVERLAY.OI_HISTORY_MAX_TICKS) {
      this.oiHistory[coin].shift();
    }
  }

  /**
   * Polls Binance for active coins and updates metrics.
   * Expected to be called asynchronously by botTick.
   */
  async pollBinance(coins) {
    if (!config.FEATURES.USE_REGIME_OVERLAY) return;

    for (const c of coins) {
      const symbol = `${c.id}USDT`;
      try {
        const [funding, oi] = await Promise.all([
          this._fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`),
          this._fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`)
        ]);
        if (funding.code || oi.code) continue; // e.g. geo-blocked or unsupported symbol

        const fundingRate = parseFloat(funding.lastFundingRate || 0);
        const openInterest = parseFloat(oi.openInterest || 0);
        if (openInterest > 0) {
          this.updateMetrics(c.id, fundingRate, openInterest);
        }
      } catch (err) {
        if (!this._warnedFailure) {
          this._warnedFailure = true;
          console.warn(`[REGIME OVERLAY] Poll unavailable (${err.message}); defaulting to NEUTRAL`);
        }
      }
    }
  }

  _fetch(url) {
    return new Promise((resolve, reject) => {
      https.get(url, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }).on('error', reject);
    });
  }

  /**
   * Evaluate if the symbol is crowded.
   * Returns: 'EXTREME_LONG', 'CROWDED_LONG', 'EXTREME_SHORT', 'CROWDED_SHORT', 'NEUTRAL'
   */
  getRegime(coin) {
    const history = this.oiHistory[coin];
    const metrics = this.latestMetrics[coin];

    // Missing data or insufficient history
    if (!history || !metrics) return 'NEUTRAL';
    if (history.length < config.REGIME_OVERLAY.OI_HISTORY_MIN_TICKS) return 'NEUTRAL';

    // Calculate OI percentile
    const sorted = [...history].sort((a, b) => a - b);
    const oi = metrics.oi;
    // Find index of current OI in sorted array
    let index = 0;
    while (index < sorted.length && sorted[index] <= oi) {
      index++;
    }
    const oiPercentile = index / sorted.length;

    // Calculate Annualized Funding
    // Binance funding is typically every 8 hours (3 times a day)
    // Annualized = fundingRate * 3 * 365
    const annualizedFunding = metrics.fundingRate * 3 * 365;

    // Check extremes first
    if (oiPercentile > config.REGIME_OVERLAY.EXTREME_OI_PERCENTILE) {
      if (annualizedFunding > config.REGIME_OVERLAY.EXTREME_FUNDING_ANNUALIZED) {
        return 'EXTREME_LONG';
      }
      if (annualizedFunding < -config.REGIME_OVERLAY.EXTREME_FUNDING_ANNUALIZED) {
        return 'EXTREME_SHORT';
      }
    }

    // Check crowded
    if (oiPercentile > config.REGIME_OVERLAY.CROWDED_OI_PERCENTILE) {
      if (annualizedFunding > config.REGIME_OVERLAY.CROWDED_FUNDING_ANNUALIZED) {
        return 'CROWDED_LONG';
      }
      if (annualizedFunding < -config.REGIME_OVERLAY.CROWDED_FUNDING_ANNUALIZED) {
        return 'CROWDED_SHORT';
      }
    }

    return 'NEUTRAL';
  }
}

module.exports = RegimeOverlay;
