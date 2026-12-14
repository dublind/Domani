const { Pool } = require('pg');
const logger = require('../utils/logger');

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
`;

let pool = null;
let ready = null;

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
      max: 5
    });
    pool.on('error', err => logger.error(`PostgreSQL: ${err.message}`));
  }
  return pool;
}

/** Crea las tablas si no existen. Idempotente. */
function init() {
  if (!enabled()) return Promise.resolve(false);
  if (!ready) {
    ready = getPool().query(SCHEMA)
      .then(() => { logger.info('PostgreSQL listo (tablas de dashboards verificadas)'); return true; })
      .catch(err => { ready = null; throw err; });
  }
  return ready;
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

module.exports = { enabled, init, query, tx };
