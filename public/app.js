// Dashboard. Plain JS, no build step. Everything that comes from a lead is untrusted,
// so it goes through esc() before touching innerHTML.

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pill = (s) => `<span class="pill ${esc(s)}">${esc(String(s).replace('_', ' '))}</span>`;
const fmtTime = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  let body = null;
  try { body = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

const PRESETS = [
  { source: 'email', text: 'fwd: hi!! got your contact from a friend. we run a 40-person logistics startup called FreightPulse (freightpulse.com) and our ops team is drowning in manual whatsapp orders. can we hop on a call this week? need to fix this before Q1. - Neha, neha@freightpulse.com' },
  { source: 'form', text: 'hey do u guys build custom ai agents? we might need one for our clinic soon, let me know pricing. reach me at doc.rahul99@gmail.com' },
  { source: 'form', text: 'BUY CHEAP FOLLOWERS NOW CLICK HERE!!! limited offer www.best-followers-cheap.biz' },
  { source: 'dm', text: 'looking for help with a billing bug on our account, no email attached' },
];

const state = { filter: 'all', q: '', openId: null };

// ---------- health + settings ----------
async function loadHealth() {
  try {
    const h = await api('/health');
    const bits = [];
    if (!h.llm_configured) bits.push('LLM key missing: using regex fallback');
    if (h.memory_db) bits.push('in-memory DB');
    $('#health').className = 'pill ' + (bits.length ? 'warn' : 'ok');
    $('#health').textContent = bits.length ? bits.join(' · ') : `live · ${h.model}`;
  } catch {
    $('#health').className = 'pill REJECTED';
    $('#health').textContent = 'API unreachable';
  }
}

async function loadSettings() {
  try { $('#webhook-url').value = (await api('/settings')).webhook_url || ''; } catch { /* shown by health */ }
}

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#settings-msg');
  try {
    await api('/settings', { method: 'PUT', body: JSON.stringify({ webhook_url: $('#webhook-url').value.trim() }) });
    msg.className = 'hint'; msg.textContent = 'Saved';
  } catch (err) {
    msg.className = 'hint err'; msg.textContent = err.message;
  }
  setTimeout(() => { msg.textContent = ''; }, 4000);
});

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $('#tab-single').classList.toggle('hidden', t.dataset.tab !== 'single');
  $('#tab-bulk').classList.toggle('hidden', t.dataset.tab !== 'bulk');
}));

// ---------- single lead ----------
document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
  const p = PRESETS[Number(b.dataset.preset)];
  $('#source').value = p.source;
  $('#raw-text').value = p.text;
  $('#raw-text').focus();
}));

$('#single-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#single-submit');
  const msg = $('#single-msg');
  btn.disabled = true;
  msg.className = 'hint';
  msg.textContent = 'Extracting, checking DNS and website… (can take ~10s)';
  $('#single-result').classList.add('hidden');
  try {
    const r = await api('/ingest', {
      method: 'POST',
      headers: { 'X-Lead-Channel': 'ui' },
      body: JSON.stringify({ source: $('#source').value, raw_text: $('#raw-text').value }),
    });
    msg.textContent = '';
    const e2 = r.extracted || {};
    $('#single-result').innerHTML = `
      <div class="row">
        <div>${pill(r.status)} ${r.duplicate ? '<span class="pill duplicate">duplicate, not re-processed</span>' : ''}
          <strong>${esc(e2.contact_name || 'Unknown contact')}</strong>
          <span class="hint">${esc(e2.company_name || e2.company_domain || '')}</span></div>
        <button class="btn" data-open="${esc(r.lead_id)}">Open trace →</button>
      </div>
      <p class="hint" style="margin:8px 0 0">${esc(r.routing_reason)}</p>`;
    $('#single-result').classList.remove('hidden');
    loadLeads();
  } catch (err) {
    msg.className = 'hint err';
    msg.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});
$('#single-result').addEventListener('click', (e) => {
  const id = e.target.closest('[data-open]')?.dataset.open;
  if (id) openLead(id);
});

// ---------- bulk CSV ----------
let batchTimer = null;
$('#bulk-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('#csv-file').files[0];
  const msg = $('#bulk-msg');
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  $('#bulk-submit').disabled = true;
  msg.className = 'hint'; msg.textContent = 'Uploading…';
  try {
    const res = await fetch('/api/batches', { method: 'POST', body: fd });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    msg.textContent = `${body.total} rows accepted${body.invalid ? `, ${body.invalid} invalid` : ''}. Processing…`;
    $('#batch').classList.remove('hidden');
    pollBatch(body.batch_id);
  } catch (err) {
    msg.className = 'hint err'; msg.textContent = err.message;
    $('#bulk-submit').disabled = false;
  }
});

async function pollBatch(id) {
  clearTimeout(batchTimer);
  try {
    const b = await api('/batches/' + id);
    $('#batch-bar').style.width = `${Math.round((b.finished / Math.max(b.total, 1)) * 100)}%`;
    const c = b.counts;
    $('#batch-summary').textContent = `${b.finished}/${b.total} finished · ${c.done || 0} processed · ${c.duplicate || 0} duplicate · ${c.invalid || 0} invalid · ${c.failed || 0} failed`;
    $('#batch-rows').innerHTML = b.rows.map((r) => `
      <tr>
        <td>${r.row_num}</td>
        <td class="mono">${esc(r.external_id || '')}</td>
        <td>${pill(r.state)}</td>
        <td>${r.lead_status ? pill(r.lead_status) : ''}</td>
        <td>${r.lead_id ? `<a href="#" data-open="${esc(r.lead_id)}">${esc(r.lead_id)}</a> ` : ''}<span class="hint">${esc(r.error || '')}</span></td>
      </tr>`).join('');
    loadLeads();
    if (b.state === 'running') batchTimer = setTimeout(() => pollBatch(id), 1500);
    else { $('#bulk-submit').disabled = false; $('#bulk-msg').textContent = 'Batch complete.'; }
  } catch (err) {
    $('#bulk-msg').className = 'hint err';
    $('#bulk-msg').textContent = `Lost track of batch: ${err.message}`;
    $('#bulk-submit').disabled = false;
  }
}
$('#batch-rows').addEventListener('click', (e) => {
  const id = e.target.closest('[data-open]')?.dataset.open;
  if (id) { e.preventDefault(); openLead(id); }
});

// ---------- leads table ----------
const COUNT_KEYS = { auto_qualified: 'AUTO_QUALIFIED', needs_review: 'NEEDS_REVIEW', approved: 'APPROVED', rejected: 'REJECTED' };

async function loadLeads() {
  const qs = new URLSearchParams({ status: state.filter, q: state.q });
  $('#export').href = '/api/leads/export.csv?' + qs;
  let data;
  try {
    data = await api('/leads?' + qs);
  } catch (err) {
    $('#leads-body').innerHTML = `<tr><td colspan="5" class="empty err">${esc(err.message)}</td></tr>`;
    return;
  }
  const total = Object.values(data.counts).reduce((a, b) => a + b, 0);
  document.querySelectorAll('.filter').forEach((f) => {
    const k = f.dataset.filter;
    f.querySelector('span').textContent = k === 'all' ? total : (data.counts[COUNT_KEYS[k]] || 0);
  });
  if (!data.leads.length) {
    $('#leads-body').innerHTML = '<tr><td colspan="5" class="empty">No leads here yet. Paste one above or try a preset.</td></tr>';
    return;
  }
  $('#leads-body').innerHTML = data.leads.map((l) => {
    const e = l.extracted || {};
    return `<tr data-id="${esc(l.lead_id)}">
      <td>${esc(fmtTime(l.created_at))}<div class="sub">${esc(l.channel)} · ${esc(l.source)}</div></td>
      <td><strong>${esc(e.contact_name || '—')}</strong> ${esc(e.company_name ? '· ' + e.company_name : '')}
        <div class="sub">${esc(e.email || 'no email')}</div></td>
      <td>${esc(e.intent || '—')}<div class="sub">${esc(e.urgency || '')}${e.confidence_score != null ? ' · ' + Number(e.confidence_score).toFixed(2) : ''}</div></td>
      <td>${pill(l.status)}${l.duplicate_hits ? `<div class="sub">+${l.duplicate_hits} dup</div>` : ''}</td>
      <td class="why">${esc(l.routing_reason || '')}</td>
    </tr>`;
  }).join('');
}

$('#filters').addEventListener('click', (e) => {
  const b = e.target.closest('.filter');
  if (!b) return;
  state.filter = b.dataset.filter;
  document.querySelectorAll('.filter').forEach((f) => f.classList.toggle('active', f === b));
  loadLeads();
});
let searchTimer;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.q = e.target.value.trim(); loadLeads(); }, 250);
});
$('#refresh').addEventListener('click', loadLeads);
$('#leads-body').addEventListener('click', (e) => {
  const id = e.target.closest('tr[data-id]')?.dataset.id;
  if (id) openLead(id);
});

// ---------- lead drawer ----------
function closeDrawer() {
  $('#drawer').classList.add('hidden');
  $('#scrim').classList.add('hidden');
  state.openId = null;
}
$('#d-close').addEventListener('click', closeDrawer);
$('#scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

const FIELDS = ['contact_name', 'email', 'company_name', 'company_domain', 'budget'];

function renderTrace(trace) {
  return `<ol class="timeline">${trace.map((t) => {
    const { step, at, ...rest } = t;
    const bad = step === 'error' || rest.ok === false;
    const extra = Object.keys(rest).length ? `<pre>${esc(JSON.stringify(rest, null, 2))}</pre>` : '';
    return `<li class="${bad ? 'bad' : ''}"><span class="step">${esc(step)}</span><span class="when">${esc(fmtTime(at))}</span>${extra}</li>`;
  }).join('')}</ol>`;
}

function renderLead(l) {
  const e = l.extracted || {};
  const en = l.enrichment || {};
  const review = l.status === 'NEEDS_REVIEW';
  const deliverable = l.status === 'AUTO_QUALIFIED' || l.status === 'APPROVED';

  $('#d-id').textContent = `${l.lead_id} · ${l.channel} · ${l.source}${l.external_id ? ' · ext ' + l.external_id : ''}`;
  $('#d-title').innerHTML = `${pill(l.status)} ${esc(e.contact_name || 'Unknown contact')}`;

  const editForm = review ? `
    <h3>Review & edit</h3>
    <form id="edit-form" class="edit-grid">
      ${FIELDS.map((f) => `<label>${f}<input name="${f}" value="${esc(e[f] || '')}"></label>`).join('')}
      <label>intent<select name="intent">${['SALES', 'PARTNERSHIP', 'SUPPORT', 'SPAM', 'UNKNOWN'].map((v) => `<option ${e.intent === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>urgency<select name="urgency">${['HIGH', 'MEDIUM', 'LOW'].map((v) => `<option ${e.urgency === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="wide">summary<input name="summary" value="${esc(e.summary || '')}"></label>
      <div class="wide row"><button class="btn" type="submit">Save edits</button><span id="edit-msg" class="hint"></span></div>
    </form>` : '';

  const deliveries = (l.deliveries || []).length
    ? `<div class="table-wrap"><table class="compact"><thead><tr><th>When</th><th>Trigger</th><th>Result</th><th>Detail</th></tr></thead><tbody>
      ${l.deliveries.map((d) => `<tr><td>${esc(fmtTime(d.created_at))}</td><td>${esc(d.trigger)}</td>
        <td>${d.ok ? '<span class="pill ok">' + esc(d.status_code) + '</span>' : '<span class="pill failed">' + esc(d.status_code || 'failed') + '</span>'}</td>
        <td class="hint">${esc(d.error || d.response_excerpt || '')}</td></tr>`).join('')}
      </tbody></table></div>`
    : '<p class="hint">No deliveries yet.</p>';

  $('#d-body').innerHTML = `
    <div class="reason">${esc(l.routing_reason || '')}</div>
    <div class="actions">
      ${review ? '<button class="btn primary" data-act="approve">Approve & send webhook</button><button class="btn danger" data-act="reject">Reject</button>' : ''}
      ${deliverable ? '<button class="btn" data-act="retry-webhook">Retry webhook</button>' : ''}
      <span id="act-msg" class="hint"></span>
    </div>

    <h3>Raw input</h3>
    <pre>${esc(l.raw_text)}</pre>

    ${editForm}

    <h3>Extracted</h3>
    <div class="kv">
      ${FIELDS.map((f) => `<div>${f}</div><div>${esc(e[f] ?? 'null')}</div>`).join('')}
      <div>intent / urgency</div><div>${esc(e.intent)} / ${esc(e.urgency)}</div>
      <div>confidence</div><div>${esc(e.confidence_score)}</div>
      <div>summary</div><div>${esc(e.summary)}</div>
      <div>missing_fields</div><div>${esc((e.missing_fields || []).join(', ') || 'none')}</div>
    </div>

    <h3>Enrichment</h3>
    <div class="kv">
      <div>domain_valid (MX)</div><div>${esc(en.domain_valid)}</div>
      <div>is_free_email</div><div>${esc(en.is_free_email)}</div>
      <div>website_live</div><div>${esc(en.website_live)} ${en.website_status_code ? '(HTTP ' + esc(en.website_status_code) + ')' : ''}</div>
      <div>website_title</div><div>${esc(en.website_title ?? 'null')}</div>
      <div>errors</div><div>${esc((en.enrichment_errors || []).join(' | ') || 'none')}</div>
    </div>

    <h3>Outbound webhook</h3>
    ${deliveries}

    <h3>Pipeline trace</h3>
    ${renderTrace(l.trace || [])}

    <h3>Full JSON</h3>
    <pre>${esc(JSON.stringify({ lead_id: l.lead_id, status: l.status, extracted: l.extracted, enrichment: l.enrichment, routing_reason: l.routing_reason }, null, 2))}</pre>
  `;
}

async function openLead(id) {
  state.openId = id;
  $('#drawer').classList.remove('hidden');
  $('#scrim').classList.remove('hidden');
  $('#d-body').innerHTML = '<p class="hint">Loading…</p>';
  try {
    renderLead(await api('/leads/' + encodeURIComponent(id)));
  } catch (err) {
    $('#d-body').innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
}

$('#d-body').addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act || !state.openId) return;
  if (act === 'reject' && !confirm('Reject this lead?')) return;
  e.target.disabled = true;
  $('#act-msg').textContent = 'Working…';
  try {
    await api(`/leads/${encodeURIComponent(state.openId)}/${act}`, { method: 'POST' });
    await openLead(state.openId);
    loadLeads();
  } catch (err) {
    $('#act-msg').className = 'hint err';
    $('#act-msg').textContent = err.message;
    e.target.disabled = false;
  }
});

$('#d-body').addEventListener('submit', async (e) => {
  if (e.target.id !== 'edit-form') return;
  e.preventDefault();
  const fd = new FormData(e.target);
  const body = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, v.trim() === '' && k !== 'summary' ? null : v.trim()]));
  try {
    await api('/leads/' + encodeURIComponent(state.openId), { method: 'PATCH', body: JSON.stringify(body) });
    await openLead(state.openId);
    loadLeads();
  } catch (err) {
    $('#edit-msg').className = 'hint err';
    $('#edit-msg').textContent = err.message;
  }
});

loadHealth();
loadSettings();
loadLeads();
