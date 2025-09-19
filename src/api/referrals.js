/**
 * REFERRALS API CLIENT
 * --------------------
 * Responsibility:
 *   • Build a query string with the fields the API supports
 *   • Call https://api.libaspace.com/api/referrals
 *   • Return { items, pages, url, status }
 *
 * CLI sanity checks:
 *   node src/api/referrals.js '{"keyWord":"software engineer","location":"bay area","countryCode":"US","pageSize":3}'
 *
 * Env:
 *   REFERRALS_URL=https://api.libaspace.com/api/referrals
 *   LOG_HTTP=1         # optional; logs each GET with timing to STDERR
 *   ACCEPT_LANG=en-US  # optional; override Accept-Language (default en-US,en;q=0.9)
 */

const axios = require('axios');

const REFERRALS_URL =
  process.env.REFERRALS_URL || 'https://api.libaspace.com/api/referrals';

const DEFAULTS = {
  pageNumber: 1,
  pageSize: 3,
};

const LOG_HTTP     = process.env.LOG_HTTP === '1';
const ACCEPT_LANG  = process.env.ACCEPT_LANG || 'en-US,en;q=0.9';

// --- Light normalization (keeps LLM flexible; tidies common cases) --------
function normalizeKeyWord(s) {
  if (!s) return s;
  let out = String(s).trim();
  // Drop trailing generic words that hurt matching
  out = out.replace(/\b(jobs?|roles?|openings?|positions?)\b$/i, '').trim();
  // Collapse multiple spaces
  out = out.replace(/\s+/g, ' ');
  return out;
}

function normalizeLocation(s) {
  if (!s) return s;
  const t = String(s).trim().toLowerCase();
  if (t === 'bay area') return 'San Francisco Bay Area, CA';
  if (t === 'sf')       return 'San Francisco, CA';
  if (t === 'nyc')      return 'New York, NY';
  return s;
}

// --- Build URLSearchParams with only supported fields ---------------------
function buildQuery(params = {}) {
  const p = { ...DEFAULTS, ...params };
  const q = new URLSearchParams();

  // Strings
  const keyWord     = normalizeKeyWord(p.keyWord);
  const countryCode = p.countryCode && String(p.countryCode).toUpperCase();
  const location    = normalizeLocation(p.location);

  if (keyWord)     q.set('keyWord', keyWord);
  if (countryCode) q.set('countryCode', countryCode);
  if (location)    q.set('location', location);

  // Integers/enums
  const type = Number(p.type);
  if (type === 1 || type === 2) q.set('type', String(type));

  const hasReferral = Number(p.hasReferral);
  if (hasReferral === 0 || hasReferral === 1) q.set('hasReferral', String(hasReferral));

  const hasSponsorship = Number(p.hasSponsorship);
  if (hasSponsorship === 0 || hasSponsorship === 1) q.set('hasSponsorship', String(hasSponsorship));

  // Booleans (API only supports true; false should be omitted)
  if (p.remoteOnly === true) q.set('remoteOnly', 'true');

  // Experience range
  const minY = Number(p.minExperienceYear);
  const maxY = Number(p.maxExperienceYear);
  if (Number.isFinite(minY)) q.set('minExperienceYear', String(minY));
  if (Number.isFinite(maxY)) q.set('maxExperienceYear', String(maxY));

  // Pagination
  const pageNumber = Number(p.pageNumber) || DEFAULTS.pageNumber;
  const pageSize   = Number(p.pageSize)   || DEFAULTS.pageSize;
  q.set('pageNumber', String(pageNumber));
  q.set('pageSize',   String(pageSize));

  return q;
}

// --- Core fetch (robust) ---------------------------------------------------
async function searchReferrals(params) {
  const query = buildQuery(params);
  const url   = `${REFERRALS_URL}?${query.toString()}`;

  const t0 = Date.now();
  const res = await axios.get(url, {
    timeout: 15000,
    headers: {
      // Some APIs prefer a browser-y UA
      'User-Agent': 'Mozilla/5.0 (JobnovaBot/1.0; +https://wwebjs.dev)',
      // Request JSON
      'Accept': 'application/json, text/plain, */*',
      // Force English (so postedTime is "hours ago" etc.)
      'Accept-Language': ACCEPT_LANG,
      // Try to avoid stale caches (if any middleboxes exist)
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
    },
    // Let us inspect non-2xx responses
    validateStatus: () => true,
  });
  const ms = Date.now() - t0;
  if (LOG_HTTP) {
    console.error(`[http] GET ${url} → ${res.status} in ${ms}ms`);
  }

  let body = res.data;

  // If server replied with text instead of JSON, try to parse it
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (_) { /* keep as string */ }
  }

  // Accept multiple success shapes:
  //  A) { code: 200, data: { referrals: [...] } }
  //  B) { data: { referrals: [...] } }
  //  C) { referrals: [...] }
  const isObject   = body && typeof body === 'object';
  const listA      = isObject && body?.data?.referrals;
  const listB      = isObject && body?.referrals;
  const referrals  = Array.isArray(listA) ? listA : (Array.isArray(listB) ? listB : null);
  const looksOK    = res.status === 200 && referrals && Array.isArray(referrals);

  if (looksOK) {
    const pages = (body?.data && body.data.pages) ? body.data.pages : {};
    return { items: referrals, pages, url, status: res.status };
  }

  // Not an expected shape — short diagnostic snippet
  const snippet = typeof body === 'string'
    ? body.slice(0, 200).replace(/\s+/g, ' ')
    : JSON.stringify(body ?? {}, null, 2).slice(0, 200);

  throw new Error(`Unexpected API response (HTTP ${res.status}). ${snippet}`);
}

// --- Pretty print for quick CLI inspection --------------------------------
function preview(items) {
  if (!Array.isArray(items) || items.length === 0) return 'No results.';
  const lines = items.map((it, i) => {
    const company = it?.name || '(company)';
    const title   = it?.position || '(position)';
    const where   = it?.location || it?.countryCode || '';
    const link    = it?.link ? ` | ${it.link}` : '';
    return `• ${i + 1}. ${title} — ${company}${where ? ' | ' + where : ''}${link}`;
  });
  return lines.join('\n');
}

// --- Exports ---------------------------------------------------------------
module.exports = {
  searchReferrals,
  buildQuery,
  normalizeKeyWord,
  normalizeLocation,
};

// --- CLI runner (so you can test this file directly) ----------------------
if (require.main === module) {
  (async () => {
    try {
      const arg = process.argv[2];
      if (!arg) {
        console.error(
          'Usage:\n  node src/api/referrals.js \'{"keyWord":"software engineer","location":"bay area","countryCode":"US","pageSize":3}\''
        );
        process.exit(1);
      }
      let params;
      try { params = JSON.parse(arg); }
      catch {
        console.error('Invalid JSON. Wrap it in single quotes. Example shown above.');
        process.exit(1);
      }

      const { items, pages, url } = await searchReferrals(params);
      console.log(`Fetched ${items.length} job(s) from:\n${url}\n`);
      console.log(preview(items));
      // For raw JSON (debug):  console.log(JSON.stringify({ items, pages }, null, 2));
    } catch (err) {
      console.error('Referrals error:', err.message || err);
      process.exit(2);
    }
  })();
}
