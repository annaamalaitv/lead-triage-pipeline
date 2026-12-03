import crypto from 'node:crypto';
import { query, rowToLead } from './db.js';
import { config } from './config.js';
import { SOURCES, computeMissing } from './schema.js';
import { extractLead } from './llm.js';
import { enrichLead } from './enrich.js';
import { routeLead, looksLikeGibberish, STATUS } from './triage.js';
import { deliverLead } from './webhook.js';

/** Same text with different spacing/case = same lead. */
export function contentHash(rawText) {
  const normalized = rawText.toLowerCase().replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function normalizeSource(source) {
  return SOURCES.includes(source) ? source : 'other';
}

function newId() {
  return 'lead_' + crypto.randomBytes(6).toString('hex');
}

const now = () => new Date().toISOString();

export async function getLead(id) {
  const { rows } = await query('SELECT * FROM leads WHERE id = $1', [id]);
  return rowToLead(rows[0]);
}

/**
 * Run one lead through the whole pipeline.
 * Returns { lead, duplicate } and never throws for bad input/external failures -
 * those end up as NEEDS_REVIEW with the error in the trace.
 */
export async function processLead({ source, rawText, externalId = null, channel, batchId = null }) {
  const hash = contentHash(rawText);
  let id = newId();
  let trace = [{ step: 'received', at: now(), channel, source_given: source ?? null, chars: rawText.length }];
  const src = normalizeSource(source);

  // Claim the hash first. If the insert hits the unique index, someone already sent
  // this exact text - return that lead instead of paying for another LLM call.
  // Doing it as insert-then-catch (not select-then-insert) is what makes it safe
  // when two copies of the same row are processed concurrently in a CSV.
  try {
    await query(
      `INSERT INTO leads (id, source, external_id, channel, raw_text, content_hash, status, trace, batch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, src, externalId == null ? null : String(externalId), channel, rawText, hash, STATUS.PROCESSING, JSON.stringify(trace), batchId]
    );
  } catch (err) {
    if (err.code !== '23505') throw err;
    const { rows } = await query('SELECT * FROM leads WHERE content_hash = $1', [hash]);
    const existing = rowToLead(rows[0]);

    // Exception: if the first attempt only got the regex fallback (LLM was down or
    // misconfigured) and nobody has reviewed it yet, a resubmission is a chance to
    // do it properly. The conditional UPDATE means only one concurrent copy wins.
    if (shouldReprocess(existing)) {
      const claim = await query(
        "UPDATE leads SET status = 'PROCESSING', updated_at = now() WHERE id = $1 AND status = 'NEEDS_REVIEW'", [existing.lead_id]
      );
      if (claim.rowCount === 1) {
        id = existing.lead_id;
        trace = [...existing.trace, { step: 'reprocessing', at: now(), channel, reason: 'previous extraction used regex fallback' }];
        await query('UPDATE leads SET duplicate_hits = duplicate_hits + 1 WHERE id = $1', [id]);
        return runPipeline(id, rawText, trace, { reprocessed: true });
      }
    }

    const dupTrace = [...existing.trace, { step: 'duplicate_submission', at: now(), channel, external_id: externalId }];
    await query('UPDATE leads SET duplicate_hits = duplicate_hits + 1, trace = $2 WHERE id = $1', [existing.lead_id, JSON.stringify(dupTrace)]);
    return { lead: { ...existing, duplicate_hits: existing.duplicate_hits + 1, trace: dupTrace }, duplicate: true };
  }

  return runPipeline(id, rawText, trace);
}

function shouldReprocess(lead) {
  if (!config.llm.apiKey || lead.status !== STATUS.NEEDS_REVIEW) return false;
  if (lead.trace.some((t) => t.step === 'review_edit' || t.step === 'review_decision')) return false;
  const lastExtraction = [...lead.trace].reverse().find((t) => t.step === 'extraction');
  return lastExtraction?.method === 'fallback';
}

async function runPipeline(id, rawText, trace, { reprocessed = false } = {}) {
  let extracted;
  let enrichment;
  let routing;
  try {
    // 1. Pre-filter
    const gibberish = looksLikeGibberish(rawText);
    let method = 'skipped';
    if (gibberish) {
      extracted = {
        contact_name: null, email: null, company_name: null, company_domain: null,
        intent: 'UNKNOWN', urgency: 'LOW', budget: null,
        summary: 'Input did not contain a readable request.', confidence_score: 0,
      };
      extracted.missing_fields = computeMissing(extracted);
      trace.push({ step: 'prefilter', at: now(), result: 'gibberish - LLM skipped' });
    } else {
      // 2. LLM extraction
      const t0 = Date.now();
      const ex = await extractLead(rawText);
      method = ex.method;
      extracted = ex.extracted;
      trace.push({
        step: 'extraction', at: now(), ms: Date.now() - t0, method: ex.method, model: ex.model,
        attempts: ex.attempts, dropped_as_ungrounded: ex.dropped,
      });
    }

    // 3. Enrichment (skip for gibberish/spam: no point hitting DNS for "BUY FOLLOWERS")
    if (gibberish || extracted.intent === 'SPAM') {
      enrichment = {
        domain_valid: false, is_free_email: false, website_live: false,
        website_status_code: null, website_title: null,
        enrichment_errors: ['Skipped: lead rejected before enrichment'],
      };
      trace.push({ step: 'enrichment', at: now(), skipped: true });
    } else {
      const t1 = Date.now();
      const en = await enrichLead(extracted);
      enrichment = en.enrichment;
      trace.push({ step: 'enrichment', at: now(), ms: Date.now() - t1, ...en.detail, errors: enrichment.enrichment_errors });
    }

    // 4. Routing
    routing = routeLead(extracted, enrichment, { method, gibberish });
    trace.push({ step: 'routing', at: now(), status: routing.status, reason: routing.reason });
  } catch (err) {
    // Anything unexpected: keep the lead, push it to a human.
    console.error('[pipeline] unexpected error', id, err);
    extracted ??= null;
    enrichment ??= null;
    routing = { status: STATUS.NEEDS_REVIEW, reason: `Needs review: pipeline error (${err.message}).` };
    trace.push({ step: 'error', at: now(), error: err.message });
  }

  await query(
    `UPDATE leads SET status = $2, extracted = $3, enrichment = $4, routing_reason = $5, trace = $6, updated_at = now()
     WHERE id = $1`,
    [id, routing.status, JSON.stringify(extracted), JSON.stringify(enrichment), routing.reason, JSON.stringify(trace)]
  );

  let lead = await getLead(id);
  if (lead.status === STATUS.AUTO_QUALIFIED) {
    lead = await sendWebhookAndTrace(lead, 'auto_qualified');
  }
  return { lead, duplicate: false, reprocessed };
}

export async function sendWebhookAndTrace(lead, trigger) {
  const delivery = await deliverLead(lead, trigger);
  const entry = delivery.skipped
    ? { step: 'webhook', at: now(), trigger, skipped: true, reason: delivery.reason }
    : { step: 'webhook', at: now(), trigger, ok: delivery.ok, status_code: delivery.status_code, error: delivery.error, ms: delivery.duration_ms };
  const trace = [...lead.trace, entry];
  await query('UPDATE leads SET trace = $2, updated_at = now() WHERE id = $1', [lead.lead_id, JSON.stringify(trace)]);
  return { ...lead, trace };
}

/** Shape returned by POST /api/ingest - matches the assignment spec. */
export function ingestResponse(lead) {
  return {
    lead_id: lead.lead_id,
    status: lead.status,
    extracted: lead.extracted,
    enrichment: lead.enrichment,
    routing_reason: lead.routing_reason,
  };
}
