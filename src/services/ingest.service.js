const db = require('./db');
const ToteatService = require('./toteat.service');
const logger = require('../utils/logger');
const runsService = require('./runs.service');
const { getLocations } = require('../config/locations');

// Guarda en PostgreSQL las ventas que entrega Toteat, para que los dashboards
// no dependan de la API en vivo (Toteat permite ~1 consulta por minuto).

const MIN_INTERVAL_MS = parseInt(process.env.TOTEAT_MIN_INTERVAL_MS || '65000', 10);
const BACKFILL_CHUNK_DAYS = 7;

const decode = s => String(s || '').replace(/\\u[\dA-Fa-f]{4}/g, m => String.fromCharCode(parseInt(m.slice(2), 16))).trim();
const num = v => {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  if (typeof v === 'string') return parseFloat(v.replace(/[^0-9.-]/g, '')) || 0;
  return 0;
};
const round2 = n => Math.round(n * 100) / 100;
// Fecha YYYY-MM-DD en hora de Chile, desplazada offsetDays dias
const chileDate = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });

function orderTimestamp(order) {
  for (const k of ['dateClosed', 'dateOpen', 'closedDate', 'openedDate', 'dateClose', 'date', 'createdAt', 'created']) {
    if (typeof order[k] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(order[k])) return order[k];
  }
  return null;
}

/**
 * Convierte una orden de Toteat (/sales) a filas normalizadas.
 * Usa los mismos campos que parseSalesToProducts para que los montos cuadren con el panel y el Excel.
 */
function normalizeOrder(order, i) {
  const ts = orderTimestamp(order);
  const hourMatch = ts && ts.match(/[T ](\d{2}):\d{2}/);
  const key = order.orderId ?? order.id ?? order.number ?? order.orderNumber ?? `n${i}`;
  const items = (Array.isArray(order.products) ? order.products : []).map((item, lineNo) => {
    const qty = num(item.quantity) || 1;
    const total = num(item.netPrice || item.payed);
    return {
      lineNo,
      code: String(item.id ?? item.code ?? decode(item.name)),
      name: decode(item.name) || 'SIN NOMBRE',
      category: decode(item.hierarchyName) || 'OTROS',
      qty,
      total: round2(total),
      net: round2(total - num(item.taxes))
    };
  });
  return {
    key: String(key),
    date: ts ? ts.slice(0, 10) : null,
    hour: hourMatch ? parseInt(hourMatch[1], 10) : null,
    guests: num(order.numberClients || order.clients || order.guests) || null,
    total: round2(items.reduce((s, it) => s + it.total, 0)),
    net: round2(items.reduce((s, it) => s + it.net, 0)),
    qty: items.reduce((s, it) => s + it.qty, 0),
    items
  };
}

/**
 * Reemplaza todas las ventas guardadas de un local en un dia (idempotente).
 * @param {{index:number,name:string}} location
 * @param {string} dateStr YYYY-MM-DD
 * @param {Array} orders ordenes crudas de Toteat /sales (o ya normalizadas con normalized=true)
 */
async function saveDay(location, dateStr, orders, source = 'sales', normalized = false) {
  if (!db.enabled()) return null;
  const rows = normalized ? orders : (orders || []).map(normalizeOrder);
  const seen = new Set();
  for (const o of rows) { // evita choques de clave si Toteat repite ids
    let k = o.key, n = 1;
    while (seen.has(k)) k = `${o.key}#${n++}`;
    o.key = k; seen.add(k);
  }

  await db.tx(async c => {
    await c.query('DELETE FROM sales_items WHERE location_idx=$1 AND business_date=$2', [location.index, dateStr]);
    await c.query('DELETE FROM sales_orders WHERE location_idx=$1 AND business_date=$2', [location.index, dateStr]);

    for (let i = 0; i < rows.length; i += 200) {
      const batch = rows.slice(i, i + 200);
      const vals = [], params = [];
      batch.forEach(o => {
        const b = params.length;
        vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9})`);
        params.push(location.index, location.name, dateStr, o.key, o.hour, o.total, o.net, o.qty, o.guests);
      });
      await c.query(`INSERT INTO sales_orders (location_idx,location_name,business_date,order_key,order_hour,total,net,items,guests) VALUES ${vals.join(',')}`, params);
    }

    const lines = rows.flatMap(o => o.items.map(it => [location.index, dateStr, o.key, it.lineNo, it.code, it.name, it.category, it.qty, it.total, it.net]));
    for (let i = 0; i < lines.length; i += 300) {
      const batch = lines.slice(i, i + 300);
      const vals = batch.map((_, j) => `(${Array.from({ length: 10 }, (_, k) => `$${j * 10 + k + 1}`).join(',')})`);
      await c.query(`INSERT INTO sales_items (location_idx,business_date,order_key,line_no,product_code,product_name,category,qty,total,net) VALUES ${vals.join(',')}`, batch.flat());
    }

    const total = round2(rows.reduce((s, o) => s + o.total, 0));
    await c.query(`INSERT INTO sync_days (location_idx,business_date,source,orders,total,synced_at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (location_idx,business_date) DO UPDATE SET source=EXCLUDED.source, orders=EXCLUDED.orders, total=EXCLUDED.total, synced_at=now()`,
      [location.index, dateStr, source, rows.length, total]);
  });

  logger.info(`[${location.name}] Dashboards: ${rows.length} ordenes guardadas para ${dateStr}`);
  return rows.length;
}

/** Guarda la carta (todos los productos, incluso sin ventas) de un local. */
async function saveMenu(location, menuData) {
  if (!db.enabled() || !Array.isArray(menuData) || menuData.length === 0) return;
  const items = menuData.filter(p => p && p.id != null);
  for (let i = 0; i < items.length; i += 300) {
    const batch = items.slice(i, i + 300);
    const vals = batch.map((_, j) => `($${j * 5 + 1},$${j * 5 + 2},$${j * 5 + 3},$${j * 5 + 4},$${j * 5 + 5},now())`);
    const params = batch.flatMap(p => [location.index, String(p.id), decode(p.name) || 'SIN NOMBRE', decode(p.category || p.hierarchyName) || 'OTROS', round2(num(p.price))]);
    await db.query(`INSERT INTO menu_products (location_idx,product_code,product_name,category,price,updated_at) VALUES ${vals.join(',')}
      ON CONFLICT (location_idx,product_code) DO UPDATE SET product_name=EXCLUDED.product_name, category=EXCLUDED.category, price=EXCLUDED.price, updated_at=now()`, params);
  }
}

// ── Carga historica (backfill) ──────────────────────────────────────────────

let lastToteatCall = 0;
async function throttle() {
  const wait = lastToteatCall + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastToteatCall = Date.now();
}

async function fetchSales(service, start, end) {
  await throttle();
  let res = await service.getSales(start, end);
  if (!res.success && /429|limite|limit/i.test(res.message || '')) {
    logger.warn('Toteat limito la consulta, reintentando en 70s');
    await new Promise(r => setTimeout(r, 70000));
    lastToteatCall = Date.now();
    res = await service.getSales(start, end);
  }
  return res;
}

function dateRange(start, end) {
  const out = [];
  const d = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  while (d <= last) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

/** Descarga y guarda un rango de dias de un local. Divide por fecha de la orden; si no la trae, va dia por dia. */
async function syncRange(location, days) {
  const service = new ToteatService(location.toteat);
  if (days.length === 1) {
    const res = await fetchSales(service, days[0], days[0]);
    if (!res.success) throw new Error(res.message);
    await saveDay(location, days[0], Array.isArray(res.data) ? res.data : []);
    return;
  }
  const res = await fetchSales(service, days[0], days[days.length - 1]);
  if (!res.success) throw new Error(res.message);
  const orders = (Array.isArray(res.data) ? res.data : []).map(normalizeOrder);
  if (orders.some(o => !o.date)) {
    logger.info(`[${location.name}] Ordenes sin fecha: se sincroniza dia por dia`);
    for (const d of days) await syncRange(location, [d]);
    return;
  }
  for (const d of days) {
    await saveDay(location, d, orders.filter(o => o.date === d), 'sales-range', true);
  }
}

const job = { running: false, startedAt: null, finishedAt: null, total: 0, done: 0, current: null, errors: [] };

function backfillStatus() {
  return { ...job, errors: job.errors.slice(-10), minIntervalSeconds: Math.round(MIN_INTERVAL_MS / 1000) };
}

/**
 * Inicia en segundo plano la carga de los ultimos `days` dias (hasta ayer).
 * Salta los dias ya sincronizados salvo force=true. Solo un job a la vez.
 */
async function startBackfill({ days = 30, locIndex = null, force = false } = {}) {
  if (!db.enabled()) throw new Error('DATABASE_URL no configurada');
  if (job.running) return backfillStatus();

  const yesterday = chileDate(-1);
  const first = chileDate(-days);
  const allDays = dateRange(first, yesterday);
  const locations = getLocations().filter(l => !locIndex || l.index === locIndex);

  const synced = new Set();
  if (!force) {
    const { rows } = await db.query(`SELECT location_idx, to_char(business_date,'YYYY-MM-DD') d FROM sync_days WHERE business_date >= $1`, [first]);
    rows.forEach(r => synced.add(`${r.location_idx}|${r.d}`));
  }

  const tasks = [];
  for (const loc of locations) {
    const pending = allDays.filter(d => !synced.has(`${loc.index}|${d}`));
    for (let i = 0; i < pending.length; i += BACKFILL_CHUNK_DAYS) {
      tasks.push({ loc, days: pending.slice(i, i + BACKFILL_CHUNK_DAYS) });
    }
  }

  Object.assign(job, { running: true, startedAt: new Date().toISOString(), finishedAt: null, total: tasks.length, done: 0, current: null, errors: [] });
  logger.info(`Backfill dashboards: ${tasks.length} consultas a Toteat (${days} dias, ${locations.length} locales)`);

  const runId = runsService.newRunId();
  (async () => {
    for (const t of tasks) {
      job.current = `${t.loc.name}: ${t.days[0]} → ${t.days[t.days.length - 1]}`;
      const startedAt = new Date();
      try {
        await syncRange(t.loc, t.days);
        await runsService.record({ runId, kind: 'backfill', date: t.days[t.days.length - 1], location: t.loc, status: 'ok', message: `${t.days.length} dias desde ${t.days[0]}`, startedAt });
      } catch (err) {
        logger.error(`Backfill ${job.current}: ${err.message}`);
        job.errors.push(`${job.current}: ${err.message}`);
        await runsService.record({ runId, kind: 'backfill', date: t.days[t.days.length - 1], location: t.loc, status: 'error', message: err.message, startedAt });
      }
      job.done++;
    }
    Object.assign(job, { running: false, current: null, finishedAt: new Date().toISOString() });
    logger.info(`Backfill dashboards terminado (${job.errors.length} errores)`);
  })();

  return backfillStatus();
}

module.exports = { chileDate, normalizeOrder, saveDay, saveMenu, startBackfill, backfillStatus, dateRange };
