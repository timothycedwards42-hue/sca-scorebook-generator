#!/usr/bin/env node
/**
 * Automatically discover and incrementally sync ALL teams stored in the current season
 * (default: data/seasons/2026-27/) plus any explicit entries in data/tracked-teams.json.
 *
 * Uses --skip-library-dir so only newly played rounds are downloaded from PlayCricket.
 *
 * Usage:
 *   node scripts/sync-current-season.mjs --dry-run
 *   node scripts/sync-current-season.mjs [--season 2026-27] [--playcricket-season "Summer 2026/27"]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function slugify(s, fallback = 'unknown') {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || fallback;
}

function getArg(argv, flag, fallback = '') {
  const i = argv.indexOf(flag);
  return (i !== -1 && argv[i + 1]) ? argv[i + 1].trim() : fallback;
}

function loadTeamsToSync(librarySeason, playcricketSeason) {
  const byKey = new Map();

  // 1. Load explicit entries from data/tracked-teams.json first (highest priority for org/grade/team overrides)
  const trackedPath = path.join(repoRoot, 'data', 'tracked-teams.json');
  if (fs.existsSync(trackedPath)) {
    const cfg = JSON.parse(fs.readFileSync(trackedPath, 'utf8'));
    for (const t of (cfg.teams || [])) {
      if (t.librarySeason !== librarySeason) continue;
      const key = `${t.librarySeason}::${slugify(t.libraryTeam)}`;
      byKey.set(key, { ...t });
    }
  }

  // 2. Auto-discover any additional teams stored in data/seasons/<librarySeason>/
  const seasonDir = path.join(repoRoot, 'data', 'seasons', librarySeason);
  if (fs.existsSync(seasonDir)) {
    const dirs = fs.readdirSync(seasonDir).filter(d => !d.startsWith('.')).sort();
    for (const dirSlug of dirs) {
      const full = path.join(seasonDir, dirSlug);
      if (!fs.statSync(full).isDirectory()) continue;
      const key = `${librarySeason}::${dirSlug}`;
      if (byKey.has(key)) continue;

      const firstJson = fs.readdirSync(full).find(f => f.endsWith('.json'));
      if (!firstJson) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(full, firstJson), 'utf8'));
        const teamName = (j.team || dirSlug).trim();
        let org = (j.match?.club || '').trim();
        const grade = (j.match?.grade || teamName).trim();
        if (!org) continue;
        // Association-level grade (grade differs from teamName) needs --team filter
        const isAssociationGrade = grade.toLowerCase() !== teamName.toLowerCase() && !/rep teams/i.test(org);
        byKey.set(key, {
          org,
          season: playcricketSeason,
          grade,
          ...(isAssociationGrade ? { team: teamName } : {}),
          librarySeason,
          libraryTeam: teamName
        });
      } catch {}
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.libraryTeam.localeCompare(b.libraryTeam));
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const librarySeason = getArg(argv, '--season', '2026-27');
  const playcricketSeason = getArg(argv, '--playcricket-season', 'Summer 2026/27');

  const teams = loadTeamsToSync(librarySeason, playcricketSeason);
  console.log(`Discovered ${teams.length} team(s) in ${librarySeason} for weekly sync.`);

  if (dryRun) {
    teams.forEach((t, i) => {
      console.log(`  ${String(i + 1).padStart(2, ' ')}. ${t.libraryTeam}  [org="${t.org}" | grade="${t.grade}"${t.team ? ` | team="${t.team}"` : ''}]`);
    });
    return;
  }

  let failedTeams = 0;
  let importedTeams = 0;

  for (let i = 0; i < teams.length; i++) {
    const t = teams[i];
    const outDir = path.join(repoRoot, 'downloads', slugify(t.librarySeason), slugify(t.libraryTeam));
    const libDir = path.join(repoRoot, 'data', 'seasons', slugify(t.librarySeason), slugify(t.libraryTeam));
    const dlArgs = [
      path.join(repoRoot, 'scripts', 'download-playcricket-csvs.mjs'),
      '--org', t.org,
      '--season', t.season,
      '--out', outDir,
      '--skip-library-dir', libDir,
      '--delay', '800'
    ];
    if (t.grade) dlArgs.push('--grade', t.grade);
    if (t.team) dlArgs.push('--team', t.team);

    console.log(`\n=== [${i + 1}/${teams.length}] Syncing ${t.libraryTeam} (${t.librarySeason}) ===`);
    try {
      execFileSync(process.execPath, dlArgs, { stdio: 'inherit', cwd: repoRoot });
      if (fs.existsSync(outDir) && fs.readdirSync(outDir).some(f => f.endsWith('.csv'))) {
        const impArgs = [
          path.join(repoRoot, 'scripts', 'import-csvs-to-library.mjs'),
          '--dir', outDir,
          '--season', t.librarySeason,
          '--team', t.libraryTeam,
          '--club', t.org,
          '--grade', t.grade || t.libraryTeam,
          '--force-team'
        ];
        execFileSync(process.execPath, impArgs, { stdio: 'inherit', cwd: repoRoot });
        importedTeams++;
      } else {
        console.log(`No new rounds to import for ${t.libraryTeam}.`);
      }
    } catch (err) {
      failedTeams++;
      console.warn(`[WARN] Sync failed for ${t.libraryTeam}: ${err.message}`);
    } finally {
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
    }
  }

  console.log(`\nWeekly sync finished: ${teams.length} team(s) checked, ${importedTeams} had new games, ${failedTeams} warning(s).`);
}

main();
