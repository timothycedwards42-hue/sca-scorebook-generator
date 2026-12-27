#!/usr/bin/env node
/**
 * Import a folder of PlayCricket Ball-by-Ball CSVs into data/seasons/<season>/<team>/
 * and rebuild data/index.json.
 *
 * Usage:
 *   node scripts/import-csvs-to-library.mjs \
 *     --dir downloads/summer-2026-27/north-shore-u13-1 \
 *     --season "2026-27" \
 *     --team "North Shore U13/1" \
 *     --comp "NSJCA Rep Teams"
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { dir: '', season: '', team: '', comp: '', club: '', grade: '', teamSuffix: '', forceTeam: false, splitByTeam: false, overwrite: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force-team') args.forceTeam = true;
    else if (a === '--split-by-team') args.splitByTeam = true;
    else if (a === '--overwrite') args.overwrite = true;
    else if (a === '--dir' && argv[i + 1]) args.dir = argv[++i];
    else if (a === '--season' && argv[i + 1]) args.season = argv[++i];
    else if (a === '--team' && argv[i + 1]) args.team = argv[++i];
    else if (a === '--comp' && argv[i + 1]) args.comp = argv[++i];
    else if (a === '--club' && argv[i + 1]) args.club = argv[++i];
    else if (a === '--grade' && argv[i + 1]) args.grade = argv[++i];
    else if (a === '--team-suffix' && argv[i + 1]) args.teamSuffix = argv[++i];
  }
  return args;
}

function applyTeamSuffix(rawTeamName, suffix) {
  const base = String(rawTeamName || '').trim();
  const suf = String(suffix || '').trim();
  if (!base || !suf) return base;
  const sLow = suf.toLowerCase();
  let stripped = base;
  if (sLow === '1st grade') stripped = base.replace(/\s+(?:1st|first)(?:\s+grade)?\s*$/i, '').trim();
  else if (sLow === '2nd grade') stripped = base.replace(/\s+(?:2nd|second)(?:\s+grade)?\s*$/i, '').trim();
  else if (sLow === '3rd grade') stripped = base.replace(/\s+(?:3rd|third)(?:\s+grade)?\s*$/i, '').trim();
  else if (sLow === 'pgs') stripped = base.replace(/\s+(?:pgs?|poidevin[\s-]*gray(?:\s+shield)?)\s*$/i, '').trim();
  else if (sLow === 'green shield') stripped = base.replace(/\s+(?:(?:aw\s*)?green\s*shield|awg|gs|u16)\s*$/i, '').trim();
  else if (base.toLowerCase().endsWith(sLow)) return base;
  return `${stripped || base} ${suf}`.trim();
}

function getTeamCountsFromCsvs(srcDir, csvFiles) {
  const counts = {};
  for (const fileName of csvFiles) {
    const raw = fs.readFileSync(path.join(srcDir, fileName), 'utf8').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const seen = new Set();
    for (let i = 1; i < lines.length; i++) {
      const parts = splitCSVLine(lines[i], ',');
      if (parts.length < 4) continue;
      const team = cleanInningsLabel(parts.slice(3).join(','));
      if (!team || /^opponent$/i.test(team) || seen.has(team)) continue;
      seen.add(team);
      counts[team] = (counts[team] || 0) + 1;
    }
  }
  return counts;
}

function detectWholeGradeSplit(srcDir, csvFiles) {
  if (csvFiles.length < 2) return false;
  const counts = getTeamCountsFromCsvs(srcDir, csvFiles);
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (entries.length < 3) return false;
  // If no single team appears in at least 75% of the CSVs, this is a whole-grade download
  return entries[0][1] / csvFiles.length < 0.75;
}

function parseDateMs(d) {
  const m = String(d || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T00:00:00Z`).getTime() : 0;
}

function inferCommonTeamFromCsvs(srcDir, csvFiles, fallbackTeam) {
  if (csvFiles.length < 2) return fallbackTeam;
  const counts = getTeamCountsFromCsvs(srcDir, csvFiles);
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (sorted.length > 0 && sorted[0][1] >= 2 && (sorted.length === 1 || sorted[0][1] > sorted[1][1])) {
    const inferred = sorted[0][0];
    // Only replace fallbackTeam if fallbackTeam doesn't already share a distinctive (non-generic) word with inferred
    const generic = new Set(['boys', 'girls', 'mixed', 'div', 'stage', 'shield', 'gee', 'team', 'teams', 'club', 'cricket', 'district', 'association', 'junior', 'rep', 'u09', 'u10', 'u11', 'u12', 'u13', 'u14', 'u15', 'u16', 'u17', 'u18']);
    const fbWords = String(fallbackTeam || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !generic.has(w));
    const infLow = inferred.toLowerCase();
    const sharesDistinctive = fbWords.some(w => infLow.includes(w));
    if (!sharesDistinctive) {
      console.log(`Inferred actual team name "${inferred}" (appeared in ${sorted[0][1]}/${csvFiles.length} CSVs) instead of generic "${fallbackTeam}".`);
      return inferred;
    }
  }
  return fallbackTeam;
}

function slugify(str, fallback = 'unknown') {
  const s = String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || fallback;
}

function splitCSVLine(line, delim = ',') {
  const res = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      res.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  res.push(cur);
  return res;
}

function cleanInningsLabel(raw) {
  return String(raw || '')
    .replace(/^\d+(?:st|nd|rd|th)\s+innings\s*[-–—:]\s*/i, '')
    .trim();
}

const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
};

function parseFilenameMeta(fileName) {
  const base = fileName.replace(/\.csv$/i, '');
  const mIdx = base.match(/^(\d+)-/);
  const round = mIdx ? String(parseInt(mIdx[1], 10)) : '';
  const mDate = base.match(/(?:mon|tue|wed|thu|fri|sat|sun)-(\d{1,2})-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-(\d{4})/i);
  let date = '';
  if (mDate) {
    const dd = mDate[1].padStart(2, '0');
    const mm = MONTHS[mDate[2].toLowerCase()] || '01';
    date = `${dd}/${mm}/${mDate[3]}`;
  }
  return { round, date };
}

function summarizeSideFromRows(sideNum, team, against, rows) {
  const batters = {};
  const batterOrder = [];
  const bowlers = {};
  const bowlerOrder = [];
  const deliveries = [];
  let byes = 0, legByes = 0, wides = 0, noBalls = 0, totalScore = 0, totalWickets = 0;
  const oversSet = new Set();

  // CSV is reverse-chronological; iterate chronologically
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const m = r.outcome.match(/^(.+?)\s+to\s+(.+?)\s*:\s*(.+)$/i);
    if (!m) continue;
    const bowler = m[1].trim();
    const batter = m[2].trim();
    const evRaw = m[3].trim();
    const ev = evRaw.toLowerCase();

    const overNum = parseInt(String(r.ball).split('.')[0], 10) + 1;
    if (!Number.isNaN(overNum)) oversSet.add(overNum);

    let batterRuns = 0, wideRuns = 0, nbRuns = 0, byeRuns = 0, lbRuns = 0;
    let isLegal = true, isWicket = false;

    if (!ev.includes('no run')) {
      const mRun = ev.match(/(\d+)\s*runs?/);
      if (mRun) batterRuns = parseInt(mRun[1], 10);
    }
    if (/\b\d*\s*wd\b|\bwide\b/.test(ev)) {
      const mw = ev.match(/\b(\d+)\s*wd\b/);
      wideRuns = mw ? parseInt(mw[1], 10) : 1;
      isLegal = false;
    }
    if (/\b\d*\s*nb\b|\bno\s*ball\b/.test(ev)) {
      const mn = ev.match(/\b(\d+)\s*nb\b/);
      nbRuns = mn ? parseInt(mn[1], 10) : 1;
      isLegal = false;
    }
    if (/\b\d*lb\b/.test(ev)) {
      const ml = ev.match(/(\d+)\s*lb/);
      lbRuns = ml ? parseInt(ml[1], 10) : 1;
    }
    if (/\b\d+b\b/.test(ev)) {
      const mb = ev.match(/(\d+)b\b/);
      byeRuns = mb ? parseInt(mb[1], 10) : 1;
    }
    if (ev.includes('dismissed') || /\bout\b/.test(ev)) {
      isWicket = true;
    }

    if (!batters[batter]) {
      batters[batter] = { name: batter, runs: 0, balls: 0, howOut: 'Not out', bowlerOut: '', isDNB: false, events: [] };
      batterOrder.push(batter);
    }
    if (!bowlers[bowler]) {
      bowlers[bowler] = { name: bowler, legalBalls: 0, maidens: 0, wides: 0, noBalls: 0, wickets: 0, runs: 0 };
      bowlerOrder.push(bowler);
    }

    const bat = batters[batter];
    const bwl = bowlers[bowler];

    byes += byeRuns;
    legByes += lbRuns;
    wides += wideRuns;
    noBalls += nbRuns;
    totalScore += batterRuns + wideRuns + nbRuns + byeRuns + lbRuns;

    if (wideRuns > 0) {
      bwl.wides += wideRuns;
      bwl.runs += wideRuns;
    } else if (nbRuns > 0) {
      bwl.noBalls += nbRuns;
      bwl.runs += nbRuns + batterRuns;
      bat.balls += 1;
      bat.runs += batterRuns;
      bat.events.push(batterRuns);
    } else {
      bat.balls += 1;
      bwl.legalBalls += 1;
      if (isWicket) {
        totalWickets += 1;
        bat.events.push(0);
        const evCleanForDis = evRaw.replace(/^(?:\d+\s*(?:runs?|b|lb|wd|nb)\s*,\s*)+/i, '').trim();
        const mDis = evCleanForDis.match(/^(.+?)\s+dismissed$/i);
        const outName = mDis ? mDis[1].trim() : batter;
        if (!batters[outName]) {
          batters[outName] = { name: outName, runs: 0, balls: 0, howOut: 'out', bowlerOut: '', isDNB: false, events: [] };
          batterOrder.push(outName);
        }
        const isRunOut = outName !== batter || ev.includes('run out') || ev.includes('run-out');
        batters[outName].howOut = isRunOut ? 'run out' : 'out';
        batters[outName].bowlerOut = isRunOut ? '' : bowler;
        if (!isRunOut) bwl.wickets += 1;
      } else {
        bat.runs += batterRuns;
        bat.events.push(batterRuns);
        bwl.runs += batterRuns;
      }
    }

    deliveries.push({
      over: overNum,
      ball: r.ball,
      score: String(r.score || '').replace('--', '/'),
      bowler,
      batter,
      batterRuns,
      wideRuns,
      nbRuns,
      byeRuns,
      lbRuns,
      extras: wideRuns + nbRuns + byeRuns + lbRuns,
      isLegal,
      isWicket
    });
  }

  return {
    side: sideNum,
    team,
    against,
    isStage1: false,
    totalScore,
    totalWickets,
    totalOvers: oversSet.size,
    extras: {
      byes,
      legByes,
      wides,
      noBalls,
      penalty: 0,
      total: byes + legByes + wides + noBalls
    },
    batters: batterOrder.map(n => batters[n]),
    bowlers: bowlerOrder.map(n => {
      const b = bowlers[n];
      const full = Math.floor(b.legalBalls / 6);
      const rem = b.legalBalls % 6;
      return {
        name: b.name,
        overs: rem === 0 ? `${full}` : `${full}.${rem}`,
        maidens: b.maidens,
        wides: b.wides,
        noBalls: b.noBalls,
        wickets: b.wickets,
        runs: b.runs
      };
    }),
    fow: [],
    deliveries
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir || !args.season || !args.team) {
    console.error('Usage: node scripts/import-csvs-to-library.mjs --dir <csv-folder> --season "2026-27" --team "North Shore U13/1" [--comp "..."] [--club "..."] [--grade "..."]');
    process.exit(1);
  }

  const srcDir = path.resolve(args.dir);
  const csvFiles = fs.readdirSync(srcDir).filter(f => f.toLowerCase().endsWith('.csv')).sort();
  if (csvFiles.length === 0) {
    console.error(`No .csv files found in ${srcDir}`);
    process.exit(1);
  }

  const shouldSplitByTeam = !args.forceTeam && (args.splitByTeam || detectWholeGradeSplit(srcDir, csvFiles));
  if (!args.forceTeam && !shouldSplitByTeam) {
    args.team = inferCommonTeamFromCsvs(srcDir, csvFiles, args.team);
  }
  if (shouldSplitByTeam) {
    console.log(`Detected whole-grade download (${csvFiles.length} games across multiple teams) — splitting into individual team folders.`);
  }

  const seasonSlug = slugify(args.season, 'season');
  const teamSlug = slugify(args.team, 'team');
  const destDir = path.join(repoRoot, 'data', 'seasons', seasonSlug, teamSlug);
  if (!shouldSplitByTeam) fs.mkdirSync(destDir, { recursive: true });

  let imported = 0;
  let skippedExisting = 0;
  const splitBuckets = new Map();

  const writeOrEnrichGame = (targetDir, targetFileName, payloadObj, sidecarObj, hasSc) => {
    fs.mkdirSync(targetDir, { recursive: true });
    let destPath = path.join(targetDir, targetFileName);
    // Also deduplicate by PlayCricket matchId inside targetDir so round-number or date shifts never create duplicates
    if (!fs.existsSync(destPath) && payloadObj.matchId) {
      for (const existingFile of fs.readdirSync(targetDir).filter(f => f.endsWith('.json'))) {
        try {
          const ex = JSON.parse(fs.readFileSync(path.join(targetDir, existingFile), 'utf8'));
          if (ex.matchId && ex.matchId === payloadObj.matchId) {
            destPath = path.join(targetDir, existingFile);
            break;
          }
        } catch {}
      }
    }
    if (!args.overwrite && fs.existsSync(destPath)) {
      if (sidecarObj && hasSc) {
        try {
          const existing = JSON.parse(fs.readFileSync(destPath, 'utf8'));
          const payloadInnKeys = Object.keys(payloadObj.raw || {}).filter(k => /^innings\d+$/i.test(k));
          const alreadyEnriched = payloadInnKeys.length > 0 && payloadInnKeys.every(k => {
            const hasCsv = Boolean((existing.raw?.[k]?.csv || '').trim());
            const hasSc = Boolean((existing.raw?.[k]?.scorecard || '').trim());
            return !hasCsv || hasSc;
          });
          if (!alreadyEnriched) {
            existing.matchId = sidecarObj.matchId || existing.matchId || '';
            if (sidecarObj.result && existing.match && !existing.match.result) existing.match.result = sidecarObj.result;
            existing.raw = existing.raw || {};
            for (const k of payloadInnKeys) {
              if (!existing.raw[k]) {
                existing.raw[k] = payloadObj.raw[k];
              } else {
                existing.raw[k].scorecard = payloadObj.raw[k].scorecard;
                if (!existing.raw[k].playhqText) existing.raw[k].playhqText = payloadObj.raw[k].playhqText;
              }
            }
            if (Array.isArray(payloadObj.innings) && payloadObj.innings.length > (existing.innings || []).length) {
              existing.innings = payloadObj.innings;
            }
            existing.savedAt = new Date().toISOString();
            fs.writeFileSync(destPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
            console.log(`Enriched existing game with Scorecard & Ball-by-Ball: ${path.relative(repoRoot, destPath)}`);
            imported++;
            return;
          }
        } catch {}
      }
      console.log(`[NOTICE] Already in Match Library — ignored: ${path.relative(repoRoot, destPath)}`);
      skippedExisting++;
      return;
    }
    fs.writeFileSync(destPath, JSON.stringify(payloadObj, null, 2) + '\n', 'utf8');
    console.log(`Imported: ${path.relative(repoRoot, destPath)} (${payloadObj.title})`);
    imported++;
  };

  for (const fileName of csvFiles) {
    const fullPath = path.join(srcDir, fileName);
    const rawCsv = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
    const lines = rawCsv.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;

    const header = lines[0];
    const sideBuckets = new Map();
    const sideOrder = [];

    for (let i = 1; i < lines.length; i++) {
      const parts = splitCSVLine(lines[i], ',');
      if (parts.length < 3) continue;
      const innLabel = (parts.slice(3).join(',') || 'Innings 1').trim();
      if (!sideBuckets.has(innLabel)) {
        sideBuckets.set(innLabel, { lines: [header], rows: [] });
        sideOrder.push(innLabel);
      }
      const bucket = sideBuckets.get(innLabel);
      bucket.lines.push(lines[i]);
      bucket.rows.push({
        ball: (parts[0] || '').trim(),
        score: (parts[1] || '').trim(),
        outcome: (parts[2] || '').trim(),
        innings: innLabel
      });
    }

    // PlayCricket lists innings in reverse-chronological order in CSVs; sort chronologically
    // (1st innings before 2nd innings, reversing arrival order within the same innings number)
    const innOrderNum = (lbl) => {
      const m = String(lbl || '').match(/^(\d+)(?:st|nd|rd|th)\b/i);
      return m ? parseInt(m[1], 10) : 9;
    };
    const origIdx = new Map(sideOrder.map((k, i) => [k, i]));
    sideOrder.sort((a, b) => {
      const da = innOrderNum(a);
      const db = innOrderNum(b);
      if (da !== db) return da - db;
      // Within the same innings number (e.g. both "1st Innings - TeamA" and "1st Innings - TeamB"),
      // PlayCricket CSV is reverse-chronological so later-occurring innings appeared earlier in the CSV
      return origIdx.get(b) - origIdx.get(a);
    });

    // Identify the two distinct teams across all innings labels
    const distinctTeams = [];
    for (const k of sideOrder) {
      const nm = cleanInningsLabel(k);
      if (nm && !distinctTeams.some(t => t.toLowerCase() === nm.toLowerCase())) {
        distinctTeams.push(nm);
      }
    }
    const team1 = distinctTeams[0] || args.team;
    const team2 = distinctTeams[1] || 'Opponent';

    const { round, date } = parseFilenameMeta(fileName);
    const rdPrefix = round ? `Rd ${round}: ` : '';
    const dtSuffix = date ? ` (${date})` : '';
    const title = `${rdPrefix}${team1} vs ${team2}${dtSuffix}`;

    const teamWords = args.team.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2);
    const matchScore = (name) => {
      const low = name.toLowerCase();
      return teamWords.reduce((acc, w) => acc + (low.includes(w) ? 1 : 0), 0);
    };
    const opponent = matchScore(team1) >= matchScore(team2) ? team2 : team1;
    const rdSlug = round ? `rd${round.padStart(2, '0')}` : 'match';
    const oppSlug = slugify(opponent, 'opponent');
    const dateSlug = date ? `-${slugify(date, '')}` : '';
    const jsonFileName = `${rdSlug}-vs-${oppSlug}${dateSlug}.json`;
    const id = `${seasonSlug}/${teamSlug}/${jsonFileName.replace(/\.json$/, '')}`;

    // Build per-innings bucket list (supports 1, 2, 3, or 4 innings for 2-day matches)
    const innBuckets = sideOrder.map(k => {
      const batTeam = cleanInningsLabel(k) || team1;
      const bowlTeam = batTeam.toLowerCase() === team1.toLowerCase() ? team2 : team1;
      const b = sideBuckets.get(k) || { lines: [header], rows: [] };
      return { key: k, batTeam, bowlTeam, lines: b.lines, rows: b.rows };
    });
    if (innBuckets.length === 0) {
      innBuckets.push({ key: '', batTeam: team1, bowlTeam: team2, lines: [header], rows: [] });
    }
    if (innBuckets.length === 1) {
      innBuckets.push({ key: '', batTeam: team2, bowlTeam: team1, lines: [], rows: [] });
    }

    // Load optional auto-scraped PlayCricket match sidecar (.playhq.json) if present
    let sidecar = null;
    const sidecarPath = fullPath.replace(/\.csv$/i, '.playhq.json');
    if (fs.existsSync(sidecarPath)) {
      try {
        sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      } catch {}
    }

    // Align sidecar innings scorecards with CSV innings buckets by batter surname overlap
    const csvSurnames = (rows) => {
      const set = new Set();
      for (const r of rows || []) {
        const m = String(r.outcome || '').match(/\bto\s+([^:,]+?)\s*:/i);
        if (m) {
          const last = m[1].trim().split(/\s+/).pop().toLowerCase();
          if (last.length > 2) set.add(last);
        }
      }
      return set;
    };
    const overlapScore = (surnames, text) => {
      const batOnly = String(text || '').split(/\r?\n[^\r\n]+\bBowling\b/i)[0].toLowerCase();
      let hits = 0;
      for (const s of surnames) if (batOnly.includes(s)) hits++;
      return hits;
    };

    const sidecarInnings = Array.isArray(sidecar?.innings) ? sidecar.innings : [];
    const matchedSidecars = new Array(innBuckets.length).fill(null);
    if (sidecarInnings.length === 2 && innBuckets.length === 2) {
      const b1S = csvSurnames(innBuckets[0].rows);
      const b2S = csvSurnames(innBuckets[1].rows);
      const straight = overlapScore(b1S, sidecarInnings[0].scorecard) + overlapScore(b2S, sidecarInnings[1].scorecard);
      const flipped = overlapScore(b1S, sidecarInnings[1].scorecard) + overlapScore(b2S, sidecarInnings[0].scorecard);
      matchedSidecars[0] = flipped > straight ? sidecarInnings[1] : sidecarInnings[0];
      matchedSidecars[1] = flipped > straight ? sidecarInnings[0] : sidecarInnings[1];
    } else if (sidecarInnings.length > 0) {
      const usedSc = new Set();
      for (let i = 0; i < innBuckets.length; i++) {
        const bS = csvSurnames(innBuckets[i].rows);
        const bOrd = innOrderNum(innBuckets[i].key);
        let bestIdx = -1;
        let bestScore = -1;
        for (let j = 0; j < sidecarInnings.length; j++) {
          if (usedSc.has(j)) continue;
          let sc = overlapScore(bS, sidecarInnings[j].scorecard) * 10;
          const scLabel = String(sidecarInnings[j].label || '');
          if (bOrd === 1 && /\b1st\b/i.test(scLabel)) sc += 5;
          if (bOrd === 2 && /\b2nd\b/i.test(scLabel)) sc += 5;
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = j;
          }
        }
        if (bestIdx !== -1) {
          usedSc.add(bestIdx);
          matchedSidecars[i] = sidecarInnings[bestIdx];
        }
      }
    }

    // Replace generic "Innings 1 Batting" / "Opposition Bowling" headers with actual team names
    const fixHeaders = (scText, batTeam, bowlTeam) => {
      if (!scText) return '';
      return scText
        .replace(/^.*?\s+Batting$/m, `${batTeam} Batting`)
        .replace(/^.*?\s+Bowling$/m, `${bowlTeam} Bowling`);
    };

    const rawInningsObj = {};
    innBuckets.forEach((b, idx) => {
      const scInn = matchedSidecars[idx] || {};
      rawInningsObj[`innings${idx + 1}`] = {
        label: b.batTeam,
        team: b.batTeam,
        against: b.bowlTeam,
        csv: b.lines.length > 1 ? b.lines.join('\n') : '',
        scorecard: fixHeaders(scInn.scorecard || '', b.batTeam, b.bowlTeam),
        playhqText: scInn.playhqText || '',
        ...(Array.isArray(scInn.highlights) && scInn.highlights.length > 0 ? { highlights: scInn.highlights } : {}),
        matchFormat: 'auto',
        overRule: 'auto',
        dotFormat: 'individual',
        preSplit: true,
        dismissalCount: 0
      };
    });

    const payload = {
      schemaVersion: 1,
      id,
      matchId: (sidecar && sidecar.matchId) || '',
      title,
      season: args.season,
      team: args.team,
      opponent,
      savedAt: new Date().toISOString(),
      match: {
        comp: args.comp || '',
        club: args.club || '',
        grade: args.grade || args.team,
        venue: (sidecar && sidecar.venue) || '',
        toss: (sidecar && sidecar.toss) || '',
        umpires: (sidecar && sidecar.umpires) || '',
        startTime: (sidecar && sidecar.startTime) || '',
        round,
        date,
        result: (sidecar && sidecar.result) || '',
        scorers: sidecar ? 'PlayCricket Auto-Sync' : 'PlayCricket Ball-by-Ball CSV'
      },
      innings: innBuckets.map((b, idx) => summarizeSideFromRows(idx + 1, b.batTeam, b.bowlTeam, b.rows)),
      raw: rawInningsObj
    };

    const hasAnySc = matchedSidecars.some(s => Boolean(s && s.scorecard));
    if (shouldSplitByTeam) {
      for (const [rawMyTeam, rawOppTeam] of [[team1, team2], [team2, team1]]) {
        if (!rawMyTeam || /^opponent$/i.test(rawMyTeam)) continue;
        const myTeam = applyTeamSuffix(rawMyTeam, args.teamSuffix);
        const oppTeam = applyTeamSuffix(rawOppTeam || 'Opponent', args.teamSuffix);
        if (!splitBuckets.has(myTeam)) splitBuckets.set(myTeam, []);
        splitBuckets.get(myTeam).push({
          payload,
          sidecar,
          hasSc: hasAnySc,
          team1,
          team2,
          myTeam,
          oppTeam,
          date,
          fileName
        });
      }
      continue;
    }

    writeOrEnrichGame(destDir, jsonFileName, payload, sidecar, hasAnySc);
  }

  if (shouldSplitByTeam) {
    for (const [teamName, entries] of splitBuckets.entries()) {
      entries.sort((a, b) => parseDateMs(a.date) - parseDateMs(b.date) || a.fileName.localeCompare(b.fileName));
      const tSlug = slugify(teamName, 'team');
      const tDir = path.join(repoRoot, 'data', 'seasons', seasonSlug, tSlug);
      entries.forEach((entry, idx) => {
        const rd = String(idx + 1);
        const rdTag = `rd${rd.padStart(2, '0')}`;
        const oppS = slugify(entry.oppTeam, 'opponent');
        const dtS = entry.date ? `-${slugify(entry.date, '')}` : '';
        const fn = `${rdTag}-vs-${oppS}${dtS}.json`;
        const copy = JSON.parse(JSON.stringify(entry.payload));
        copy.id = `${seasonSlug}/${tSlug}/${fn.replace(/\.json$/, '')}`;
        copy.team = teamName;
        copy.opponent = entry.oppTeam;
        copy.title = `Rd ${rd}: ${entry.team1} vs ${entry.team2}${entry.date ? ` (${entry.date})` : ''}`;
        copy.match.round = rd;
        writeOrEnrichGame(tDir, fn, copy, entry.sidecar, entry.hasSc);
      });
    }
  }

  execFileSync(process.execPath, [path.join(__dirname, 'rebuild-index.mjs')], { stdio: 'inherit' });
  if (shouldSplitByTeam) {
    console.log(`\nDone! Imported: ${imported}, Ignored (already in library): ${skippedExisting} across ${splitBuckets.size} team(s) in data/seasons/${seasonSlug}/`);
  } else {
    console.log(`\nDone! Imported: ${imported}, Ignored (already in library): ${skippedExisting} in data/seasons/${seasonSlug}/${teamSlug}/`);
  }
  if (skippedExisting > 0) {
    console.log(`[NOTICE] ${skippedExisting} game(s) already existed in the Match Library and were ignored.`);
  }
}

main();
