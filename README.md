# Lead Triage Pipeline

Takes messy inbound leads (emails, DMs, form dumps, call transcripts), pulls structured fields out with an LLM, checks them against live DNS and the company's website, and routes each lead with plain deterministic rules to **AUTO_QUALIFIED**, **NEEDS_REVIEW** or **REJECTED**. Qualified or manually approved leads are POSTed to a webhook you configure.

- **Live app:** https://lead-triage-plf5.onrender.com
- **Ingest endpoint:** `POST https://lead-triage-plf5.onrender.com/api/ingest`
- Design notes: [DECISIONS.md](DECISIONS.md) · Full walkthrough: [PIPELINE.md](PIPELINE.md)

> Free tier: the first request after ~15 min idle takes about 30–50 s while Render wakes the service. Hit `/api/health` first if you're scripting.

## Try it

```bash
curl -X POST https://lead-triage-plf5.onrender.com/api/ingest \
  -H "Content-Type: application/json" \
  -d '{"source":"email","raw_text":"Hey team, I am Rohan from Acme Logistics (rohan@acmelogistics.io). Looking to automate our invoice processing ASAP. Budget around $8k, need something live next month."}'
```

Returns `201` with the lead, or `200` with `"duplicate": true` if that exact text (ignoring case and whitespace) was already ingested. Returns `400` with `{"error": "...", "field": "raw_text"}` if `raw_text` is missing, empty or not a string.

Bad-input examples:

```bash
curl -X POST https://lead-triage-plf5.onrender.com/api/ingest -H "Content-Type: application/json" -d '{"source":"email"}'
curl -X POST https://lead-triage-plf5.onrender.com/api/ingest -H "Content-Type: application/json" -d '{"raw_text": 42}'
```

Bulk upload is in the UI (the **Bulk CSV** tab). A sample file with deliberately broken rows is at [`samples/sample_leads.csv`](samples/sample_leads.csv). You can also upload with curl:

```bash
curl -F "file=@samples/sample_leads.csv" https://lead-triage-plf5.onrender.com/api/batches
# then poll: curl https://lead-triage-plf5.onrender.com/api/batches/<batch_id>
```

## API

| Method | Path | What it does |
|---|---|---|
| POST | `/api/ingest` | Ingest one lead `{source, raw_text, external_id?}` |
| POST | `/api/batches` | Multipart CSV upload (`file`), returns `202 {batch_id}` |
| GET | `/api/batches/:id` | Per-row progress and results |
| GET | `/api/leads?status=all\|auto_qualified\|needs_review\|approved\|rejected&q=` | Dashboard list + counts |
| GET | `/api/leads/:id` | Lead with full trace and webhook deliveries |
| PATCH | `/api/leads/:id` | Reviewer edits extracted fields (NEEDS_REVIEW only) |
| POST | `/api/leads/:id/approve` | → APPROVED and fires the webhook |
| POST | `/api/leads/:id/reject` | → REJECTED |
| POST | `/api/leads/:id/retry-webhook` | Re-send to the webhook |
| GET | `/api/leads/export.csv?status=&q=` | CSV of the current filtered view |
| GET/PUT | `/api/settings` | Outbound webhook URL |
| GET | `/api/health` | Liveness, and whether the LLM key / real DB are configured |

## Stack

- **Node 20 + Express.** One service serves both the API and the static dashboard, which means one deploy and no CORS setup between frontend and backend.
- **Groq** (`openai/gpt-oss-120b`, JSON mode) for extraction. If the configured model is retired, the client picks the best available one from Groq's model list (see `/api/health`). Any OpenAI-compatible endpoint works via `LLM_BASE_URL`.
- **Zod** validates every model response.
- **PostgreSQL** (Render free Postgres, provisioned by the blueprint) for leads, webhook deliveries, batches and settings. With no `DATABASE_URL` it falls back to `pg-mem`, an in-process Postgres emulator, so it runs locally with zero setup.
- **Vanilla JS** dashboard with no build step.
- Hosted on **Render**: free web service + free Postgres, both from `render.yaml`.

## Run locally

```bash
npm install
cp .env.example .env   # add GROQ_API_KEY; DATABASE_URL optional
npm start              # http://localhost:3000
npm test
```

Without `GROQ_API_KEY` the app still runs, but every lead goes through the regex fallback and lands in NEEDS_REVIEW. The header badge shows when that's happening.

## Deploy (Render)

1. Create a free API key at [console.groq.com](https://console.groq.com/keys).
2. On Render: **New → Blueprint**, then either connect GitHub or paste this repo's public URL. It reads `render.yaml`, which creates the web service and a free Postgres and wires `DATABASE_URL` automatically.
3. Paste `GROQ_API_KEY` when asked and deploy. Tables are created on first boot.
4. Connected as a public URL, the repo won't auto-deploy: use **Manual Deploy → Deploy latest commit** after pushing.

Render's free Postgres expires after 30 days. For anything longer, use Neon: delete the `databases` block and set `DATABASE_URL` yourself.
