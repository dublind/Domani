const db = require('./db');
const { getLocations } = require('../config/locations');

// Consultas para los dashboards. Todos los montos son con IVA salvo que diga "net".
// Filtro comun: rango de fechas [start, end] y local opcional (loc = indice LOCn).

const F = `business_date BETWEEN $1 AND $2 AND ($3::smallint IS NULL OR location_idx = $3)`;
const n = v => (v == null ? 0 : Number(v));

function previousPeriod(start, end) {
  const s = new Date(`${start}T12:00:00Z`), e = new Date(`${end}T12:00:00Z`);
  const days = Math.round((e - s) / 86400000) + 1;
  const pe = new Date(s); pe.setUTCDate(pe.getUTCDate() - 1);
  const ps = new Date(s); ps.setUTCDate(ps.getUTCDate() - days);
  return { start: ps.toISOString().slice(0, 10), end: pe.toISOString().slice(0, 10), days };
}

async function kpis(start, end, loc) {
  const { rows: [r] } = await db.query(`
    SELECT COALESCE(SUM(total),0) total, COALESCE(SUM(net),0) net, COUNT(*) orders,
           COALESCE(SUM(items),0) items, COALESCE(SUM(guests),0) guests,
           COUNT(DISTINCT business_date) open_days
    FROM sales_orders WHERE ${F}`, [start, end, loc]);
  const orders = n(r.orders);
  return {
    total: n(r.total), net: n(r.net), orders, items: n(r.items), guests: n(r.guests),
    openDays: n(r.open_days),
    avgTicket: orders ? n(r.total) / orders : 0,
    itemsPerOrder: orders ? n(r.items) / orders : 0
  };
}

async function daily(start, end, loc) {
  const { rows } = await db.query(`
    SELECT to_char(business_date,'YYYY-MM-DD') d, location_idx, SUM(total) total, COUNT(*) orders
    FROM sales_orders WHERE ${F} GROUP BY 1,2 ORDER BY 1,2`, [start, end, loc]);
  return rows.map(r => ({ date: r.d, loc: r.location_idx, total: n(r.total), orders: n(r.orders) }));
}

async function byLocation(start, end) {
  const { rows } = await db.query(`
    SELECT location_idx, SUM(total) total, COUNT(*) orders, COUNT(DISTINCT business_date) days
    FROM sales_orders WHERE business_date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1`, [start, end]);
  return rows.map(r => ({
    loc: r.location_idx, total: n(r.total), orders: n(r.orders), days: n(r.days),
    avgTicket: n(r.orders) ? n(r.total) / n(r.orders) : 0
  }));
}

async function byHour(start, end, loc) {
  const { rows } = await db.query(`
    SELECT order_hour h, SUM(total) total, COUNT(*) orders
    FROM sales_orders WHERE ${F} AND order_hour IS NOT NULL GROUP BY 1 ORDER BY 1`, [start, end, loc]);
  return rows.map(r => ({ hour: r.h, total: n(r.total), orders: n(r.orders) }));
}

/** Venta promedio por dia de la semana (1=lunes ... 7=domingo), promediando sobre los dias con datos. */
async function byWeekday(start, end, loc) {
  const { rows } = await db.query(`
    WITH d AS (
      SELECT business_date, SUM(total) total, COUNT(*) orders FROM sales_orders WHERE ${F} GROUP BY 1
    )
    SELECT EXTRACT(ISODOW FROM business_date)::int dow, AVG(total) avg_total, AVG(orders) avg_orders, COUNT(*) days
    FROM d GROUP BY 1 ORDER BY 1`, [start, end, loc]);
  return rows.map(r => ({ dow: r.dow, avgTotal: n(r.avg_total), avgOrders: n(r.avg_orders), days: n(r.days) }));
}

async function categories(start, end, loc) {
  const { rows } = await db.query(`
    SELECT category, SUM(total) total, SUM(qty) qty FROM sales_items WHERE ${F}
    GROUP BY 1 ORDER BY 2 DESC`, [start, end, loc]);
  return rows.map(r => ({ category: r.category, total: n(r.total), qty: n(r.qty) }));
}

/** Productos del periodo con su venta del periodo anterior para calcular tendencia. */
async function products(start, end, loc) {
  const prev = previousPeriod(start, end);
  const { rows } = await db.query(`
    WITH cur AS (
      SELECT product_name, MAX(category) category, SUM(qty) qty, SUM(total) total, COUNT(DISTINCT location_idx) locs
      FROM sales_items WHERE ${F} GROUP BY 1
    ), prev AS (
      SELECT product_name, SUM(qty) qty, SUM(total) total
      FROM sales_items WHERE business_date BETWEEN $4 AND $5 AND ($3::smallint IS NULL OR location_idx = $3) GROUP BY 1
    )
    SELECT COALESCE(cur.product_name, prev.product_name) name, cur.category,
           COALESCE(cur.qty,0) qty, COALESCE(cur.total,0) total,
           COALESCE(prev.qty,0) prev_qty, COALESCE(prev.total,0) prev_total
    FROM cur FULL OUTER JOIN prev ON prev.product_name = cur.product_name
    ORDER BY 4 DESC`, [start, end, loc, prev.start, prev.end]);
  return rows.map(r => ({
    name: r.name, category: r.category || '—', qty: n(r.qty), total: n(r.total),
    prevQty: n(r.prev_qty), prevTotal: n(r.prev_total)
  }));
}

/** Productos de la carta sin ninguna venta en el periodo. */
async function noSales(start, end, loc) {
  const { rows } = await db.query(`
    SELECT m.product_name name, MAX(m.category) category, MAX(m.price) price, COUNT(DISTINCT m.location_idx) locs
    FROM menu_products m
    WHERE ($3::smallint IS NULL OR m.location_idx = $3)
      AND m.price > 0
      AND NOT EXISTS (
        SELECT 1 FROM sales_items s
        WHERE s.business_date BETWEEN $1 AND $2 AND s.location_idx = m.location_idx
          AND (s.product_code = m.product_code OR s.product_name = m.product_name))
    GROUP BY 1 ORDER BY 2, 1 LIMIT 100`, [start, end, loc]);
  return rows.map(r => ({ name: r.name, category: r.category, price: n(r.price), locs: n(r.locs) }));
}

/**
 * Pares de productos que se piden juntos (analisis de canasta).
 * support = % de ordenes con ambos; lift > 1 => se piden juntos mas de lo esperado por azar.
 */
async function pairs(start, end, loc, limit = 12) {
  const fetchLimit = limit * 4;
  // Un arreglo de productos por orden y los pares dentro de cada arreglo: evita el self-join de ordenes
  const { rows } = await db.query(`
    WITH o AS (
      SELECT array_agg(DISTINCT product_name ORDER BY product_name) ps
      FROM sales_items WHERE ${F} AND total > 0
      GROUP BY location_idx, business_date, order_key
    ), single AS (
      SELECT p, COUNT(*) c FROM o, unnest(ps) p GROUP BY 1
    ), pr AS (
      SELECT ps[i] a, ps[j] b FROM o, generate_subscripts(ps, 1) i, generate_subscripts(ps, 1) j WHERE i < j
    )
    SELECT pr.a, pr.b, COUNT(*) together, sa.c ca, sb.c cb, (SELECT COUNT(*) FROM o) n
    FROM pr JOIN single sa ON sa.p = pr.a JOIN single sb ON sb.p = pr.b
    GROUP BY 1, 2, 4, 5 HAVING COUNT(*) >= 3
    ORDER BY 3 DESC LIMIT $4`, [start, end, loc, fetchLimit]);
  return rows.map(r => {
    const total = n(r.n);
    const together = n(r.together);
    return {
      a: r.a, b: r.b, together,
      support: total ? together / total : 0,
      confidence: n(r.ca) ? together / Math.min(n(r.ca), n(r.cb)) : 0,
      lift: n(r.ca) && n(r.cb) ? (together * total) / (n(r.ca) * n(r.cb)) : 0
    };
  }).filter(p => p.lift >= 1.1).slice(0, limit); // lift < 1.1: se piden juntos solo por ser populares
}

async function coverage() {
  const { rows } = await db.query(`
    SELECT location_idx, to_char(MIN(business_date),'YYYY-MM-DD') first, to_char(MAX(business_date),'YYYY-MM-DD') last,
           COUNT(*) days, MAX(synced_at) synced_at
    FROM sync_days GROUP BY 1 ORDER BY 1`);
  return rows.map(r => ({ loc: r.location_idx, first: r.first, last: r.last, days: n(r.days), syncedAt: r.synced_at }));
}

/** Clasificacion ABC: A = productos que suman el 80% de la venta, B = siguiente 15%, C = resto. */
function abc(productList) {
  const sold = productList.filter(p => p.total > 0);
  const total = sold.reduce((s, p) => s + p.total, 0);
  let acc = 0;
  const counts = { A: 0, B: 0, C: 0 };
  const share = { A: 0, B: 0, C: 0 };
  for (const p of sold) {
    const cls = acc < 0.8 * total ? 'A' : acc < 0.95 * total ? 'B' : 'C';
    acc += p.total;
    p.abc = cls;
    counts[cls]++;
    share[cls] += total ? p.total / total : 0;
  }
  return { counts, share, products: sold.length };
}

const pct = (cur, prev) => (prev ? (cur - prev) / prev : null);

/** Todo lo que necesita el dashboard en una sola llamada. */
async function dashboard(start, end, loc = null) {
  const prev = previousPeriod(start, end);
  const [cur, before, dailyRows, locRows, hours, weekdays, cats, prods, dead, basket, cov] = await Promise.all([
    kpis(start, end, loc), kpis(prev.start, prev.end, loc), daily(start, end, loc), byLocation(start, end),
    byHour(start, end, loc), byWeekday(start, end, loc), categories(start, end, loc), products(start, end, loc),
    noSales(start, end, loc), pairs(start, end, loc), coverage()
  ]);

  const abcSummary = abc(prods);
  const withTrend = prods.filter(p => p.total > 0 || p.prevTotal > 0).map(p => ({ ...p, change: pct(p.total, p.prevTotal) }));
  const relevant = withTrend.filter(p => Math.max(p.total, p.prevTotal) >= 0.002 * Math.max(cur.total, 1));
  const growers = relevant.filter(p => p.total > p.prevTotal && p.prevTotal > 0).sort((a, b) => (b.total - b.prevTotal) - (a.total - a.prevTotal)).slice(0, 8);
  const decliners = relevant.filter(p => p.total < p.prevTotal).sort((a, b) => (a.total - a.prevTotal) - (b.total - b.prevTotal)).slice(0, 8);

  const names = Object.fromEntries(getLocations().map(l => [l.index, l.name]));
  const locName = i => names[i] || `Local ${i}`;

  return {
    range: { start, end, loc, previous: prev },
    locations: getLocations().map(l => ({ index: l.index, name: l.name })),
    kpis: {
      current: cur, previous: before,
      change: {
        total: pct(cur.total, before.total), orders: pct(cur.orders, before.orders),
        avgTicket: pct(cur.avgTicket, before.avgTicket), itemsPerOrder: pct(cur.itemsPerOrder, before.itemsPerOrder)
      }
    },
    daily: dailyRows,
    byLocation: locRows.map(r => ({ ...r, name: locName(r.loc) })),
    byHour: hours,
    byWeekday: weekdays,
    categories: cats,
    topProducts: prods.filter(p => p.total > 0).slice(0, 15),
    bottomProducts: prods.filter(p => p.total > 0).slice(-10).reverse(),
    growers, decliners,
    abc: abcSummary,
    noSales: dead,
    pairs: basket,
    coverage: cov.map(c => ({ ...c, name: locName(c.loc) }))
  };
}

module.exports = { dashboard, previousPeriod };
