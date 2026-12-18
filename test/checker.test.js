'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeUrl, normalizeSite, checkSite, checkAll, summarize,
  escapeCsvField, historyRow, appendHistory, parseCsv, parseHistory, computeReport,
} = require('../src/checker');
const { parseArgs } = require('../src/cli');

let server;
let base;
let flakyHits = 0;
let always500Hits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><title>Home</title>Welcome to the site</html>');
    } else if (url.pathname === '/not-found') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('nope');
    } else if (url.pathname === '/redirect') {
      res.writeHead(302, { location: '/ok' });
      res.end();
    } else if (url.pathname === '/slow') {
      setTimeout(() => { res.writeHead(200); res.end('slow'); }, 400);
    } else if (url.pathname === '/delay') {
      const ms = Number(url.searchParams.get('ms') || 0);
      setTimeout(() => { res.writeHead(200); res.end(`delayed ${ms}`); }, ms);
    } else if (url.pathname === '/flaky') {
      flakyHits++;
      if (flakyHits === 1) { res.writeHead(500); res.end('boom'); }
      else { res.writeHead(200); res.end('recovered'); }
    } else if (url.pathname === '/always-500') {
      always500Hits++;
      res.writeHead(500); res.end('still broken');
    } else {
      res.writeHead(200); res.end('root');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

test('normalizeUrl adds https:// when scheme is missing', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('www.example.com/path?q=1'), 'https://www.example.com/path?q=1');
});

test('normalizeUrl keeps an existing scheme', () => {
  assert.equal(normalizeUrl('http://127.0.0.1:8080/ok'), 'http://127.0.0.1:8080/ok');
  assert.equal(normalizeUrl('https://example.com/a'), 'https://example.com/a');
});

test('normalizeUrl rejects empty, spaced and non-http input', () => {
  assert.throws(() => normalizeUrl(''), /non-empty/);
  assert.throws(() => normalizeUrl('exa mple.com'), /spaces/);
  assert.throws(() => normalizeUrl('ftp://example.com'), /only http/);
  assert.throws(() => normalizeUrl('hello'), /does not look like a host/);
});

test('normalizeSite accepts strings and objects with defaults', () => {
  const a = normalizeSite('example.com');
  assert.equal(a.url, 'https://example.com/');
  assert.equal(a.name, 'example.com');
  const b = normalizeSite({ name: 'Blog', url: 'blog.example.com' }, { expectStatus: 200 });
  assert.equal(b.name, 'Blog');
  assert.equal(b.expectStatus, 200);
});

test('checkSite reports UP for a 200 response with timing', async () => {
  const r = await checkSite(`${base}/ok`, { retries: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(typeof r.responseMs, 'number');
  assert.equal(r.attempts, 1);
});

test('checkSite reports DOWN for 404 with a status reason', async () => {
  const r = await checkSite(`${base}/not-found`, { retries: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 404);
  assert.match(r.reason, /unexpected status 404/);
});

test('expectStatus makes a 404 count as up, and a 200 as mismatch', async () => {
  const up = await checkSite({ url: `${base}/not-found`, expectStatus: 404 }, { retries: 0 });
  assert.equal(up.ok, true);
  const down = await checkSite({ url: `${base}/ok`, expectStatus: 201 }, { retries: 0 });
  assert.equal(down.ok, false);
  assert.match(down.reason, /status mismatch: expected 201, got 200/);
});

test('checkSite follows redirects and reports the final URL', async () => {
  const r = await checkSite(`${base}/redirect`, { retries: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.finalUrl, `${base}/ok`);
});

test('keyword present passes, keyword absent fails', async () => {
  const present = await checkSite({ url: `${base}/ok`, keyword: 'Welcome' }, { retries: 0 });
  assert.equal(present.ok, true);
  const absent = await checkSite({ url: `${base}/ok`, keyword: 'Checkout' }, { retries: 0 });
  assert.equal(absent.ok, false);
  assert.match(absent.reason, /keyword missing/);
});

test('slow site times out with a timeout reason', async () => {
  const r = await checkSite(`${base}/slow`, { timeout: 100, retries: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.status, null);
  assert.match(r.reason, /timeout after 100 ms/);
});

test('retries a 500 and succeeds when the site recovers', async () => {
  flakyHits = 0;
  const r = await checkSite(`${base}/flaky`, { retries: 2, backoffMs: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.attempts, 2);
});

test('gives up after retries on a persistent 500', async () => {
  always500Hits = 0;
  const r = await checkSite(`${base}/always-500`, { retries: 2, backoffMs: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.equal(r.attempts, 3);
  assert.equal(always500Hits, 3);
});

test('does not retry a 404', async () => {
  const r = await checkSite(`${base}/not-found`, { retries: 3, backoffMs: 1 });
  assert.equal(r.attempts, 1);
});

test('network error (closed port) is reported as down', async () => {
  // Bind then close a server to get a definitely-closed port.
  const tmp = http.createServer();
  await new Promise((resolve) => tmp.listen(0, '127.0.0.1', resolve));
  const port = tmp.address().port;
  await new Promise((resolve) => tmp.close(resolve));
  const r = await checkSite(`http://127.0.0.1:${port}/`, { timeout: 1000, retries: 1, backoffMs: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.status, null);
  assert.match(r.reason, /network error/);
  assert.equal(r.attempts, 2);
});

test('checkAll preserves input order under concurrency', async () => {
  const sites = [
    `${base}/delay?ms=150`,
    `${base}/delay?ms=10`,
    `${base}/delay?ms=80`,
    `${base}/ok`,
  ];
  const results = await checkAll(sites, { concurrency: 4, retries: 0 });
  assert.deepEqual(results.map((r) => r.url), sites.map((s) => normalizeUrl(s)));
  assert.ok(results.every((r) => r.ok));
});

test('checkAll respects the concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const fakeFetch = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 30));
    active--;
    return { status: 200, url: 'https://example.com/', body: null, text: async () => '' };
  };
  const sites = Array.from({ length: 6 }, (_, i) => `https://site${i}.example.com/`);
  const results = await checkAll(sites, { concurrency: 2, retries: 0, fetchImpl: fakeFetch });
  assert.equal(results.length, 6);
  assert.ok(peak <= 2, `peak concurrency was ${peak}`);
});

test('summarize computes up/down, uptime and response stats', () => {
  const summary = summarize([
    { ok: true, responseMs: 100 },
    { ok: true, responseMs: 300 },
    { ok: false, responseMs: 200 },
    { ok: false, responseMs: null },
  ]);
  assert.deepEqual(summary, {
    total: 4, up: 2, down: 2, uptimePercent: 50,
    avgMs: 200, fastestMs: 100, slowestMs: 300,
  });
});

test('CSV escaping quotes commas, quotes and newlines', () => {
  assert.equal(escapeCsvField('plain'), 'plain');
  assert.equal(escapeCsvField('a,b'), '"a,b"');
  assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
  assert.equal(escapeCsvField('line1\nline2'), '"line1\nline2"');
  assert.equal(escapeCsvField(null), '');
});

test('history rows round-trip through CSV parse, including tricky errors', () => {
  const row = historyRow({
    timestamp: '2026-12-18T10:00:00.000Z',
    url: 'https://example.com/',
    status: null, ok: false, responseMs: 5000,
    error: 'network error: "reset", retrying',
  });
  const parsed = parseHistory(`timestamp,url,status,ok,response_ms,error\n${row}\n`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, 'https://example.com/');
  assert.equal(parsed[0].ok, false);
  assert.equal(parsed[0].status, null);
  assert.equal(parsed[0].responseMs, 5000);
  assert.equal(parsed[0].error, 'network error: "reset", retrying');
});

test('parseCsv handles CRLF and quoted commas', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x,y",z\r\n'), [['a', 'b'], ['x,y', 'z']]);
});

test('appendHistory writes a header once and appends rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-test-'));
  const file = path.join(dir, 'history.csv');
  const result = {
    timestamp: '2026-12-18T10:00:00.000Z', url: 'https://example.com/',
    status: 200, ok: true, responseMs: 123, error: '',
  };
  await appendHistory(file, [result]);
  await appendHistory(file, [{ ...result, status: 500, ok: false, error: 'unexpected status 500' }]);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.match(/timestamp,url/g).length, 1);
  const rows = parseHistory(text);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('computeReport gives per-site uptime, avg and last status', () => {
  const rows = parseHistory([
    'timestamp,url,status,ok,response_ms,error',
    '2026-12-18T10:00:00Z,https://a.example.com/,200,true,100,',
    '2026-12-18T10:01:00Z,https://a.example.com/,200,true,300,',
    '2026-12-18T10:02:00Z,https://a.example.com/,500,false,200,unexpected status 500',
    '2026-12-18T10:00:00Z,https://b.example.com/,200,true,50,',
  ].join('\n'));
  const report = computeReport(rows);
  assert.equal(report.length, 2);
  const a = report.find((s) => s.url.includes('a.example'));
  assert.equal(a.totalChecks, 3);
  assert.equal(a.uptimePercent, 66.7);
  assert.equal(a.avgMs, 200);
  assert.equal(a.lastStatus, 500);
  assert.equal(a.lastOk, false);
  const b = report.find((s) => s.url.includes('b.example'));
  assert.equal(b.uptimePercent, 100);
});

test('invalid URL returns a down result instead of throwing', async () => {
  const r = await checkSite('not a url', { retries: 0 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /spaces/);
  assert.equal(r.attempts, 0);
});

test('CLI argument parsing handles flags and rejects bad input', () => {
  const opts = parseArgs(['check', 'example.com', '--timeout', '3000', '--json', '--keyword', 'Hello']);
  assert.equal(opts.command, 'check');
  assert.deepEqual(opts.urls, ['example.com']);
  assert.equal(opts.timeout, 3000);
  assert.equal(opts.json, true);
  assert.equal(opts.keyword, 'Hello');
  assert.throws(() => parseArgs(['check', '--bogus']), /Unknown option/);
  assert.throws(() => parseArgs(['check', 'x.com', '--timeout', 'abc']), /non-negative number/);
  assert.throws(() => parseArgs(['watch', 'x.com', '--rounds', '0']), /positive whole number/);
});
