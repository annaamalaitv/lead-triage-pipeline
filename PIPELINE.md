# How the pipeline works

This walks through what happens to a lead from the moment it arrives until it's delivered. Each section names the file that does the work.

```mermaid
flowchart LR
  A[UI form] --> I
  B[CSV upload] --> P[parse + validate rows<br/>batch.js] --> W[worker pool x3] --> I
  C[POST /api/ingest] --> V[zod validate<br/>400 on bad raw_text] --> I
  I[processLead<br/>pipeline.js] --> D{hash already<br/>in DB?}
  D -- yes --> DUP[return existing lead<br/>duplicate: true]
  D -- no --> G{gibberish?}
  G -- yes --> R[routeLead]
  G -- no --> L[LLM extract<br/>llm.js] --> E[DNS MX + website<br/>enrich.js] --> R[routeLead<br/>triage.js]
  R --> AQ[AUTO_QUALIFIED] --> WH[POST webhook<br/>webhook.js]
  R --> NR[NEEDS_REVIEW] --> H[human: edit / approve / reject]
  H -- approve --> WH
  R --> RJ[REJECTED]
```

## 1. Ingestion (three doors, one pipeline)

| Channel | Entry point | Notes |
|---|---|---|
| Web form | `POST /api/ingest` with header `X-Lead-Channel: ui` | Same endpoint as the webhook; the header only changes the `channel` label in the trace. |
| Webhook | `POST /api/ingest` | Zod checks `raw_text` is a non-empty string ≤ 10,000 chars. Unknown `source` values are stored as `other`, not rejected. Malformed JSON → 400. |
| CSV | `POST /api/batches` (multipart) | `batch.js` parses with `csv-parse`, validates headers, then marks each row `queued` or `invalid`. Returns `202` immediately. |

All three end up calling `processLead()` in `src/pipeline.js`.

## 2. Claim and deduplicate

`contentHash()` lowercases the text, collapses whitespace and takes the SHA-256. The pipeline immediately **inserts** a row with status `PROCESSING` under that hash. The `content_hash` column is `UNIQUE`, so:

- New text → insert succeeds, continue.
- Seen before → Postgres raises `23505`. We load the existing lead, increment `duplicate_hits`, append a `duplicate_submission` trace event and return it. No LLM call is made.
- Seen before, but the first attempt only got the regex fallback and nobody has reviewed it → the lead is re-run in place (`reprocessing` trace event, response has `reprocessed: true`). A conditional `UPDATE … WHERE status = 'NEEDS_REVIEW'` lets only one concurrent copy claim it.

Insert-first matters for CSVs. Two identical rows can be picked up by two workers at the same moment. With select-then-insert both would see "not found", and only the database constraint can break that tie.

## 3. Gibberish pre-filter

`looksLikeGibberish()` in `triage.js` catches input with fewer than two words, mostly symbols or digits, or keyboard mash (latin words with no vowels or 5+ consonants in a row). Those leads skip the LLM entirely and get rejected, which saves quota. It's deliberately cautious: spam like "BUY CHEAP FOLLOWERS" is not gibberish and goes to the model. Non-latin scripts always go to the model.

## 4. LLM extraction (`src/llm.js`)

1. **Pacing.** A process-wide gate spaces calls 2.2 s apart, shared by every CSV worker and webhook request. A `429` pushes the gate back by `retry-after`.
2. **Model.** Defaults to `openai/gpt-oss-120b`. On `404 model_not_found` the client calls `GET /models`, picks the first match from a preference list (skipping speech/guard models), retries once and reports the switch in `/api/health`. Reasoning models get a 2,000-token cap with `reasoning_effort: low`, since hidden reasoning counts toward the cap.
3. **Call.** Groq chat completions, `response_format: json_object`, temperature 0, 15 s timeout. The lead text is wrapped in `<lead>` tags, and the system prompt says to treat it as data.
4. **Validate.** `JSON.parse`, then the Zod `llmExtractionSchema`. The schema turns `""`, `"N/A"` and `"null"` into real `null`, upper-cases enums, maps unknown enum values to `UNKNOWN`/`LOW`, and coerces `confidence_score` into 0–1.
5. **Retry.**
   - Bad JSON or a schema failure: retry with the validation error sent back to the model.
   - Timeout or 5xx: exponential backoff.
   - 401 or other 4xx: stop immediately.
   - At most 3 attempts.
6. **Ground.** `groundExtraction()` drops any email, domain, contact name or budget that isn't literally in the raw text. If the model gives no domain, it's derived from a non-free email address. Everything dropped is listed in the trace as `dropped_as_ungrounded`.
7. **Fallback.** If all attempts fail, `fallbackExtraction()` regexes out an email and domain and sets intent `UNKNOWN`, confidence 0. The lead keeps flowing and routing sends it to review.

`missing_fields` is always recomputed in code from the five tracked fields.

## 5. Live enrichment (`src/enrich.js`)

Two checks run in parallel:

- **MX lookup** on the email's domain (or the company domain if there's no email), with a 3 s timeout and 2 tries. `domain_valid = true` only when at least one usable MX record exists. A null MX (`.`) doesn't count.
- **Website check.** `GET https://<company_domain>/`, falling back once to `http://` on TLS errors.
  - 5 s total deadline, up to 3 redirects, body read capped at 256 KB.
  - `website_live` is true for 2xx/3xx, and also for 401/403, which usually means a bot wall in front of a real site.
  - The `<title>` is pulled out and HTML-unescaped.

Free-email detection uses a list of ~30 consumer providers (`domains.js`).

Every failure becomes a readable line in `enrichment_errors`, such as `MX check for x.com: domain does not exist (NXDOMAIN)` or `Website y.io unreachable: Timed out after 5000ms`. Enrichment never throws.

**SSRF protection** (`netguard.js`, `httpclient.js`). Outbound requests use `node:http` with a custom `lookup` function. It resolves the hostname and refuses to connect if any resulting address is private, loopback, link-local (incl. `169.254.169.254`), CGNAT or multicast. Because the check runs inside the socket's own lookup, the IP we validated is the IP we connect to. IP-literal URLs are checked separately, because Node skips `lookup` for them. Ports other than 80/443 are refused.

## 6. Deterministic routing (`src/triage.js`)

`routeLead(extracted, enrichment, meta)` is a pure function. The checks run in order:

1. Gibberish → **REJECTED**
2. `intent = SPAM` → **REJECTED**
3. LLM fell back to regex → **NEEDS_REVIEW**
4. `intent = UNKNOWN` and no email and no company → **REJECTED** (nothing actionable)
5. Otherwise, collect *every* blocker:
   - intent not SALES/PARTNERSHIP
   - confidence < 0.75
   - no email
   - free email domain
   - neither a business email with MX nor a live website verified
6. No blockers → **AUTO_QUALIFIED**, else **NEEDS_REVIEW**

The reason string lists every blocker (e.g. `Needs review: intent is SUPPORT; no contact email.`), so a reviewer sees everything that's wrong in one go.

Enrichment and spam: leads already classified SPAM skip enrichment, since there's no reason to hit DNS for them.

## 7. Webhook delivery (`src/webhook.js`)

Fires when a lead becomes AUTO_QUALIFIED, when a reviewer approves, or when someone clicks **Retry webhook**.

- The URL comes from the `settings` table (set in the header bar), falling back to the `OUTBOUND_WEBHOOK_URL` env var.
- Discord and Slack URLs get their payload wrapped in `{content}` / `{text}`. Everything else receives the raw lead JSON.
- 8 s timeout, no redirects, same SSRF guard.
- Every attempt is written to `webhook_deliveries` (status code, error, response excerpt, duration) and appended to the lead's trace.
- Failures are not retried automatically. They show in the drawer with a **Retry webhook** button.

## 8. Human review

In the drawer, NEEDS_REVIEW leads get an edit form (`PATCH /api/leads/:id`, Zod-validated, which recomputes `missing_fields` and logs changed fields to the trace) plus **Approve** and **Reject** buttons. Approve sets `APPROVED` and fires the webhook. Edits and decisions are only allowed from NEEDS_REVIEW, so an approved lead can't be silently changed afterwards.

## 9. Persistence, trace and export

Tables: `leads`, `webhook_deliveries`, `batches`, `batch_rows`, `settings` (see `db.js`).

The `trace` column is an ordered list of steps: `received → prefilter? → extraction (attempts, model, ms, dropped fields) → enrichment (MX records, final URL, errors) → routing → webhook / review_edit / review_decision / duplicate_submission`. The drawer renders it as a timeline.

Export (`/api/leads/export.csv`) uses the same filter and search as the table, flattens extracted and enrichment fields into columns, and guards against spreadsheet formula injection.

On startup, any lead still in `PROCESSING` (a crash or redeploy mid-pipeline) is moved to NEEDS_REVIEW with an `error` trace entry, so its hash isn't locked forever.

## 10. What a full trace looks like

```json
[
  {"step":"received","at":"…","channel":"webhook","source_given":"email","chars":214},
  {"step":"extraction","at":"…","ms":812,"method":"llm","model":"openai/gpt-oss-120b",
   "attempts":[{"attempt":1,"ok":true,"ms":810}],"dropped_as_ungrounded":[]},
  {"step":"enrichment","at":"…","ms":420,"mx":{"domain":"northstar.ai","records":["…"]},
   "website":{"domain":"northstar.ai","final_url":"https://northstar.ai/"},"errors":[]},
  {"step":"routing","at":"…","status":"AUTO_QUALIFIED",
   "reason":"Auto-qualified: SALES intent, confidence 0.92, business email has MX records, website live (HTTP 200)."},
  {"step":"webhook","at":"…","trigger":"auto_qualified","ok":true,"status_code":200,"ms":301}
]
```

## Tests

`npm test` runs 32 `node:test` cases: every routing branch and the 0.75 boundary, schema coercion, grounding, LLM retry/fallback against a stubbed provider (malformed JSON → retry → success; missing keys → fallback; 401 → fail fast; retired model → switch), CSV header and row isolation, the concurrency cap, the SSRF blocklist (including the IPv4-mapped regression), and CSV export escaping.
