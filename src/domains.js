// Consumer mailbox providers. A lead from one of these can still be real,
// it just can't be auto-qualified on email alone.
export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.co.uk', 'ymail.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
  'aol.com', 'proton.me', 'protonmail.com', 'zoho.com', 'zohomail.in', 'gmx.com', 'gmx.de',
  'mail.com', 'yandex.com', 'yandex.ru', 'rediffmail.com', 'tutanota.com', 'fastmail.com',
  'hey.com', 'qq.com', '163.com', '126.com',
]);

export function isFreeEmailDomain(domain) {
  return FREE_EMAIL_DOMAINS.has(String(domain || '').toLowerCase());
}

// Hostname check only (no IP literals, no single-label names like "localhost").
const DOMAIN_RE = /^(?=.{4,253}$)(?!-)(?:[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

export function normalizeDomain(input) {
  if (!input || typeof input !== 'string') return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z]+:\/\//, '');      // scheme
  d = d.replace(/^[^@/]*@/, '');           // user@ (email or creds)
  d = d.split(/[/?#:]/)[0];                // path, query, port
  d = d.replace(/^www\./, '').replace(/\.$/, '');
  return DOMAIN_RE.test(d) ? d : null;
}

const EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,63}$/i;

export function normalizeEmail(input) {
  if (!input || typeof input !== 'string') return null;
  const e = input.trim().toLowerCase().replace(/^mailto:/, '');
  return EMAIL_RE.test(e) ? e : null;
}

export function emailDomain(email) {
  return email ? email.split('@')[1] : null;
}
