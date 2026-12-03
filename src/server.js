import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { initDb, usingMemoryDb } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildApp() {
  const app = express();
  app.set('trust proxy', 1); // Render / Railway sit behind one proxy hop
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, llm_configured: Boolean(config.llm.apiKey), memory_db: usingMemoryDb });
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await initDb();
  buildApp().listen(config.port, () => {
    console.log(`lead-triage listening on :${config.port}`);
  });
}
