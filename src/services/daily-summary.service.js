const db = require('./db');
const emailService = require('./email.service');
const runsService = require('./runs.service');
const analytics = require('./analytics.service');
const recommendations = require('./recommendations.service');
const deepseek = require('./deepseek.service');
const logger = require('../utils/logger');
const { chileDate } = require('./ingest.service');
const { getLocations } = require('../config/locations');

// Resumen diario por correo (10:00 Chile por defecto): ventas de ayer por local,
// estado de las corridas, alertas y recomendaciones de la IA.

const esc = t => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clp = v => '$' + Math.round(v || 0).toLocaleString('es-CL');
const fmtDate = d => d.split('-').reverse().join('/');
const shift = (d, days) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10); };
const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

function recipients() {
  return (process.env.DAILY_SUMMARY_TO || '').split(',').map(e => e.trim()).filter(Boolean);
}

async function salesByLocation(dateStr) {
  const { rows } = await db.query(`
    SELECT location_idx, SUM(total) total, COUNT(*) orders FROM sales_orders
    WHERE business_date = $1 GROUP BY 1`, [dateStr]);
  return Object.fromEntries(rows.map(r => [r.location_idx, { total: Number(r.total), orders: Number(r.orders) }]));
}

async function topProducts(dateStr, limit = 5) {
  const { rows } = await db.query(`
    SELECT product_name, SUM(qty) qty, SUM(total) total FROM sales_items
    WHERE business_date = $1 GROUP BY 1 ORDER BY 3 DESC LIMIT $2`, [dateStr, limit]);
  return rows.map(r => ({ name: r.product_name, qty: Number(r.qty), total: Number(r.total) }));
}

/** Arma los datos del resumen para una fecha de venta (por defecto ayer). */
async function build(dateStr = chileDate(-1), { withAi = true } = {}) {
  const lastWeek = shift(dateStr, -7);
  const [today, prev, runs, top, week] = await Promise.all([
    salesByLocation(dateStr), salesByLocation(lastWeek), runsService.exportsForDate(dateStr),
    topProducts(dateStr), analytics.dashboard(shift(dateStr, -6), dateStr, null)
  ]);
  const runByLoc = Object.fromEntries(runs.map(r => [r.location_idx, r]));

  const rows = getLocations().map(l => {
    const s = today[l.index] || { total: 0, orders: 0 };
    const p = prev[l.index] || { total: 0, orders: 0 };
    return {
      name: l.name, total: s.total, orders: s.orders, avgTicket: s.orders ? s.total / s.orders : 0,
      prevTotal: p.total, change: p.total ? (s.total - p.total) / p.total : null,
      run: runByLoc[l.index] || null
    };
  });
  const total = rows.reduce((a, r) => a + r.total, 0);
  const prevTotal = rows.reduce((a, r) => a + r.prevTotal, 0);
  const orders = rows.reduce((a, r) => a + r.orders, 0);

  let ai = null;
  if (withAi && deepseek.enabled() && process.env.DAILY_SUMMARY_AI !== 'false' && week.kpis.current.orders > 0) {
    try {
      ai = await recommendations.generate(shift(dateStr, -6), dateStr, null);
    } catch (err) {
      ai = { error: err.message };
    }
  }

  return {
    date: dateStr, lastWeek, weekday: DIAS[new Date(`${dateStr}T12:00:00Z`).getUTCDay()],
    rows, total, prevTotal, orders, change: prevTotal ? (total - prevTotal) / prevTotal : null,
    top, alerts: recommendations.insights(week), ai
  };
}

function render(s) {
  const pct = v => (v == null ? '—' : `<span style="color:${v >= 0 ? '#006c10' : '#dc3c3d'};font-weight:600">${v >= 0 ? '▲' : '▼'} ${(v * 100).toFixed(1).replace('.', ',')}%</span>`);
  const yes = v => (v == null ? '—' : v ? 'Si' : '<span style="color:#dc3c3d;font-weight:600">No</span>');
  const th = 'style="text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#8A7A75;padding:8px;border-bottom:1px solid #E8E0DC"';
  const thn = th.replace('text-align:left', 'text-align:right');
  const td = 'style="padding:8px;border-bottom:1px solid #F5F0EE;font-size:13px;color:#4A3F3B"';
  const tdn = td.replace('padding:8px', 'padding:8px;text-align:right;white-space:nowrap');
  const h2 = t => `<h2 style="font-size:15px;color:#191919;margin:26px 0 8px">${t}</h2>`;
  const sev = { alerta: '#dc3c3d', atencion: '#f18a59', oportunidad: '#257de0', positivo: '#0aac23', info: '#9c9c9c' };
  const failed = s.rows.filter(r => !r.run || r.run.status !== 'ok');
  const url = process.env.PUBLIC_URL ? `${process.env.PUBLIC_URL.replace(/\/$/, '')}/dashboard` : null;

  return `<!DOCTYPE html><html><body style="margin:0;background:#FAF7F5;font-family:Segoe UI,Arial,sans-serif">
  <div style="max-width:680px;margin:0 auto;padding:20px">
    <div style="background:#C8102E;color:#fff;border-radius:12px 12px 0 0;padding:18px 22px">
      <div style="font-size:20px;font-weight:700">Domani · Resumen diario</div>
      <div style="opacity:.85;font-size:13px;margin-top:2px">Ventas del ${s.weekday} ${fmtDate(s.date)}</div>
    </div>
    <div style="background:#fff;border-radius:0 0 12px 12px;padding:22px">
      <div style="font-size:13px;color:#666">Venta total con IVA</div>
      <div style="font-size:40px;font-weight:700;color:#191919;line-height:1.1">${clp(s.total)}</div>
      <div style="font-size:13px;color:#666;margin-top:6px">${pct(s.change)} vs ${DIAS[new Date(`${s.lastWeek}T12:00:00Z`).getUTCDay()]} ${fmtDate(s.lastWeek)} (${clp(s.prevTotal)}) · ${s.orders.toLocaleString('es-CL')} ordenes · ticket ${clp(s.orders ? s.total / s.orders : 0)}</div>

      ${failed.length ? `<div style="margin-top:16px;background:#FEF2F2;border:1px solid #FECACA;color:#B91C1C;border-radius:8px;padding:10px 12px;font-size:13px">
        <b>Atencion:</b> ${failed.map(r => `${esc(r.name)} (${r.run ? esc(r.run.message || 'error') : 'sin corrida registrada'})`).join('; ')}</div>` : ''}

      ${h2('Por local')}
      <table style="width:100%;border-collapse:collapse"><tr><th ${th}>Local</th><th ${thn}>Venta</th><th ${thn}>vs sem. ant.</th><th ${thn}>Ordenes</th><th ${thn}>Ticket</th></tr>
      ${s.rows.map(r => `<tr><td ${td}><b>${esc(r.name)}</b></td><td ${tdn}>${clp(r.total)}</td><td ${tdn}>${pct(r.change)}</td><td ${tdn}>${r.orders.toLocaleString('es-CL')}</td><td ${tdn}>${clp(r.avgTicket)}</td></tr>`).join('')}
      </table>

      ${h2('Corridas de la exportacion')}
      <table style="width:100%;border-collapse:collapse"><tr><th ${th}>Local</th><th ${th}>Estado</th><th ${th}>MarketMan</th><th ${th}>Excel por correo</th><th ${th}>Hora</th></tr>
      ${s.rows.map(r => `<tr><td ${td}>${esc(r.name)}</td>
        <td ${td}>${r.run ? (r.run.status === 'ok' ? 'OK' : `<span style="color:#dc3c3d;font-weight:600">Error</span>`) : '<span style="color:#dc3c3d;font-weight:600">No corrio</span>'}</td>
        <td ${td}>${yes(r.run && r.run.marketman_uploaded)}</td><td ${td}>${yes(r.run && r.run.email_sent)}</td>
        <td ${td}>${r.run ? new Date(r.run.finished_at).toLocaleTimeString('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit' }) : '—'}</td></tr>`).join('')}
      </table>

      ${s.top.length ? h2('Productos mas vendidos') + `<table style="width:100%;border-collapse:collapse"><tr><th ${th}>Producto</th><th ${thn}>Unidades</th><th ${thn}>Venta</th></tr>
        ${s.top.map(p => `<tr><td ${td}>${esc(p.name)}</td><td ${tdn}>${Math.round(p.qty).toLocaleString('es-CL')}</td><td ${tdn}>${clp(p.total)}</td></tr>`).join('')}</table>` : ''}

      ${s.alerts.length ? h2('Alertas (ultimos 7 dias)') + s.alerts.map(a => `<div style="padding:7px 0;border-bottom:1px solid #F5F0EE;font-size:13px">
        <span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:${sev[a.severidad] || '#9c9c9c'};margin-right:6px"></span>
        <b style="color:#191919">${esc(a.titulo)}</b> <span style="color:#8A7A75;font-size:11px;text-transform:uppercase">${esc(a.severidad)}</span><br>
        <span style="color:#666;font-size:12px;margin-left:15px">${esc(a.detalle)}</span></div>`).join('') : ''}

      ${s.ai && !s.ai.error ? h2('Recomendaciones IA (ultimos 7 dias)') +
        `<div style="background:#F5F0EE;border-radius:8px;padding:10px 12px;font-size:13px;color:#191919;line-height:1.5">${esc(s.ai.resumen)}</div>` +
        s.ai.recomendaciones.slice(0, 4).map(r => `<div style="padding:9px 0;border-bottom:1px solid #F5F0EE;font-size:13px">
          <b style="color:#191919">${esc(r.titulo)}</b> <span style="font-size:11px;color:#8A7A75">· prioridad ${esc(r.prioridad)} · ${esc(r.local)}</span><br>
          <span style="color:#4A3F3B">${esc(r.accion)}</span><br><span style="color:#666;font-size:12px">${esc(r.evidencia)}</span></div>`).join('') : ''}
      ${s.ai && s.ai.error ? `<p style="font-size:12px;color:#666;margin-top:16px">Recomendaciones IA no disponibles: ${esc(s.ai.error)}</p>` : ''}

      <p style="font-size:12px;color:#8A7A75;margin-top:24px">Correo automatico del sistema de ventas Domani.${url ? ` Ver dashboards: <a href="${esc(url)}" style="color:#C8102E">${esc(url)}</a>` : ''}</p>
    </div>
  </div></body></html>`;
}

/** Construye y envia el resumen. Registra la corrida en run_log. */
async function send(dateStr = chileDate(-1)) {
  const startedAt = new Date();
  const runId = runsService.newRunId();
  const to = recipients();
  const done = (status, message, extra = {}) => runsService.record({ runId, kind: 'resumen-diario', date: dateStr, status, message, startedAt, ...extra })
    .then(() => ({ success: status === 'ok', status, message, to }));

  if (!db.enabled()) return { success: false, message: 'Sin base de datos' };
  if (!to.length) {
    logger.warn('Resumen diario: falta DAILY_SUMMARY_TO, no se envia');
    return done('omitido', 'Falta la variable DAILY_SUMMARY_TO');
  }
  try {
    const summary = await build(dateStr);
    const res = await emailService.sendHtml({
      to,
      subject: `Domani · Resumen ${fmtDate(dateStr)} · ${clp(summary.total)}`,
      html: render(summary)
    });
    if (!res.success) return done('error', res.error, { total: summary.total, orders: summary.orders });
    logger.info(`Resumen diario enviado a ${to.length} destinatario(s)`);
    return done('ok', `Enviado a ${to.join(', ')}`, { total: summary.total, orders: summary.orders, emailSent: true });
  } catch (err) {
    logger.error(`Resumen diario: ${err.message}`);
    return done('error', err.message);
  }
}

module.exports = { build, render, send, recipients };
