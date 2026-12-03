import pg from 'pg';
import { config } from './config.js';

// One schema for both Postgres (prod) and pg-mem (local, no setup needed).
// Kept to plain SQL that pg-mem understands, so the same queries run in both places.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL,
  external_id TEXT,
  channel TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  extracted JSONB,
  enrichment JSONB,
  routing_reason TEXT,
  trace JSONB NOT NULL,
  batch_id TEXT,
  duplicate_hits INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id SERIAL PRIMARY KEY,
  lead_id TEXT NOT NULL,
  url TEXT NOT NULL,
  trigger TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  status_code INTEGER,
  error TEXT,
  response_excerpt TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  filename TEXT,
  total INTEGER NOT NULL,
  state TEXT NOT NULL,
  file_errors JSONB
);

CREATE TABLE IF NOT EXISTS batch_rows (
  batch_id TEXT NOT NULL,
  row_num INTEGER NOT NULL,
  external_id TEXT,
  state TEXT NOT NULL,
  lead_id TEXT,
  lead_status TEXT,
  error TEXT,
  PRIMARY KEY (batch_id, row_num)
);
`;

let pool;
export let usingMemoryDb = false;

export async function initDb() {
  if (config.databaseUrl) {
    // Hosted DBs (Neon, Supabase, Render external URLs) want TLS. Render's *internal*
    // URL uses a dot-less host like "dpg-abc123-a" and doesn't speak TLS, so skip it there.
    let host = '';
    try { host = new URL(config.databaseUrl).hostname; } catch { /* let pg report it */ }
    const needsSsl = host.includes('.') && !/^(localhost|127\.0\.0\.1)$/.test(host)
      && !/sslmode=disable/.test(config.databaseUrl);
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 5,
    });
  } else {
    const { newDb } = await import('pg-mem');
    const mem = newDb();
    const adapter = mem.adapters.createPg();
    pool = new adapter.Pool();
    usingMemoryDb = true;
    console.warn('[db] DATABASE_URL not set - using in-memory Postgres. Data will not survive a restart.');
  }
  await pool.query(SCHEMA);
}

export function query(text, params = []) {
  return pool.query(text, params);
}

// pg returns JSONB as objects already; pg-mem sometimes hands back strings.
export function parseJson(v) {
  if (v == null) return v;
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch { return v; }
  }
  return v;
}

export function rowToLead(r) {
  if (!r) return null;
  return {
    lead_id: r.id,
    created_at: r.created_at,
    updated_at: r.updated_at,
    source: r.source,
    external_id: r.external_id,
    channel: r.channel,
    raw_text: r.raw_text,
    status: r.status,
    extracted: parseJson(r.extracted),
    enrichment: parseJson(r.enrichment),
    routing_reason: r.routing_reason,
    trace: parseJson(r.trace) || [],
    batch_id: r.batch_id,
    duplicate_hits: r.duplicate_hits,
  };
}

export async function getSetting(key) {
  const { rows } = await query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  const existing = await getSetting(key);
  if (existing === null) {
    await query('INSERT INTO settings (key, value) VALUES ($1, $2)', [key, value]);
  } else {
    await query('UPDATE settings SET value = $2 WHERE key = $1', [key, value]);
  }
}
