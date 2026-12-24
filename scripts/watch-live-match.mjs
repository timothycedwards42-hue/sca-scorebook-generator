#!/usr/bin/env node
/**
 * Semi-live PlayCricket match watcher (Scorecard + Ball-by-Ball + FrogBox highlights).
 * Reuses scrapeMatchPage() from download-playcricket-csvs.mjs without needing post-game CSVs.
 *
 * Usage:
 *   npm run watch-live -- --match-id <id-or-url> [--team "<Team Name>"] [--interval 60] [--max-minutes 360] [--push-supabase] [--once] [--headed]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { scrapeMatchPage } from './download-playcricket-csvs.mjs';
import {
  slugify,
  cleanPlayerName,
  teamNameMatches,
  parseScorecardText,
  oversToBalls
} from './lib/cricket-utils.mjs';

const CONTROL_RECORD_ID = 'live_watch_control';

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
    matchUrl: '',
    teamName: '',
    opponent: '',
    season: '2026-27',
    intervalSec: 60,
    maxMinutes: 360,
    out: '',
    pushSupabase: false,
    controlId: CONTROL_RECORD_ID,
    once: false,
    headed: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--match-id' || a === '--url') {
      const raw = String(argv[++i] || '').trim();
      args.matchUrl = raw;
      args.matchId = extractMatchId(raw);
    }
    else if (a === '--team') args.teamName = String(argv[++i] || '').trim();
    else if (a === '--opponent') args.opponent = String(argv[++i] || '').trim();
    else if (a === '--season') args.season = String(argv[++i] || '2026-27').trim();
    else if (a === '--interval') args.intervalSec = Math.max(20, Number(argv[++i]) || 60);
    else if (a === '--max-minutes') args.maxMinutes = Math.max(5, Number(argv[++i]) || 360);
    else if (a === '--control-id') args.controlId = String(argv[++i] || CONTROL_RECORD_ID).trim();
    else if (a === '--out') args.out = String(argv[++i] || '').trim();
    else if (a === '--push-supabase') args.pushSupabase = true;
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
  --team <name>       Exact PlayCricket team name (required for --push-supabase)
  --opponent <name>   Optional opponent name override
  --season <label>    Season label (default: 2026-27)
  --interval <sec>    Seconds between polls (default: 60, min: 20)
  --max-minutes <n>   Safety auto-stop duration in minutes (default: 360)
  --push-supabase     Upsert live snapshots into Supabase & check remote stop flag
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

function parseScoreFromLabel(label = '', scorecard = '') {
  const src = `${label || ''}\n${String(scorecard || '').slice(0, 400)}`;
  const m = src.match(/(\d+)\s*\/\s*(\d+)(?:\s*\(([\d.]+)\s*(?:ov|overs)?\))?/i);
  if (!m) return { runs: null, wickets: null, overs: null };
  return {
    runs: Number(m[1]),
    wickets: Number(m[2]),
    overs: m[3] ? Number(m[3]) : null
  };
}

function cleanRadioTeamName(label = '') {
  return String(label || '')
    .replace(/\b\d+\s*\/\s*\d+.*$/, '')
    .replace(/\(\s*[\d.]+\s*(?:ov|overs)?\s*\).*$/i, '')
    .replace(/^\s*(?:1st|2nd|first|second)\s+innings\s*[-–:]?\s*/i, '')
    .trim();
}

function getSupabaseOrigin(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function sbHeaders(serviceKey, prefer = 'resolution=merge-duplicates,return=minimal') {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
    Prefer: prefer
  };
}

async function sbUpsert(baseUrl, serviceKey, table, onConflict, rows) {
  if (!rows || !rows.length) return true;
  const url = `${getSupabaseOrigin(baseUrl)}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: sbHeaders(serviceKey),
    body: JSON.stringify(rows)
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Supabase upsert into ${table} failed (${res.status}): ${txt}`);
  }
  return true;
}

async function pruneStaleLivePlayerStats(baseUrl, serviceKey, matchKey, teamName, statsRows) {
  if (!matchKey || !teamName || !Array.isArray(statsRows) || !statsRows.length) return;
  const origin = getSupabaseOrigin(baseUrl);
  const listUrl = `${origin}/rest/v1/player_match_stats?select=player_name&match_key=eq.${encodeURIComponent(matchKey)}&team=eq.${encodeURIComponent(teamName)}`;
  const listRes = await fetch(listUrl, { headers: sbHeaders(serviceKey, 'return=representation') });
  if (!listRes.ok) return;
  const existing = await listRes.json().catch(() => []);
  const validSet = new Set(statsRows.map((r) => String(r.player_name || '').trim()).filter(Boolean));
  const staleNames = existing
    .map((r) => String(r.player_name || '').trim())
    .filter((nm) => nm && !validSet.has(nm));
  for (const staleName of staleNames) {
    const delUrl = `${origin}/rest/v1/player_match_stats?match_key=eq.${encodeURIComponent(matchKey)}&team=eq.${encodeURIComponent(teamName)}&player_name=eq.${encodeURIComponent(staleName)}`;
    const delRes = await fetch(delUrl, { method: 'DELETE', headers: sbHeaders(serviceKey, 'return=minimal') });
    if (delRes.ok) {
      console.log(`[${fmtClock()}] Pruned stale player row: ${staleName}`);
    }
  }
}

async function readControlStatus(baseUrl, serviceKey, controlId) {
  try {
    const url = `${getSupabaseOrigin(baseUrl)}/rest/v1/cricket_analyses?select=id,report&id=eq.${encodeURIComponent(controlId)}`;
    const res = await fetch(url, { headers: sbHeaders(serviceKey, 'return=representation') });
    if (!res.ok) return null;
    const rows = await res.json();
    return rows?.[0]?.report || null;
  } catch {
    return null;
  }
}

async function writeControlStatus(baseUrl, serviceKey, controlId, patch) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const existing = (await readControlStatus(baseUrl, serviceKey, controlId)) || {};
  const report = {
    ...existing,
    _liveWatchControl: true,
    ...patch
  };
  const row = {
    id: controlId,
    player_name: '__live_watch_control__',
    discipline: 'live_training',
    session_tag: report.teamName ? `Live Watch · ${report.teamName}` : 'Live Watch Control',
    file_stamp: stamp,
    saved_at: now.toISOString(),
    handedness: '',
    style: '',
    thumbnail: null,
    clips_meta: [],
    report
  };
  await sbUpsert(baseUrl, serviceKey, 'cricket_analyses', 'id', [row]).catch((err) => {
    console.warn(`[${fmtClock()}] Could not update live_watch_control: ${err.message}`);
  });
}

function buildLiveSupabasePayload(data, args) {
  const teamName = args.teamName || 'Live Team';
  const matchKey = `live_${args.season}_${slugify(teamName)}_${args.matchId}`;
  const rawInns = Array.isArray(data.innings) ? data.innings : [];

  const innNames = rawInns.map((inn, i) => cleanRadioTeamName(inn?.radioLabel || '') || (i === 0 ? teamName : 'Opposition'));
  let opponent = args.opponent || '';
  if (!opponent) {
    opponent = innNames.find((nm) => nm && !teamNameMatches(nm, teamName)) || 'Opposition';
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const matchRow = {
    id: matchKey,
    match_id: args.matchId,
    season: args.season,
    team: teamName,
    opponent,
    grade: '',
    round: null,
    match_date: todayIso,
    date_display: todayIso,
    result: String(data.result || 'Live'),
    venue: String(data.venue || '')
  };

  const inningsRows = [];
  const perPlayer = new Map();
  const getPlayerRow = (rawName) => {
    const clean = cleanPlayerName(rawName);
    if (!clean) return null;
    if (!perPlayer.has(clean)) {
      perPlayer.set(clean, {
        match_key: matchKey,
        match_id: args.matchId,
        season: args.season,
        team: teamName,
        opponent,
        round: null,
        match_date: todayIso,
        player_name: clean,
        batted: false,
        batting_order: null,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        dismissal: '',
        not_out: false,
        bowled: false,
        overs: '0',
        balls_bowled: 0,
        maidens: 0,
        runs_conceded: 0,
        wickets: 0,
        wides: 0,
        no_balls: 0,
        catches: 0,
        catches_wk: 0,
        run_outs: 0,
        stumpings: 0
      });
    }
    return perPlayer.get(clean);
  };

  for (let idx = 0; idx < Math.min(rawInns.length, 2); idx++) {
    const rawInn = rawInns[idx];
    const parsed = parseScorecardText(rawInn?.scorecard || '');
    const batTeam = innNames[idx] || (idx === 0 ? teamName : opponent);
    const bowlTeam = innNames.find((nm, j) => j !== idx && nm) || (teamNameMatches(batTeam, teamName) ? opponent : teamName);
    const lblScore = parseScoreFromLabel(rawInn?.radioLabel || '', rawInn?.scorecard || '');

    const batRunsSum = parsed.batters.reduce((a, b) => a + (Number(b.runs) || 0), 0);
    const bowlBallsSum = parsed.bowlers.reduce((a, bw) => a + (Number(bw.ballsBowled) || oversToBalls(bw.overs || 0)), 0);
    const wktsSum = parsed.batters.filter((b) => b.batted && !b.notOut).length;
    const totalScore = lblScore.runs !== null ? lblScore.runs : batRunsSum;
    const totalWickets = lblScore.wickets !== null ? lblScore.wickets : wktsSum;
    const totalOvers = lblScore.overs !== null
      ? lblScore.overs
      : Number(`${Math.floor(bowlBallsSum / 6)}.${bowlBallsSum % 6}`);

    inningsRows.push({
      match_key: matchKey,
      innings_number: idx + 1,
      season: args.season,
      batting_team: batTeam,
      bowling_team: bowlTeam,
      total_score: totalScore,
      total_wickets: totalWickets,
      total_overs: totalOvers,
      raw_scorecard: String(rawInn?.scorecard || '')
    });

    const isOurBat = teamNameMatches(batTeam, teamName);
    const isOurBowl = teamNameMatches(bowlTeam, teamName);
    if (isOurBat) {
      parsed.batters.forEach((b, bIdx) => {
        const row = getPlayerRow(b.name);
        if (!row) return;
        row.batted = Boolean(b.batted);
        if (row.batting_order === null) row.batting_order = bIdx + 1;
        row.runs += Number(b.runs) || 0;
        row.balls += Number(b.balls) || 0;
        row.fours += Number(b.fours) || 0;
        row.sixes += Number(b.sixes) || 0;
        row.dismissal = b.dismissal || row.dismissal;
        row.not_out = Boolean(b.notOut);
      });
    }
    if (isOurBowl) {
      for (const bw of parsed.bowlers) {
        const row = getPlayerRow(bw.name);
        if (!row) continue;
        row.bowled = true;
        row.balls_bowled += Number(bw.ballsBowled) || 0;
        row.overs = `${Math.floor(row.balls_bowled / 6)}.${row.balls_bowled % 6}`;
        row.maidens += Number(bw.maidens) || 0;
        row.runs_conceded += Number(bw.runsConceded) || 0;
        row.wickets += Number(bw.wickets) || 0;
        row.wides += Number(bw.wides) || 0;
        row.no_balls += Number(bw.noBalls) || 0;
      }
      for (const fl of parsed.fielders) {
        const row = getPlayerRow(fl.name);
        if (!row) continue;
        row.catches += Number(fl.catches) || 0;
        row.catches_wk += Number(fl.catchesWk) || 0;
        row.run_outs += Number(fl.runOuts) || 0;
        row.stumpings += Number(fl.stumpings) || 0;
      }
    }
  }

  return {
    matchRow,
    inningsRows,
    statsRows: Array.from(perPlayer.values())
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.matchId) {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const canPushSupabase = args.pushSupabase && Boolean(supabaseUrl && serviceKey);
  if (args.pushSupabase && !canPushSupabase) {
    console.warn(`[${fmtClock()}] --push-supabase requested, but SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing. Writing local JSON only.`);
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

  const deadlineMs = Date.now() + args.maxMinutes * 60 * 1000;
  console.log(`[${fmtClock()}] Watching match ${args.matchId}${args.teamName ? ` (${args.teamName})` : ''} every ${args.intervalSec}s (max ${args.maxMinutes}m) → ${outFile}${canPushSupabase ? ' + Supabase' : ''}`);
  if (args.once) console.log(`[${fmtClock()}] Single-snapshot mode (--once)`);

  if (canPushSupabase) {
    await writeControlStatus(supabaseUrl, serviceKey, args.controlId, {
      teamName: args.teamName,
      matchUrl: args.matchUrl || `https://play.cricket.com.au/match/${args.matchId}`,
      matchId: args.matchId,
      intervalSec: args.intervalSec,
      maxMinutes: args.maxMinutes,
      status: 'watching',
      lastPollAt: new Date().toISOString(),
      error: '',
      runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
        ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : ''
    });
  }

  let lastHash = '';
  let pollCount = 0;
  let finalStatus = 'stopped';

  try {
    while (!stopping && Date.now() < deadlineMs) {
      if (canPushSupabase) {
        const ctrl = await readControlStatus(supabaseUrl, serviceKey, args.controlId);
        if (ctrl?.status === 'stop_requested') {
          console.log(`[${fmtClock()}] Remote stop requested from Field Mode — exiting cleanly.`);
          finalStatus = 'stopped';
          break;
        }
      }

      pollCount++;
      try {
        const data = await scrapeMatchPage(page, args.matchId);
        const hash = snapshotHash(data);
        const complete = isMatchComplete(data.result);
        const innSummary = (data.innings || [])
          .map((inn, idx) => `Inn${idx + 1}: ${countBbbLines(inn.playhqText)} bbb lines`)
          .join(', ');

        let pushedSummary = innSummary || 'no innings yet';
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

          if (canPushSupabase) {
            const { matchRow, inningsRows, statsRows } = buildLiveSupabasePayload(data, args);
            await sbUpsert(supabaseUrl, serviceKey, 'matches', 'id', [matchRow]);
            await sbUpsert(supabaseUrl, serviceKey, 'innings', 'match_key,innings_number', inningsRows);
            if (statsRows.length > 0) {
              await sbUpsert(supabaseUrl, serviceKey, 'player_match_stats', 'match_key,team,player_name', statsRows);
              await pruneStaleLivePlayerStats(supabaseUrl, serviceKey, matchRow.id, matchRow.team, statsRows);
            }
            if (inningsRows.length > 0) {
              pushedSummary = inningsRows
                .map((r) => `${r.batting_team}: ${r.total_score}/${r.total_wickets} (${r.total_overs})`)
                .join(' · ');
            }
          }
          console.log(`[${fmtClock()}] Poll #${pollCount} UPDATED (${pushedSummary}${data.result ? ` · "${data.result}"` : ''})`);
        } else {
          console.log(`[${fmtClock()}] Poll #${pollCount} no change (${pushedSummary})`);
        }

        if (canPushSupabase) {
          await writeControlStatus(supabaseUrl, serviceKey, args.controlId, {
            status: complete ? 'completed' : 'watching',
            lastPollAt: new Date().toISOString(),
            lastSummary: `${pushedSummary}${data.result ? ` · ${data.result}` : ''}`,
            error: ''
          });
        }

        if (complete) {
          console.log(`[${fmtClock()}] Match appears complete ("${data.result}") — exiting watcher.`);
          finalStatus = 'completed';
          break;
        }
      } catch (err) {
        console.error(`[${fmtClock()}] Poll #${pollCount} error: ${err.message}`);
        if (canPushSupabase) {
          await writeControlStatus(supabaseUrl, serviceKey, args.controlId, {
            status: 'error',
            lastPollAt: new Date().toISOString(),
            error: err.message
          });
        }
      }

      if (args.once || stopping) break;
      for (let s = 0; s < args.intervalSec && !stopping; s++) {
        await new Promise(r => setTimeout(r, 1000));
        // Check remote stop every 10s so Field Mode Stop feels snappy
        if (canPushSupabase && s > 0 && s % 10 === 0) {
          const ctrl = await readControlStatus(supabaseUrl, serviceKey, args.controlId);
          if (ctrl?.status === 'stop_requested') {
            console.log(`[${fmtClock()}] Remote stop requested from Field Mode — exiting cleanly.`);
            stopping = true;
            finalStatus = 'stopped';
            break;
          }
        }
      }
    }
  } finally {
    if (canPushSupabase) {
      await writeControlStatus(supabaseUrl, serviceKey, args.controlId, {
        status: finalStatus,
        lastPollAt: new Date().toISOString()
      });
    }
    await browser.close();
  }
}

main();
