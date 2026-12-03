import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { query, rowToLead, setSetting } from './db.js';
import { ingestSchema, reviewEditSchema, computeMissing } from './schema.js';
import { processLead, getLead, ingestResponse, sendWebhookAndTrace } from './pipeline.js';
import { STATUS } from './triage.js';
import { parseLeadCsv, createBatch, runBatch, getBatch, CsvError } from './batch.js';
import { getWebhookUrl, listDeliveries } from './webhook.js';
import { checkOutboundUrl } from './netguard.js';
import { toCsv } from './csv.js';

export const router = express.Router();

const ingestLimiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many requests, slow down (30/min per IP).' } });
const uploadLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many uploads, try again in a few minutes (5 per 10 min).' } });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.batch.maxFileBytes, files: 1 },
});

const FILTERS = {
  all: null,
  auto_qualified: [STATUS.AUTO_QUALIFIED],
  needs_review: [STATUS.NEEDS_REVIEW],
  approved: [STATUS.APPROVED],
  rejected: [STATUS.REJECTED],
  processing: [STATUS.PROCESSING],
};

// ---- Ingest ---------------------------------------------------------------

router.post('/ingest', ingestLimiter, async (req, res, next) => {
  try {
    if (!req.is('application/json')) {
      return res.status(400).json({ error: 'Content-Type must be application/json' });
    }
    const parsed = ingestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return res.status(400).json({ error: issue.message, field: issue.path.join('.') || 'body' });
    }
    const { source, raw_text, external_id } = parsed.data;
    if (raw_text.length > config.maxRawTextLength) {
      return res.status(400).json({ error: `raw_text must be at most ${config.maxRawTextLength} characters`, field: 'raw_text' });
    }
    const channel = req.get('X-Lead-Channel') === 'ui' ? 'ui' : 'webhook';
    const { lead, duplicate, reprocessed } = await processLead({ source, rawText: raw_text, externalId: external_id, channel });
    res.status(duplicate || reprocessed ? 200 : 201).json({ ...ingestResponse(lead), duplicate, ...(reprocessed ? { reprocessed: true } : {}) });
  } catch (err) {
    next(err);
  }
});

// ---- Bulk CSV -------------------------------------------------------------

router.post('/batches', uploadLimiter, (req, res, next) => {
  upload.single('file')(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        const msg = uploadErr.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${config.batch.maxFileBytes / 1024} KB)` : uploadErr.message;
        return res.status(400).json({ error: msg });
      }
      if (!req.file) return res.status(400).json({ error: 'Attach a CSV file in the "file" field' });
      if (!/\.csv$/i.test(req.file.originalname) && !/csv|text\/plain|excel/.test(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only .csv files are accepted' });
      }
      const { rows } = parseLeadCsv(req.file.buffer);
      const batchId = await createBatch(req.file.originalname.slice(0, 120), rows);
      // Respond right away; the browser polls GET /api/batches/:id for progress.
      runBatch(batchId, rows).catch((err) => console.error('[batch] crashed', batchId, err));
      res.status(202).json({ batch_id: batchId, total: rows.length, invalid: rows.filter((r) => r.error).length });
    } catch (err) {
      if (err instanceof CsvError) return res.status(400).json({ error: err.message });
      next(err);
    }
  });
});

router.get('/batches/:id', async (req, res, next) => {
  try {
    const batch = await getBatch(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    res.json(batch);
  } catch (err) { next(err); }
});

// ---- Leads / review -------------------------------------------------------

async function listLeads(filter, search) {
  const statuses = FILTERS[filter] ?? null;
  const params = [];
  let sql = 'SELECT * FROM leads';
  const where = [];
  if (statuses) { params.push(statuses); where.push(`status = ANY($${params.length})`); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY created_at DESC LIMIT 500';
  let leads = (await query(sql, params)).rows.map(rowToLead);
  if (search) {
    const s = search.toLowerCase();
    leads = leads.filter((l) => [l.raw_text, l.extracted?.email, l.extracted?.company_name, l.extracted?.contact_name, l.lead_id]
      .some((v) => v && String(v).toLowerCase().includes(s)));
  }
  return leads;
}

router.get('/leads', async (req, res, next) => {
  try {
    const filter = String(req.query.status || 'all').toLowerCase();
    if (!(filter in FILTERS)) return res.status(400).json({ error: `Unknown filter. Use one of: ${Object.keys(FILTERS).join(', ')}` });
    const leads = await listLeads(filter, String(req.query.q || '').slice(0, 100));
    const { rows } = await query('SELECT status, COUNT(*) AS n FROM leads GROUP BY status');
    const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
    res.json({ leads, counts });
  } catch (err) { next(err); }
});

router.get('/leads/export.csv', async (req, res, next) => {
  try {
    const filter = String(req.query.status || 'all').toLowerCase();
    if (!(filter in FILTERS)) return res.status(400).json({ error: 'Unknown filter' });
    const leads = await listLeads(filter, String(req.query.q || '').slice(0, 100));
    const cols = ['lead_id', 'created_at', 'status', 'source', 'channel', 'external_id', 'contact_name', 'email', 'company_name',
      'company_domain', 'intent', 'urgency', 'budget', 'confidence_score', 'summary', 'domain_valid', 'is_free_email',
      'website_live', 'website_status_code', 'routing_reason', 'raw_text'];
    const records = leads.map((l) => ({
      ...l, ...(l.extracted || {}), ...(l.enrichment || {}),
      created_at: new Date(l.created_at).toISOString(),
    }));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads-${filter}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(toCsv(records, cols));
  } catch (err) { next(err); }
});

router.get('/leads/:id', async (req, res, next) => {
  try {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.json({ ...lead, deliveries: await listDeliveries(lead.lead_id) });
  } catch (err) { next(err); }
});

router.patch('/leads/:id', async (req, res, next) => {
  try {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.status !== STATUS.NEEDS_REVIEW) return res.status(409).json({ error: `Only NEEDS_REVIEW leads can be edited (this one is ${lead.status})` });
    const parsed = reviewEditSchema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message, field: parsed.error.issues[0].path.join('.') });

    const before = lead.extracted || {};
    const extracted = { ...before, ...parsed.data };
    extracted.missing_fields = computeMissing(extracted);
    const changed = Object.keys(parsed.data).filter((k) => before[k] !== parsed.data[k]);
    const trace = [...lead.trace, { step: 'review_edit', at: new Date().toISOString(), changed_fields: changed }];
    await query('UPDATE leads SET extracted = $2, trace = $3, updated_at = now() WHERE id = $1',
      [lead.lead_id, JSON.stringify(extracted), JSON.stringify(trace)]);
    res.json(await getLead(lead.lead_id));
  } catch (err) { next(err); }
});

router.post('/leads/:id/approve', async (req, res, next) => {
  try {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.status !== STATUS.NEEDS_REVIEW) return res.status(409).json({ error: `Only NEEDS_REVIEW leads can be approved (this one is ${lead.status})` });
    const trace = [...lead.trace, { step: 'review_decision', at: new Date().toISOString(), decision: 'APPROVED', previous_status: lead.status }];
    await query('UPDATE leads SET status = $2, trace = $3, routing_reason = $4, updated_at = now() WHERE id = $1',
      [lead.lead_id, STATUS.APPROVED, JSON.stringify(trace), `Approved by reviewer. (Was: ${lead.routing_reason})`]);
    const updated = await sendWebhookAndTrace(await getLead(lead.lead_id), 'manual_approval');
    res.json({ ...updated, deliveries: await listDeliveries(lead.lead_id) });
  } catch (err) { next(err); }
});

router.post('/leads/:id/reject', async (req, res, next) => {
  try {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (lead.status !== STATUS.NEEDS_REVIEW) return res.status(409).json({ error: `Only NEEDS_REVIEW leads can be rejected (this one is ${lead.status})` });
    const trace = [...lead.trace, { step: 'review_decision', at: new Date().toISOString(), decision: 'REJECTED', previous_status: lead.status }];
    await query('UPDATE leads SET status = $2, trace = $3, routing_reason = $4, updated_at = now() WHERE id = $1',
      [lead.lead_id, STATUS.REJECTED, JSON.stringify(trace), `Rejected by reviewer. (Was: ${lead.routing_reason})`]);
    res.json(await getLead(lead.lead_id));
  } catch (err) { next(err); }
});

router.post('/leads/:id/retry-webhook', async (req, res, next) => {
  try {
    const lead = await getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (![STATUS.AUTO_QUALIFIED, STATUS.APPROVED].includes(lead.status)) {
      return res.status(409).json({ error: 'Only AUTO_QUALIFIED or APPROVED leads are sent to the webhook' });
    }
    const updated = await sendWebhookAndTrace(lead, 'manual_retry');
    res.json({ ...updated, deliveries: await listDeliveries(lead.lead_id) });
  } catch (err) { next(err); }
});

// ---- Settings -------------------------------------------------------------

router.get('/settings', async (_req, res, next) => {
  try { res.json({ webhook_url: await getWebhookUrl() }); } catch (err) { next(err); }
});

router.put('/settings', async (req, res, next) => {
  try {
    const url = typeof req.body?.webhook_url === 'string' ? req.body.webhook_url.trim() : null;
    if (url === null) return res.status(400).json({ error: 'webhook_url must be a string (empty to disable)' });
    if (url) {
      const problem = checkOutboundUrl(url);
      if (problem) return res.status(400).json({ error: problem });
    }
    await setSetting('webhook_url', url);
    res.json({ webhook_url: url });
  } catch (err) { next(err); }
});
