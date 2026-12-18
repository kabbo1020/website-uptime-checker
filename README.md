# website-uptime-checker

A **website uptime checker** CLI for Node.js: check whether websites are up
or down ("is my website down?"), measure HTTP response time and status codes,
watch sites on an interval, and keep a CSV history for per-site uptime
reports. It works as a lightweight site monitoring / HTTP status checker /
health-check tool for your own websites, APIs, blogs and side projects —
with zero dependencies, using only Node's built-in `fetch`.

## Features

- **Check many sites at once** — parallel checks with a concurrency limit,
  results always printed in the order you gave them.
- **Clear up/down reasons** — status mismatch, missing keyword, timeout, or
  network error, with the HTTP status code and response time in milliseconds.
- **Expected status & keyword checks** — require an exact status
  (`--expect-status 200`) and/or text in the page body (`--keyword "Welcome"`),
  so a "200 but broken page" still counts as down.
- **Redirects followed** — the final URL after redirects is shown.
- **Smart retries** — retries with backoff only on network errors and 5xx
  responses (a 404 will not fix itself, so it is not retried).
- **Watch mode** — re-check every N seconds for a bounded number of rounds
  (or until Ctrl-C), with per-round and overall uptime %.
- **CSV history + report** — append every check to `history.csv`, then print
  per-site uptime %, average response time, last status and total checks.
- **Config file** — keep your sites in `sites.json` instead of retyping URLs.
- **Script-friendly** — `--json` output and exit codes (0 up / 1 down /
  2 usage error) for cron jobs and CI.
- **Zero dependencies** — nothing to install; Node.js 18+ only.

## Requirements

- Node.js 18 or newer (uses the built-in global `fetch`)

## Quick start

```bash
git clone <this-repo>
cd website-uptime-checker
node src/cli.js check example.com https://nodejs.org
```

No `npm install` needed — there are no dependencies.

## Usage

### Check sites once

```bash
node src/cli.js check example.com https://nodejs.org wikipedia.org
```

Sample output:

```
[UP  ] https://example.com/  status 200   182 ms
[UP  ] https://nodejs.org/  status 200   240 ms
[UP  ] https://wikipedia.org/  status 200   310 ms
       -> https://www.wikipedia.org/
Summary: 3/3 up · 0 down · uptime 100% · avg 244 ms · fastest 182 ms · slowest 310 ms
```

A down site shows why:

```
[DOWN] https://example.com/no-such-page  status 404    96 ms  — unexpected status 404
Summary: 0/1 up · 1 down · uptime 0% · avg 96 ms · fastest 96 ms · slowest 96 ms
```

URLs without a scheme get `https://` added automatically.

### Options

```bash
node src/cli.js check <url...> [options]
```

| Option | Meaning | Default |
| --- | --- | --- |
| `--timeout <ms>` | Per-request timeout | `5000` |
| `--retries <n>` | Retries on network error / 5xx | `2` |
| `--concurrency <n>` | Parallel checks | `5` |
| `--expect-status <n>` | Require this exact HTTP status (default: 200–399 is up) | — |
| `--keyword <text>` | Require this text in the page body | — |
| `--config <file>` | JSON config file with sites to check | — |
| `--history <file>` | Append results to this CSV history file | — |
| `--report <file>` | Print uptime report from a CSV history file | — |
| `--json` | Machine-readable JSON output | off |
| `--interval <seconds>` | Watch mode: seconds between rounds | `60` |
| `--rounds <n>` | Watch mode: stop after N rounds | until Ctrl-C |
| `-h`, `--help` | Show help | — |

Examples:

```bash
# Exact status + keyword check, tighter timeout
node src/cli.js check example.com --expect-status 200 --keyword "Example Domain" --timeout 3000

# JSON output for scripts
node src/cli.js check example.com --json
```

### Config file

`examples/sites.json` — an array of URL strings and/or site objects:

```json
[
  { "name": "Example", "url": "example.com", "expectStatus": 200, "keyword": "Example Domain" },
  { "name": "Node.js", "url": "https://nodejs.org" },
  "https://www.wikipedia.org"
]
```

```bash
node src/cli.js check --config examples/sites.json --history history.csv
```

### Watch mode

Re-check on an interval. `--rounds` bounds the run so it terminates on its
own; without it, press Ctrl-C to stop.

```bash
node src/cli.js watch example.com https://nodejs.org --interval 60 --rounds 10 --history history.csv
```

```
--- Round 1 · 10:00:00 AM ---
[UP  ] https://example.com/  status 200   182 ms
[UP  ] https://nodejs.org/  status 200   240 ms
Round 1 summary: 2/2 up · 0 down · uptime 100% · avg 211 ms · fastest 182 ms · slowest 240 ms
...
Overall (10 rounds): 20/20 up · 0 down · uptime 100% · avg 205 ms · fastest 150 ms · slowest 320 ms
History appended to history.csv
```

### History and uptime report

`--history history.csv` appends one row per check
(`timestamp,url,status,ok,response_ms,error`). Later, turn it into a report:

```bash
node src/cli.js --report history.csv
```

```
Uptime report from history.csv (4 checks)

https://example.com/
  uptime 100%  (2/2 checks up)
  avg response 170 ms
  last status 200 (up) at 2026-12-18T10:01:00.000Z
https://example.com/no-such-page
  uptime 0%  (0/1 checks up)
  avg response 96 ms
  last status 404 (down) at 2026-12-18T10:00:00.000Z
```

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | All sites up (or report printed) |
| `1` | At least one site down |
| `2` | Usage error (bad option, missing URL, unreadable config/history) |

That makes cron/CI use easy:

```bash
node src/cli.js check example.com --history history.csv || echo "site down!"
```

### Use as a library

Core logic lives in `src/checker.js` and is exported for reuse and tests:

```js
const { checkAll, summarize } = require('./src/checker');

const results = await checkAll(['example.com', 'https://nodejs.org'], {
  timeout: 5000, retries: 2, concurrency: 5,
});
console.log(summarize(results));
```

## Tests

```bash
npm test
```

Tests use Node's built-in test runner against a local HTTP server on an
ephemeral port — no external network needed.

## Keywords

website uptime checker, is my website down, website down checker, HTTP status
checker, site monitoring, website monitoring, uptime monitor, health check,
response time checker, ping website, check website status, nodejs cli,
zero dependency

## License

MIT — see [LICENSE](LICENSE).

Built by Abdullah Tools.
