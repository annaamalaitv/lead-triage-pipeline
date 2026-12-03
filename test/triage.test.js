import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeLead, looksLikeGibberish } from '../src/triage.js';

const base = {
  contact_name: 'Aarav', email: 'aarav@northstar.ai', company_name: 'Northstar Robotics', company_domain: 'northstar.ai',
  intent: 'SALES', urgency: 'HIGH', budget: '$12k', summary: 'x', confidence_score: 0.9, missing_fields: [],
};
const goodEnrich = {
  domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, website_title: 'Northstar', enrichment_errors: [],
};
const route = (ex = {}, en = {}, meta = { method: 'llm' }) => routeLead({ ...base, ...ex }, { ...goodEnrich, ...en }, meta);

test('sales lead with verified business email auto-qualifies', () => {
  assert.equal(route().status, 'AUTO_QUALIFIED');
});

test('partnership qualifies on live website alone even if MX lookup failed', () => {
  const r = route({ intent: 'PARTNERSHIP' }, { domain_valid: false, enrichment_errors: ['MX timeout'] });
  assert.equal(r.status, 'AUTO_QUALIFIED');
});

test('spam is rejected no matter what else is true', () => {
  assert.equal(route({ intent: 'SPAM', confidence_score: 1 }).status, 'REJECTED');
});

test('confidence exactly at threshold qualifies, just below does not', () => {
  assert.equal(route({ confidence_score: 0.75 }).status, 'AUTO_QUALIFIED');
  assert.equal(route({ confidence_score: 0.74 }).status, 'NEEDS_REVIEW');
});

test('free email domain goes to review even with a live website', () => {
  const r = route({ email: 'doc.rahul99@gmail.com' }, { is_free_email: true, domain_valid: true });
  assert.equal(r.status, 'NEEDS_REVIEW');
  assert.match(r.reason, /free\/personal/);
});

test('support requests go to review', () => {
  assert.equal(route({ intent: 'SUPPORT' }).status, 'NEEDS_REVIEW');
});

test('no email = no contact info = review', () => {
  assert.equal(route({ email: null }).status, 'NEEDS_REVIEW');
});

test('failed enrichment with nothing verified goes to review and says why', () => {
  const r = route({}, { domain_valid: false, website_live: false, website_status_code: null, enrichment_errors: ['NXDOMAIN'] });
  assert.equal(r.status, 'NEEDS_REVIEW');
  assert.match(r.reason, /enrichment failed/);
});

test('unknown intent with nothing actionable is rejected', () => {
  const r = route({ intent: 'UNKNOWN', email: null, company_name: null, company_domain: null, confidence_score: 0.3 });
  assert.equal(r.status, 'REJECTED');
});

test('LLM fallback always lands in review, never auto-qualified', () => {
  assert.equal(route({}, {}, { method: 'fallback' }).status, 'NEEDS_REVIEW');
});

test('gibberish pre-filter', () => {
  assert.equal(looksLikeGibberish('asdfgh jklqwrt'), true);
  assert.equal(looksLikeGibberish('🙂🙂🙂'), true);
  assert.equal(looksLikeGibberish('BUY CHEAP FOLLOWERS NOW CLICK HERE!!!'), false); // spam is the LLM's call, not gibberish
  assert.equal(looksLikeGibberish('need help, mail me x@acme.io'), false);
  assert.equal(looksLikeGibberish('हमें एक चैटबॉट चाहिए'), false);
});
