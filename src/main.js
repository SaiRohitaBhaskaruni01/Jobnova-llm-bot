/**
 * =================================================================================================
 *  WHATSAPP BOT (jobnova) — single-message UX, robust parsing, seniority→YOE, strict-first search
 * =================================================================================================
 *
 * WHAT THIS FILE DOES
 * -------------------
 * 1) Start a WhatsApp client (whatsapp-web.js + Puppeteer) and login via QR (first run only).
 * 2) React to messages that start with "@jobnova ..."
 * 3) Show ONE WhatsApp message and keep EDITING it in place to show progress:
 *      ⚙ Parsing your query…
 *      ✅ Parsed parameters:
 *        • role: ...
 *        • ...
 *      🔎 Searching jobs…
 *      (final results)
 * 4) Call a local LLM agent (agent_single.js) in a child process to turn free text into strict params.
 *    If the agent refuses, apply a deterministic fallback parser so common patterns still work:
 *      "<kw, kw> in <country|city> [years]" (years can be on either side, and fancy dashes are handled).
 * 5) Guardrails BEFORE calling the jobs API:
 *      - Only keep filters users explicitly asked for (remote/referral/sponsorship/type).
 *      - Clean keywords (remove “title”, level words).
 *      - Deterministic country fixes (US/CA/IN), avoid inventing states/cities.
 *      - Seniority words → reasonable YOE bands (and normalize 1–1 → 0–1 or 0–2).
 * 6) Call the Referrals API. If 0 results: broaden logically (drop city for remote, expand keywords,
 *    widen page size, relax experience, last resort drop remoteOnly) and try again.
 * 7) Append the final results into the SAME WhatsApp message.
 *
 * ENVIRONMENT VARIABLES (optional)
 * --------------------------------
 *   OLLAMA_URL=http://127.0.0.1:11434
 *   OLLAMA_MODEL=llama3.2:3b
 *   LOG_AGENT=1        # stream agent logs to your terminal
 *   LOG_MSGS=1         # log every incoming WhatsApp message
 *   CHROME_PATH=/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome  # optional override
 *   YOE_NEW_GRAD_MAX=2 # set to 2 if you want “new grad / entry / junior” → 0–2 (default 0–1)
 *
 * DESIGN NOTES
 * ------------
 * - “Strict-first / expand-on-fallback”: first call uses the strict parsed fields (no expansions),
 *   which preserves the API’s “latest” ordering. Only if 0 results, we broaden for recall.
 * - Display: the “Parsed parameters” block shows ONLY what the USER explicitly asked for
 *   (we still USE inferred fields internally for better retrieval).
 */

require('dotenv').config();
require('dns').setDefaultResultOrder('ipv4first');

const path = require('path');
const { spawn } = require('child_process');

const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');

const puppeteer = require('puppeteer');
const EXEC_PATH = process.env.CHROME_PATH || puppeteer.executablePath();

const { searchReferrals } = require('./api/referrals');   // the HTTP client for jobs API
const AGENT_PATH = path.join(__dirname, 'agent_single.js'); // our LLM agent (spawned child process)

/* =======================================================================================
 * JSON salvage (in case the agent prints banners/noise around the JSON)
 * =====================================================================================*/
function extractJsonBlock(text) {
  let start = -1, depth = 0, candidate = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}') {
      if (depth > 0) depth--;
      if (depth === 0 && start !== -1) candidate = text.slice(start, i + 1);
    }
  }
  return candidate;
}

/* =======================================================================================
 * Run the agent (agent_single.js) as a child process with live logs (LOG_AGENT=1)
 * =====================================================================================*/
function runAgent(query, { log = process.env.LOG_AGENT === '1' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENT_PATH, query], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let outBuf = '';
    let errBuf = '';

    child.stdout.on('data', (chunk) => {
      const s = chunk.toString();
      outBuf += s;
      if (log) process.stdout.write(`[agent] ${s}`);
    });

    child.stderr.on('data', (chunk) => {
      const s = chunk.toString();
      errBuf += s;
      if (log) process.stderr.write(`[agent:err] ${s}`);
    });

    child.on('error', (err) => resolve({ ok: false, error: `Agent failed: ${err.message}` }));

    child.on('close', (code, signal) => {
      try { if (outBuf.trim()) return resolve(JSON.parse(outBuf)); } catch {}
      const block = extractJsonBlock(`${outBuf}\n${errBuf}`);
      if (block) { try { return resolve(JSON.parse(block)); } catch {} }
      const why = code !== 0 ? `exit ${code}` : (signal ? `signal ${signal}` : 'no JSON');
      resolve({ ok: false, error: `Agent did not return valid JSON (${why}).` });
    });
  });
}

/* =======================================================================================
 * Edit a WhatsApp message in-place; if edit fails (rare), fall back to sending a new one
 * =====================================================================================*/
async function safeEdit(msgRef, text, ctxMsg) {
  try {
    const edited = await msgRef.edit(text);
    return edited || msgRef;     // some adapters return null; keep the old ref
  } catch {
    return await ctxMsg.reply(text);
  }
}

/* =======================================================================================
 * Display helpers (parameters preview & job results)
 * =====================================================================================*/
function toEnglishRelative(s = '') {
  const t = String(s).trim();
  if (!t) return '';
  const map = [
    [/(\d+)\s*分钟前/, '$1 mins ago'],
    [/(\d+)\s*小时前/, '$1 hours ago'],
    [/(\d+)\s*天前/,   '$1 days ago'],
    [/(\d+)\s*月前/,   '$1 months ago'],
  ];
  let out = t;
  for (const [re, rep] of map) out = out.replace(re, rep);
  return out;
}

const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, '');

function formatJobs(items) {
  if (!items?.length) return 'No results.';
  const take = items.slice(0, 5);
  return take.map((it, i) => {
    const title = stripHtml(it?.position || '(position)');
    const company = stripHtml(it?.name || '(company)');
    const where = stripHtml(it?.location || it?.countryCode || '');
    const when = toEnglishRelative(it?.postedTime || it?.update_time || '');
    const link = it?.link ? `\n${it.link}` : '';
    const timeStr = when ? ` • ${when}` : '';
    return `• ${i + 1}. ${title} — ${company}${where ? ' | ' + where : ''}${timeStr}${link}`;
  }).join('\n\n');
}

/* =======================================================================================
 * Parsing helpers: locations, keywords, seniority→YOE
 * =====================================================================================*/
function looksLikeUSPlace(loc = '') {
  const s = String(loc).toLowerCase();
  return (
    /\b(california|bay area|san francisco|los angeles|new york|nyc|boston|seattle|austin|texas|chicago|atlanta|denver|dallas|miami|washington dc|dc|arkansas)\b/.test(s) ||
    /,\s*usa\b/.test(s)
  );
}

function userMentionedLocation(q, loc) {
  const s = String(q || '').toLowerCase();
  const L = String(loc || '').toLowerCase();
  if (!L) return false;
  if (s.includes(L)) return true;
  const syn = {
    'san francisco bay area, ca': ['bay area', 'sf bay area'],
    'new york, ny': ['nyc', 'new york city', 'new york'],
  };
  for (const [canon, alts] of Object.entries(syn)) {
    if (L === canon && alts.some(a => s.includes(a))) return true;
  }
  return false;
}

function cleanKeywordFromDescriptors(query, kw = '') {
  let out = String(kw || '').trim();
  if (!out) return out;

  out = out.replace(/\btitle\b/gi, ' ');

  const hasSenior = /\b(senior|sr\.?)\b/i.test(query);
  const hasJunior = /\b(junior|jr\.?)\b/i.test(query);
  const hasEntry  = /\b(entry[-\s]?level|new\s*grad|0-1\s*years?)\b/i.test(query);

  if (hasSenior) out = out.replace(/\b(senior|sr\.?)\b/gi, ' ');
  if (hasJunior) out = out.replace(/\b(junior|jr\.?)\b/gi, ' ');
  if (hasEntry)  out = out.replace(/\b(entry[-\s]?level|new\s*grad)\b/gi, ' ');

  return out.replace(/\s{2,}/g, ' ').trim();
}

/** Keyword expansion — ONLY during fallback to preserve “latest” behavior in first pass */
function expandKeyWord(kw = '') {
  let raw = String(kw).trim();
  if (!raw) return raw;

  raw = raw.replace(/[\/\\]/g, ','); // “ui/ux” → “ui, ux”

  const set = new Set(raw.split(',').map(s => s.trim()).filter(Boolean));
  const lc = raw.toLowerCase();

  if (lc.includes('data engineer') || lc.includes('data engineering')) {
    set.add('data engineer'); set.add('data engineering'); set.add('data platform');
    set.add('etl engineer'); set.add('data pipeline'); set.add('big data engineer');
    set.add('spark engineer'); set.add('analytics engineer');
  }
  if (lc.includes('data science') || lc.includes('data scientist')) {
    set.add('data scientist'); set.add('data science'); set.add('machine learning engineer'); set.add('ml engineer');
  }
  if (lc.includes('product manager') || lc.includes('product management') || /\b(apm|pm)\b/i.test(raw)) {
    set.add('product manager'); set.add('associate product manager'); set.add('apm');
    set.add('product management'); set.add('product owner'); set.add('product analyst');
  }
  if (/\bui\s*[,/\\]?\s*ux\b/i.test(raw) || lc.includes('ui ux') || lc.includes('ui designer') || lc.includes('ux designer')) {
    set.add('ui designer'); set.add('ux designer'); set.add('product designer'); set.add('product design');
    set.add('user experience designer'); set.add('interaction designer'); set.add('visual designer'); set.add('design systems');
  }
  if (/\b(swe|software dev)\b/i.test(raw)) set.add('software engineer');

  return Array.from(set).join(',');
}

function hasExplicitYears(text) {
  return /(\d+)\s*-\s*(\d+)\s*years?|\b(\d+)\s*\+\s*years?|\b(\d+)\s*years?\b/i.test(text);
}

// Tunable ranges for seniority → YOE
const YOE = {
  NEW_GRAD_MAX: Number(process.env.YOE_NEW_GRAD_MAX ?? 1), // set to 2 if you want 0–2 for new-grad
  JUNIOR_MAX:    Number(process.env.YOE_JUNIOR_MAX ?? 2),
  MID_MIN: 2,  MID_MAX: 5,
  SR_MIN: 5,   SR_MAX: 8,
  LEAD_MIN: 6, LEAD_MAX: 10,
  STAFF_MIN: 7, STAFF_MAX: 12,
  PRINC_MIN: 8, PRINC_MAX: 15,
  MGR_MIN: 5,  MGR_MAX: 10,
  DIR_MIN: 8,  DIR_MAX: 15,
  VP_MIN: 10,  VP_MAX: 20
};

function applySeniorityBands(originalText, params) {
  const out = { ...params };

  if (hasExplicitYears(originalText)) return out;

  const normalizeOneOneToNewGrad = () => {
    out.minExperienceYear = 0;
    out.maxExperienceYear = YOE.NEW_GRAD_MAX;
  };

  if (/\b(new\s*grad|entry[-\s]?level|junior|jr\.?)\b/i.test(originalText)) {
    normalizeOneOneToNewGrad();
    return out;
  }

  if (/\b(mid[-\s]?level|mid)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.MID_MIN; out.maxExperienceYear = YOE.MID_MAX;
  } else if (/\b(senior|sr\.?)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.SR_MIN; out.maxExperienceYear = YOE.SR_MAX;
  } else if (/\b(lead)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.LEAD_MIN; out.maxExperienceYear = YOE.LEAD_MAX;
  } else if (/\b(staff)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.STAFF_MIN; out.maxExperienceYear = YOE.STAFF_MAX;
  } else if (/\b(principal)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.PRINC_MIN; out.maxExperienceYear = YOE.PRINC_MAX;
  } else if (/\b(manager|mgr)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.MGR_MIN; out.maxExperienceYear = YOE.MGR_MAX;
  } else if (/\b(director)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.DIR_MIN; out.maxExperienceYear = YOE.DIR_MAX;
  } else if (/\b(vp|vice\s*president)\b/i.test(originalText)) {
    out.minExperienceYear = YOE.VP_MIN; out.maxExperienceYear = YOE.VP_MAX;
  }

  if (out.minExperienceYear === 1 && out.maxExperienceYear === 1) {
    normalizeOneOneToNewGrad();
  }

  return out;
}

/**
 * Detect which fields the USER explicitly asked for (vs. what we inferred).
 * We will DISPLAY only these, but still USE inferred values internally for searching.
 */
function detectAsked(query, params) {
  const q = String(query || '');
  const ql = q.toLowerCase();

  const asked = {
    keyWord: !!params.keyWord, // they typed some role words
    remoteOnly: /\bremote\b/i.test(q),
    hasReferral: /referr(al|als)?/i.test(q),
    hasSponsorship: /(sponsor|sponsorship|visa)/i.test(q),
    type: /\b(intern(ship)?)\b/i.test(q) || /\b(full[-\s]?time|ft)\b/i.test(q),
    years:
      /(\d+)\s*-\s*(\d+)\s*years?|\b(\d+)\s*\+\s*years?|\b(\d+)\s*years?\b/i.test(q) ||
      /\b(new\s*grad|entry[-\s]?level|junior|jr\.?|mid[-\s]?level|mid|senior|sr\.?|lead|staff|principal|manager|mgr|director|vp|vice\s*president)\b/i.test(q),
    location: userMentionedLocation(q, params.location),
    countryCode: /\b(usa|united states|u\.s\.a\.|u\.s\.|canada|india|united kingdom|uk|ireland|singapore|australia|china|ca|in|uk|sg|au|cn)\b/i.test(ql),
  };

  return asked;
}

/** Show ONLY fields the user asked for (role/location/country/type/toggles/years). */
function formatParams(params, asked) {
  const lines = [];
  const show = (k, v) => { if (v !== undefined && v !== null && v !== '') lines.push(`• ${k}: ${v}`); };

  if (asked.keyWord) show('role', params.keyWord);
  if (asked.countryCode) show('countryCode', params.countryCode);
  if (asked.location)    show('location', params.location);

  if (asked.type) {
    const t = params.type === 1 ? 'intern' : params.type === 2 ? 'fulltime' : undefined;
    if (t) show('type', t);
  }

  if (asked.hasReferral)     show('hasReferral', params.hasReferral);
  if (asked.hasSponsorship)  show('hasSponsorship', params.hasSponsorship);
  if (asked.remoteOnly)      show('remoteOnly', params.remoteOnly === true ? 'true' : undefined);

  if (asked.years) {
    if (params.minExperienceYear !== undefined) show('minExperienceYear', params.minExperienceYear);
    if (params.maxExperienceYear !== undefined) show('maxExperienceYear', params.maxExperienceYear);
  }

  return lines.join('\n') || '(no explicit filters)';
}

/* =======================================================================================
 * WhatsApp boot + message handler
 * =====================================================================================*/
async function start() {
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: 'jobnova-llm' }),
    puppeteer: {
      headless: true,
      executablePath: EXEC_PATH,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    },
  });

  client.on('qr', (qr) => {
    console.log('[jobnova] Scan this QR to login:');
    qrcode.generate(qr, { small: true });
  });
  client.on('ready', () => console.log('[jobnova] WhatsApp client is ready ✅'));
  client.on('auth_failure', (m) => console.error('[jobnova] Auth failure:', m));
  client.on('disconnected', (r) => console.warn('[jobnova] Disconnected:', r));

  client.on('message', async (msg) => {
    if (process.env.LOG_MSGS === '1') {
      const t = (msg.body || '').replace(/\s+/g, ' ').trim();
      console.log(`[msg] ${new Date().toISOString()} from=${msg.from} name=${msg._data?.notifyName || ''} text="${t}"`);
    }

    const text = (msg?.body || '').trim();

    // Health check
    if (text === '!ping') { await msg.reply('pong'); return; }

    // Only handle "@jobnova ..."
    const m = text.match(/^@jobnova\s*(.*)$/i);
    if (!m) return;

    const query = (m[1] || '').trim();

    // Help command
    if (/^-\s*help$|^help$/i.test(query)) {
      await msg.reply(
`Usage:
• @jobnova <keywords> in <city/state/country> [remote] [sponsorship] [referral] [years]
  Examples:
  - @jobnova software engineer in Boston, remote, 0-1 years
  - @jobnova data analyst US, new grad
  - @jobnova product manager with sponsorship in CA

Tips:
• Commas = OR keywords (e.g., "data scientist, ml engineer")
• "remote" enables remote-only
• "internship"/"full-time" sets job type
• "new grad"/"entry"/"junior"/"3-5 years" set experience`
      );
      return;
    }

    if (!query) {
      await msg.reply(
        "Tell me what to search.\nExamples:\n" +
        "• @jobnova software engineer in Boston, remote, 0-1 years\n" +
        "• @jobnova data analyst US, new grad\n" +
        "• @jobnova product manager with sponsorship in CA\n" +
        "• @jobnova -help"
      );
      return;
    }

    // === Single-message UX: keep one message and append/edit as we go ===
    let statusText = '⚙️ Parsing your query…';
    let status = await msg.reply(statusText);

    // Normalize before agent (handles fancy dashes, extra spaces)
    const normalized = query
      .replace(/[–—−]/g, '-')   // unicode dashes → ascii hyphen
      .replace(/\s+/g, ' ')
      .trim();

    // Ask the agent (lowercased copy). Keep the original `query` for display/regex.
    const parsed = await runAgent(normalized.toLowerCase());

    // Deterministic fallback if agent says "not a job query" (handles "<kw,kw> in Country 6-10 years")
    let result = parsed;
    if (!result.ok) {
      const ix = normalized.toLowerCase().lastIndexOf(' in ');
      if (ix > 0) {
        const left  = normalized.slice(0, ix).trim();   // likely keywords (+ maybe years)
        const right = normalized.slice(ix + 4).trim();  // likely location (+ maybe years)

        // Extract years from either side
        const yearsRe = /(\d+)\s*-\s*(\d+)\s*years?|\b(\d+)\s*\+\s*years?|\b(\d+)\s*years?\b/i;
        let minY, maxY;
        const stripYears = (s) => {
          const m2 = s.match(yearsRe);
          if (!m2) return s;
          if (m2[1] && m2[2]) { minY = +m2[1]; maxY = +m2[2]; }
          else if (m2[3])   { minY = +m2[3]; }
          else if (m2[4])   { minY = +m2[4]; maxY = +m2[4]; }
          return s.replace(yearsRe, '').trim();
        };
        const kwPart  = stripYears(left);
        const locPart = stripYears(right);

        const ccMap = {
          'usa':'US','u.s.a.':'US','united states':'US','us':'US',
          'canada':'CA','ca':'CA',
          'united kingdom':'UK','uk':'UK',
          'ireland':'IE','ie':'IE',
          'singapore':'SG','sg':'SG',
          'australia':'AU','au':'AU',
          'india':'IN','in':'IN',
          'china':'CN','cn':'CN'
        };
        const cc = ccMap[locPart.toLowerCase()];

        const fallbackParams = { keyWord: kwPart, pageNumber: 1, pageSize: 3 };
        if (minY !== undefined) fallbackParams.minExperienceYear = minY;
        if (maxY !== undefined) fallbackParams.maxExperienceYear = maxY;
        if (cc) fallbackParams.countryCode = cc; else if (locPart) fallbackParams.location = locPart;

        if (fallbackParams.keyWord) result = { ok: true, params: fallbackParams };
      }
    }

    if (!result.ok) {
      statusText += `

❌ ${result.error}`;
      await safeEdit(status, statusText, msg);
      return;
    }

    // === Guardrails / normalization BEFORE API ===
    const params = { ...(result.params || {}) };

    // Keep referral/sponsorship only if user asked
    if (!/referr(al|als)?/i.test(query)) delete params.hasReferral;
    if (!/(sponsor|sponsorship|visa)/i.test(query)) delete params.hasSponsorship;

    // Keep remoteOnly only if user said "remote"
    if (!/\bremote\b/i.test(query)) delete params.remoteOnly;

    // Type only if explicitly requested (intern/full-time)
    const saidIntern   = /\b(intern(ship)?)\b/i.test(query);
    const saidFullTime = /\b(full[-\s]?time|ft)\b/i.test(query);
    if (!saidIntern && !saidFullTime) delete params.type;
    if (!saidIntern && params.type === 1) delete params.type;
    if (!saidFullTime && params.type === 2) delete params.type;

    // Drop LLM-invented location
    if (params.location && !userMentionedLocation(query, params.location)) delete params.location;

    // Deterministic country fixes (explicit mentions win)
    if (/\b(usa|united states|u\.s\.a\.|u\.s\.)\b/i.test(query)) params.countryCode = 'US';
    if (/\bcanada\b/i.test(query)) params.countryCode = 'CA';
    if (/\bindia\b/i.test(query))  params.countryCode = 'IN';
    if (params.location && looksLikeUSPlace(params.location)) params.countryCode = 'US';

    // Clean up keywords (remove “title” and level words)
    params.keyWord = cleanKeywordFromDescriptors(query, params.keyWord);

    // Seniority → YOE (also normalizes 1–1 to 0–N for new grad/junior)
    Object.assign(params, applySeniorityBands(query, params));

    // === Append parsed params (only what the user asked for) ===
    const asked = detectAsked(query, params);
    const pretty = formatParams(params, asked);
    statusText += `

✅ Parsed parameters:
${pretty}`;
    status = await safeEdit(status, statusText, msg);

    // === Append “Searching…” ===
    statusText += `

🔎 Searching jobs…`;
    status = await safeEdit(status, statusText, msg);

    // === Search (strict first; expand on fallback) ===
    try {
      // First pass: strict (no expansions) for “latest” fidelity
      let { items } = await searchReferrals(params);

      if (!items.length) {
        // FALLBACK 1: relax constraints
        const relaxed = { ...params };

        // Remote + city is too strict: drop city first for remote searches
        if (relaxed.remoteOnly && relaxed.location && !/\bon[-\s]?site\b/i.test(query)) {
          delete relaxed.location; // many remote jobs say “Remote — US/CA”, not “Remote — Boston”
        }

        // Geo ladders
        if (relaxed.location && /bay area/i.test(relaxed.location)) relaxed.location = 'California';
        if (relaxed.location && /\barkansas\b/i.test(relaxed.location)) relaxed.location = 'United States';

        // Expand keywords now (fallback only) and widen page size
        relaxed.keyWord = expandKeyWord(cleanKeywordFromDescriptors(query, relaxed.keyWord));
        relaxed.pageSize = Math.max(15, relaxed.pageSize || 15);

        // If 1–1 years slipped through, loosen to 0–N
        if (relaxed.minExperienceYear === 1 && relaxed.maxExperienceYear === 1) {
          relaxed.minExperienceYear = 0;
          relaxed.maxExperienceYear = YOE.NEW_GRAD_MAX;
        }

        const second = await searchReferrals(relaxed);
        if (second.items.length) {
          statusText += `

No exact matches. Here are broader results:

${formatJobs(second.items)}`;
          await safeEdit(status, statusText, msg);
          return;
        }

        // FALLBACK 2: as a last resort, drop remoteOnly entirely
        delete relaxed.remoteOnly;
        const third = await searchReferrals(relaxed);
        if (third.items.length) {
          statusText += `

No exact matches. Here are broader (non-remote-only) results:

${formatJobs(third.items)}`;
          await safeEdit(status, statusText, msg);
          return;
        }
      }

      // Final append
      if (!items.length) {
        statusText += `

No results found. Try broadening your keywords or location.`;
        await safeEdit(status, statusText, msg);
        return;
      }

      statusText += `

Here are some roles:

${formatJobs(items)}`;
      await safeEdit(status, statusText, msg);

    } catch (e) {
      statusText += `

⚠️ API error: ${e.message}`;
      await safeEdit(status, statusText, msg);
    }
  });

  await client.initialize();
}

start().catch((err) => {
  console.error('[jobnova] Fatal error:', err);
  process.exit(1);
});
