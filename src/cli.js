#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { checkAll, summarize, appendHistory, readHistory, computeReport } = require('./checker');

const HELP = `website-uptime-checker — check if websites are up and how fast they respond

Usage:
  node src/cli.js check <url...> [options]
  node src/cli.js watch <url...> [--interval 60] [--rounds N] [options]
  node src/cli.js --report history.csv
  node src/cli.js report history.csv

Options:
  --timeout <ms>        Per-request timeout (default 5000)
  --retries <n>         Retries on network error / 5xx (default 2)
  --concurrency <n>     Parallel checks (default 5)
  --expect-status <n>   Require this exact HTTP status (default: 200-399 is up)
  --keyword <text>      Require this text in the page body
  --config <file>       JSON file: array of URLs or {name,url,expectStatus,keyword}
  --history <file>      Append results to this CSV history file
  --report <file>       Print per-site uptime report from a CSV history file
  --json                Print machine-readable JSON
  --interval <seconds>  Watch mode: seconds between rounds (default 60)
  --rounds <n>          Watch mode: stop after N rounds (default: until Ctrl-C)
  -h, --help            Show this help

Exit codes: 0 = all sites up, 1 = at least one site down, 2 = usage error

Examples:
  node src/cli.js check example.com https://nodejs.org
  node src/cli.js check example.com --keyword "Example Domain" --timeout 3000
  node src/cli.js check --config examples/sites.json --history history.csv
  node src/cli.js watch example.com --interval 60 --rounds 10
  node src/cli.js --report history.csv
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = {
    command: null, urls: [], timeout: 5000, retries: 2, concurrency: 5,
    expectStatus: null, keyword: null, config: null, history: null,
    report: null, json: false, interval: 60, rounds: null, help: false,
  };
  const valueFlags = {
    '--timeout': 'timeout', '--retries': 'retries', '--concurrency': 'concurrency',
    '--expect-status': 'expectStatus', '--keyword': 'keyword', '--config': 'config',
    '--history': 'history', '--report': 'report', '--interval': 'interval', '--rounds': 'rounds',
  };
  const numeric = new Set(['timeout', 'retries', 'concurrency', 'expectStatus', 'interval', 'rounds']);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (Object.prototype.hasOwnProperty.call(valueFlags, arg)) {
      const key = valueFlags[arg];
      const value = argv[++i];
      if (value === undefined) throw new UsageError(`Option ${arg} needs a value`);
      if (numeric.has(key)) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0) throw new UsageError(`Option ${arg} must be a non-negative number, got "${value}"`);
        opts[key] = num;
      } else {
        opts[key] = value;
      }
      continue;
    }
    if (arg.startsWith('--')) throw new UsageError(`Unknown option: ${arg}`);
    if (!opts.command && (arg === 'check' || arg === 'watch' || arg === 'report')) {
      opts.command = arg;
      continue;
    }
    opts.urls.push(arg);
  }
  if (opts.timeout === 0) throw new UsageError('--timeout must be greater than 0');
  if (opts.concurrency < 1) throw new UsageError('--concurrency must be at least 1');
  if (opts.rounds !== null && (!Number.isInteger(opts.rounds) || opts.rounds < 1)) {
    throw new UsageError('--rounds must be a positive whole number');
  }
  if (opts.interval <= 0) throw new UsageError('--interval must be greater than 0');
  return opts;
}

function loadConfig(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`Cannot read config file "${file}": ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`Config file "${file}" is not valid JSON: ${err.message}`);
  }
  const list = Array.isArray(data) ? data : data.sites;
  if (!Array.isArray(list) || list.length === 0) {
    throw new UsageError(`Config file "${file}" must contain a non-empty JSON array of URLs or site objects`);
  }
  for (const entry of list) {
    const ok = typeof entry === 'string' || (entry && typeof entry === 'object' && typeof entry.url === 'string');
    if (!ok) throw new UsageError('Each config entry must be a URL string or an object with a "url" field');
  }
  return list;
}

function formatResult(r) {
  const mark = r.ok ? 'UP  ' : 'DOWN';
  const status = r.status == null ? '---' : String(r.status);
  const ms = r.responseMs == null ? '   -' : `${String(r.responseMs).padStart(4)} ms`;
  let line = `[${mark}] ${r.url}  status ${status}  ${ms}`;
  if (r.attempts > 1) line += `  (${r.attempts} attempts)`;
  if (!r.ok) line += `  — ${r.reason}`;
  if (r.finalUrl && r.finalUrl !== r.url) line += `\n       -> ${r.finalUrl}`;
  return line;
}

function formatSummary(summary, label = 'Summary') {
  const parts = [
    `${summary.up}/${summary.total} up`,
    `${summary.down} down`,
    `uptime ${summary.uptimePercent}%`,
  ];
  if (summary.avgMs != null) parts.push(`avg ${summary.avgMs} ms`, `fastest ${summary.fastestMs} ms`, `slowest ${summary.slowestMs} ms`);
  return `${label}: ${parts.join(' · ')}`;
}

async function printReport(file, json) {
  let rows;
  try {
    rows = await readHistory(file);
  } catch (err) {
    throw new UsageError(`Cannot read history file "${file}": ${err.message}`);
  }
  if (!rows.length) {
    console.log(`No history rows found in ${file}`);
    return 0;
  }
  const report = computeReport(rows);
  if (json) {
    console.log(JSON.stringify({ file, sites: report }, null, 2));
    return 0;
  }
  console.log(`Uptime report from ${file} (${rows.length} checks)\n`);
  for (const s of report) {
    console.log(s.url);
    console.log(`  uptime ${s.uptimePercent}%  (${s.upCount}/${s.totalChecks} checks up)`);
    console.log(`  avg response ${s.avgMs == null ? '-' : `${s.avgMs} ms`}`);
    console.log(`  last status ${s.lastStatus == null ? '-' : s.lastStatus} (${s.lastOk ? 'up' : 'down'}) at ${s.lastChecked}`);
  }
  return 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help || (!opts.command && !opts.report && opts.urls.length === 0)) {
    console.log(HELP);
    return opts.help ? 0 : 2;
  }

  try {
    // Report mode: --report file, or `report file`
    const reportFile = opts.report || (opts.command === 'report' ? opts.urls[0] : null);
    if (reportFile) return await printReport(reportFile, opts.json);
    if (opts.command === 'report') throw new UsageError('report needs a history CSV file, e.g. node src/cli.js --report history.csv');

    const sites = [...opts.urls];
    if (opts.config) sites.push(...loadConfig(opts.config));
    if (!sites.length) throw new UsageError('Give at least one URL or --config sites.json');

    const checkOptions = {
      timeout: opts.timeout, retries: opts.retries, concurrency: opts.concurrency,
      expectStatus: opts.expectStatus, keyword: opts.keyword,
    };
    const command = opts.command || 'check';

    if (command === 'check') {
      const results = await checkAll(sites, checkOptions);
      if (opts.history) await appendHistory(opts.history, results);
      const summary = summarize(results);
      if (opts.json) {
        console.log(JSON.stringify({ results, summary }, null, 2));
      } else {
        for (const r of results) console.log(formatResult(r));
        console.log(formatSummary(summary));
        if (opts.history) console.log(`History appended to ${opts.history}`);
      }
      return summary.down === 0 ? 0 : 1;
    }

    // watch mode
    let stopped = false;
    const onSigint = () => { stopped = true; console.log('\nStopping after this round (Ctrl-C)...'); };
    process.on('SIGINT', onSigint);
    const allResults = [];
    let round = 0;
    try {
      while (!stopped && (opts.rounds === null || round < opts.rounds)) {
        round++;
        const results = await checkAll(sites, checkOptions);
        allResults.push(...results);
        if (opts.history) await appendHistory(opts.history, results);
        if (opts.json) {
          console.log(JSON.stringify({ round, results, summary: summarize(results) }));
        } else {
          console.log(`--- Round ${round} · ${new Date().toLocaleTimeString()} ---`);
          for (const r of results) console.log(formatResult(r));
          console.log(formatSummary(summarize(results), `Round ${round} summary`));
        }
        const more = opts.rounds === null || round < opts.rounds;
        if (more && !stopped) await sleep(opts.interval * 1000);
      }
    } finally {
      process.removeListener('SIGINT', onSigint);
    }
    const overall = summarize(allResults);
    if (!opts.json) {
      console.log(formatSummary(overall, `Overall (${round} round${round === 1 ? '' : 's'})`));
      if (opts.history) console.log(`History appended to ${opts.history}`);
    }
    return overall.down === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message}`);
      return 2;
    }
    console.error(`Error: ${err.message}`);
    return 2;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(err); process.exitCode = 2; },
  );
}

module.exports = { parseArgs, loadConfig, formatResult, formatSummary, main };
