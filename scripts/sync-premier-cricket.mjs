#!/usr/bin/env node
/**
 * Download & import NSW Premier Cricket grades (1st-3rd Grade, Limited-Overs, T20,
 * Poidevin-Gray Shield, AW Green Shield) from PlayCricket at the association level
 * and auto-split into individual per-club team folders under data/seasons/<season>/.
 *
 * Usage:
 *   node scripts/sync-premier-cricket.mjs [--season 2026-27|2025-26|all] [--grade "Belvidere"] [--limit 5]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { slugify } from './lib/cricket-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function getArg(argv, flag, fallback = '') {
  const idx = argv.indexOf(flag);
  return (idx !== -1 && argv[idx + 1]) ? argv[idx + 1].trim() : fallback;
}

function main() {
  const argv = process.argv.slice(2);
  const seasonArg = getArg(argv, '--season', '2026-27');
  const gradeFilter = getArg(argv, '--grade', '').toLowerCase();
  const limitArg = getArg(argv, '--limit', '');
  const overwrite = argv.includes('--overwrite');

  const cfgPath = path.join(repoRoot, 'data', 'premier-grades.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const org = cfg.org || 'NSW Premier Cricket';

  let targets = (cfg.grades || []).filter(g => {
    if (seasonArg && seasonArg !== 'all' && g.librarySeason !== seasonArg) return false;
    if (gradeFilter && !g.grade.toLowerCase().includes(gradeFilter) && !g.teamSuffix.toLowerCase().includes(gradeFilter)) {
      return false;
    }
    return true;
  });

  if (targets.length === 0) {
    console.error(`No matching grades in data/premier-grades.json for --season="${seasonArg}" --grade="${gradeFilter}".`);
    process.exit(1);
  }

  console.log(`Syncing ${targets.length} NSW Premier Cricket grade(s) (season=${seasonArg}${gradeFilter ? `, grade~="${gradeFilter}"` : ''})...\n`);

  const tmpBase = path.join(repoRoot, 'downloads', '_premier_sync');
  let okCount = 0;
  const failures = [];

  for (let i = 0; i < targets.length; i++) {
    const g = targets[i];
    const seasonSlug = slugify(g.librarySeason, 'season');
    const gradeSlug = slugify(g.grade, 'grade');
    const outDir = path.join(tmpBase, seasonSlug, gradeSlug);
    const seasonLibDir = path.join(repoRoot, 'data', 'seasons', seasonSlug);

    console.log(`\n========== [${i + 1}/${targets.length}] ${g.librarySeason} / ${g.grade} (${g.teamSuffix}) ==========`);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });

    try {
      const dlArgs = [
        path.join(__dirname, 'download-playcricket-csvs.mjs'),
        '--org', org,
        '--season', g.season,
        '--grade', g.grade,
        '--out', outDir,
        '--delay', '1200'
      ];
      if (!overwrite && fs.existsSync(seasonLibDir)) {
        dlArgs.push('--skip-season-dir', seasonLibDir);
      }
      if (overwrite) dlArgs.push('--overwrite');
      if (limitArg) dlArgs.push('--limit', limitArg);

      execFileSync(process.execPath, dlArgs, { cwd: repoRoot, stdio: 'inherit' });

      const csvs = fs.existsSync(outDir)
        ? fs.readdirSync(outDir).filter(f => f.toLowerCase().endsWith('.csv'))
        : [];
      if (csvs.length === 0) {
        console.log(`No new CSVs downloaded for ${g.librarySeason} / ${g.grade}.`);
        okCount++;
        continue;
      }

      const impArgs = [
        path.join(__dirname, 'import-csvs-to-library.mjs'),
        '--dir', outDir,
        '--season', g.librarySeason,
        '--team', g.grade,
        '--club', org,
        '--comp', org,
        '--grade', g.grade,
        '--split-by-team',
        '--team-suffix', g.teamSuffix
      ];
      if (overwrite) impArgs.push('--overwrite');

      execFileSync(process.execPath, impArgs, { cwd: repoRoot, stdio: 'inherit' });
      okCount++;
    } catch (err) {
      console.error(`[ERROR] Failed ${g.librarySeason} / ${g.grade}: ${err.message}`);
      failures.push(`${g.librarySeason} / ${g.grade}: ${err.message}`);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }

  console.log(`\nPremier Cricket sync complete: ${okCount}/${targets.length} grade(s) succeeded.`);
  if (failures.length > 0) {
    console.error('Failures:');
    failures.forEach(f => console.error('  -', f));
    process.exit(1);
  }
}

main();
