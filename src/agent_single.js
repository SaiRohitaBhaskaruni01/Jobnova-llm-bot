/**
 * SINGLE-QUERY LLM AGENT (Ollama 3B by default)
 * ---------------------------------------------
 * Responsibility:
 *   • Take a free-form query (CLI arg)
 *   • Ask a local Ollama model to convert it into strict JSON params
 *   • If not a job query, return a clear JSON error
 *
 * Contract (stdout):
 *   • Print exactly ONE JSON object to STDOUT:
 *       { ok: true,  params: {...} }
 *     or
 *       { ok: false, error: "..." }
 *
 * Notes:
 *   • All logs go to STDERR, not STDOUT (so main.js can parse JSON reliably).
 *   • Toggle verbose logs by setting LOG_AGENT=1 in your shell.
 *
 * Env:
 *   OLLAMA_URL=http://127.0.0.1:11434
 *   OLLAMA_MODEL=llama3.2:3b
 *   AGENT_TEMP=0.25     # (optional) inference temperature
 *   LOG_AGENT=1         # (optional) show agent-side debug logs to STDERR
 */

require('dns').setDefaultResultOrder('ipv4first'); // Prefer IPv4 (macOS localhost quirk)
const axios = require('axios');

// --- Config ----------------------------------------------------------------
const OLLAMA_URL   = process.env.OLLAMA_URL   || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2:3b';
const TEMP         = Number(process.env.AGENT_TEMP ?? '0.25'); // low temp → more consistent JSON
const LOG          = process.env.LOG_AGENT === '1';

// --- Prompt builder --------------------------------------------------------
function buildPrompt(userText) {
  return `
You parse natural-language JOB SEARCH requests for this HTTP API:
GET /referrals?...

Allowed keys (include ONLY if the user text justifies them):
- keyWord (string; commas=OR, "software engineer"=exact phrase)
- countryCode (US, CN, CA, SG, AU, UK, IE, IN)
- location (city/state, e.g., "Boston" or "California")
- type (1=Internship, 2=Full-time)
- hasReferral (0/1)
- hasSponsorship (0/1)
- remoteOnly (true only; omit if not remote)
- minExperienceYear (int)
- maxExperienceYear (int)
- pageNumber (int)
- pageSize (int)

JOB INTENT = request to find jobs/openings/roles/internships.

Output ONLY one JSON object:

1) Success:
{
  "ok": true,
  "params": {
    "keyWord": "...",
    "countryCode": "US",
    "location": "Boston",
    "type": 2,
    "hasReferral": 1,
    "hasSponsorship": 0,
    "remoteOnly": true,
    "minExperienceYear": 0,
    "maxExperienceYear": 1,
    "pageNumber": 1,
    "pageSize": 3
  }
}

2) Not a job search:
{ "ok": false, "error": "Not a job search query. Example: '@jobnova data analyst in California, 0-1 years, remote'" }

Rules:
- Only set hasReferral if the text mentions "referral".
- Only set hasSponsorship if it mentions "sponsor/sponsorship/visa".
- "remote" → remoteOnly=true.
- "new grad"/"entry"/"junior" → maxExperienceYear=1.
- "3-5 years" → minExperienceYear=3, maxExperienceYear=5; "3+ years" → min=3.
- If a U.S. place is mentioned (California, Bay Area, Boston, NYC) set countryCode="US".
- “CA” is ambiguous; if “California” appears, prefer countryCode="US".
- Return JSON only. No markdown, no prose.

User: ${userText}
JSON:`;
}

// --- Call Ollama in non-streaming JSON mode --------------------------------
async function askOllama(prompt) {
  if (LOG) console.error('[agent] calling ollama', { model: OLLAMA_MODEL, TEMP });
  const res = await axios.post(
    `${OLLAMA_URL}/api/generate`,
    {
      model: OLLAMA_MODEL,
      prompt,
      format: 'json',
      stream: false,
      options: { temperature: TEMP }, // explicitly set temperature for consistency
    },
    { timeout: 20000 }
  );
  const txt = (res && res.data && typeof res.data.response === 'string')
    ? res.data.response.trim()
    : '{}';
  if (LOG) console.error('[agent] raw length:', txt.length);
  return txt;
}

// --- Minimal validation / sanitation ---------------------------------------
function coerceParams(obj) {
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'Invalid model output' };
  }
  if (obj.ok === false) {
    return { ok: false, error: String(obj.error || 'Not a job search query.') };
  }

  const p = obj.params || {};
  const out = { ok: true, params: {} };

  const set = (k, v) => {
    if (v !== undefined && v !== null && v !== '') out.params[k] = v;
  };
  const num = (v) => (Number.isFinite(+v) ? +v : undefined);

  // Strings
  set('keyWord', p.keyWord && String(p.keyWord).trim());
  set('countryCode', p.countryCode && String(p.countryCode).toUpperCase());
  set('location', p.location && String(p.location).trim());

  // Enums / ints
  const t  = num(p.type);
  if (t === 1 || t === 2) set('type', t);

  const hr = num(p.hasReferral);
  if (hr === 0 || hr === 1) set('hasReferral', hr);

  const hs = num(p.hasSponsorship);
  if (hs === 0 || hs === 1) set('hasSponsorship', hs);

  // Booleans
  if (p.remoteOnly === true) set('remoteOnly', true); // API only supports true (no false)

  // Experience
  const minY = num(p.minExperienceYear);
  const maxY = num(p.maxExperienceYear);
  if (minY !== undefined) set('minExperienceYear', minY);
  if (maxY !== undefined) set('maxExperienceYear', maxY);

  // Defaults
  set('pageNumber', num(p.pageNumber) || 1);
  set('pageSize',   num(p.pageSize)   || 3);

  // Must have a keyword for ok:true
  if (!out.params.keyWord) {
    return {
      ok: false,
      error: "Missing 'keyWord'. Example: '@jobnova software engineer in Boston, remote, 0-1 years'",
    };
  }
  return out;
}

// --- Entrypoint -------------------------------------------------------------
async function main() {
  const userText = process.argv.slice(2).join(' ').trim();
  if (!userText) {
    console.error(
      'Usage:\n' +
      '  node src/agent_single.js "remote product manager in California with sponsorship 3-5 years"\n'
    );
    process.exit(1);
  }

  try {
    const prompt = buildPrompt(userText);
    const raw    = await askOllama(prompt);

    // Strict JSON parse; salvage if the model added stray characters
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) {
        try { parsed = JSON.parse(m[0]); }
        catch {
          console.error('Model did not return valid JSON. Raw:\n', raw);
          process.exit(2);
        }
      } else {
        console.error('Model did not return valid JSON. Raw:\n', raw);
        process.exit(2);
      }
    }

    const result = coerceParams(parsed);

    // IMPORTANT: print ONLY JSON to STDOUT (no extra logs!)
    process.stdout.write(JSON.stringify(result));
  } catch (err) {
    // All errors go to STDERR so main.js does not confuse them with JSON
    console.error('Agent error:', err?.message || err);
    process.exit(3);
  }
}

main();
