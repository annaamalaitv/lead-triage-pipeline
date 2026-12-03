import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { config } from './config.js';
import { query } from './db.js';
import { processLead } from './pipeline.js';

export class CsvError extends Error {}

/**
 * Parse and validate a CSV buffer. Header problems or an unparseable file throw
 * CsvError (whole upload rejected with 400). Row-level problems are returned per row.
 */
export function parseLeadCsv(buffer) {
  const text = buffer.toString('utf8');
  if (!text.trim()) throw new CsvError('File is empty');
  if (text.includes('\u0000')) throw new CsvError('File looks binary, expected a UTF-8 CSV');

  let records;
  const skipped = [];
  try {
    records = parse(text, {
      bom: true,
      relax_column_count: true,   // short/long rows become row errors, not a crash
      skip_empty_lines: true,
      skip_records_with_error: true,
      trim: false,
      on_skip: (err) => skipped.push({ line: err?.lines, error: err?.message }),
    });
  } catch (err) {
    throw new CsvError(`Could not parse CSV: ${err.message}`);
  }
  if (records.length === 0) throw new CsvError('No rows found');

  const header = records[0].map((h) => String(h).trim().toLowerCase().replace(/^"|"$/g, ''));
  const idx = {
    source: header.indexOf('source'),
    raw_text: header.indexOf('raw_text'),
    external_id: header.indexOf('external_id'),
  };
  const missing = ['source', 'raw_text'].filter((k) => idx[k] === -1);
  if (missing.length) {
    throw new CsvError(`Missing required column(s): ${missing.join(', ')}. Found: ${header.join(', ') || '(none)'}`);
  }

  const dataRows = records.slice(1);
  if (dataRows.length > config.batch.maxRows) {
    throw new CsvError(`Too many rows (${dataRows.length}). Max is ${config.batch.maxRows} per upload.`);
  }

  const rows = dataRows.map((cells, i) => {
    const row_num = i + 1;
    const get = (k) => (idx[k] >= 0 && idx[k] < cells.length ? String(cells[idx[k]] ?? '') : undefined);
    const raw = get('raw_text');
    const external_id = get('external_id')?.trim() || null;
    let error = null;
    if (cells.length < header.length && raw === undefined) error = `Row has ${cells.length} column(s), expected ${header.length}`;
    else if (!raw || !raw.trim()) error = 'raw_text is empty';
    else if (raw.length > config.maxRawTextLength) error = `raw_text longer than ${config.maxRawTextLength} chars`;
    return { row_num, source: get('source')?.trim().toLowerCase() || null, raw_text: raw, external_id, error };
  });

  for (const s of skipped) {
    rows.push({ row_num: rows.length + 1, source: null, raw_text: null, external_id: null, error: `Unparseable line ${s.line}: ${s.error}` });
  }
  return { rows };
}

/** Run fn over items with at most `limit` in flight. */
export async function runWithConcurrency(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export async function createBatch(filename, rows) {
  const id = 'batch_' + crypto.randomBytes(5).toString('hex');
  await query('INSERT INTO batches (id, filename, total, state) VALUES ($1, $2, $3, $4)', [id, filename, rows.length, 'running']);
  for (const r of rows) {
    await query(
      'INSERT INTO batch_rows (batch_id, row_num, external_id, state, error) VALUES ($1, $2, $3, $4, $5)',
      [id, r.row_num, r.external_id, r.error ? 'invalid' : 'queued', r.error]
    );
  }
  return id;
}

/** Background worker for an upload. Each row is isolated: one failure can't stop the rest. */
export async function runBatch(batchId, rows) {
  const valid = rows.filter((r) => !r.error);
  await runWithConcurrency(valid, config.batch.concurrency, async (r) => {
    await query('UPDATE batch_rows SET state = $3 WHERE batch_id = $1 AND row_num = $2', [batchId, r.row_num, 'processing']);
    try {
      const { lead, duplicate } = await processLead({
        source: r.source, rawText: r.raw_text, externalId: r.external_id, channel: 'csv', batchId,
      });
      await query(
        'UPDATE batch_rows SET state = $3, lead_id = $4, lead_status = $5, error = $6 WHERE batch_id = $1 AND row_num = $2',
        [batchId, r.row_num, duplicate ? 'duplicate' : 'done', lead.lead_id, lead.status, duplicate ? 'Same text already ingested' : null]
      );
    } catch (err) {
      console.error('[batch] row failed', batchId, r.row_num, err);
      await query(
        'UPDATE batch_rows SET state = $3, error = $4 WHERE batch_id = $1 AND row_num = $2',
        [batchId, r.row_num, 'failed', err.message.slice(0, 300)]
      );
    }
  });
  await query('UPDATE batches SET state = $2 WHERE id = $1', [batchId, 'complete']);
}

export async function getBatch(id) {
  const { rows: b } = await query('SELECT * FROM batches WHERE id = $1', [id]);
  if (!b[0]) return null;
  const { rows } = await query('SELECT * FROM batch_rows WHERE batch_id = $1 ORDER BY row_num', [id]);
  // Report each lead's *current* status (a duplicate row may have been recorded while
  // the original was still processing, and reviewers can change status afterwards).
  const ids = rows.map((r) => r.lead_id).filter(Boolean);
  if (ids.length) {
    const { rows: leads } = await query('SELECT id, status FROM leads WHERE id = ANY($1)', [ids]);
    const status = Object.fromEntries(leads.map((l) => [l.id, l.status]));
    for (const r of rows) if (r.lead_id) r.lead_status = status[r.lead_id] || r.lead_status;
  }
  const counts = rows.reduce((acc, r) => { acc[r.state] = (acc[r.state] || 0) + 1; return acc; }, {});
  const finished = rows.filter((r) => !['queued', 'processing'].includes(r.state)).length;
  return { batch_id: id, filename: b[0].filename, state: b[0].state, total: b[0].total, finished, counts, rows };
}
