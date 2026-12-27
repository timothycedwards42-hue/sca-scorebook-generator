#!/usr/bin/env node
/**
 * Automatically discover and incrementally sync ALL teams stored in the current season
 * (default: data/seasons/2026-27/) merged with overrides from data/tracked-teams.json.
 *
 * Uses --skip-library-dir so only newly played rounds are downloaded from PlayCricket.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { slugify, discoverLibraryTeams } from './lib/cricket-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function getArg(argv, flag, fallback = '') {
  const i = argv.indexOf(flag);
  return (i !== -1 && argv[i + 1]) ? argv[i + 1].trim() : fallback;
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const librarySeason = getArg(argv, '--season', '2026-27');
  const playcricketSeason = getArg(argv, '--playcricket-season', 'Summer 2026/27');
  const teamFilter = getArg(argv, '--team-filter', '').toLowerCase();

  let teams = discoverLibraryTeams(repoRoot, {
    seasonFilter: librarySeason,
    playcricketSeason
  }).filter(t => Boolean(t.org) && !/^nsw\s*premier\s*cricket$/i.test(t.org));

  if (teamFilter) {
    teams = teams.filter(t => String(t.libraryTeam || '').toLowerCase().includes(teamFilter));
  }

  console.log(`Discovered ${teams.length} team(s) in ${librarySeason} for weekly sync${teamFilter ? ` (filter="${teamFilter}")` : ''}.`);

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
    const teamSlug = t.teamSlug || slugify(t.libraryTeam);
    const outDir = path.join(repoRoot, 'downloads', slugify(t.librarySeason), teamSlug);
    const libDir = path.join(repoRoot, 'data', 'seasons', slugify(t.librarySeason), teamSlug);
    const dlArgs = [
      path.join(repoRoot, 'scripts', 'download-playcricket-csvs.mjs'),
      '--org', t.org,
      '--season', t.season || playcricketSeason,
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
