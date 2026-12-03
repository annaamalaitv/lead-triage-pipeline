import { z } from 'zod';

export const INTENTS = ['SALES', 'PARTNERSHIP', 'SUPPORT', 'SPAM', 'UNKNOWN'];
export const URGENCIES = ['HIGH', 'MEDIUM', 'LOW'];
export const SOURCES = ['email', 'form', 'dm', 'transcript'];
export const TRACKED_FIELDS = ['contact_name', 'email', 'company_name', 'company_domain', 'budget'];

// Models love returning "" or "N/A" instead of null. Treat all of those as missing.
const nullableText = z.preprocess((v) => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t || /^(n\/?a|null|none|unknown|not provided|-)$/i.test(t)) return null;
  return t;
}, z.string().max(300).nullable());

const upperEnum = (values, fallback) =>
  z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
    z.enum(values).catch(fallback)
  );

// What we accept back from the LLM. Strict on types, forgiving on casing.
export const llmExtractionSchema = z.object({
  contact_name: nullableText,
  email: nullableText,
  company_name: nullableText,
  company_domain: nullableText,
  intent: upperEnum(INTENTS, 'UNKNOWN'),
  urgency: upperEnum(URGENCIES, 'LOW'),
  budget: nullableText,
  summary: z.string().trim().min(1).max(600),
  confidence_score: z.coerce.number().min(0).max(1),
});

// Ingest payload from the webhook / UI form.
export const ingestSchema = z.object({
  source: z.string().trim().toLowerCase().max(40).optional(),
  raw_text: z.string({
    required_error: 'raw_text is required',
    invalid_type_error: 'raw_text must be a string',
  }).refine((s) => s.trim().length > 0, 'raw_text must not be empty'),
  external_id: z.union([z.string().max(200), z.number()]).optional().nullable(),
});

// Fields a reviewer is allowed to edit by hand.
export const reviewEditSchema = z.object({
  contact_name: nullableText.optional(),
  email: nullableText.optional(),
  company_name: nullableText.optional(),
  company_domain: nullableText.optional(),
  intent: z.enum(INTENTS).optional(),
  urgency: z.enum(URGENCIES).optional(),
  budget: nullableText.optional(),
  summary: z.string().trim().max(600).optional(),
}).strict();

export function computeMissing(extracted) {
  return TRACKED_FIELDS.filter((f) => !extracted[f]);
}
