const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const logger = require('../utils/logger');

// Registro de cada corrida en la tabla run_log. Nunca lanza error: si falla, solo se loguea.

const newRunId = () => crypto.randomUUID();

async function record({ runId, kind, date = null, location = null, status, orders = null, products = null, total = null,
  marketmanUploaded = null, emailSent = null, filePath = null, message = null, startedAt }) {
  if (!db.enabled()) return;
  try {
    await db.query(`INSERT INTO run_log (run_id,kind,business_date,location_idx,location_name,status,orders,products,total,
        marketman_uploaded,email_sent,file_name,message,started_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [runId, kind, date, location ? location.index : null, location ? location.name : null, status, orders, products, total,
        marketmanUploaded, emailSent, filePath ? path.basename(filePath) : null, message ? String(message).slice(0, 1000) : null,
        startedAt || new Date()]);
  } catch (err) {
    logger.error(`run_log: no se pudo registrar la corrida ${kind}: ${err.message}`);
  }
}

/** Registra el resultado de exportLocationSales para un local. */
function recordExport(runId, kind, dateStr, location, result, startedAt) {
  return record({
    runId, kind, date: dateStr, location, startedAt,
    status: result.success ? 'ok' : 'error',
    orders: result.ordenes ?? null, products: result.productos ?? null, total: result.total ?? null,
    marketmanUploaded: result.marketmanUploaded ?? null, emailSent: result.emailSent ?? null,
    filePath: result.filePath, message: result.error || null
  });
}

async function list(days = 14) {
  const { rows } = await db.query(`
    SELECT run_id, kind, to_char(business_date,'YYYY-MM-DD') business_date, location_idx, location_name, status,
           orders, products, total, marketman_uploaded, email_sent, file_name, message, started_at, finished_at
    FROM run_log WHERE finished_at >= now() - ($1 || ' days')::interval
    ORDER BY finished_at DESC LIMIT 500`, [String(days)]);
  return rows.map(r => ({ ...r, total: r.total == null ? null : Number(r.total) }));
}

/** Ultimo resultado de exportacion por local para una fecha de venta. */
async function exportsForDate(dateStr) {
  const { rows } = await db.query(`
    SELECT DISTINCT ON (location_idx) location_idx, location_name, kind, status, orders, total,
           marketman_uploaded, email_sent, message, finished_at
    FROM run_log WHERE business_date = $1 AND kind LIKE 'export-%'
    ORDER BY location_idx, finished_at DESC`, [dateStr]);
  return rows.map(r => ({ ...r, total: r.total == null ? null : Number(r.total) }));
}

/** Guarda en la base el Excel generado (el disco de Railway no es permanente). Nunca lanza error. */
async function saveExportFile(filePath, { kind = 'export', startDate = null, endDate = null, locationName = null } = {}) {
  if (!db.enabled()) return;
  try {
    const content = fs.readFileSync(filePath);
    await db.query(`INSERT INTO export_files (file_name, kind, business_date, end_date, location_name, size_bytes, content)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (file_name) DO UPDATE SET content = EXCLUDED.content, size_bytes = EXCLUDED.size_bytes, created_at = now()`,
      [path.basename(filePath), kind, startDate, endDate || startDate, locationName, content.length, content]);
  } catch (err) {
    logger.error(`export_files: no se guardo ${path.basename(filePath)}: ${err.message}`);
  }
}

async function getExportFile(fileName) {
  const { rows } = await db.query('SELECT file_name, content FROM export_files WHERE file_name = $1', [fileName]);
  return rows[0] || null;
}

module.exports = { newRunId, record, recordExport, list, exportsForDate, saveExportFile, getExportFile };
