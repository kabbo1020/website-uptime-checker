'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Normalize a user-supplied URL: trim, add https:// when no scheme is
 * present, and validate it. Throws a friendly Error on bad input.
 */
function normalizeUrl(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new Error('URL must be a non-empty string');
  }
  let raw = input.trim();
  if (/\s/.test(raw)) {
    throw new Error(`Invalid URL "${input}": URLs cannot contain spaces`);
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    raw = `https://${raw}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL "${input}": could not parse it`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid URL "${input}": only http:// and https:// are supported`);
  }
  if (!parsed.hostname || (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname) && !parsed.hostname.includes(':'))) {
    // Bare words like "hello" are almost certainly a typo, not a host.
    throw new Error(`Invalid URL "${input}": "${parsed.hostname}" does not look like a host name`);
  }
  return parsed.toString();
}

/** Accept a string or {name,url,expectStatus,keyword} and return a site object. */
function normalizeSite(site, defaults = {}) {
  const obj = typeof site === 'string' ? { url: site } : { ...site };
  if (!obj || typeof obj.url !== 'string') {
    throw new Error('Each site must be a URL string or an object with a "url" field');
  }
  const url = normalizeUrl(obj.url);
  return {
    name: obj.name || new URL(url).hostname,
    url,
    expectStatus: obj.expectStatus ?? obj.expect_status ?? defaults.expectStatus ?? null,
    keyword: obj.keyword ?? defaults.keyword ?? null,
  };
}

function isOkStatus(status, expectStatus) {
  if (expectStatus != null) return status === Number(expectStatus);
  return status >= 200 && status < 400;
}

/**
 * Check one site. Retries (with small backoff) only on network errors
 * and 5xx responses — a 404 or a missing keyword will not fix itself.
 */
async function checkSite(siteInput, options = {}) {
  const timeout = options.timeout ?? 5000;
  const retries = options.retries ?? 2;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const backoffMs = options.backoffMs ?? 150;

  let site;
  try {
    site = normalizeSite(siteInput, options);
  } catch (err) {
    return {
      name: typeof siteInput === 'object' && siteInput ? siteInput.name || String(siteInput.url || '') : String(siteInput),
      url: typeof siteInput === 'object' && siteInput ? String(siteInput.url || '') : String(siteInput),
      finalUrl: null,
      status: null,
      ok: false,
      reason: err.message,
      error: err.message,
      responseMs: null,
      attempts: 0,
      timestamp: new Date().toISOString(),
    };
  }

  let last = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetchImpl(site.url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'user-agent': 'website-uptime-checker/1.0', accept: '*/*' },
      });
      let body = '';
      if (site.keyword) {
        body = await response.text();
      } else if (response.body && typeof response.body.cancel === 'function') {
        // We do not need the body; cancel so the socket can close promptly.
        try { await response.body.cancel(); } catch { /* ignore */ }
      }
      const responseMs = Date.now() - started;
      const status = response.status;

      let ok = true;
      let reason = 'OK';
      if (!isOkStatus(status, site.expectStatus)) {
        ok = false;
        reason = site.expectStatus != null
          ? `status mismatch: expected ${site.expectStatus}, got ${status}`
          : `unexpected status ${status}`;
      } else if (site.keyword && !body.includes(site.keyword)) {
        ok = false;
        reason = `keyword missing: "${site.keyword}" not found in page`;
      }

      last = {
        name: site.name,
        url: site.url,
        finalUrl: response.url || site.url,
        status,
        ok,
        reason,
        error: ok ? '' : reason,
        responseMs,
        attempts: attempt,
        timestamp: new Date().toISOString(),
      };

      const retryable = status >= 500 && status < 600 && !ok;
      if (!retryable || attempt > retries) return last;
    } catch (err) {
      const responseMs = Date.now() - started;
      const timedOut = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
      const reason = timedOut
        ? `timeout after ${timeout} ms`
        : `network error: ${err && err.cause && err.cause.message ? err.cause.message : (err && err.message) || String(err)}`;
      last = {
        name: site.name,
        url: site.url,
        finalUrl: null,
        status: null,
        ok: false,
        reason,
        error: reason,
        responseMs,
        attempts: attempt,
        timestamp: new Date().toISOString(),
      };
      if (attempt > retries) return last;
    } finally {
      clearTimeout(timer);
    }
    if (backoffMs > 0) await sleep(backoffMs * attempt);
  }
  return last;
}

/** Check many sites with a concurrency limit, preserving input order. */
async function checkAll(sites, options = {}) {
  const concurrency = Math.max(1, options.concurrency ?? 5);
  const results = new Array(sites.length);
  let next = 0;
  async function worker() {
    while (next < sites.length) {
      const index = next++;
      results[index] = await checkSite(sites[index], options);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(concurrency, sites.length); i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

function summarize(results) {
  const up = results.filter((r) => r.ok).length;
  const down = results.length - up;
  const times = results.map((r) => r.responseMs).filter((t) => typeof t === 'number');
  const avgMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
  return {
    total: results.length,
    up,
    down,
    uptimePercent: results.length ? Math.round((up / results.length) * 1000) / 10 : 0,
    avgMs,
    fastestMs: times.length ? Math.min(...times) : null,
    slowestMs: times.length ? Math.max(...times) : null,
  };
}

// ---------- CSV history ----------

const HISTORY_HEADER = 'timestamp,url,status,ok,response_ms,error';

function escapeCsvField(value) {
  const s = value == null ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function historyRow(result) {
  return [
    result.timestamp || new Date().toISOString(),
    result.url,
    result.status == null ? '' : result.status,
    result.ok ? 'true' : 'false',
    result.responseMs == null ? '' : result.responseMs,
    result.ok ? '' : (result.error || result.reason || ''),
  ].map(escapeCsvField).join(',');
}

/** Append results to a CSV history file, writing the header if new/empty. */
async function appendHistory(file, results) {
  const dir = path.dirname(path.resolve(file));
  await fsp.mkdir(dir, { recursive: true });
  let needsHeader = true;
  try {
    const stat = await fsp.stat(file);
    needsHeader = stat.size === 0;
  } catch { /* file does not exist yet */ }
  const lines = [];
  if (needsHeader) lines.push(HISTORY_HEADER);
  for (const r of results) lines.push(historyRow(r));
  await fsp.appendFile(file, lines.join('\n') + '\n', 'utf8');
}

/** Minimal RFC-4180-style CSV parser (quoted fields, doubled quotes, CRLF). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = String(text);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

function parseHistory(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (name) => header.indexOf(name);
  const hasHeader = idx('url') !== -1;
  const data = hasHeader ? rows.slice(1) : rows;
  const col = hasHeader
    ? { timestamp: idx('timestamp'), url: idx('url'), status: idx('status'), ok: idx('ok'), ms: idx('response_ms'), error: idx('error') }
    : { timestamp: 0, url: 1, status: 2, ok: 3, ms: 4, error: 5 };
  return data.filter((r) => r[col.url]).map((r) => ({
    timestamp: r[col.timestamp] || '',
    url: r[col.url],
    status: r[col.status] === '' || r[col.status] == null ? null : Number(r[col.status]),
    ok: String(r[col.ok]).toLowerCase() === 'true',
    responseMs: r[col.ms] === '' || r[col.ms] == null ? null : Number(r[col.ms]),
    error: r[col.error] || '',
  }));
}

async function readHistory(file) {
  const text = await fsp.readFile(file, 'utf8');
  return parseHistory(text);
}

/** Per-site stats from parsed history rows. */
function computeReport(rows) {
  const byUrl = new Map();
  for (const row of rows) {
    if (!byUrl.has(row.url)) byUrl.set(row.url, []);
    byUrl.get(row.url).push(row);
  }
  const report = [];
  for (const [url, list] of byUrl) {
    const upCount = list.filter((r) => r.ok).length;
    const times = list.map((r) => r.responseMs).filter((t) => typeof t === 'number' && !Number.isNaN(t));
    const last = list[list.length - 1];
    report.push({
      url,
      totalChecks: list.length,
      upCount,
      downCount: list.length - upCount,
      uptimePercent: Math.round((upCount / list.length) * 1000) / 10,
      avgMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
      lastStatus: last.status,
      lastOk: last.ok,
      lastChecked: last.timestamp,
    });
  }
  report.sort((a, b) => a.url.localeCompare(b.url));
  return report;
}

module.exports = {
  normalizeUrl,
  normalizeSite,
  checkSite,
  checkAll,
  summarize,
  escapeCsvField,
  historyRow,
  appendHistory,
  parseCsv,
  parseHistory,
  readHistory,
  computeReport,
  HISTORY_HEADER,
};
