import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import cors from 'cors';
import {
  getStrategySheetMetadata,
  listStrategySheets,
  readStrategySheet,
  writeStrategySheet
} from './appsScriptClient.js';
import {
  getAccessToken,
  getHistoricalQuotes,
  getOperations,
  getOptionsPanel,
  getPortfolio,
  getQuote,
  getUnderlyingOptions
} from './iolClient.js';
import { buildOptionChainResponse, calculateStrategy, normalizeOptionsPanel, numberValue } from './optionsEngine.js';
import {
  addSimulationHistoryEntry,
  clearSimulationHistory,
  createStrategy,
  deleteStrategy,
  getStrategy,
  listSimulationHistory,
  listStrategies,
  updateStrategy
} from './strategyStore.js';
import { getCachedMarketData, isMarketOpen, marketCacheStatus } from './marketDataCache.js';

const app = express();
const port = process.env.PORT || 3000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../public');
const AUTH_USER = process.env.APP_AUTH_USER || 'santi';
const AUTH_PASSWORD = process.env.APP_AUTH_PASSWORD || process.env.APP_PASSWORD || 'sava9379';
const AUTH_SECRET = process.env.APP_AUTH_SECRET || process.env.SESSION_SECRET || AUTH_PASSWORD;
const AUTH_COOKIE = 'sabro_auth';
const AUTO_REFRESH_UNDERLYINGS = (process.env.MARKET_CACHE_UNDERLYINGS || 'GGAL,YPFD,COME,PAMP,BMA,ALUA,SUPV')
  .split(',')
  .map((symbol) => symbol.trim().toUpperCase())
  .filter(Boolean);

app.use(cors());
app.use(express.json());

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => {
    const [key, ...rest] = part.trim().split('=');
    return [key, decodeURIComponent(rest.join('=') || '')];
  }).filter(([key]) => key));
}

function signSession(value) {
  return crypto.createHmac('sha256', AUTH_SECRET).update(value).digest('hex');
}

function createSessionToken(username) {
  const expiresAt = Date.now() + 1000 * 60 * 60 * 24 * 30;
  const payload = `${username}:${expiresAt}`;
  return `${payload}:${signSession(payload)}`;
}

function isValidSession(token) {
  if (!token) return false;
  const parts = String(token).split(':');
  if (parts.length !== 3) return false;
  const [username, expiresAt, signature] = parts;
  if (username !== AUTH_USER || Number(expiresAt) < Date.now()) return false;
  const expected = signSession(`${username}:${expiresAt}`);
  return signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function setNoIndex(_req, res, next) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  next();
}

function requireAuth(req, res, next) {
  if (isValidSession(parseCookies(req.headers.cookie)[AUTH_COOKIE])) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ ok: false, error: 'Login requerido.' });
  }
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || '/')}`);
}

app.use(setNoIndex);

app.get('/robots.txt', (_req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

app.get('/login', (_req, res) => {
  res.sendFile(path.join(publicDir, 'login.html'));
});

app.post('/api/login', (req, res) => {
  if (!AUTH_PASSWORD || !AUTH_SECRET) {
    return res.status(503).json({ ok: false, error: 'Login no configurado.' });
  }
  const username = String(req.body?.username || '');
  const password = String(req.body?.password || '');
  if (username !== AUTH_USER || password !== AUTH_PASSWORD) {
    return res.status(401).json({ ok: false, error: 'Usuario o password incorrectos.' });
  }
  res.cookie(AUTH_COOKIE, createSessionToken(username), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
    maxAge: 1000 * 60 * 60 * 24 * 30,
    path: '/'
  });
  res.json({ ok: true, data: { user: username } });
});

app.post('/api/logout', (_req, res) => {
  res.clearCookie(AUTH_COOKIE, { path: '/' });
  res.json({ ok: true, data: {} });
});

app.use(requireAuth);
app.use(express.static(publicDir));

function sendError(res, error) {
  console.error(error);
  res.status(error.status || 500).json({
    ok: false,
    error: error.message,
    payload: error.payload || null
  });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'iol-market-data-lab', marketCache: marketCacheStatus() });
});

app.get('/api/token-test', async (_req, res) => {
  try {
    const token = await getAccessToken({ force: true });
    res.json({
      ok: true,
      tokenPreview: `${token.slice(0, 8)}...${token.slice(-8)}`,
      note: 'Token obtenido correctamente. No se devuelve completo por seguridad.'
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/quote', async (req, res) => {
  try {
    const market = String(req.query.market || 'BCBA');
    const symbol = String(req.query.symbol || '').trim();
    const force = req.query.force === '1' || req.query.force === 'true';
    const { data, cache } = await getCachedMarketData({
      key: `quote:${market}:${symbol.toUpperCase()}`,
      kind: 'quote',
      force,
      seedOutsideMarket: req.query.snapshot === '1',
      loader: () => getQuote({ market, symbol })
    });

    res.json({
      ok: true,
      requested: { market, symbol: symbol.toUpperCase() },
      receivedAt: new Date().toISOString(),
      cache,
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/options', async (req, res) => {
  try {
    const instrumento = String(req.query.instrumento || 'Opciones');
    const panel = String(req.query.panel || 'Todas');
    const pais = String(req.query.pais || 'Argentina');
    const force = req.query.force === '1' || req.query.force === 'true';
    const { data, cache } = await getCachedMarketData({
      key: `options-panel:${instrumento}:${panel}:${pais}`,
      kind: 'options-panel',
      force,
      loader: () => getOptionsPanel({ instrumento, panel, pais })
    });

    res.json({
      ok: true,
      requested: { instrumento, panel, pais },
      receivedAt: new Date().toISOString(),
      cache,
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/options/:symbol', async (req, res) => {
  try {
    const market = String(req.query.market || 'BCBA');
    const symbol = String(req.params.symbol || '').trim();
    const force = req.query.force === '1' || req.query.force === 'true';
    const { data, cache } = await getCachedMarketData({
      key: `underlying-options:${market}:${symbol.toUpperCase()}`,
      kind: 'underlying-options',
      force,
      loader: () => getUnderlyingOptions({ market, symbol })
    });

    res.json({
      ok: true,
      requested: { market, symbol: symbol.toUpperCase() },
      receivedAt: new Date().toISOString(),
      cache,
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

function isoDateDaysAgo(daysAgo) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - daysAgo);
  return date.toISOString().slice(0, 10);
}

app.get('/api/historical/:symbol', async (req, res) => {
  try {
    const market = String(req.query.market || 'BCBA');
    const symbol = String(req.params.symbol || '').trim();
    const days = Math.max(1, Math.min(260, Number(req.query.days || 30)));
    const fechaDesde = String(req.query.fechaDesde || isoDateDaysAgo(Math.max(90, days * 8)));
    const fechaHasta = String(req.query.fechaHasta || isoDateDaysAgo(1));
    const ajustada = String(req.query.ajustada || 'sinAjustar');
    const data = await getHistoricalQuotes({ market, symbol, fechaDesde, fechaHasta, ajustada });

    res.json({
      ok: true,
      requested: { market, symbol: symbol.toUpperCase(), days, fechaDesde, fechaHasta, ajustada },
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/historical-options', async (req, res) => {
  try {
    const symbols = String(req.query.symbols || '').split(',').map((symbol) => symbol.trim().toUpperCase()).filter(Boolean).slice(0, 160);
    const fechaDesde = String(req.query.fechaDesde || '');
    const fechaHasta = String(req.query.fechaHasta || fechaDesde);
    if (!symbols.length || !fechaDesde) return res.status(400).json({ ok: false, error: 'Faltan symbols o fechaDesde.' });
    const entries = await Promise.all(symbols.map(async (symbol) => {
      try {
        const data = await getHistoricalQuotes({ market: 'BCBA', symbol, fechaDesde, fechaHasta, ajustada: 'sinAjustar' });
        const latest = Array.isArray(data) ? data[data.length - 1] : null;
        return [symbol, latest ? { last: numberValue(latest.ultimoPrecio, latest.ultimo, latest.precio), fechaHora: latest.fechaHora } : null];
      } catch { return [symbol, null]; }
    }));
    res.json({ ok: true, requested: { symbols, fechaDesde, fechaHasta }, receivedAt: new Date().toISOString(), data: Object.fromEntries(entries) });
  } catch (error) { sendError(res, error); }
});

app.get('/api/option-chains', async (req, res) => {
  try {
    const instrumento = String(req.query.instrumento || 'Opciones');
    const panel = String(req.query.panel || 'Todas');
    const pais = String(req.query.pais || 'Argentina');
    const underlying = req.query.underlying ? String(req.query.underlying).toUpperCase() : undefined;
    const monthCode = req.query.monthCode ? String(req.query.monthCode).toUpperCase() : undefined;
    const spot = req.query.spot ? Number(req.query.spot) : undefined;
    const force = req.query.force === '1' || req.query.force === 'true';
    const { data, cache } = await getCachedMarketData({
      key: `options-panel:${instrumento}:${panel}:${pais}`,
      kind: 'options-panel',
      force,
      seedOutsideMarket: req.query.snapshot === '1',
      loader: () => getOptionsPanel({ instrumento, panel, pais })
    });
    const chain = buildOptionChainResponse(data, { underlying, monthCode, spot });

    res.json({
      ok: true,
      requested: { instrumento, panel, pais, underlying, monthCode, spot },
      receivedAt: new Date().toISOString(),
      cache,
      data: chain
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/portfolio', async (req, res) => {
  try {
    const pais = String(req.query.pais || 'Argentina');
    const data = await getPortfolio({ pais });

    res.json({
      ok: true,
      requested: { pais },
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/orders', async (req, res) => {
  try {
    const estado = String(req.query.estado || 'pendientes');
    const pais = String(req.query.pais || 'Argentina');
    const fechaDesde = req.query.fechaDesde ? String(req.query.fechaDesde) : undefined;
    const fechaHasta = req.query.fechaHasta ? String(req.query.fechaHasta) : undefined;
    const data = await getOperations({ estado, pais, fechaDesde, fechaHasta });

    res.json({
      ok: true,
      requested: { estado, pais, fechaDesde, fechaHasta },
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategy-sheet/metadata', async (_req, res) => {
  try {
    const data = await getStrategySheetMetadata();
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategy-sheet/sheets', async (_req, res) => {
  try {
    const data = await listStrategySheets();
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategy-sheet/read', async (req, res) => {
  try {
    const sheet = String(req.query.sheet || '');
    const range = String(req.query.range || '');
    const mode = String(req.query.mode || 'display');
    const data = await readStrategySheet({ sheet, range, mode });

    res.json({
      ok: true,
      requested: { sheet, range, mode },
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.post('/api/strategy-sheet/write', async (req, res) => {
  try {
    const { sheet, range, values } = req.body || {};
    const data = await writeStrategySheet({ sheet, range, values });

    res.json({
      ok: true,
      requested: { sheet, range },
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

async function buildStrategyPayload(strategy, { forceMarketData = false } = {}) {
  const { data: panel, cache: panelCache } = await getCachedMarketData({
    key: 'options-panel:Opciones:Todas:Argentina',
    kind: 'options-panel',
    force: forceMarketData,
    seedOutsideMarket: true,
    loader: () => getOptionsPanel({ instrumento: 'Opciones', panel: 'Todas', pais: 'Argentina' })
  });
  let quote = null;
  let quoteCache = null;
  try {
    const cachedQuote = await getCachedMarketData({
      key: `quote:BCBA:${strategy.underlying}`,
      kind: 'quote',
      force: forceMarketData,
      seedOutsideMarket: true,
      loader: () => getQuote({ market: 'BCBA', symbol: strategy.underlying })
    });
    quote = cachedQuote.data;
    quoteCache = cachedQuote.cache;
  } catch (error) {
    console.warn(`No se pudo obtener cotizacion de ${strategy.underlying}: ${error.message}`);
  }
  // The live/cached IOL quote must win over the historical spot stored with
  // the strategy. The stored value is only a fallback when IOL is unavailable.
  const spot = numberValue(quote?.ultimoPrecio, quote?.ultimo, quote?.precio, strategy.spot);
  const normalizedPanelOptions = normalizeOptionsPanel(panel);
  const matchingUnderlyingOptions = normalizedPanelOptions.filter((option) => option.underlying === strategy.underlying);
  const monthAliases = {
    ENE: 'EN', ENERO: 'EN', FEB: 'FE', FEBRERO: 'FE', MAR: 'MR', MARZO: 'MR',
    ABR: 'AB', ABRIL: 'AB', MAY: 'MY', MAYO: 'MY', JUN: 'JN', JUNIO: 'JN',
    JUL: 'JL', JULIO: 'JL', AGO: 'AG', AGOSTO: 'AG', SEP: 'SE', SEPTIEMBRE: 'SE',
    OCT: 'OC', OCTUBRE: 'OC', NOV: 'NO', NOVIEMBRE: 'NO', DIC: 'DI', DICIEMBRE: 'DI',
    D: 'DI'
  };
  const targetMonthCode = monthAliases[String(strategy.monthCode || '').toUpperCase()] || String(strategy.monthCode || '').toUpperCase();
  const optionsForMonth = matchingUnderlyingOptions.filter((option) => {
    const underlyingOk = option.underlying === strategy.underlying;
    const monthOk = !targetMonthCode || option.monthCode === targetMonthCode;
    return underlyingOk && monthOk;
  });
  // Some IOL responses use abbreviated month suffixes (for example D for
  // December). Keep the selected month when possible, but never leave the
  // base selectors empty if IOL returned contracts for the underlying.
  // Return the complete underlying chain. The browser applies the selected
  // expiry filter using the same aliases it displays in the month selector.
  const options = matchingUnderlyingOptions;
  const calculation = calculateStrategy({
    strategy,
    options,
    underlyingSpot: spot,
    riskFreeRate: strategy.riskFreeRate,
    volatility: strategy.volatility,
    useAutoIv: strategy.useAutoIv
  });

  return {
    strategy,
    chain: buildOptionChainResponse({ titulos: options }, {
      underlying: strategy.underlying,
      // The client applies the normalized month filter. Passing the raw
      // stored value here would filter the chain a second time.
      monthCode: undefined,
      spot: calculation.spot
    }),
    quote,
    cache: {
      panel: panelCache,
      quote: quoteCache,
      status: marketCacheStatus()
    },
    calculation
  };
}

async function refreshMarketSnapshot() {
  if (process.env.MARKET_CACHE_AUTO_REFRESH === 'false' || !isMarketOpen()) return;

  try {
    await getCachedMarketData({
      key: 'options-panel:Opciones:Todas:Argentina',
      kind: 'options-panel',
      force: true,
      loader: () => getOptionsPanel({ instrumento: 'Opciones', panel: 'Todas', pais: 'Argentina' })
    });
    await Promise.all(AUTO_REFRESH_UNDERLYINGS.map((symbol) => getCachedMarketData({
      key: `quote:BCBA:${symbol}`,
      kind: 'quote',
      force: true,
      loader: () => getQuote({ market: 'BCBA', symbol })
    })));
    console.log(`Market cache actualizado: ${new Date().toISOString()}`);
  } catch (error) {
    console.warn(`No se pudo refrescar market cache: ${error.message}`);
  }
}

app.post('/api/strategies', async (req, res) => {
  try {
    const strategy = await createStrategy(req.body || {});
    const data = await buildStrategyPayload(strategy, { forceMarketData: req.query.force === '1' || req.query.force === 'true' });

    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategies', async (_req, res) => {
  try {
    const strategies = await listStrategies();
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data: { strategies }
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategies/:id', async (req, res) => {
  try {
    const strategy = await getStrategy(String(req.params.id));
    if (!strategy) {
      return res.status(404).json({ ok: false, error: `No existe estrategia ${req.params.id}.` });
    }
    const data = await buildStrategyPayload(strategy, { forceMarketData: req.query.force === '1' || req.query.force === 'true' });

    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/api/strategies/:id/simulation-history', async (req, res) => {
  try {
    const simulationHistory = await listSimulationHistory(String(req.params.id));
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data: { simulationHistory }
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.post('/api/strategies/:id/simulation-history', async (req, res) => {
  try {
    const data = await addSimulationHistoryEntry(String(req.params.id), req.body || {});
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.delete('/api/strategies/:id/simulation-history', async (req, res) => {
  try {
    const data = await clearSimulationHistory(String(req.params.id));
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.delete('/api/strategies/:id', async (req, res) => {
  try {
    const data = await deleteStrategy(String(req.params.id));
    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.put('/api/strategies/:id', async (req, res) => {
  try {
    const strategy = await updateStrategy(String(req.params.id), req.body || {});
    const data = await buildStrategyPayload(strategy, { forceMarketData: req.query.force === '1' || req.query.force === 'true' });

    res.json({
      ok: true,
      receivedAt: new Date().toISOString(),
      data
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.get('/galicia', (_req, res) => {
  res.sendFile(path.join(publicDir, 'galicia.html'));
});

app.get('/cotizaciones', (_req, res) => {
  res.sendFile(path.join(publicDir, 'cotizaciones.html'));
});

app.get(['/simulacion-chart', '/simulacion-chart/:id'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'simulacion-chart.html'));
});

app.get(['/inversas', '/inversas/:id'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'inversas.html'));
});

app.get(['/', '/estrategias', '/estrategias/:id', '/:id'], (_req, res) => {
  res.sendFile(path.join(publicDir, 'estrategias.html'));
});

function startServer() {
  app.listen(port, () => {
    console.log(`IOL Market Data Lab escuchando en http://localhost:${port}`);
    const refreshMs = Math.max(1, Number(process.env.MARKET_CACHE_INTERVAL_MINUTES || 10)) * 60_000;
    setInterval(refreshMarketSnapshot, refreshMs).unref();
    refreshMarketSnapshot();
  });
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) startServer();

export default app;
