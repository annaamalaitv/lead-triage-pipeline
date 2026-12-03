import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { initDb, usingMemoryDb, query } from './db.js';
import { router } from './routes.js';
import { getActiveModel } from './llm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildApp() {
  const app = express();
  app.set('trust proxy', 1); // Render / Railway sit behind one proxy hop
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Open CORS on the API only: the spec wants /api/ingest callable from anywhere
  // (test scripts, webhook.site, other dashboards). No cookies are used, so this is safe.
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Lead-Channel');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => {
    const { model, note } = getActiveModel();
    res.json({ ok: true, llm_configured: Boolean(config.llm.apiKey), model, model_note: note, memory_db: usingMemoryDb });
  });
  app.use('/api', router);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON' });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large (max 100kb)' });
    }
    console.error('[http] unhandled', err);
    res.status(500).json({ error: 'Internal error' });
  });
  return app;
}

/** Leads left in PROCESSING by a crash/redeploy would block their hash forever. */
async function recoverInterrupted() {
  const { rows } = await query("SELECT id, trace FROM leads WHERE status = 'PROCESSING'");
  for (const r of rows) {
    const trace = typeof r.trace === 'string' ? JSON.parse(r.trace) : r.trace;
    trace.push({ step: 'error', at: new Date().toISOString(), error: 'Server restarted while this lead was processing' });
    await query("UPDATE leads SET status = 'NEEDS_REVIEW', routing_reason = $2, trace = $3 WHERE id = $1",
      [r.id, 'Needs review: processing was interrupted by a server restart.', JSON.stringify(trace)]);
  }
  await query("UPDATE batch_rows SET state = 'failed', error = 'Interrupted by server restart' WHERE state IN ('queued', 'processing')");
  await query("UPDATE batches SET state = 'complete' WHERE state = 'running'");
  if (rows.length) console.warn(`[startup] moved ${rows.length} interrupted lead(s) to NEEDS_REVIEW`);
}

export async function start() {
  await initDb();
  await recoverInterrupted();
  const server = buildApp().listen(config.port, () => {
    console.log(`lead-triage listening on :${config.port} (llm: ${config.llm.apiKey ? config.llm.model : 'NOT CONFIGURED'})`);
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await start();
}
