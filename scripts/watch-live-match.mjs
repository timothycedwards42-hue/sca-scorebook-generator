#!/usr/bin/env node
/**
 * Semi-live PlayCricket match watcher (Scorecard + Ball-by-Ball + FrogBox highlights).
 * Reuses scrapeMatchPage() from download-playcricket-csvs.mjs without needing post-game CSVs.
 *
 * Usage:
 *   npm run watch-live -- --match-id <id-or-url> [--interval 90] [--out data/live/<id>.json] [--once] [--headed]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrapeMatchPage } from './download-playcricket-csvs.mjs';

function extractMatchId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const urlMatch = s.match(/play\.cricket\.com\.au\/match\/([a-f0-9-]{8,})/i);
  if (urlMatch) return urlMatch[1];
  const qpMatch = s.match(/[?&]matchId=([a-f0-9-]{8,})/i);
  if (qpMatch) return qpMatch[1];
  return s;
}

function parseArgs(argv) {
  const args = {
    matchId: '',
    intervalSec: 90,
    out: '',
    once: false,
    headed: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--match-id' || a === '--url') args.matchId = extractMatchId(argv[++i]);
    else if (a === '--interval') args.intervalSec = Math.max(20, Number(argv[++i]) || 90);
    else if (a === '--out') args.out = String(argv[++i] || '').trim();
    else if (a === '--once') args.once = true;
    else if (a === '--headed') args.headed = true;
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`
PlayCricket Semi-Live Match Watcher

Usage:
  npm run watch-live -- --match-id <matchId-or-url> [options]

Options:
  --match-id <id>     PlayCricket match ID or full match URL
  --url <url>         Alias for --match-id
  --interval <sec>    Seconds between polls (default: 90, min: 20)
  --out <path>        Output JSON path (default: data/live/<matchId>.json)
  --once              Fetch a single snapshot and exit
  --headed            Show the Chromium browser window
  --help              Show this help message
`);
}

function snapshotHash(data) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ result: data.result || '', innings: data.innings || [] }))
    .digest('hex')
    .slice(0, 12);
}

function isMatchComplete(resultText) {
  return /\b(won by|tied|draw|abandoned|no result|washout)\b/i.test(String(resultText || ''));
}

function fmtClock() {
  return new Date().toLocaleTimeString('en-AU', { hour12: false });
}

function countBbbLines(playhqText) {
  return String(playhqText || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean).length;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.matchId) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const outFile = path.resolve(args.out || path.join('data', 'live', `${args.matchId}.json`));
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    console.error('Playwright is not installed yet. Run:\n  npm install && npx playwright install chromium');
    process.exit(1);
  }

  let stopping = false;
  const requestStop = () => {
    if (!stopping) {
      stopping = true;
      console.log(`\n[${fmtClock()}] Stopping watcher cleanly...`);
    }
  };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);

  const browser = await playwright.chromium.launch({ headless: !args.headed });
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();

  console.log(`[${fmtClock()}] Watching match ${args.matchId} every ${args.intervalSec}s → ${outFile}`);
  if (args.once) console.log(`[${fmtClock()}] Single-snapshot mode (--once)`);

  let lastHash = '';
  let pollCount = 0;

  try {
    while (!stopping) {
      pollCount++;
      try {
        const data = await scrapeMatchPage(page, args.matchId);
        const hash = snapshotHash(data);
        const complete = isMatchComplete(data.result);
        const innSummary = (data.innings || [])
          .map((inn, idx) => `Inn${idx + 1}: ${countBbbLines(inn.playhqText)} bbb lines`)
          .join(', ');

        if (hash !== lastHash || args.once) {
          const payload = {
            ...data,
            updatedAt: new Date().toISOString(),
            pollCount,
            contentHash: hash,
            isComplete: complete
          };
          fs.writeFileSync(outFile, JSON.stringify(payload, null, 2), 'utf8');
          lastHash = hash;
          console.log(`[${fmtClock()}] Poll #${pollCount} UPDATED (${innSummary || 'no innings yet'}${data.result ? ` · "${data.result}"` : ''})`);
        } else {
          console.log(`[${fmtClock()}] Poll #${pollCount} no change (${innSummary || 'no innings yet'})`);
        }

        if (complete) {
          console.log(`[${fmtClock()}] Match appears complete ("${data.result}") — exiting watcher.`);
          break;
        }
      } catch (err) {
        console.error(`[${fmtClock()}] Poll #${pollCount} error: ${err.message}`);
      }

      if (args.once || stopping) break;
      // Sleep in 1s chunks so Ctrl+C exits promptly
      for (let s = 0; s < args.intervalSec && !stopping; s++) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  } finally {
    await browser.close();
  }
}

main();
