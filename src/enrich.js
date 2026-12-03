import { Resolver } from 'node:dns/promises';
import { config } from './config.js';
import { emailDomain, isFreeEmailDomain, normalizeDomain } from './domains.js';
import { safeRequest } from './httpclient.js';

const resolver = new Resolver({ timeout: config.enrichment.dnsTimeoutMs, tries: 2 });

const DNS_MESSAGES = {
  ENOTFOUND: 'domain does not exist (NXDOMAIN)',
  ENODATA: 'no MX records',
  ETIMEOUT: 'DNS lookup timed out',
  ESERVFAIL: 'DNS server failure',
  ECONNREFUSED: 'DNS server refused connection',
};

async function checkMx(domain) {
  try {
    const records = await resolver.resolveMx(domain);
    const usable = records.filter((r) => r.exchange && r.exchange !== '.'); // "." = null MX, accepts no mail
    return { ok: usable.length > 0, records: usable.map((r) => r.exchange).slice(0, 3) };
  } catch (err) {
    return { ok: false, error: DNS_MESSAGES[err.code] || `DNS error ${err.code || err.message}` };
  }
}

export function extractTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || '');
  if (!m) return null;
  const t = m[1]
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 200) : null;
}

async function checkWebsite(domain) {
  const opts = {
    timeoutMs: config.enrichment.httpTimeoutMs,
    maxBytes: config.enrichment.maxBodyBytes,
    maxRedirects: config.enrichment.maxRedirects,
  };
  try {
    const res = await safeRequest(`https://${domain}/`, opts);
    return { status: res.status, title: extractTitle(res.body), finalUrl: res.finalUrl };
  } catch (httpsErr) {
    // Plenty of small-business sites still don't do TLS properly. One plain-http try.
    if (/Blocked|Timed out/.test(httpsErr.message)) throw httpsErr;
    const res = await safeRequest(`http://${domain}/`, opts);
    return { status: res.status, title: extractTitle(res.body), finalUrl: res.finalUrl, note: `https failed: ${httpsErr.code || httpsErr.message}` };
  }
}

/**
 * Live enrichment. Never throws - every failure becomes an entry in enrichment_errors.
 */
export async function enrichLead(extracted) {
  const errors = [];
  const detail = {};
  const mailDomain = emailDomain(extracted.email);
  const isFree = mailDomain ? isFreeEmailDomain(mailDomain) : false;

  // Domain we check MX for: the email's domain, or the company domain when no email was given.
  const dnsDomain = mailDomain || normalizeDomain(extracted.company_domain);
  // Domain we try to load as a website: company domain, else a business email's domain.
  const siteDomain = normalizeDomain(extracted.company_domain) || (mailDomain && !isFree ? mailDomain : null);

  const [mx, site] = await Promise.all([
    dnsDomain ? checkMx(dnsDomain) : Promise.resolve(null),
    siteDomain
      ? checkWebsite(siteDomain).then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: e.code ? `${e.code}: ${e.message}` : e.message }))
      : Promise.resolve(null),
  ]);

  let domainValid = false;
  if (!dnsDomain) {
    errors.push('No email or company domain to verify');
  } else if (mx.ok) {
    domainValid = true;
    detail.mx = { domain: dnsDomain, records: mx.records };
  } else {
    errors.push(`MX check for ${dnsDomain}: ${mx.error || 'no usable MX records'}`);
  }

  let websiteLive = false;
  let statusCode = null;
  let title = null;
  if (!siteDomain) {
    if (!isFree || extracted.company_domain) errors.push('No company website to check');
  } else if (site.ok) {
    statusCode = site.status;
    title = site.title;
    // 2xx/3xx = up. 401/403 often means a WAF blocking bots, but the site exists.
    websiteLive = (statusCode >= 200 && statusCode < 400) || statusCode === 401 || statusCode === 403;
    if (!websiteLive) errors.push(`Website ${siteDomain} returned HTTP ${statusCode}`);
    detail.website = { domain: siteDomain, final_url: site.finalUrl, note: site.note };
  } else {
    errors.push(`Website ${siteDomain} unreachable: ${site.error}`);
  }

  return {
    enrichment: {
      domain_valid: domainValid,
      is_free_email: isFree,
      website_live: websiteLive,
      website_status_code: statusCode,
      website_title: title,
      enrichment_errors: errors,
    },
    detail,
  };
}
