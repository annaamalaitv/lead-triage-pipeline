import 'dotenv/config';

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const config = {
  port: num(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL || '',

  llm: {
    apiKey: process.env.GROQ_API_KEY || '',
    model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    baseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    timeoutMs: num(process.env.LLM_TIMEOUT_MS, 15000),
    // Groq free tier is ~30 req/min for the 70b model. 2.2s spacing keeps us under it
    // even when a CSV and the webhook are being hit at the same time.
    minIntervalMs: num(process.env.LLM_MIN_INTERVAL_MS, 2200),
  },

  enrichment: {
    httpTimeoutMs: 5000,
    dnsTimeoutMs: 3000,
    maxBodyBytes: 256 * 1024,
    maxRedirects: 3,
  },

  batch: {
    concurrency: num(process.env.BATCH_CONCURRENCY, 3),
    maxRows: 200,
    maxFileBytes: 1024 * 1024,
  },

  maxRawTextLength: 10000,
  defaultWebhookUrl: process.env.OUTBOUND_WEBHOOK_URL || '',
};
