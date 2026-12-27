#!/usr/bin/env node
/**
 * Enrich saved match JSONs in data/seasons/ with Venue, Toss, Umpires, and missing matchIds
 * directly from PlayCricket's Match Summary & Officials JSON API (no browser needed).
 *
 * Usage:
 *   node scripts/enrich-match-metadata.mjs --season "2026-27" --team "North Shore U13/1"
 *   node scripts/enrich-match-metadata.mjs --season "2026-27" --team "North Shore" --force
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { fetchMatchSummaryApi } from './download-playcricket-csvs.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { season: '', team: '', force: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--season' && argv[i + 1]) args.season = argv[++i];
    else if (a === '--team' && argv[i + 1]) args.team = argv[++i];
    else if (a === '--force') args.force = true;
    else if (a === '--dry-run') args.dryRun = true;
  }
  return args;
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function parseIsoDateToDDMMYYYY(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

async function fetchGradeMatches(gradeId) {
  if (!gradeId) return [];
  try {
    const url = `https://grassrootsapiproxy.cricket.com.au/scores/grades/${encodeURIComponent(gradeId)}/matches?jsconfig=eccn%3Atrue`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.matches) ? data.matches : [];
  } catch {
    return [];
  }
}

function findMatchingGradeFixture(gradeMatches, gameDoc) {
  const targetRound = String(gameDoc.match?.round || '').trim();
  const targetDate = String(gameDoc.match?.date || '').trim();
  const oppTokens = norm(gameDoc.opponent).split(' ').filter(t => t.length >= 3 && !/^(div|gee|shield|cup|boys|girls)$/.test(t));
  const teamTokens = norm(gameDoc.team).split(' ').filter(t => t.length >= 3 && !/^(div|gee|shield|cup|boys|girls)$/.test(t));

  let best = null;
  let bestScore = 0;
  for (const m of gradeMatches) {
    const mRoundNum = String(m.round?.name || m.round?.shortName || '').replace(/\D+/g, '');
    const mDate = parseIsoDateToDDMMYYYY(m.matchSchedule?.[0]?.startDateTime);
    const mTeamsText = norm((m.teams || []).map(t => t.displayName || t.name).join(' '));

    let score = 0;
    if (targetRound && mRoundNum && targetRound === mRoundNum) score += 4;
    if (targetDate && mDate && targetDate === mDate) score += 4;
    const oppHits = oppTokens.filter(t => mTeamsText.includes(t)).length;
    const teamHits = teamTokens.filter(t => mTeamsText.includes(t)).length;
    if (oppHits > 0) score += 3 + oppHits;
    if (teamHits > 0) score += 3 + teamHits;

    if (score > bestScore && oppHits > 0 && teamHits > 0) {
      bestScore = score;
      best = m;
    }
  }
  return bestScore >= 10 ? best : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.season || !args.team) {
    console.error('Usage: node scripts/enrich-match-metadata.mjs --season "2026-27" --team "North Shore U13/1" [--force] [--dry-run]');
    process.exit(1);
  }

  const indexPath = path.join(repoRoot, 'data', 'index.json');
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const seasonLow = args.season.toLowerCase();
  const teamLow = args.team.toLowerCase();

  const matching = (idx.games || []).filter(g =>
    String(g.season || '').toLowerCase() === seasonLow &&
    (String(g.team || '').toLowerCase() === teamLow || String(g.team || '').toLowerCase().includes(teamLow))
  );

  if (matching.length === 0) {
    console.error(`No games found for season="${args.season}" team="${args.team}".`);
    process.exit(1);
  }

  console.log(`Enriching ${matching.length} match(es) for "${args.team}" (${args.season})...`);

  const loaded = matching.map(entry => {
    const absPath = path.join(repoRoot, entry.path);
    const doc = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    return { entry, absPath, doc };
  });

  // First pass: fetch summary API for games that already have a matchId, and discover gradeId(s)
  const discoveredGradeIds = new Set();
  const summaryCache = new Map();

  for (const item of loaded) {
    const matchId = item.doc.matchId || '';
    if (!matchId) continue;
    const info = await fetchMatchSummaryApi(matchId);
    summaryCache.set(matchId, info);
    if (info.gradeId) discoveredGradeIds.add(info.gradeId);
  }

  // Second pass: for any game missing matchId, recover it from the discovered grade's fixture list
  let gradeMatches = [];
  if (loaded.some(item => !item.doc.matchId) && discoveredGradeIds.size > 0) {
    for (const gid of discoveredGradeIds) {
      const gm = await fetchGradeMatches(gid);
      gradeMatches = gradeMatches.concat(gm);
    }
    for (const item of loaded) {
      if (item.doc.matchId) continue;
      const fx = findMatchingGradeFixture(gradeMatches, item.doc);
      if (fx && fx.id) {
        item.doc.matchId = fx.id;
        console.log(`  Recovered matchId for Rd ${item.doc.match?.round || '?'} vs ${item.doc.opponent}: ${fx.id}`);
        const info = await fetchMatchSummaryApi(fx.id);
        summaryCache.set(fx.id, info);
      }
    }
  }

  // Apply updates and save
  let updatedCount = 0;
  for (const item of loaded) {
    const { doc, absPath } = item;
    const info = doc.matchId ? summaryCache.get(doc.matchId) : null;
    if (!info) {
      console.log(`  [skip] Rd ${doc.match?.round || '?'} vs ${doc.opponent}: no matchId found`);
      continue;
    }

    doc.match = doc.match || {};
    let changed = false;

    if (info.venue && (args.force || !doc.match.venue)) {
      if (doc.match.venue !== info.venue) { doc.match.venue = info.venue; changed = true; }
    }
    if (info.toss && (args.force || !doc.match.toss)) {
      if (doc.match.toss !== info.toss) { doc.match.toss = info.toss; changed = true; }
    }
    if (info.umpires && (args.force || !doc.match.umpires)) {
      if (doc.match.umpires !== info.umpires) { doc.match.umpires = info.umpires; changed = true; }
    }
    if (info.result && !doc.match.result) {
      doc.match.result = info.result;
      changed = true;
    }

    if (changed) {
      updatedCount++;
      console.log(
        `  [updated] Rd ${doc.match.round || '?'} vs ${doc.opponent} -> venue="${doc.match.venue || ''}" | toss="${doc.match.toss || ''}" | umpires="${doc.match.umpires || ''}"`
      );
      if (!args.dryRun) {
        fs.writeFileSync(absPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      }
    } else {
      console.log(
        `  [ok]      Rd ${doc.match.round || '?'} vs ${doc.opponent} -> venue="${doc.match.venue || ''}" | toss="${doc.match.toss || ''}"`
      );
    }
  }

  if (updatedCount > 0 && !args.dryRun) {
    execFileSync(process.execPath, [path.join(__dirname, 'rebuild-index.mjs')], { stdio: 'inherit', cwd: repoRoot });
  }
  console.log(`\nDone! Updated ${updatedCount} of ${loaded.length} match file(s).`);
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
