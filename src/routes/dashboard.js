const express = require('express');
const path = require('path');
const db = require('../services/db');
const analytics = require('../services/analytics.service');
const ingest = require('../services/ingest.service');
const deepseek = require('../services/deepseek.service');
const recommendations = require('../services/recommendations.service');
const runsService = require('../services/runs.service');
const dailySummary = require('../services/daily-summary.service');
const askData = require('../services/ask-data.service');
const logger = require('../utils/logger');
const { getLocations } = require('../config/locations');

// Dashboards internos + recomendaciones. Se monta DESPUES de requireLogin.

const router = express.Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 400;

/** Lee start/end/loc de query o body, con valores por defecto (ultimos 30 dias hasta ayer). */
function readScope(src) {
  const end = src.end || ingest.chileDate(-1);
  const start = src.start || ingest.chileDate(-30);
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || isNaN(Date.parse(start)) || isNaN(Date.parse(end))) {
    throw Object.assign(new Error('Fechas invalidas (formato YYYY-MM-DD)'), { status: 400 });
  }
  if (start > end) throw Object.assign(new Error('La fecha inicio debe ser anterior a la fecha fin'), { status: 400 });
  if ((Date.parse(end) - Date.parse(start)) / 86400000 > MAX_RANGE_DAYS) {
    throw Object.assign(new Error(`Rango maximo: ${MAX_RANGE_DAYS} dias`), { status: 400 });
  }
  let loc = null;
  if (src.loc !== undefined && src.loc !== '' && src.loc !== 'all') {
    loc = parseInt(src.loc, 10);
    if (!getLocations().some(l => l.index === loc)) throw Object.assign(new Error('Local invalido'), { status: 400 });
  }
  return { start, end, loc };
}

function requireDb(req, res, next) {
  if (db.enabled()) return next();
  res.status(503).json({ success: false, setup: true, error: 'Los dashboards necesitan PostgreSQL: agrega la base de datos en Railway y la variable DATABASE_URL.' });
}

const handle = fn => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) logger.error(`Dashboard ${req.method} ${req.path}: ${err.message}`);
    res.status(status).json({ success: false, error: err.message });
  }
};

router.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'dashboard.html')));
router.get('/dashboard.js', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'dashboard.js')));
// chart.js no exporta la ruta del build UMD: se ubica junto a su archivo principal (dist/)
const CHART_UMD = path.join(path.dirname(require.resolve('chart.js')), 'chart.umd.js');
router.get('/vendor/chart.umd.js', (req, res) => res.sendFile(CHART_UMD));

router.get('/api/dashboard', requireDb, handle(async (req, res) => {
  const { start, end, loc } = readScope(req.query);
  const data = await analytics.dashboard(start, end, loc);
  res.json({ success: true, aiEnabled: deepseek.enabled(), data, insights: recommendations.insights(data) });
}));

router.get('/api/dashboard/recommendations', requireDb, handle(async (req, res) => {
  const { start, end, loc } = readScope(req.query);
  res.json({ success: true, aiEnabled: deepseek.enabled(), result: await recommendations.latest(start, end, loc) });
}));

router.post('/api/dashboard/recommendations', requireDb, handle(async (req, res) => {
  const { start, end, loc } = readScope(req.body || {});
  res.json({ success: true, result: await recommendations.generate(start, end, loc) });
}));

router.post('/api/dashboard/ask', requireDb, handle(async (req, res) => {
  const { start, end, loc } = readScope(req.body || {});
  const question = String((req.body || {}).question || '').trim();
  if (question.length < 3 || question.length > 500) throw Object.assign(new Error('La pregunta debe tener entre 3 y 500 caracteres'), { status: 400 });
  res.json({ success: true, ...(await askData.ask(question, { start, end, loc })) });
}));

router.get('/api/dashboard/questions', requireDb, handle(async (req, res) => {
  res.json({ success: true, sqlMode: db.readerEnabled(), questions: await askData.history(15) });
}));

router.get('/api/dashboard/sync', requireDb, handle(async (req, res) => {
  res.json({ success: true, status: ingest.backfillStatus() });
}));

router.post('/api/dashboard/sync', requireDb, handle(async (req, res) => {
  const body = req.body || {};
  const days = parseInt(body.days || '30', 10);
  if (!(days >= 1 && days <= 365)) throw Object.assign(new Error('days debe estar entre 1 y 365'), { status: 400 });
  const locIndex = body.loc && body.loc !== 'all' ? parseInt(body.loc, 10) : null;
  if (locIndex && !getLocations().some(l => l.index === locIndex)) throw Object.assign(new Error('Local invalido'), { status: 400 });
  res.json({ success: true, status: await ingest.startBackfill({ days, locIndex, force: body.force === true }) });
}));

// Historial de corridas (exportaciones, resumenes, backfill)
router.get('/api/dashboard/runs', requireDb, handle(async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days || '14', 10) || 14, 1), 365);
  res.json({ success: true, recipients: dailySummary.recipients(), runs: await runsService.list(days) });
}));

// Descargar un Excel guardado en la base (los de la tabla de corridas)
router.get('/api/dashboard/exports/:name', requireDb, handle(async (req, res) => {
  const name = req.params.name;
  if (!/^[\w.-]+\.xlsx$/.test(name)) throw Object.assign(new Error('Nombre de archivo invalido'), { status: 400 });
  const file = await runsService.getExportFile(name);
  if (!file) throw Object.assign(new Error('Archivo no encontrado'), { status: 404 });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${file.file_name}"`);
  res.send(file.content);
}));

// Vista previa del resumen diario (sin IA para no gastar; ?date=YYYY-MM-DD opcional)
router.get('/dashboard/resumen', requireDb, handle(async (req, res) => {
  const date = req.query.date || ingest.chileDate(-1);
  res.send(dailySummary.render(await dailySummary.build(date, { withAi: false })));
}));

// Enviar el resumen ahora (misma funcion que el cron de las 10:00)
router.post('/api/dashboard/summary/send', requireDb, handle(async (req, res) => {
  const date = (req.body || {}).date;
  if (date !== undefined && (!DATE_RE.test(date) || isNaN(Date.parse(date)))) throw Object.assign(new Error('Fecha invalida'), { status: 400 });
  const result = await dailySummary.send(date || undefined);
  res.status(result.success ? 200 : 400).json({ ...result, error: result.success ? undefined : result.message });
}));

module.exports = router;
