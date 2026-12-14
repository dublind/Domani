const crypto = require('crypto');
const { Pool } = require('pg');
const logger = require('../utils/logger');
const { getLocations } = require('../config/locations');

// Base de datos para los dashboards. En Railway: agregar el plugin PostgreSQL
// y referenciar DATABASE_URL en el servicio. Sin DATABASE_URL el panel de ventas
// sigue funcionando igual; solo los dashboards quedan deshabilitados.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sales_orders (
  location_idx   smallint      NOT NULL,
  location_name  text          NOT NULL,
  business_date  date          NOT NULL,
  order_key      text          NOT NULL,
  order_hour     smallint,
  total          numeric(14,2) NOT NULL DEFAULT 0,
  net            numeric(14,2) NOT NULL DEFAULT 0,
  items          numeric(12,2) NOT NULL DEFAULT 0,
  guests         integer,
  PRIMARY KEY (location_idx, business_date, order_key)
);
CREATE INDEX IF NOT EXISTS sales_orders_date_idx ON sales_orders (business_date);

CREATE TABLE IF NOT EXISTS sales_items (
  location_idx   smallint      NOT NULL,
  business_date  date          NOT NULL,
  order_key      text          NOT NULL,
  line_no        smallint      NOT NULL,
  product_code   text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  qty            numeric(12,2) NOT NULL DEFAULT 0,
  total          numeric(14,2) NOT NULL DEFAULT 0,
  net            numeric(14,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (location_idx, business_date, order_key, line_no)
);
CREATE INDEX IF NOT EXISTS sales_items_date_idx ON sales_items (business_date, location_idx);

CREATE TABLE IF NOT EXISTS menu_products (
  location_idx   smallint      NOT NULL,
  product_code   text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  price          numeric(14,2) NOT NULL DEFAULT 0,
  updated_at     timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (location_idx, product_code)
);

CREATE TABLE IF NOT EXISTS sync_days (
  location_idx   smallint      NOT NULL,
  business_date  date          NOT NULL,
  source         text          NOT NULL,
  orders         integer       NOT NULL DEFAULT 0,
  total          numeric(14,2) NOT NULL DEFAULT 0,
  synced_at      timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (location_idx, business_date)
);

CREATE TABLE IF NOT EXISTS ai_recommendations (
  id             serial        PRIMARY KEY,
  scope_key      text          NOT NULL,
  model          text          NOT NULL,
  payload        jsonb         NOT NULL,
  created_at     timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_recommendations_scope_idx ON ai_recommendations (scope_key, created_at DESC);

-- Historial de todas las corridas (exportacion diaria, manual, resumen por correo, backfill)
CREATE TABLE IF NOT EXISTS run_log (
  id                 bigserial     PRIMARY KEY,
  run_id             text          NOT NULL,
  kind               text          NOT NULL,
  business_date      date,
  location_idx       smallint,
  location_name      text,
  status             text          NOT NULL,
  orders             integer,
  products           integer,
  total              numeric(14,2),
  marketman_uploaded boolean,
  email_sent         boolean,
  file_name          text,
  message            text,
  started_at         timestamptz   NOT NULL,
  finished_at        timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS run_log_finished_idx ON run_log (finished_at DESC);
CREATE INDEX IF NOT EXISTS run_log_date_idx ON run_log (business_date, kind);

-- Locales configurados (LOCn_NAME), para poder cruzar por nombre
CREATE TABLE IF NOT EXISTS locations (
  location_idx   smallint      PRIMARY KEY,
  name           text          NOT NULL
);

-- Excel generados (el disco de Railway se borra en cada deploy; aqui quedan guardados)
CREATE TABLE IF NOT EXISTS export_files (
  id             bigserial     PRIMARY KEY,
  file_name      text          NOT NULL UNIQUE,
  kind           text          NOT NULL,
  business_date  date,
  end_date       date,
  location_name  text,
  size_bytes     integer       NOT NULL,
  content        bytea         NOT NULL,
  created_at     timestamptz   NOT NULL DEFAULT now()
);

-- Preguntas hechas a la IA sobre los datos
CREATE TABLE IF NOT EXISTS ai_questions (
  id             bigserial     PRIMARY KEY,
  question       text          NOT NULL,
  sql_text       text,
  row_count      integer,
  answer         text,
  error          text,
  model          text,
  created_at     timestamptz   NOT NULL DEFAULT now()
);
`;

// Rol de solo lectura para las consultas SQL que escribe la IA.
// Es un usuario distinto (no superusuario): no puede escribir, ni cambiar de rol, ni leer archivos del servidor.
const READER = 'domani_lector';
const READER_TABLES = ['locations', 'sales_orders', 'sales_items', 'menu_products', 'sync_days', 'run_log', 'ai_recommendations'];

let pool = null;
let ready = null;
let readerPool = null;

function enabled() {
  return !!process.env.DATABASE_URL;
}

function getPool() {
  if (!enabled()) throw new Error('DATABASE_URL no configurada: agrega PostgreSQL en Railway');
  if (!pool) {
    const url = process.env.DATABASE_URL;
    const local = /localhost|127\.0\.0\.1|\.railway\.internal/.test(url);
    pool = new Pool({
      connectionString: url,
      ssl: local || process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
      max: 5,
      // Limites para que una base caida nunca deje colgada la exportacion diaria
      connectionTimeoutMillis: 10000,
      statement_timeout: 60000,
      query_timeout: 65000
    });
    pool.on('error', err => logger.error(`PostgreSQL: ${err.message}`));
  }
  return pool;
}

async function syncLocations() {
  const locs = getLocations();
  if (!locs.length) return;
  const vals = locs.map((_, i) => `($${i * 2 + 1},$${i * 2 + 2})`).join(',');
  await getPool().query(`INSERT INTO locations (location_idx,name) VALUES ${vals}
    ON CONFLICT (location_idx) DO UPDATE SET name = EXCLUDED.name`, locs.flatMap(l => [l.index, l.name]));
}

/**
 * Crea/actualiza el usuario de solo lectura con una clave aleatoria nueva en cada arranque.
 * Si la base no lo permite (sin permiso CREATEROLE), las preguntas a la IA usan solo datos agregados.
 */
async function setupReader() {
  const password = crypto.randomBytes(24).toString('base64url');
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [READER]);
    await c.query(`${rows.length ? 'ALTER' : 'CREATE'} ROLE ${READER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT CONNECTION LIMIT 3 PASSWORD '${password}'`);
    await c.query(`ALTER ROLE ${READER} SET default_transaction_read_only = on`);
    await c.query(`ALTER ROLE ${READER} SET statement_timeout = '8s'`);
    await c.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${READER}`);
    await c.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    await c.query(`GRANT USAGE ON SCHEMA public TO ${READER}`);
    await c.query(`GRANT SELECT ON ${READER_TABLES.join(', ')} TO ${READER}`);
    await c.query(`GRANT SELECT (id, file_name, kind, business_date, end_date, location_name, size_bytes, created_at) ON export_files TO ${READER}`);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  const url = new URL(process.env.DATABASE_URL);
  url.username = READER;
  url.password = password;
  if (readerPool) await readerPool.end().catch(() => {});
  readerPool = new Pool({ connectionString: url.toString(), ssl: getPool().options.ssl, max: 2, connectionTimeoutMillis: 10000, query_timeout: 15000 });
  readerPool.on('error', err => logger.error(`PostgreSQL (lector): ${err.message}`));
}

/** Crea las tablas si no existen. Idempotente. */
function init() {
  if (!enabled()) return Promise.resolve(false);
  if (!ready) {
    ready = getPool().query(SCHEMA)
      .then(syncLocations)
      .then(() => setupReader().catch(err => logger.warn(`PostgreSQL: sin usuario de solo lectura (${err.message}); las preguntas usaran datos agregados`)))
      .then(() => { logger.info('PostgreSQL listo (tablas de dashboards verificadas)'); return true; })
      .catch(err => { ready = null; throw err; });
  }
  return ready;
}

function readerEnabled() {
  return !!readerPool;
}

/**
 * Ejecuta un SELECT con el usuario de solo lectura, dentro de una transaccion READ ONLY que siempre se revierte.
 * La consulta se envuelve como subconsulta: un solo SELECT/WITH, sin sentencias multiples.
 */
async function readOnlySelect(sql, maxRows = 200) {
  await init();
  if (!readerPool) throw new Error('Consultas SQL de la IA no disponibles');
  const clean = String(sql).trim().replace(/;\s*$/, '');
  const c = await readerPool.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const res = await c.query(`SELECT * FROM (\n${clean}\n) AS consulta_ia LIMIT ${maxRows + 1}`);
    return {
      columns: res.fields.map(f => f.name),
      rows: res.rows.slice(0, maxRows),
      truncated: res.rows.length > maxRows
    };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

async function query(text, params) {
  await init();
  return getPool().query(text, params);
}

/** Ejecuta fn(client) dentro de una transaccion. */
async function tx(fn) {
  await init();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { enabled, init, query, tx, readerEnabled, readOnlySelect };
