import { config } from './config.js';
import { query, getSetting } from './db.js';
import { safeRequest } from './httpclient.js';
import { checkOutboundUrl } from './netguard.js';

export async function getWebhookUrl() {
  const saved = await getSetting('webhook_url');
  return saved ?? config.defaultWebhookUrl ?? '';
}

export function publicLeadPayload(lead) {
  return {
    lead_id: lead.lead_id,
    status: lead.status,
    source: lead.source,
    external_id: lead.external_id,
    extracted: lead.extracted,
    enrichment: lead.enrichment,
    routing_reason: lead.routing_reason,
    created_at: lead.created_at,
  };
}

// Discord and Slack reject arbitrary JSON, so wrap the lead in the shape they expect.
function formatFor(url, payload) {
  const host = new URL(url).hostname;
  const e = payload.extracted || {};
  const line = `**${payload.status}** lead ${payload.lead_id}: ${e.contact_name || 'Unknown'}`
    + `${e.company_name ? ` @ ${e.company_name}` : ''} <${e.email || 'no email'}> | ${e.intent}/${e.urgency} | ${e.summary || ''}`;
  if (/(^|\.)discord(app)?\.com$/.test(host)) {
    return { content: line.slice(0, 1900), embeds: [{ description: '```json\n' + JSON.stringify(payload, null, 1).slice(0, 3500) + '\n```' }] };
  }
  if (host === 'hooks.slack.com') {
    return { text: line.replace(/\*\*/g, '*'), lead: payload };
  }
  return payload;
}

/**
 * POST the lead to the configured webhook and log the attempt.
 * Never throws. Returns the delivery record.
 */
export async function deliverLead(lead, trigger) {
  const url = await getWebhookUrl();
  if (!url) {
    return { skipped: true, reason: 'No outbound webhook configured' };
  }

  const started = Date.now();
  let record = { ok: false, status_code: null, error: null, response_excerpt: null };
  const urlProblem = checkOutboundUrl(url);
  if (urlProblem) {
    record.error = urlProblem;
  } else {
    try {
      const body = JSON.stringify(formatFor(url, publicLeadPayload(lead)));
      const res = await safeRequest(url, {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeoutMs: 8000,
        maxBytes: 4096,
        maxRedirects: 0,
      });
      record.status_code = res.status;
      record.ok = res.status >= 200 && res.status < 300;
      record.response_excerpt = (res.body || '').slice(0, 300);
      if (!record.ok) record.error = `Destination returned HTTP ${res.status}`;
    } catch (err) {
      record.error = err.message;
    }
  }
  const duration = Date.now() - started;

  await query(
    `INSERT INTO webhook_deliveries (lead_id, url, trigger, ok, status_code, error, response_excerpt, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [lead.lead_id, url, trigger, record.ok, record.status_code, record.error, record.response_excerpt, duration]
  );
  return { ...record, url, trigger, duration_ms: duration };
}

export async function listDeliveries(leadId) {
  const { rows } = await query(
    'SELECT * FROM webhook_deliveries WHERE lead_id = $1 ORDER BY created_at DESC, id DESC', [leadId]
  );
  return rows;
}
