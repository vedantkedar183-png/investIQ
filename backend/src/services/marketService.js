import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { db } from '../data/db.js';

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------
const quoteCache = new Map();
const chartCache = new Map();
const moneycontrolIdCache = new Map();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Last-known-good live quotes
// ---------------------------------------------------------------------------
// Persists the most recent *real* market quote for every ticker so that a
// temporary provider outage never falls back to the stale hardcoded catalog
// price baked into the seed data. When even this is empty we return "no price"
// instead of a fake number.
const LIVE_QUOTES_FILE = process.env.LIVE_QUOTES_PATH
  ? path.resolve(process.env.LIVE_QUOTES_PATH)
  : path.join(__dirname, '../data/live-quotes.json');

const lastGoodQuotes = new Map();
let persistTimer = null;

function loadLastGoodQuotes() {
  try {
    if (!fs.existsSync(LIVE_QUOTES_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(LIVE_QUOTES_FILE, 'utf-8'));
    for (const [key, entry] of Object.entries(raw || {})) {
      if (entry && entry.quote && entry.quote.currentPrice) {
        lastGoodQuotes.set(key, entry);
      }
    }
  } catch (err) {
    // Corrupt cache file — start fresh instead of crashing.
  }
}

function schedulePersistLastGoodQuotes() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const obj = {};
      for (const [key, entry] of lastGoodQuotes) obj[key] = entry;
      fs.mkdirSync(path.dirname(LIVE_QUOTES_FILE), { recursive: true });
      fs.writeFileSync(LIVE_QUOTES_FILE, JSON.stringify(obj, null, 2), 'utf-8');
    } catch (err) {
      // Best effort only — never break a price request because the cache
      // file could not be written.
    }
  }, 2000);
  if (typeof persistTimer.unref === 'function') persistTimer.unref();
}

function rememberLiveQuote(cacheKey, quote) {
  if (!cacheKey || !quote || !quote.currentPrice) return;
  lastGoodQuotes.set(cacheKey, {
    quote: { ...quote },
    savedAt: Date.now(),
  });
  schedulePersistLastGoodQuotes();
}

function getLastGoodQuote(cacheKey) {
  const entry = lastGoodQuotes.get(cacheKey);
  return entry?.quote || null;
}

loadLastGoodQuotes();

const CACHE_TTL_MS = 60 * 1000; // live price cache: 1 minute
const CACHE_MAX_STALE_MS = 24 * 60 * 60 * 1000; // never serve cached quotes older than 24h
const CHART_CACHE_TTL_MS = 10 * 60 * 1000;
const HTTP_TIMEOUT_MS = 6000;
const MAX_SPARK_BATCH = 20;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];

// When Yahoo starts rate-limiting us, pause it briefly so we fall through to
// the secondary provider instead of firing dozens of doomed requests.
let yahooCooldownUntil = 0;
const YAHOO_COOLDOWN_MS = 20 * 1000;

function yahooHeaders() {
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json,text/plain,*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: 'https://finance.yahoo.com/',
  };
}

function round2(value) {
  const n = Number(value);
  return Number.isFinite(n) ? parseFloat(n.toFixed(2)) : null;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function formatVolume(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return `${v}`;
}

// Map common symbols to exact Yahoo Finance tickers
const TICKER_MAP = {
  // Indian Large Caps
  RELIANCE: 'RELIANCE.NS',
  TCS: 'TCS.NS',
  INFY: 'INFY.NS',
  HDFCBANK: 'HDFCBANK.NS',
  TATAMOTORS: 'TATAMOTORS.NS',
  ITC: 'ITC.NS',
  ICICIBANK: 'ICICIBANK.NS',
  SBIN: 'SBIN.NS',
  BHARTIARTL: 'BHARTIARTL.NS',
  LT: 'LT.NS',
  HINDUNILVR: 'HINDUNILVR.NS',
  KOTAKBANK: 'KOTAKBANK.NS',
  AXISBANK: 'AXISBANK.NS',
  BAJFINANCE: 'BAJFINANCE.NS',
  MARUTI: 'MARUTI.NS',
  SUNPHARMA: 'SUNPHARMA.NS',
  TITAN: 'TITAN.NS',
  WIPRO: 'WIPRO.NS',
  HCLTECH: 'HCLTECH.NS',
  ADANIENT: 'ADANIENT.NS',
  ADANIPORTS: 'ADANIPORTS.NS',
  POWERGRID: 'POWERGRID.NS',
  NTPC: 'NTPC.NS',
  ONGC: 'ONGC.NS',
  TATASTEEL: 'TATASTEEL.NS',
  JSWSTEEL: 'JSWSTEEL.NS',
  COALINDIA: 'COALINDIA.NS',
  BPCL: 'BPCL.NS',
  DRREDDY: 'DRREDDY.NS',
  CIPLA: 'CIPLA.NS',
  TECHM: 'TECHM.NS',
  DIVISLAB: 'DIVISLAB.NS',
  ASIANPAINT: 'ASIANPAINT.NS',
  ULTRACEMCO: 'ULTRACEMCO.NS',
  NESTLEIND: 'NESTLEIND.NS',
  BAJAJFINSV: 'BAJAJFINSV.NS',
  HEROMOTOCO: 'HEROMOTOCO.NS',
  EICHERMOT: 'EICHERMOT.NS',
  TATACONSUM: 'TATACONSUM.NS',
  APOLLOHOSP: 'APOLLOHOSP.NS',
  INDUSINDBK: 'INDUSINDBK.NS',
  // US Stocks
  NVDA: 'NVDA',
  AAPL: 'AAPL',
  MSFT: 'MSFT',
  TSLA: 'TSLA',
  GOOGL: 'GOOGL',
  GOOG: 'GOOG',
  AMZN: 'AMZN',
  META: 'META',
  NFLX: 'NFLX',
  AMD: 'AMD',
  INTC: 'INTC',
  CRM: 'CRM',
  ORCL: 'ORCL',
  ADBE: 'ADBE',
  AVGO: 'AVGO',
  V: 'V',
  MA: 'MA',
  JPM: 'JPM',
  JNJ: 'JNJ',
  WMT: 'WMT',
  PG: 'PG',
  DIS: 'DIS',
  BA: 'BA',
  KO: 'KO',
  PEP: 'PEP',
};

const US_TICKERS = new Set(Object.values(TICKER_MAP).filter((t) => !t.includes('.')));

function formatMarketCap(cap, currency = 'INR') {
  const n = Number(cap);
  if (!n || !Number.isFinite(n)) return 'N/A';

  if (currency === 'INR') {
    if (n >= 1e12) return `₹ ${(n / 1e12).toFixed(2)} Lakh Cr`;
    if (n >= 1e9) return `₹ ${(n / 1e7).toFixed(0)} Cr`;
    return `₹ ${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  }

  if (n >= 1e12) return `$ ${(n / 1e12).toFixed(2)} Trillion`;
  if (n >= 1e9) return `$ ${(n / 1e9).toFixed(2)} Billion`;
  if (n >= 1e6) return `$ ${(n / 1e6).toFixed(2)} Million`;
  return `$ ${n.toLocaleString('en-US')}`;
}

// Determine if a ticker is an Indian stock
function isIndianTicker(ticker) {
  return !!ticker && (ticker.endsWith('.NS') || ticker.endsWith('.BO'));
}

function normalizeExchange(exchangeName, ticker) {
  const raw = String(exchangeName || '').trim();
  const upper = raw.toUpperCase();
  if (upper === 'NSI' || upper === 'NSE') return 'NSE';
  if (upper === 'BSE') return 'BSE';
  if (upper.startsWith('NASDAQ')) return 'NASDAQ';
  if (upper === 'NYQ' || upper === 'NYSE') return 'NYSE';
  if (raw) return raw;
  return isIndianTicker(ticker) ? 'NSE' : 'US';
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const marketService = {
  // -------------------------------------------------------------------------
  // Symbol / ticker resolution
  // -------------------------------------------------------------------------
  resolveTicker(symbol) {
    return this.tickerCandidates(symbol)[0] || null;
  },

  // Returns candidate tickers in the order they should be tried. Indian
  // exchanges are preferred for bare symbols (this is an India-first app),
  // then the raw symbol (covers US tickers such as PLTR).
  tickerCandidates(symbol) {
    if (!symbol) return [];
    const original = String(symbol).trim().toUpperCase();
    if (!original) return [];

    if (original.startsWith('^')) return [original];
    if (/\.(NS|BO)$/.test(original)) return [original];

    const compact = original.replace(/\s+/g, '');
    if (TICKER_MAP[compact]) return [TICKER_MAP[compact]];
    if (US_TICKERS.has(compact)) return [compact];
    if (!/^[A-Z0-9&-]{1,24}$/.test(compact)) return [original];

    return [`${compact}.NS`, compact];
  },

  _findCatalogAsset(symbol) {
    if (!symbol) return null;
    const clean = String(symbol).toUpperCase().trim();
    const strip = (s) => String(s || '').toUpperCase().replace(/\.(NS|BO)$/, '');
    return (
      db.data.assets.find((a) => String(a.symbol).toUpperCase() === clean) ||
      db.data.assets.find((a) => String(a.ticker || '').toUpperCase() === clean) ||
      db.data.assets.find((a) => strip(a.ticker) === strip(clean)) ||
      null
    );
  },

  // -------------------------------------------------------------------------
  // Provider 1: Yahoo Finance (direct HTTP — the yahoo-finance2 library's
  // crumb/cookie handshake is unreliable and gets rate limited constantly)
  // -------------------------------------------------------------------------
  async _fetchSparkBatch(tickers = []) {
    const unique = [...new Set(tickers.filter(Boolean))];
    const metas = new Map();
    if (!unique.length) return metas;
    if (Date.now() < yahooCooldownUntil) return metas;

    const chunks = [];
    for (let i = 0; i < unique.length; i += MAX_SPARK_BATCH) {
      chunks.push(unique.slice(i, i + MAX_SPARK_BATCH));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        let gotResponse = false;
        for (const host of YAHOO_HOSTS) {
          try {
            const res = await axios.get(`${host}/v7/finance/spark`, {
              params: { symbols: chunk.join(','), range: '1d', interval: '5m' },
              headers: yahooHeaders(),
              timeout: HTTP_TIMEOUT_MS,
            });
            gotResponse = true;
            const results = res.data?.spark?.result;
            if (Array.isArray(results) && results.length) {
              for (const item of results) {
                const meta = item?.response?.[0]?.meta;
                if (meta?.symbol && (meta.regularMarketPrice || meta.previousClose)) {
                  metas.set(meta.symbol, meta);
                }
              }
              return;
            }
          } catch (err) {
            if (err?.response?.status === 429) {
              yahooCooldownUntil = Date.now() + YAHOO_COOLDOWN_MS;
              return;
            }
          }
        }
        // Network-level failures only — back off Yahoo briefly.
        if (!gotResponse) yahooCooldownUntil = Date.now() + YAHOO_COOLDOWN_MS;
      })
    );

    return metas;
  },

  _quoteFromMeta(meta) {
    if (!meta) return null;
    const price =
      toNumber(meta.regularMarketPrice) ?? toNumber(meta.fulldayPrice) ?? toNumber(meta.previousClose);
    if (!price) return null;

    const pct = toNumber(meta.regularMarketChangePercent) ?? toNumber(meta.fulldayChangePercent);
    const prev =
      toNumber(meta.previousClose) ??
      toNumber(meta.chartPreviousClose) ??
      (pct !== null ? price / (1 + pct / 100) : price);
    const change =
      toNumber(meta.regularMarketChange) ?? toNumber(meta.fulldayChange) ?? price - prev;

    const ticker = meta.symbol;
    const clean = ticker.replace(/\.(NS|BO)$/i, '');

    return {
      symbol: clean,
      ticker,
      name: meta.longName || meta.shortName || clean,
      currentPrice: round2(price),
      previousClose: round2(prev),
      change: round2(change),
      changePercent: round2(pct !== null ? pct : prev ? ((price - prev) / prev) * 100 : 0),
      high52Week: round2(meta.fiftyTwoWeekHigh),
      low52Week: round2(meta.fiftyTwoWeekLow),
      marketCap: null,
      peRatio: null,
      pbRatio: null,
      eps: null,
      roe: null,
      beta: null,
      bookValue: null,
      dividendYield: null,
      volume: formatVolume(meta.regularMarketVolume),
      exchange: normalizeExchange(meta.fullExchangeName || meta.exchangeName, ticker),
      currency: meta.currency || (isIndianTicker(ticker) ? 'INR' : 'USD'),
      dataSource: 'yahoo',
      dataUpdatedAt: meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000).toISOString()
        : new Date().toISOString(),
    };
  },

  async _fetchYahooChart(tickers, { range, interval }) {
    const list = Array.isArray(tickers) ? tickers : [tickers];
    if (Date.now() < yahooCooldownUntil) return null;

    for (const host of YAHOO_HOSTS) {
      for (const ticker of list) {
        try {
          const res = await axios.get(
            `${host}/v8/finance/chart/${encodeURIComponent(ticker)}`,
            { params: { range, interval }, headers: yahooHeaders(), timeout: 8000 }
          );
          const result = res.data?.chart?.result?.[0];
          if (result && Array.isArray(result.timestamp) && result.timestamp.length > 0) {
            return { ticker, result };
          }
        } catch (err) {
          if (err?.response?.status === 429) {
            yahooCooldownUntil = Date.now() + YAHOO_COOLDOWN_MS;
            return null;
          }
        }
      }
    }
    return null;
  },

  async _fetchYahooChartQuote(ticker) {
    const chart = await this._fetchYahooChart([ticker], { range: '1d', interval: '5m' });
    if (!chart?.result?.meta) return null;
    const meta = chart.result.meta;
    // Chart meta is missing longName/shortName on some responses.
    if (!meta.longName && !meta.shortName) meta.shortName = String(meta.symbol || ticker);
    // previousClose is not always present on chart meta; prefer the last
    // candle's open when market is closed, otherwise chartPreviousClose.
    if (!meta.previousClose && meta.chartPreviousClose) meta.previousClose = meta.chartPreviousClose;
    return this._quoteFromMeta(meta);
  },

  async _yahooSearch(query) {
    const q = String(query || '').trim();
    if (!q) return null;
    for (const host of YAHOO_HOSTS) {
      try {
        const res = await axios.get(`${host}/v1/finance/search`, {
          params: { q, quotesCount: 10, newsCount: 0 },
          headers: yahooHeaders(),
          timeout: HTTP_TIMEOUT_MS,
        });
        const quotes = Array.isArray(res.data?.quotes) ? res.data.quotes : [];
        const equities = quotes.filter((qt) => qt.quoteType === 'EQUITY' && qt.symbol);
        if (!equities.length) return null;
        // Prefer NSE listings, then any equity.
        return equities.find((qt) => String(qt.symbol).endsWith('.NS')) || equities[0];
      } catch (err) {
        if (err?.response?.status === 429) return null;
      }
    }
    return null;
  },

  // -------------------------------------------------------------------------
  // Provider 2: Moneycontrol (free, no key — reliable NSE/BSE coverage)
  // -------------------------------------------------------------------------
  async _resolveMoneycontrolId(cleanSymbol) {
    const clean = String(cleanSymbol || '').toUpperCase().trim();
    if (!clean) return null;
    if (moneycontrolIdCache.has(clean)) return moneycontrolIdCache.get(clean);

    try {
      const res = await axios.get(
        'https://www.moneycontrol.com/mccode/common/autosuggestion_solr.php',
        {
          params: { classic: 'true', query: clean, type: 1, format: 'json' },
          headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.moneycontrol.com/' },
          timeout: HTTP_TIMEOUT_MS,
        }
      );
      const list = Array.isArray(res.data) ? res.data : [];
      if (!list.length) return null;

      const nsePattern = new RegExp(`, *${escapeRegExp(clean)},`);
      const normalize = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const exact = list.find((item) => nsePattern.test(item?.pdt_dis_nm || ''));
      const byName = list.find((item) => normalize(item?.stock_name) === normalize(clean));
      const chosen = exact || byName;
      const id = chosen?.sc_id || null;
      if (id) moneycontrolIdCache.set(clean, id);
      return id;
    } catch (err) {
      return null;
    }
  },

  async _fetchMoneycontrolQuote(symbol) {
    const clean = String(symbol || '').toUpperCase().replace(/\.(NS|BO)$/i, '').trim();
    if (!clean || !/^[A-Z0-9&-]{1,24}$/.test(clean)) return null;

    const scId = await this._resolveMoneycontrolId(clean);
    if (!scId) return null;

    try {
      const res = await axios.get(
        `https://priceapi.moneycontrol.com/pricefeed/nse/equitycash/${encodeURIComponent(scId)}`,
        {
          headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.moneycontrol.com/' },
          timeout: HTTP_TIMEOUT_MS,
        }
      );

      const d = res.data?.data;
      const price = toNumber(d?.pricecurrent);
      if (!price) return null;

      const prev = toNumber(d?.priceprevclose) ?? price;
      const change = toNumber(d?.pricechange) ?? price - prev;
      const pct = toNumber(d?.pricepercentchange) ?? (prev ? ((price - prev) / prev) * 100 : 0);
      const marketCapCrore = toNumber(d?.MKTCAP);
      const nseId = String(d?.NSEID || clean).toUpperCase();

      return {
        symbol: nseId,
        ticker: `${nseId}.NS`,
        name: d?.company ? `${d.company}` : nseId,
        currentPrice: round2(price),
        previousClose: round2(prev),
        change: round2(change),
        changePercent: round2(pct),
        high52Week: round2(d?.['52H']),
        low52Week: round2(d?.['52L']),
        marketCap: marketCapCrore ? formatMarketCap(marketCapCrore * 1e7, 'INR') : null,
        peRatio: round2(d?.PE) ?? round2(d?.PECONS),
        pbRatio: round2(d?.PB) ?? round2(d?.PBCONS),
        eps: round2(d?.EPS),
        roe: null,
        beta: null,
        bookValue: round2(d?.BV),
        dividendYield: toNumber(d?.DY),
        volume: formatVolume(d?.VOL),
        exchange: 'NSE',
        currency: 'INR',
        dataSource: 'moneycontrol',
        dataUpdatedAt: d?.lastupd_epoch
          ? new Date(Number(d.lastupd_epoch) * 1000).toISOString()
          : new Date().toISOString(),
      };
    } catch (err) {
      return null;
    }
  },

  // -------------------------------------------------------------------------
  // Provider 3: Finnhub (US stocks only)
  // -------------------------------------------------------------------------
  async _fetchFinnhubQuote(symbol) {
    const key = process.env.FINNHUB_API_KEY || process.env.STOCKS_API_KEY;
    if (!key) return null;

    try {
      const res = await axios.get(
        `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${key}`,
        { timeout: 4000 }
      );
      const d = res.data;
      if (d?.c && d.c > 0) {
        return {
          symbol,
          ticker: symbol,
          name: symbol,
          currentPrice: round2(d.c),
          previousClose: round2(d.pc),
          change: round2(d.c - d.pc),
          changePercent: round2(d.pc ? ((d.c - d.pc) / d.pc) * 100 : 0),
          high52Week: null,
          low52Week: null,
          marketCap: null,
          peRatio: null,
          pbRatio: null,
          eps: null,
          roe: null,
          beta: null,
          bookValue: null,
          dividendYield: null,
          volume: null,
          exchange: 'US',
          currency: 'USD',
          dataSource: 'finnhub',
          dataUpdatedAt: d.t ? new Date(d.t * 1000).toISOString() : new Date().toISOString(),
        };
      }
    } catch (err) {
      // Finnhub failed
    }
    return null;
  },

  // -------------------------------------------------------------------------
  // Batched live quote fetching
  // -------------------------------------------------------------------------
  // Accepts strings or { symbol, ticker, key }. Returns a Map keyed by the
  // request key (defaults to the symbol / ticker).
  async fetchLiveQuotes(items = []) {
    const requests = (items || [])
      .map((item) => {
        const raw = typeof item === 'string' ? { symbol: item } : item || {};
        const symbol = String(raw.symbol || raw.ticker || '').toUpperCase().trim();
        if (!symbol && !raw.ticker) return null;
        return {
          symbol,
          ticker: raw.ticker ? String(raw.ticker).toUpperCase().trim() : null,
          key: String(raw.key || raw.ticker || raw.symbol || '').toUpperCase().trim(),
        };
      })
      .filter(Boolean);

    const out = new Map();
    if (!requests.length) return out;

    const now = Date.now();
    const pending = [];

    for (const req of requests) {
      req.candidates = req.ticker ? [req.ticker] : this.tickerCandidates(req.symbol);
      if (!req.candidates.length) continue;
      req.cacheKey = `quote-${req.candidates[0]}`;
      const cached = quoteCache.get(req.cacheKey);
      if (cached && now - cached.timestamp < CACHE_TTL_MS) {
        out.set(req.key, { ...cached.data, dataSource: 'cache', cachedAt: cached.timestamp });
      } else {
        pending.push(req);
      }
    }

    if (!pending.length) return out;

    const allTickers = pending.flatMap((req) => req.candidates);
    const metas = await this._fetchSparkBatch(allTickers);

    const unresolved = [];
    for (const req of pending) {
      const matchedTicker = req.candidates.find((c) => metas.has(c));
      const live = matchedTicker ? this._quoteFromMeta(metas.get(matchedTicker)) : null;
      if (live) {
        quoteCache.set(req.cacheKey, { timestamp: Date.now(), data: live });
        rememberLiveQuote(req.cacheKey, live);
        out.set(req.key, live);
      } else {
        unresolved.push(req);
      }
    }

    if (!unresolved.length) return out;

    await Promise.all(
      unresolved.map(async (req) => {
        let live = null;

        for (const candidate of req.candidates) {
          const base = candidate.replace(/\.(NS|BO)$/i, '');
          const isIndian =
            candidate.endsWith('.NS') ||
            candidate.endsWith('.BO') ||
            (!US_TICKERS.has(candidate) && !candidate.startsWith('^'));

          if (isIndian) {
            live = await this._fetchMoneycontrolQuote(base);
            if (live) break;
          }

          // Finnhub only covers US symbols, so this is a no-op for Indian
          // tickers (returns null) but catches bare US symbols like PLTR.
          if (!candidate.endsWith('.BO')) {
            const us = await this._fetchFinnhubQuote(base);
            if (us) {
              live = us;
              break;
            }
          }
        }

        // Index symbols (^NSEI, ^GSPC...) have no Moneycontrol/Finnhub
        // equivalent — fall back to the Yahoo chart endpoint.
        if (!live) {
          for (const candidate of req.candidates) {
            live = await this._fetchYahooChartQuote(candidate);
            if (live) break;
          }
        }

        if (live) {
          quoteCache.set(req.cacheKey, { timestamp: Date.now(), data: live });
          rememberLiveQuote(req.cacheKey, live);
          out.set(req.key, live);
        }
      })
    );

    // Every live provider failed for these tickers. Fall back to the last real
    // quote we ever fetched (persisted across restarts) rather than a stale
    // hardcoded seed price. If we have never seen a real quote, leave it out
    // entirely so callers know the price is unavailable.
    for (const req of unresolved) {
      if (out.has(req.key)) continue;
      const lastGood = getLastGoodQuote(req.cacheKey);
      if (lastGood) {
        out.set(req.key, {
          ...lastGood,
          dataSource: 'cache',
          cachedAt: lastGood.dataUpdatedAt ? Date.parse(lastGood.dataUpdatedAt) : undefined,
        });
      }
    }

    return out;
  },

  async fetchLiveQuote(symbol, options = {}) {
    const key = String(symbol || options.ticker || '').toUpperCase().trim();
    if (!key) return null;
    const map = await this.fetchLiveQuotes([
      { symbol: symbol || options.ticker, ticker: options.ticker, key },
    ]);
    return map.get(key) || null;
  },

  // Merge a live quote into a catalog asset without losing catalog-only
  // fields (description, sector, type, fundamentals when live ones are absent).
  mergeLiveQuote(asset, live) {
    if (!asset) return live;
    if (!live) {
      // Never surface the hardcoded seed price for an exchange-traded stock.
      // If no real quote is available, explicitly mark the price unavailable.
      if (asset.type === 'STOCK') {
        return {
          ...asset,
          currentPrice: null,
          previousClose: null,
          change: null,
          changePercent: null,
          dataSource: 'unavailable',
          dataUpdatedAt: null,
        };
      }
      return asset;
    }

    const merged = { ...asset, ...live };
    // NOTE: price-derived fields (previousClose / change / changePercent) are
    // intentionally NOT in this list — they must come from the live quote so a
    // stale catalog value can never leak through.
    const fallbackFields = [
      'high52Week',
      'low52Week',
      'marketCap',
      'peRatio',
      'pbRatio',
      'eps',
      'roe',
      'beta',
      'bookValue',
      'dividendYield',
      'volume',
      'currency',
      'exchange',
    ];
    for (const field of fallbackFields) {
      if (merged[field] === null || merged[field] === undefined || merged[field] === 'N/A') {
        merged[field] = asset[field] ?? null;
      }
    }

    // Identity / descriptive fields always come from the catalog.
    merged.id = asset.id;
    merged.symbol = asset.symbol;
    merged.type = asset.type;
    merged.ticker = live.ticker || asset.ticker;
    merged.name = asset.name || live.name;
    if (!merged.description) merged.description = asset.description;
    if (!merged.sector) merged.sector = asset.sector;
    if (!merged.pattern) merged.pattern = asset.pattern;
    if (!merged.technicalSignal) merged.technicalSignal = asset.technicalSignal;
    if (!merged.rsi) merged.rsi = asset.rsi;

    return merged;
  },

  _buildDynamicAsset(live, requestedSymbol) {
    const symbol =
      live.symbol ||
      String(requestedSymbol || '').toUpperCase().replace(/\.(NS|BO)$/i, '');
    return {
      id: `stock-dynamic-${symbol.toLowerCase()}`,
      symbol,
      ticker: live.ticker || symbol,
      name: live.name || symbol,
      type: 'STOCK',
      exchange: live.exchange || 'Market',
      sector: 'Global Equity',
      currentPrice: live.currentPrice,
      previousClose: live.previousClose,
      change: live.change,
      changePercent: live.changePercent,
      high52Week: live.high52Week,
      low52Week: live.low52Week,
      marketCap: live.marketCap,
      peRatio: live.peRatio,
      pbRatio: live.pbRatio,
      eps: live.eps,
      roe: live.roe,
      beta: live.beta,
      bookValue: live.bookValue,
      dividendYield: live.dividendYield,
      volume: live.volume,
      currency: live.currency || 'INR',
      pattern: 'Live Market',
      technicalSignal:
        (live.changePercent ?? 0) >= 0 ? 'BUY' : 'NEUTRAL',
      rsi: null,
      description: `${live.name || symbol} (${symbol}) live equity security.`,
      dataSource: live.dataSource,
      dataUpdatedAt: live.dataUpdatedAt,
    };
  },

  // -------------------------------------------------------------------------
  // Indices
  // -------------------------------------------------------------------------
  async getIndices() {
    const indicesList = [
      { symbol: 'NIFTY 50', name: 'Nifty 50', ticker: '^NSEI' },
      { symbol: 'SENSEX', name: 'BSE Sensex', ticker: '^BSESN' },
      { symbol: 'BANK NIFTY', name: 'Bank Nifty', ticker: '^NSEBANK' },
      { symbol: 'NIFTY IT', name: 'Nifty IT', ticker: '^CNXIT' },
      { symbol: 'S&P 500', name: 'S&P 500', ticker: '^GSPC' },
      { symbol: 'NASDAQ', name: 'Nasdaq Composite', ticker: '^IXIC' },
    ];

    const live = await this.fetchLiveQuotes(
      indicesList.map((idx) => ({ symbol: idx.symbol, ticker: idx.ticker, key: idx.ticker }))
    );

    return indicesList.map((idx) => {
      const quote = live.get(idx.ticker);
      if (quote && quote.currentPrice) {
        return {
          symbol: idx.symbol,
          name: idx.name,
          value: quote.currentPrice,
          change: quote.change ?? 0,
          changePercent: quote.changePercent ?? 0,
          isPositive: (quote.change ?? 0) >= 0,
          dataSource: quote.dataSource,
          dataUpdatedAt: quote.dataUpdatedAt,
        };
      }

      const cached = quoteCache.get(`quote-${idx.ticker}`);
      if (cached && Date.now() - cached.timestamp < CACHE_MAX_STALE_MS) {
        const data = cached.data;
        return {
          symbol: idx.symbol,
          name: idx.name,
          value: data.currentPrice,
          change: data.change ?? 0,
          changePercent: data.changePercent ?? 0,
          isPositive: (data.change ?? 0) >= 0,
          dataSource: 'cache',
          dataUpdatedAt: data.dataUpdatedAt,
        };
      }

      return {
        symbol: idx.symbol,
        name: idx.name,
        value: 0,
        change: 0,
        changePercent: 0,
        isPositive: true,
        dataSource: 'unavailable',
        dataUpdatedAt: null,
      };
    });
  },

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------
  matchAssetQuery(asset, query) {
    if (!query || !query.trim()) return true;
    const q = query.toLowerCase().trim();
    return (
      String(asset.symbol || '').toLowerCase().includes(q) ||
      String(asset.name || '').toLowerCase().includes(q) ||
      (asset.sector && asset.sector.toLowerCase().includes(q)) ||
      (asset.category && asset.category.toLowerCase().includes(q))
    );
  },

  applySearchFilters(assets, { query = '', type = '', risk = '', minReturn = '', category = '' }) {
    let results = assets;
    if (query && query.trim()) {
      results = results.filter((asset) => this.matchAssetQuery(asset, query));
    }
    if (type && type !== 'ALL') {
      results = results.filter((asset) => asset.type === type.toUpperCase());
    }
    if (risk && risk !== 'ALL') {
      results = results.filter((asset) => asset.riskLevel === risk.toUpperCase());
    }
    if (category) {
      results = results.filter(
        (asset) => asset.category && asset.category.toLowerCase().includes(category.toLowerCase())
      );
    }
    if (minReturn) {
      const min = parseFloat(minReturn);
      results = results.filter(
        (asset) =>
          (asset.returns1Y && asset.returns1Y >= min) ||
          (asset.returns3Y && asset.returns3Y >= min)
      );
    }
    return results;
  },

  async searchAssets({ query = '', type = '', risk = '', minReturn = '', category = '', sort = '' }) {
    let assets = [...db.data.assets];
    const q = (query || '').trim();

    // Resolve uncatalogued symbols without blocking on the full NSE universe
    if (q.length >= 2) {
      const existing = assets.find((a) => this.matchAssetQuery(a, q));
      if (!existing) {
        const searchHit = await this._yahooSearch(q);
        const ticker = searchHit?.symbol || null;

        const liveQuote = ticker
          ? await this.fetchLiveQuote(ticker, { ticker })
          : await this.fetchLiveQuote(q);
        const resolvedTicker =
          liveQuote?.ticker || ticker || this.tickerCandidates(q.toUpperCase())[0] || q.toUpperCase();

        if (liveQuote) {
          const dynamicAsset = this._buildDynamicAsset(liveQuote, resolvedTicker);
          dynamicAsset.sector = 'Live Market Equity';
          assets.unshift(dynamicAsset);
        } else {
          const cleanSym = resolvedTicker.replace(/\.(NS|BO)$/i, '');
          assets.unshift({
            id: `stock-live-${cleanSym.toLowerCase()}`,
            symbol: cleanSym,
            ticker: resolvedTicker,
            name: resolvedTicker,
            type: 'STOCK',
            exchange: resolvedTicker.includes('.NS') ? 'NSE' : 'Market',
            sector: 'Live Market Equity',
            currentPrice: null,
            previousClose: null,
            change: null,
            changePercent: null,
            high52Week: null,
            low52Week: null,
            peRatio: null,
            pbRatio: null,
            eps: null,
            roe: null,
            beta: null,
            bookValue: null,
            marketCap: null,
            dividendYield: null,
            volume: null,
            currency: 'INR',
            pattern: 'Data Unavailable',
            technicalSignal: 'N/A',
            rsi: null,
            description: `${resolvedTicker} — price data temporarily unavailable.`,
            dataSource: 'unavailable',
            dataUpdatedAt: null,
          });
        }
      }
    }

    // Filter first so we only live-quote what the user asked for
    let results = this.applySearchFilters(assets, { query, type, risk, minReturn, category });

    const stocksToEnrich = results.filter((asset) => asset.type === 'STOCK').slice(0, 12);
    const liveMap = await this.fetchLiveQuotes(
      stocksToEnrich.map((asset) => ({
        symbol: asset.symbol,
        ticker: asset.ticker,
        key: asset.symbol.toUpperCase(),
      }))
    );

    results = results.map((asset) => {
      if (asset.type !== 'STOCK') return asset;
      const live = liveMap.get(asset.symbol.toUpperCase());
      return this.mergeLiveQuote(asset, live);
    });

    if (sort === 'gainers') {
      results.sort((a, b) => (b.changePercent || 0) - (a.changePercent || 0));
    } else if (sort === 'losers') {
      results.sort((a, b) => (a.changePercent || 0) - (b.changePercent || 0));
    } else if (sort === 'returns') {
      results.sort((a, b) => (b.returns1Y || 0) - (a.returns1Y || 0));
    }

    return results;
  },

  // -------------------------------------------------------------------------
  // Asset details
  // -------------------------------------------------------------------------
  async getAssetBySymbol(symbol) {
    if (!symbol) return null;
    const clean = String(symbol).toUpperCase().trim();
    const asset = this._findCatalogAsset(clean);

    const ticker = asset?.ticker
      ? String(asset.ticker).toUpperCase()
      : clean.includes('.') || clean.startsWith('^')
        ? clean
        : undefined;

    const requestedSymbol = asset?.symbol || clean;
    // Funds / deposits / bonds are not exchange-traded — don't waste a
    // network round-trip trying to fetch a live equity quote for them.
    const skipLive = asset && ['MUTUAL_FUND', 'FD', 'BOND'].includes(asset.type);
    let liveQuote = skipLive
      ? null
      : await this.fetchLiveQuote(requestedSymbol, { ticker });

    if (asset) {
      if (asset.type === 'STOCK') {
        if (liveQuote) {
          // Detail pages need fundamentals too. If the quote provider
          // (Yahoo) did not supply them, enrich with Moneycontrol.
          const needsFundamentals =
            liveQuote.peRatio === null || liveQuote.marketCap === null;
          if (needsFundamentals) {
            const base = String(liveQuote.ticker || asset.ticker || clean).replace(/\.(NS|BO)$/i, '');
            const isIndian = !US_TICKERS.has(base) && !String(liveQuote.ticker || '').startsWith('^');
            if (isIndian) {
              const extra = await this._fetchMoneycontrolQuote(base);
              if (extra) {
                liveQuote = {
                  ...liveQuote,
                  peRatio: liveQuote.peRatio ?? extra.peRatio,
                  pbRatio: liveQuote.pbRatio ?? extra.pbRatio,
                  eps: liveQuote.eps ?? extra.eps,
                  bookValue: liveQuote.bookValue ?? extra.bookValue,
                  dividendYield: liveQuote.dividendYield ?? extra.dividendYield,
                  marketCap: liveQuote.marketCap ?? extra.marketCap,
                  volume: liveQuote.volume ?? extra.volume,
                };
              }
            }
          }
          return this.mergeLiveQuote(asset, liveQuote);
        }
        // Live providers failed — use the last real quote we have (in-memory
        // or persisted across restarts), never the hardcoded catalog price.
        const cacheKey = `quote-${ticker || this.tickerCandidates(clean)[0]}`;
        const cached = quoteCache.get(cacheKey);
        if (cached && Date.now() - cached.timestamp < CACHE_MAX_STALE_MS) {
          return this.mergeLiveQuote(asset, { ...cached.data, dataSource: 'cache' });
        }
        const lastGood = getLastGoodQuote(cacheKey);
        if (lastGood) {
          return this.mergeLiveQuote(asset, { ...lastGood, dataSource: 'cache' });
        }
        return this.mergeLiveQuote(asset, null);
      }

      // For Mutual Funds, map nav → currentPrice so portfolio math works
      if (asset.type === 'MUTUAL_FUND') {
        return {
          ...asset,
          currentPrice: asset.nav || asset.currentPrice || 0,
          previousClose: asset.previousNav || asset.nav || 0,
          dataSource: 'catalog',
          dataUpdatedAt: null,
        };
      }
      return { ...asset, dataSource: 'catalog', dataUpdatedAt: null };
    }

    // Not in catalog — construct dynamically from live quote
    if (liveQuote) {
      const dynamicAsset = this._buildDynamicAsset(liveQuote, clean);
      // Try to get fundamentals for detail view
      if (liveQuote.peRatio === null || liveQuote.marketCap === null) {
        const base = String(liveQuote.ticker || clean).replace(/\.(NS|BO)$/i, '');
        if (!US_TICKERS.has(base) && !String(liveQuote.ticker || '').startsWith('^')) {
          const extra = await this._fetchMoneycontrolQuote(base);
          if (extra) {
            dynamicAsset.peRatio = dynamicAsset.peRatio ?? extra.peRatio;
            dynamicAsset.pbRatio = dynamicAsset.pbRatio ?? extra.pbRatio;
            dynamicAsset.bookValue = dynamicAsset.bookValue ?? extra.bookValue;
            dynamicAsset.dividendYield = dynamicAsset.dividendYield ?? extra.dividendYield;
            dynamicAsset.marketCap = dynamicAsset.marketCap ?? extra.marketCap;
            dynamicAsset.volume = dynamicAsset.volume ?? extra.volume;
          }
        }
      }
      return dynamicAsset;
    }

    // All providers failed — return a minimal object with no fake prices
    return {
      id: `stock-dynamic-${clean.toLowerCase()}`,
      symbol: clean.replace(/\.(NS|BO)$/i, ''),
      name: clean,
      type: 'STOCK',
      exchange: clean.includes('.NS') ? 'NSE' : 'Market',
      sector: 'Unknown',
      currentPrice: null,
      previousClose: null,
      change: null,
      changePercent: null,
      high52Week: null,
      low52Week: null,
      marketCap: null,
      peRatio: null,
      pbRatio: null,
      eps: null,
      roe: null,
      beta: null,
      bookValue: null,
      dividendYield: null,
      volume: null,
      currency: isIndianTicker(this.resolveTicker(clean)) ? 'INR' : 'USD',
      pattern: null,
      technicalSignal: null,
      rsi: null,
      description: `Price data for ${clean} is temporarily unavailable. Please try again later.`,
      dataSource: 'unavailable',
      dataUpdatedAt: null,
    };
  },

  // -------------------------------------------------------------------------
  // Historical chart — real data only, no random fallback
  // -------------------------------------------------------------------------
  async getHistoricalData(symbol, timeframe = '1M') {
    const tf = String(timeframe || '1M').toUpperCase();
    const asset = this._findCatalogAsset(symbol);
    const candidates = asset?.ticker
      ? [String(asset.ticker).toUpperCase(), ...this.tickerCandidates(symbol).filter((t) => t !== asset.ticker)]
      : this.tickerCandidates(symbol);

    if (!candidates.length) {
      return {
        symbol: String(symbol || '').toUpperCase(),
        timeframe: tf,
        currentPrice: null,
        points: [],
        dataSource: 'unavailable',
        currency: 'INR',
        dataUpdatedAt: null,
      };
    }

    const cacheKey = `chart-${candidates[0]}-${tf}`;
    const cached = chartCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CHART_CACHE_TTL_MS) {
      return { ...cached.data, dataSource: 'cache' };
    }

    const rangeMap = {
      '1D': { range: '1d', interval: '5m' },
      '1W': { range: '5d', interval: '15m' },
      '1M': { range: '1mo', interval: '1d' },
      '1Y': { range: '1y', interval: '1wk' },
      '5Y': { range: '5y', interval: '1mo' },
      ALL: { range: 'max', interval: '1mo' },
    };
    const params = rangeMap[tf] || rangeMap['1M'];
    const displaySymbol = String(asset?.symbol || symbol || '').toUpperCase().replace(/\.(NS|BO)$/i, '');

    // ------- Provider 1: Yahoo Finance chart -------
    const chart = await this._fetchYahooChart(candidates, params);
    if (chart?.result) {
      const result = chart.result;
      const quotes = result.indicators?.quote?.[0] || {};
      const points = [];

      result.timestamp.forEach((ts, i) => {
        const close = quotes.close?.[i];
        if (close === null || close === undefined) return;
        const dateStr = new Date(ts * 1000).toISOString();
        points.push({
          time: tf === '1D' ? dateStr.substring(11, 16) : dateStr.substring(0, 10),
          fullDate: dateStr,
          price: round2(close),
          open: round2(quotes.open?.[i] ?? close),
          high: round2(quotes.high?.[i] ?? close),
          low: round2(quotes.low?.[i] ?? close),
          close: round2(close),
          volume: quotes.volume?.[i] || 0,
        });
      });

      if (points.length > 0) {
        const meta = result.meta || {};
        const currency = meta.currency || (isIndianTicker(chart.ticker) ? 'INR' : 'USD');
        const lastPoint = points[points.length - 1];
        const resultData = {
          symbol: displaySymbol,
          timeframe: tf,
          currentPrice:
            round2(meta.regularMarketPrice) ?? lastPoint.close ?? lastPoint.price,
          points,
          dataSource: 'yahoo',
          currency,
          dataUpdatedAt: meta.regularMarketTime
            ? new Date(meta.regularMarketTime * 1000).toISOString()
            : new Date().toISOString(),
        };
        chartCache.set(cacheKey, { timestamp: Date.now(), data: resultData });
        return resultData;
      }
    }

    // ------- Provider 2: Finnhub candles (US stocks only) -------
    const baseTicker = candidates[0];
    if (!isIndianTicker(baseTicker)) {
      const key = process.env.FINNHUB_API_KEY || process.env.STOCKS_API_KEY;
      if (key) {
        try {
          const finnhubRange = {
            '1D': { resolution: '5', days: 1 },
            '1W': { resolution: '15', days: 7 },
            '1M': { resolution: 'D', days: 30 },
            '1Y': { resolution: 'W', days: 365 },
            '5Y': { resolution: 'M', days: 365 * 5 },
            ALL: { resolution: 'M', days: 365 * 10 },
          };
          const conf = finnhubRange[tf] || finnhubRange['1M'];
          const from = Math.floor((Date.now() - conf.days * 24 * 60 * 60 * 1000) / 1000);
          const to = Math.floor(Date.now() / 1000);
          const cleanSym = baseTicker.replace(/\.(NS|BO)$/i, '');

          const res = await axios.get(
            `https://finnhub.io/api/v1/stock/candle?symbol=${encodeURIComponent(
              cleanSym
            )}&resolution=${conf.resolution}&from=${from}&to=${to}&token=${key}`,
            { timeout: 6000 }
          );

          if (res.data?.s === 'ok' && Array.isArray(res.data?.c) && res.data.c.length > 0) {
            const points = res.data.t.map((timestamp, i) => {
              const dateStr = new Date(timestamp * 1000).toISOString();
              return {
                time: tf === '1D' ? dateStr.substring(11, 16) : dateStr.substring(0, 10),
                fullDate: dateStr,
                price: round2(res.data.c[i]),
                open: round2(res.data.o?.[i]),
                high: round2(res.data.h?.[i]),
                low: round2(res.data.l?.[i]),
                close: round2(res.data.c[i]),
                volume: res.data.v?.[i] || 0,
              };
            });

            if (points.length > 0) {
              const resultData = {
                symbol: displaySymbol,
                timeframe: tf,
                currentPrice: points[points.length - 1].close,
                points,
                dataSource: 'finnhub',
                currency: 'USD',
                dataUpdatedAt: new Date().toISOString(),
              };
              chartCache.set(cacheKey, { timestamp: Date.now(), data: resultData });
              return resultData;
            }
          }
        } catch (err) {
          // Finnhub candle also failed
        }
      }
    }

    // ------- All chart providers failed — return empty (NO random data) -------
    return {
      symbol: displaySymbol,
      timeframe: tf,
      currentPrice: null,
      points: [],
      dataSource: 'unavailable',
      currency: isIndianTicker(baseTicker) ? 'INR' : 'USD',
      dataUpdatedAt: null,
    };
  },
};
