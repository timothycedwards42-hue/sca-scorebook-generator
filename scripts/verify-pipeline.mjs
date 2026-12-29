#!/usr/bin/env node
/**
 * Automated pipeline & data integrity verification suite (`npm test`).
 * Runs unit tests on shared parsers, validates syntax of HTML/JS files, and
 * enforces strict invariants across the entire Match Library and Supabase extractor.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  cleanPlayerName,
  oversToBalls,
  inferCompetitionLevel,
  isStage1Match,
  parseScorecardText,
  parseBowlerWicket,
  parsePlayhqDismissalEvents,
  classifyBatterDismissal,
  buildShortToFullMap,
  buildKeeperNameSet,
  computeMaxSpellsInInnings,
  getPaceMaxSpellForMatch,
  buildGlobalBowlerSets,
  classifyBowlerType,
  loadTrackedConfig,
  discoverLibraryTeams
} from './lib/cricket-utils.mjs';
import { extractTeamData } from './sync-to-supabase.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function runUnitTests() {
  assert.equal(cleanPlayerName('Will Halliday (c)'), 'Will Halliday');
  assert.equal(cleanPlayerName('Raymond Bowes (wk)'), 'Raymond Bowes');
  assert.equal(oversToBalls('3.4'), 22);
  assert.equal(oversToBalls('0'), 0);

  assert.equal(inferCompetitionLevel({ club: 'North Shore Junior Cricket Association - Rep Teams', team: 'North Shore U13/1' }), 'rep');
  assert.equal(inferCompetitionLevel({ club: 'North Shore Junior Cricket Association', grade: 'Saturday U10 North Stage 1', team: 'Mosman U10 Boland' }), 'club');

  // Short-to-full mapping ignores single-initial stub names & flags real collisions as ambiguous
  const sMap = buildShortToFullMap(['Asher Augustine', 'A Augustine', 'Oliver Guest', 'Rayaan Bhandari', 'Rayyan Bhandari']);
  assert.equal(sMap.get('a augustine'), 'Asher Augustine');
  assert.equal(sMap.get('o guest'), 'Oliver Guest');
  assert.equal(sMap.get('r bhandari'), null); // ambiguous

  // Keeper detection + wicket parsing (including colon PlayCricket format and short keeper names)
  const keepers = buildKeeperNameSet([{ name: 'Oliver Guest', catchesWk: 2, stumpings: 0 }]);
  assert.deepEqual(parseBowlerWicket('c: O Guest b: A Augustine', keepers), { bowler: 'A Augustine', type: 'caught_behind' });
  assert.deepEqual(parseBowlerWicket('c: J Smith b: A Augustine', keepers), { bowler: 'A Augustine', type: 'caught_field' });
  assert.deepEqual(parseBowlerWicket('c&b: Atticus Worsley', keepers), { bowler: 'Atticus Worsley', type: 'caught_and_bowled' });
  assert.deepEqual(parseBowlerWicket('lbw: Roman Edwards', keepers), { bowler: 'Roman Edwards', type: 'lbw' });
  assert.deepEqual(parseBowlerWicket('b: Jedidiah Tong', keepers), { bowler: 'Jedidiah Tong', type: 'bowled' });
  assert.equal(classifyBatterDismissal('b: Jedidiah Tong', false, false, keepers), 'bowled');
  assert.equal(classifyBatterDismissal('c: O Guest b: A Augustine', false, false, keepers), 'caught_behind');
  assert.equal(classifyBatterDismissal('did not bat', false, true, keepers), 'did_not_bat');
  assert.equal(classifyBatterDismissal('retired not out', true, false, keepers), 'not_out');

  // Scorecard parser: 4-token duck row + 5-token normal row + 0-over bowler omitted
  const sampleSc = [
    'Test Team Batting',
    'Batters', 'R', 'B', '4S', '6s', 'SR',
    'Duck Batter', 'b: Bowler One', '4', '0', '0', '0.00',
    'Star Batter (c)', 'not out', '32*', '21', '4', '1', '152.38',
    'Extras', '4', 'Total', '1 / 36',
    'Opp Bowling',
    'Bowlers', 'O', 'M', 'R', 'W', 'HT', 'E', 'WD', 'NB',
    'Bowler One', '3', '1', '10', '1', '0', '3.33', '0', '0',
    'Non Bowler', '0', '0', '0', '0', '0', '0.00', '0', '0'
  ].join('\n');
  const parsed = parseScorecardText(sampleSc);
  assert.equal(parsed.batters.length, 2);
  assert.equal(parsed.batters[0].runs, 0);
  assert.equal(parsed.batters[0].balls, 4);
  assert.equal(parsed.batters[1].runs, 32);
  assert.equal(parsed.batters[1].notOut, true);
  assert.equal(parsed.bowlers.length, 1); // 0-over Non Bowler omitted

  // Spell-length spinner detection (>4 consecutive overs from one end = spin, <=4 = pace)
  const testDelivs = [
    ...[1, 3, 5, 7, 9].map(over => ({ over, bowler: 'Spin Bowler' })),
    ...[2, 4, 6, 8].map(over => ({ over, bowler: 'Pace Bowler' })),
    ...[10, 12, 14, 20, 22, 24].map(over => ({ over, bowler: 'Two Spell Pace' }))
  ];
  const spells = computeMaxSpellsInInnings(testDelivs);
  assert.equal(spells.get('Spin Bowler'), 5);
  assert.equal(spells.get('Pace Bowler'), 4);
  assert.equal(spells.get('Two Spell Pace'), 3);
  assert.equal(getPaceMaxSpellForMatch({ team: 'North Shore U13/1' }, 'north-shore-u13-1'), 4);
  assert.equal(getPaceMaxSpellForMatch({ team: 'North Shore 14s', match: { grade: 'Moore Shield' } }, 'north-shore-14s'), 5);
  assert.equal(getPaceMaxSpellForMatch({ team: 'Bankstown U15s' }, 'bankstown-u15s'), 5);
  assert.equal(getPaceMaxSpellForMatch({ team: 'Custom 50 Over Team', innings: [{ totalOvers: 46 }] }, 'custom'), 5);
  assert.equal(getPaceMaxSpellForMatch({ team: 'Mosman U14/15 Border', match: { grade: 'Saturday 3.30pm U15 S3 20 Over' } }, 'mosman-u14-15-border'), null);
  assert.equal(getPaceMaxSpellForMatch({ team: 'Mosman U10 Boland', match: { grade: 'Saturday U10 North Stage 1' } }, 'mosman-u10-boland'), null);
  assert.equal(isStage1Match({ team: 'Mosman U10 Boland', match: { grade: 'Saturday U10 North Stage 1' } }, 'mosman-u10-boland'), true);
  assert.equal(isStage1Match({ team: 'North Shore U13/1' }, 'north-shore-u13-1'), false);

  // Bowler classification: T20-only / Stage 1-only players remain '' (unclassified)
  const testSpinners = new Set(['spin bowler']);
  const testEligible = new Set(['spin bowler', 'pace bowler']);
  assert.equal(classifyBowlerType('Spin Bowler', testSpinners, testEligible), 'spin');
  assert.equal(classifyBowlerType('Pace Bowler', testSpinners, testEligible), 'pace');
  assert.equal(classifyBowlerType('T20 Only Bowler', testSpinners, testEligible), '');

  // Stage 1 PlayHQ & PlayCricket commentary dismissal parsing (caught w/ prevLine, hit their wicket, Out! format, run out)
  const samplePhq = [
    'Henry Corbett to Evan Day',
    'Evan Day was caught by Gustaaf Rots',
    'Theodore Edwards to Jonathan Abboud',
    'Jonathan Abboud hit their wicket',
    'Nicholas Susans to Harry Engelbrecht',
    'Harry Engelbrecht was caught by Nicholas Susans',
    'Austin Carroll to Gustaaf Rots',
    'Gustaaf Rots made 1 run and was run out by Austin Carroll',
    'Out! Caught. T Hinchey to A Packwood : A Packwood dismissed',
    'Out! Run Out. N Barry to T Hinchey : A Varma dismissed'
  ].join('\n');
  const phqEvents = parsePlayhqDismissalEvents(samplePhq, new Set(['gustaaf rots']));
  assert.equal(phqEvents.length, 6);
  assert.deepEqual(phqEvents[0], { batter: 'Evan Day', bowler: 'Henry Corbett', type: 'caught_behind', isBowlerWicket: true });
  assert.deepEqual(phqEvents[1], { batter: 'Jonathan Abboud', bowler: 'Theodore Edwards', type: 'hit_wicket', isBowlerWicket: true });
  assert.deepEqual(phqEvents[2], { batter: 'Harry Engelbrecht', bowler: 'Nicholas Susans', type: 'caught_and_bowled', isBowlerWicket: true });
  assert.deepEqual(phqEvents[3], { batter: 'Gustaaf Rots', bowler: '', type: 'run_out', isBowlerWicket: false });
  assert.deepEqual(phqEvents[4], { batter: 'A Packwood', bowler: 'T Hinchey', type: 'caught_field', isBowlerWicket: true });
  assert.deepEqual(phqEvents[5], { batter: 'A Varma', bowler: '', type: 'run_out', isBowlerWicket: false });
  console.log('PASS: Unit tests');
}

function verifyHtmlScripts() {
  for (const file of ['index.html', 'stats.html']) {
    const html = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    scripts.forEach((m, idx) => {
      if (m[1].trim()) new vm.Script(m[1], { filename: `${file}#script${idx}` });
    });
  }
  console.log('PASS: Inline HTML script syntax (index.html, stats.html)');
}

function verifyLibraryAndExtraction() {
  const cfg = loadTrackedConfig(repoRoot);
  const teams = discoverLibraryTeams(repoRoot, { seasonFilter: '2026-27', trackedConfig: cfg });
  assert.ok(teams.length >= 60, `Expected >=60 teams in 2026-27, got ${teams.length}`);

  let totalMatches = 0, totalStats = 0, totalDeliveries = 0;
  let stubRows = 0, dupMatchIds = 0, dotOverflow = 0;
  let fullNameDeliveries = 0, checkedDeliveries = 0;

  for (const t of teams) {
    const { matches, stats, deliveries } = extractTeamData(t, cfg.players || [], { syncAllPlayers: true });
    totalMatches += matches.length;
    totalStats += stats.length;
    totalDeliveries += deliveries.length;

    const seenMids = new Set();
    for (const m of matches) {
      assert.ok(m.competition_level === 'rep' || m.competition_level === 'club' || m.competition_level === 'premier', `Invalid competition_level on ${m.id}`);
      if (m.match_id) {
        if (seenMids.has(m.match_id)) dupMatchIds++;
        seenMids.add(m.match_id);
      }
    }

    for (const r of stats) {
      if (!r.batted && !r.bowled && r.catches === 0 && r.run_outs === 0 && r.stumpings === 0 && r.batting_order === null) {
        stubRows++;
      }
      if ((r.batted && r.balls > 0 && r.dot_balls_faced > r.balls) || (r.bowled && r.balls_bowled > 0 && r.dot_balls_bowled > r.balls_bowled)) {
        dotOverflow++;
      }
    }

    for (const d of deliveries) {
      if (d.batter_name) {
        checkedDeliveries++;
        const first = d.batter_name.split(/\s+/)[0] || '';
        if (first.length > 1) fullNameDeliveries++;
      }
    }
  }

  assert.equal(dupMatchIds, 0, `Found ${dupMatchIds} duplicate matchIds in 2026-27!`);
  assert.equal(stubRows, 0, `Found ${stubRows} empty short-name stub rows in extracted player_match_stats!`);
  assert.equal(dotOverflow, 0, `Found ${dotOverflow} dot ball overflow rows!`);

  // Regression assertions on known verified players
  const ns13 = teams.find(t => t.teamSlug === 'north-shore-u13-1');
  const ns12 = teams.find(t => t.teamSlug === 'north-shore-u12-cawsey');
  const boland = teams.find(t => t.teamSlug === 'mosman-u10-boland');

  const bolandData = extractTeamData(boland, cfg.players || [], { syncAllPlayers: true });
  assert.ok(bolandData.matches.length >= 8, `Mosman U10 Boland should have >=8 matches, got ${bolandData.matches.length}`);
  assert.ok(bolandData.matches.every(m => !/mosman-u10-boland/i.test(m.opponent)), 'Cross-team opponent leak into Mosman U10 Boland');
  assert.ok(bolandData.stats.some(r => r.player_name === 'Theo Edwards' && r.runs > 0), 'Theo Edwards alias mapping failed');

  const ns12Data = extractTeamData(ns12, cfg.players || [], { syncAllPlayers: true });
  const asherRows = ns12Data.stats.filter(r => r.player_name === 'Asher Augustine');
  const asherBowlDots = asherRows.reduce((s, r) => s + r.dot_balls_bowled, 0);
  assert.ok(asherBowlDots > 100, `Asher Augustine dot_balls_bowled should be >100, got ${asherBowlDots}`);
  assert.equal(ns12Data.stats.filter(r => r.player_name === 'A Augustine').length, 0, 'A Augustine short-name stub leaked!');

  const { spinners: globalSpinners, eligibleBowlers: globalEligible } = buildGlobalBowlerSets(repoRoot, { trackedConfig: cfg });
  const bolandChecked = extractTeamData(boland, cfg.players || [], { syncAllPlayers: true, spinnerSet: globalSpinners, eligibleBowlerSet: globalEligible });
  assert.ok(bolandChecked.stats.every(r => r.bowling_type === ''), 'Stage 1-only Mosman U10 Boland players should have blank bowling_type');

  const ns13Data = extractTeamData(ns13, cfg.players || [], { syncAllPlayers: true, spinnerSet: globalSpinners, eligibleBowlerSet: globalEligible });
  const romanRows = ns13Data.stats.filter(r => r.player_name === 'Roman Edwards');
  assert.ok(romanRows.some(r => r.dismissal_type === 'bowled'), 'Roman Edwards bowled dismissal_type missing');
  const rayaanRows = ns13Data.stats.filter(r => r.player_name === 'Rayaan Bhandari');
  const harveyRows = ns13Data.stats.filter(r => r.player_name === 'Harvey Atkinson');
  const jockRows = ns13Data.stats.filter(r => r.player_name === 'Jock Pearson');
  assert.ok(rayaanRows.length > 0 && rayaanRows.every(r => r.bowling_type === 'spin'), 'Rayaan Bhandari should be classified as spin in all games');
  assert.ok(harveyRows.length > 0 && harveyRows.every(r => r.bowling_type === 'pace'), 'Harvey Atkinson should be classified as pace in all games');
  assert.ok(jockRows.some(r => r.bowled) && jockRows.filter(r => r.bowled).every(r => r.bowling_type === 'pace'), 'Jock Pearson should be classified as pace (no >4 over spell in last 6 games)');
  assert.ok(jockRows.every(r => r.bowling_type !== 'spin'), 'Jock Pearson must not be classified as spin');
  assert.ok(ns13Data.deliveries.some(d => d.bowler_name === 'Rayaan Bhandari' && d.bowler_type === 'spin'), 'Rayaan deliveries should be marked spin');
  assert.ok(ns13Data.deliveries.some(d => d.bowler_name === 'Harvey Atkinson' && d.bowler_type === 'pace'), 'Harvey deliveries should be marked pace');
  assert.ok(ns13Data.deliveries.some(d => d.bowler_name === 'Jock Pearson' && d.bowler_type === 'pace'), 'Jock Pearson deliveries should be marked pace');

  const fullPct = checkedDeliveries > 0 ? ((fullNameDeliveries * 100) / checkedDeliveries).toFixed(1) : '0.0';
  console.log(
    `PASS: 2026-27 library invariants (${teams.length} teams, ${totalMatches} matches, ` +
    `${totalStats} player rows, ${totalDeliveries} deliveries, ${fullPct}% full-name deliveries, 0 stubs, 0 duplicate matchIds)`
  );
}

runUnitTests();
verifyHtmlScripts();
verifyLibraryAndExtraction();
