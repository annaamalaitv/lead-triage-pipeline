import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { groundExtraction, fallbackExtraction, extractLead } from '../src/llm.js';
import { llmExtractionSchema } from '../src/schema.js';

const text = "fwd: hi!! we run FreightPulse (freightpulse.com). need to fix this before Q1, budget ~$8k. - Neha, neha@freightpulse.com";

test('schema turns "", "N/A" and "null" strings into null and normalises enum case', () => {
  const r = llmExtractionSchema.parse({
    contact_name: 'N/A', email: '', company_name: 'null', company_domain: null, intent: 'sales', urgency: 'high',
    budget: ' ', summary: 'ok', confidence_score: '0.8',
  });
  assert.equal(r.contact_name, null);
  assert.equal(r.email, null);
  assert.equal(r.company_name, null);
  assert.equal(r.intent, 'SALES');
  assert.equal(r.confidence_score, 0.8);
});

test('schema maps an unknown intent to UNKNOWN instead of failing', () => {
  const r = llmExtractionSchema.parse({ intent: 'INQUIRY', urgency: 'SOON', summary: 'x', confidence_score: 0.5 });
  assert.equal(r.intent, 'UNKNOWN');
  assert.equal(r.urgency, 'LOW');
});

test('grounding drops an invented email and budget', () => {
  const { data, dropped } = groundExtraction({
    contact_name: 'Neha', email: 'neha.sharma@freightpulse.com', company_name: 'FreightPulse', company_domain: 'https://www.freightpulse.com/about',
    intent: 'SALES', urgency: 'HIGH', budget: '$20k', summary: 's', confidence_score: 0.9,
  }, text);
  assert.equal(data.email, null);
  assert.equal(data.budget, null);
  assert.equal(data.company_domain, 'freightpulse.com');
  assert.equal(dropped.length, 2);
});

test('grounding keeps real values and derives domain from a business email', () => {
  const { data } = groundExtraction({
    contact_name: 'Neha', email: 'NEHA@freightpulse.com', company_name: null, company_domain: null,
    intent: 'SALES', urgency: 'HIGH', budget: '~$8k', summary: 's', confidence_score: 0.9,
  }, text);
  assert.equal(data.email, 'neha@freightpulse.com');
  assert.equal(data.company_domain, 'freightpulse.com');
  assert.equal(data.budget, '~$8k');
});

test('grounding never treats gmail.com as a company domain', () => {
  const { data } = groundExtraction({
    contact_name: null, email: 'doc.rahul99@gmail.com', company_name: null, company_domain: 'gmail.com',
    intent: 'SALES', urgency: 'LOW', budget: null, summary: 's', confidence_score: 0.6,
  }, 'reach me at doc.rahul99@gmail.com');
  assert.equal(data.company_domain, null);
});

test('fallback extraction pulls email/domain with regex and has zero confidence', () => {
  const r = fallbackExtraction(text, 'timeout');
  assert.equal(r.email, 'neha@freightpulse.com');
  assert.equal(r.company_domain, 'freightpulse.com');
  assert.equal(r.confidence_score, 0);
  assert.ok(r.missing_fields.includes('contact_name'));
});

// ---- LLM reliability with a stubbed provider ----
const realFetch = globalThis.fetch;
const realKey = config.llm.apiKey;
const realInterval = config.llm.minIntervalMs;
beforeEach(() => { config.llm.apiKey = 'test'; config.llm.minIntervalMs = 1; });
afterEach(() => { globalThis.fetch = realFetch; config.llm.apiKey = realKey; config.llm.minIntervalMs = realInterval; });

const reply = (content, status = 200) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }), { status, headers: { 'Content-Type': 'application/json' } }
);
const good = JSON.stringify({
  contact_name: 'Neha', email: 'neha@freightpulse.com', company_name: 'FreightPulse', company_domain: 'freightpulse.com',
  intent: 'SALES', urgency: 'HIGH', budget: null, summary: 'Wants to automate orders', confidence_score: 0.9,
});

test('malformed JSON is retried with feedback and then succeeds', async () => {
  const calls = [];
  const replies = [reply('{"contact_name": "Neha", oops'), reply(good)];
  globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return replies.shift(); };
  const r = await extractLead(text);
  assert.equal(r.method, 'llm');
  assert.equal(r.attempts.length, 2);
  assert.equal(r.attempts[0].kind, 'bad_json');
  assert.match(calls[1].messages.at(-1).content, /rejected/);
});

test('missing keys fail validation and fall back after retries', async () => {
  globalThis.fetch = async () => reply('{"intent":"SALES"}');
  const r = await extractLead(text);
  assert.equal(r.method, 'fallback');
  assert.equal(r.attempts.length, 3);
  assert.ok(r.attempts.every((a) => a.kind === 'bad_schema'));
});

test('a non-retryable 401 falls back immediately', async () => {
  let n = 0;
  globalThis.fetch = async () => { n++; return new Response('{"error":"bad key"}', { status: 401 }); };
  const r = await extractLead(text);
  assert.equal(n, 1);
  assert.equal(r.method, 'fallback');
});

test('a retired model (404 model_not_found) switches to an available one and succeeds', async () => {
  const { getActiveModel } = await import('../src/llm.js');
  const seen = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'whisper-large-v3' }, { id: 'openai/gpt-oss-20b' }] }), { status: 200 });
    }
    const model = JSON.parse(init.body).model;
    seen.push(model);
    if (model === config.llm.model) {
      return new Response('{"error":{"code":"model_not_found"}}', { status: 404 });
    }
    return reply(good);
  };
  const r = await extractLead(text + ' (model switch)');
  assert.equal(r.method, 'llm');
  assert.equal(r.model, 'openai/gpt-oss-20b');
  assert.deepEqual(seen, [config.llm.model, 'openai/gpt-oss-20b']);
  assert.match(getActiveModel().note, /switched to openai\/gpt-oss-20b/);
});

test('reasoning models get a larger token budget and low effort', async () => {
  const { requestBody } = await import('../src/llm.js');
  const a = requestBody('openai/gpt-oss-120b', []);
  assert.equal(a.max_tokens, 2000);
  assert.equal(a.reasoning_effort, 'low');
  const b = requestBody('llama-3.1-8b-instant', []);
  assert.equal(b.reasoning_effort, undefined);
});
