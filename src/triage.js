// Deterministic routing. The LLM only supplies inputs; this file decides.
// Every branch returns a reason string that ends up in the audit trace.

export const STATUS = {
  AUTO_QUALIFIED: 'AUTO_QUALIFIED',
  NEEDS_REVIEW: 'NEEDS_REVIEW',
  REJECTED: 'REJECTED',
  APPROVED: 'APPROVED',
  PROCESSING: 'PROCESSING',
};

export const CONFIDENCE_THRESHOLD = 0.75;

/**
 * Cheap pre-filter run before we spend an LLM call. Catches keyboard mash,
 * emoji-only and number-only inputs. Deliberately conservative: anything with
 * a few real words goes to the model.
 */
export function looksLikeGibberish(text) {
  const t = text.trim();
  if (/[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z]{2,}/i.test(t)) return false; // has an email, worth a look
  const words = t.match(/[\p{L}]{2,}/gu) || [];
  if (words.length < 2) return true;
  const letters = (t.match(/\p{L}/gu) || []).length;
  if (letters / t.length < 0.4) return true;
  // Keyboard mash: words with no vowels, or 5+ consonants in a row ("asdfgh", "qwrtzp").
  // Only applied to latin-script words; other scripts go straight to the LLM.
  const latin = words.filter((w) => /^[a-z]+$/i.test(w) && w.length >= 4);
  if (latin.length === 0) return false;
  const junk = latin.filter((w) => !/[aeiouy]/i.test(w) || /[^aeiouy]{5,}/i.test(w)).length;
  return junk / latin.length >= 0.5 && latin.length === words.length;
}

/**
 * @param {object} extracted  validated extraction (spec shape)
 * @param {object} enrichment spec-shaped enrichment
 * @param {object} meta       { method: 'llm'|'fallback', gibberish?: boolean }
 * @returns {{ status: string, reason: string }}
 */
export function routeLead(extracted, enrichment, meta = {}) {
  if (meta.gibberish) {
    return { status: STATUS.REJECTED, reason: 'Rejected: input is gibberish / contains no readable request (pre-filter, no LLM call made).' };
  }
  if (extracted.intent === 'SPAM') {
    return { status: STATUS.REJECTED, reason: 'Rejected: intent classified as SPAM.' };
  }

  const hasContact = Boolean(extracted.email);
  const hasCompany = Boolean(extracted.company_name || extracted.company_domain);

  if (meta.method === 'fallback') {
    return { status: STATUS.NEEDS_REVIEW, reason: 'Needs review: LLM extraction failed, fields came from regex fallback.' };
  }

  if (extracted.intent === 'UNKNOWN' && !hasContact && !hasCompany) {
    return { status: STATUS.REJECTED, reason: 'Rejected: no actionable business request and no contact or company details.' };
  }

  // Collect every reason it can't auto-qualify, so a reviewer sees all of them at once.
  const blockers = [];
  if (!['SALES', 'PARTNERSHIP'].includes(extracted.intent)) blockers.push(`intent is ${extracted.intent}`);
  if (extracted.confidence_score < CONFIDENCE_THRESHOLD) {
    blockers.push(`confidence ${extracted.confidence_score.toFixed(2)} < ${CONFIDENCE_THRESHOLD}`);
  }
  if (!hasContact) blockers.push('no contact email');
  if (enrichment.is_free_email) blockers.push('free/personal email domain');

  const businessEmailVerified = hasContact && enrichment.domain_valid && !enrichment.is_free_email;
  const verified = businessEmailVerified || enrichment.website_live;
  if (!verified) {
    blockers.push(enrichment.enrichment_errors.length
      ? 'could not verify business email or website (enrichment failed)'
      : 'neither business email nor website verified');
  }

  if (blockers.length === 0) {
    const how = [businessEmailVerified && 'business email has MX records', enrichment.website_live && `website live (HTTP ${enrichment.website_status_code})`]
      .filter(Boolean).join(', ');
    return {
      status: STATUS.AUTO_QUALIFIED,
      reason: `Auto-qualified: ${extracted.intent} intent, confidence ${extracted.confidence_score.toFixed(2)}, ${how}.`,
    };
  }
  return { status: STATUS.NEEDS_REVIEW, reason: `Needs review: ${blockers.join('; ')}.` };
}
