import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLeadCsv, runWithConcurrency, CsvError } from '../src/batch.js';
import { isPrivateAddress, checkOutboundUrl } from '../src/netguard.js';
import { normalizeDomain } from '../src/domains.js';
import { toCsv } from '../src/csv.js';
import { contentHash } from '../src/pipeline.js';

const csv = (s) => Buffer.from(s, 'utf8');

test('CSV: headers are case/space-insensitive and BOM is stripped', () => {
  const { rows } = parseLeadCsv(csv('﻿ Source , RAW_TEXT \nemail,hello there friend\n'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].error, null);
});

test('CSV: missing required header rejects the whole file', () => {
  assert.throws(() => parseLeadCsv(csv('source,text\nemail,hi\n')), CsvError);
});

test('CSV: empty and short rows become row errors, good rows survive', () => {
  const { rows } = parseLeadCsv(csv('source,raw_text,external_id\nemail,good row here,a\nform,,b\ndm\nemail,"another, good one",c\n'));
  assert.deepEqual(rows.map((r) => Boolean(r.error)), [false, true, true, false]);
  assert.equal(rows[3].raw_text, 'another, good one');
});

test('CSV: binary junk is refused', () => {
  assert.throws(() => parseLeadCsv(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])), CsvError);
});

test('concurrency helper never exceeds the limit', async () => {
  let inFlight = 0;
  let peak = 0;
  await runWithConcurrency([...Array(12).keys()], 3, async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
  });
  assert.equal(peak, 3);
});

test('private address detection, incl. IPv4 public addresses not being blocked', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.10', '169.254.169.254', '::1', 'fe80::1', '::ffff:10.0.0.1', '0.0.0.0']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  // Regression: a ::ffff:0:0/96 rule in BlockList used to match every IPv4 address.
  for (const ip of ['8.8.8.8', '54.243.117.197', '2606:4700::1']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('outbound webhook URL checks', () => {
  assert.equal(checkOutboundUrl('https://webhook.site/abc'), null);
  assert.ok(checkOutboundUrl('file:///etc/passwd'));
  assert.ok(checkOutboundUrl('http://127.0.0.1/hook'));
  assert.ok(checkOutboundUrl('http://localhost:3000/hook'));
  assert.ok(checkOutboundUrl('https://user:pw@example.com/'));
});

test('domain normalisation', () => {
  assert.equal(normalizeDomain('https://www.Acme.io/pricing?x=1'), 'acme.io');
  assert.equal(normalizeDomain('rohan@acmelogistics.io'), 'acmelogistics.io');
  assert.equal(normalizeDomain('localhost'), null);
  assert.equal(normalizeDomain('10.0.0.1'), null);
});

test('CSV export escapes quotes and blocks formula injection', () => {
  const out = toCsv([{ a: '=1+1', b: 'say "hi", ok' }], ['a', 'b']);
  assert.equal(out.split('\r\n')[1], `'=1+1,"say ""hi"", ok"`);
});

test('dedup hash ignores case and whitespace differences', () => {
  assert.equal(contentHash('Hello   World\n'), contentHash('hello world'));
  assert.notEqual(contentHash('hello world'), contentHash('hello world!'));
});
