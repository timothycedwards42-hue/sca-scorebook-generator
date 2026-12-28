#!/usr/bin/env node
/**
 * Sync match metadata, innings scorecards, per-player match stats, and ball-by-ball
 * deliveries from data/seasons/ into Supabase via PostgREST.
 *
 * Modes:
 *   Default (no flags):    Syncs all current-season teams (2026-27) + tracked teams.
 *   --all:                 Syncs every team across all seasons in data/seasons/.
 *   --season <2026-27>:    Restricts sync to a single season folder.
 *   --changed-since <ref>: Syncs only teams with files changed since <git-ref> (fast on push).
 *   --skip-deliveries:     Skips the deliveries table (metadata + innings + player stats only).
 *   --dry-run:             Extracts and prints summary + integrity stats without calling Supabase.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  slugify,
  cleanPlayerName,
  normName,
  toIsoDate,
  oversToBalls,
  teamNameMatches,
  inferCompetitionLevel,
  getRawInningsList,
  isStage1Match,
  parseScorecardText,
  parseBowlerWicket,
  parsePlayhqDismissalEvents,
  classifyBatterDismissal,
  buildPlayerMatcher,
  buildShortToFullMap,
  buildKeeperNameSet,
  buildGlobalBowlerSets,
  classifyBowlerType,
  loadTrackedConfig,
  discoverLibraryTeams
} from './lib/cricket-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function getArg(argv, flag, fallback = '') {
  const idx = argv.indexOf(flag);
  return (idx !== -1 && argv[idx + 1]) ? argv[idx + 1].trim() : fallback;
}

function extractInningsAndDeliveries(game, matchKey, season, nameResolver, spinnerSet = new Set(), isStage1 = false, eligibleBowlerSet = null) {
  const inningsRows = [];
  const deliveryRows = [];
  const rawArr = getRawInningsList(game);
  const innArr = Array.isArray(game.innings) ? game.innings : [];

  for (let idx = 0; idx < Math.max(innArr.length, rawArr.length); idx++) {
    const inn = innArr[idx];
    const rawInn = rawArr[idx];
    if (!inn && !(rawInn && (rawInn.csv || rawInn.scorecard))) continue;
    const inningsNumber = idx + 1;
    if (inningsNumber > 2) break;

    const battingTeam = (inn?.team || rawInn?.team || '').trim();
    const bowlingTeam = (inn?.against || rawInn?.against || '').trim();
    if (!battingTeam && !bowlingTeam && !(inn?.deliveries?.length)) continue;

    const extras = inn?.extras || {};
    inningsRows.push({
      match_key: matchKey,
      innings_number: inningsNumber,
      season,
      batting_team: battingTeam || 'Team',
      bowling_team: bowlingTeam || 'Opponent',
      total_score: Number(inn?.totalScore) || 0,
      total_wickets: Number(inn?.totalWickets) || 0,
      total_overs: Number(inn?.totalOvers) || 0,
      byes: Number(extras.byes) || 0,
      leg_byes: Number(extras.legByes) || 0,
      wides: Number(extras.wides) || 0,
      no_balls: Number(extras.noBalls) || 0,
      penalty_extras: Number(extras.penalty) || 0,
      total_extras: Number(extras.total) || 0,
      is_stage_1: Boolean(inn?.isStage1) || Boolean(isStage1),
      raw_scorecard: String(rawInn?.scorecard || '')
    });

    const delivs = Array.isArray(inn?.deliveries) ? inn.deliveries : [];
    for (let i = 0; i < delivs.length; i++) {
      const d = delivs[i];
      const resolvedBowler = nameResolver(d.bowler || '');
      deliveryRows.push({
        match_key: matchKey,
        innings_number: inningsNumber,
        seq: i + 1,
        season,
        batting_team: battingTeam || 'Team',
        bowling_team: bowlingTeam || 'Opponent',
        over_number: Number(d.over) || 0,
        ball_label: String(d.ball || ''),
        score_after: String(d.score || ''),
        bowler_name: resolvedBowler,
        bowler_type: classifyBowlerType(resolvedBowler, spinnerSet, eligibleBowlerSet),
        batter_name: nameResolver(d.batter || ''),
        batter_runs: Number(d.batterRuns) || 0,
        wide_runs: Number(d.wideRuns) || 0,
        no_ball_runs: Number(d.nbRuns) || 0,
        bye_runs: Number(d.byeRuns) || 0,
        leg_bye_runs: Number(d.lbRuns) || 0,
        extras: Number(d.extras) || 0,
        is_legal: d.isLegal !== false,
        is_wicket: Boolean(d.isWicket),
        outcome_text: String(d.outcome || '')
      });
    }
  }

  return { inningsRows, deliveryRows };
}

export function extractTeamData(teamCfg, defaultPlayers, opts = {}) {
  const seasonSlug = slugify(teamCfg.librarySeason);
  const teamSlug = teamCfg.teamSlug || slugify(teamCfg.libraryTeam);
  const dir = path.join(repoRoot, 'data', 'seasons', seasonSlug, teamSlug);

  if (!fs.existsSync(dir)) {
    console.warn(`[WARN] Library folder not found: ${path.relative(repoRoot, dir)}`);
    return { matches: [], innings: [], stats: [], deliveries: [] };
  }

  const effectivePlayers = Array.isArray(teamCfg.players) ? teamCfg.players : defaultPlayers;
  const resolvePlayer = buildPlayerMatcher(effectivePlayers, Boolean(opts.syncAllPlayers));
  // Always keep an alias-normalizing resolver for deliveries (both our team and opposition players)
  const resolveAnyAlias = buildPlayerMatcher(effectivePlayers, true);

  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  const matches = [];
  const innings = [];
  const stats = [];
  const deliveries = [];

  for (const f of files) {
    const game = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const matchKey = game.id || `${seasonSlug}/${teamSlug}/${f.replace(/\.json$/, '')}`;
    const roundNum = parseInt(game.match?.round, 10);
    const isoDate = toIsoDate(game.match?.date);
    const grade = game.match?.grade || teamCfg.grade || teamCfg.libraryTeam;
    const compLevel = inferCompetitionLevel({
      club: game.match?.club || teamCfg.org || '',
      comp: game.match?.comp || '',
      grade,
      team: teamCfg.libraryTeam
    });

    matches.push({
      id: matchKey,
      match_id: game.matchId || null,
      season: teamCfg.librarySeason,
      team: teamCfg.libraryTeam,
      opponent: game.opponent || 'Opponent',
      club: game.match?.club || teamCfg.org || '',
      grade,
      competition_level: compLevel,
      round: Number.isNaN(roundNum) ? null : roundNum,
      match_date: isoDate,
      date_display: game.match?.date || '',
      result: game.match?.result || '',
      venue: game.match?.venue || '',
      toss: game.match?.toss || '',
      umpires: game.match?.umpires || '',
      highlights_url: game.matchId ? `https://play.cricket.com.au/match/${game.matchId}?tab=highlights` : null,
      ...(game.match?.videoUrl ? { video_url: game.match.videoUrl } : {})
    });
  }

  // Also include upcoming future-dated PlayCricket fixtures (if recorded by download-playcricket-csvs)
  const upcomingPath = path.join(repoRoot, 'data', 'upcoming', seasonSlug, `${teamSlug}.json`);
  if (fs.existsSync(upcomingPath)) {
    try {
      const upRaw = JSON.parse(fs.readFileSync(upcomingPath, 'utf8'));
      const upList = Array.isArray(upRaw?.fixtures) ? upRaw.fixtures : (Array.isArray(upRaw) ? upRaw : []);
      const todayIso = new Date(Date.now() + 11 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const existingDates = new Set(matches.map(m => String(m.match_date || '').slice(0, 10)));
      const teamLower = String(teamCfg.libraryTeam || '').toLowerCase();
      for (const fx of upList) {
        const fxIso = String(fx?.isoDate || '').slice(0, 10);
        if (!fxIso || fxIso < todayIso || existingDates.has(fxIso)) continue;
        const body = String(fx?.title || '').replace(/^[^-]+-\s*/, '');
        const sides = body.split(/\s+v(?:s\.?)?\s+/i).map(s => s.trim()).filter(Boolean);
        let opp = 'Opponent';
        if (sides.length >= 2) {
          opp = sides[0].toLowerCase().includes(teamLower) || teamLower.includes(sides[0].toLowerCase())
            ? sides[1]
            : sides[0];
        } else if (body) {
          opp = body;
        }
        const fxGrade = fx.grade || teamCfg.grade || teamCfg.libraryTeam;
        matches.push({
          id: `${seasonSlug}/${teamSlug}/upcoming-${fxIso}-${slugify(opp)}`,
          match_id: fx.matchId || null,
          season: teamCfg.librarySeason,
          team: teamCfg.libraryTeam,
          opponent: opp,
          club: teamCfg.org || '',
          grade: fxGrade,
          competition_level: inferCompetitionLevel({
            club: teamCfg.org || '',
            comp: '',
            grade: fxGrade,
            team: teamCfg.libraryTeam
          }),
          round: fx.round ? parseInt(fx.round, 10) || null : null,
          match_date: fxIso,
          date_display: fx.date || fxIso,
          result: '',
          venue: fx.venue || '',
          toss: '',
          umpires: '',
          highlights_url: null
        });
      }
    } catch (err) {
      console.warn(`[WARN] Could not read upcoming fixtures ${upcomingPath}: ${err.message}`);
    }
  }

  // Extract per-player stats & deliveries for completed games
  for (const f of files) {
    const game = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const matchKey = game.id || `${seasonSlug}/${teamSlug}/${f.replace(/\.json$/, '')}`;
    const roundNum = parseInt(game.match?.round, 10);
    const isoDate = toIsoDate(game.match?.date);

    const perPlayer = new Map();
    const getRow = (canonicalName) => {
      if (!perPlayer.has(canonicalName)) {
        perPlayer.set(canonicalName, {
          match_key: matchKey,
          match_id: game.matchId || null,
          season: teamCfg.librarySeason,
          team: teamCfg.libraryTeam,
          opponent: game.opponent || 'Opponent',
          round: Number.isNaN(roundNum) ? null : roundNum,
          match_date: isoDate,
          player_name: canonicalName,
          batted: false,
          batting_order: null,
          runs: 0,
          balls: 0,
          dot_balls_faced: 0,
          fours: 0,
          sixes: 0,
          dismissal: '',
          dismissal_type: '',
          not_out: false,
          times_out: 0,
          dismissals_detail: {},
          dismissal_highlight_id: '',
          bowled: false,
          bowling_type: '',
          overs: '0',
          balls_bowled: 0,
          dot_balls_bowled: 0,
          maidens: 0,
          runs_conceded: 0,
          wickets: 0,
          wickets_detail: {},
          wicket_highlights: [],
          wides: 0,
          no_balls: 0,
          catches: 0,
          catches_wk: 0,
          run_outs: 0,
          run_outs_unassisted: 0,
          run_outs_assisted: 0,
          stumpings: 0
        });
      }
      return perPlayer.get(canonicalName);
    };

    const rawInnings = getRawInningsList(game);
    let parsedAnyScorecard = false;
    const allScorecardNames = new Set(); // Both teams' full scorecard names for delivery normalization

    // Pass 1: parse scorecards and register all full player names
    const parsedInningsList = [];
    for (const rInn of rawInnings) {
      const scText = rInn.scorecard || '';
      if (!scText.trim()) continue;
      parsedAnyScorecard = true;

      const parsed = parseScorecardText(scText);
      for (const b of parsed.batters) allScorecardNames.add(resolveAnyAlias(b.name));
      for (const bw of parsed.bowlers) allScorecardNames.add(resolveAnyAlias(bw.name));
      for (const fl of parsed.fielders) allScorecardNames.add(resolveAnyAlias(fl.name));

      const scBatHeader = (scText.match(/^([^\r\n]+?)\s+Batting$/m) || [])[1] || '';
      const scBowlHeader = (scText.match(/^([^\r\n]+?)\s+Bowling$/m) || [])[1] || '';
      const isOurBatting = teamNameMatches(rInn.team, teamCfg.libraryTeam) || teamNameMatches(scBatHeader, teamCfg.libraryTeam);
      const isOurBowling = teamNameMatches(rInn.against, teamCfg.libraryTeam)
        || teamNameMatches(scBowlHeader, teamCfg.libraryTeam)
        || (!isOurBatting && /^opponent$/i.test(String(rInn.against || '').trim()));

      parsedInningsList.push({ rInn, parsed, isOurBatting, isOurBowling });
    }

    // Populate batting, bowling, fielding rows from full scorecard names first
    // Accumulates across 1st + 2nd innings in 2-day matches (identical to assignment for 1-day matches)
    for (const { parsed, isOurBatting, isOurBowling } of parsedInningsList) {
      if (isOurBatting) {
        const oppKeepers = buildKeeperNameSet(parsed.fielders);
        for (const b of parsed.batters) {
          const canon = resolvePlayer(b.name);
          if (!canon) continue;
          const row = getRow(canon);
          const dType = classifyBatterDismissal(b.dismissal, b.notOut, !b.batted, oppKeepers);
          const wasOut = b.batted && !b.notOut;
          if (!row.batted) {
            row.batted = b.batted;
            row.batting_order = b.battingOrder;
            row.dismissal = b.dismissal;
            row.dismissal_type = dType;
            row.not_out = b.notOut;
          } else if (b.batted) {
            // Second batting innings in a 2-day match
            if (b.dismissal) row.dismissal = row.dismissal ? `${row.dismissal} / ${b.dismissal}` : b.dismissal;
            row.not_out = row.not_out && b.notOut;
            if (wasOut && (!row.dismissal_type || row.dismissal_type === 'not_out' || row.dismissal_type === 'did_not_bat')) {
              row.dismissal_type = dType;
            }
          }
          if (b.batted) {
            row.runs += b.runs;
            row.balls += b.balls;
            row.fours += b.fours;
            row.sixes += b.sixes;
            if (wasOut) {
              row.times_out += 1;
              if (dType && dType !== 'not_out' && dType !== 'did_not_bat') {
                row.dismissals_detail[dType] = (row.dismissals_detail[dType] || 0) + 1;
              }
            }
          }
        }
      }
      if (isOurBowling) {
        for (const bw of parsed.bowlers) {
          const canon = resolvePlayer(bw.name);
          if (!canon) continue;
          const row = getRow(canon);
          row.bowled = true;
          row.balls_bowled += bw.ballsBowled;
          const fullOv = Math.floor(row.balls_bowled / 6);
          const remOv = row.balls_bowled % 6;
          row.overs = remOv === 0 ? String(fullOv) : `${fullOv}.${remOv}`;
          row.maidens += bw.maidens;
          row.runs_conceded += bw.runsConceded;
          row.wickets += bw.wickets;
          row.wides += bw.wides;
          row.no_balls += bw.noBalls;
        }
        for (const fl of parsed.fielders) {
          const canon = resolvePlayer(fl.name);
          if (!canon) continue;
          const row = getRow(canon);
          row.catches += fl.catches;
          row.catches_wk += fl.catchesWk;
          row.run_outs += fl.runOuts;
          row.run_outs_unassisted += fl.runOutsUnassisted;
          row.run_outs_assisted += fl.runOutsAssisted;
          row.stumpings += fl.stumpings;
        }
      }
    }

    // Build short-name -> full-name resolvers strictly from full scorecard names
    const teamShortMap = buildShortToFullMap(perPlayer.keys());
    const allShortMap = buildShortToFullMap(allScorecardNames);

    const resolveOurExisting = (rawName) => {
      const rawClean = cleanPlayerName(rawName);
      if (!rawClean) return null;
      const fromCard = teamShortMap.get(normName(rawClean));
      if (fromCard && perPlayer.has(fromCard)) return fromCard;
      const canon = resolvePlayer(rawClean);
      if (!canon) return null;
      if (perPlayer.has(canon)) return canon;
      const mapped = teamShortMap.get(normName(canon));
      if (mapped && perPlayer.has(mapped)) return mapped;
      return parsedAnyScorecard ? null : canon;
    };

    const resolveDeliveryName = (rawName) => {
      const rawClean = cleanPlayerName(rawName);
      if (!rawClean) return '';
      // Resolve against this match's own scorecard first to avoid short-name alias collisions across teams
      const fromCard = allShortMap.get(normName(rawClean));
      if (fromCard) return fromCard;
      if (allScorecardNames.has(rawClean)) return rawClean;
      const cleaned = resolveAnyAlias(rawClean);
      if (!cleaned) return '';
      if (allScorecardNames.has(cleaned)) return cleaned;
      const mapped = allShortMap.get(normName(cleaned));
      return mapped || cleaned;
    };

    // Pass 2: attribute opposition dismissals to bowler wickets_detail AND Stage 1 batting dismissals
    const stage1 = isStage1Match(game, teamSlug);
    for (const { rInn, parsed, isOurBatting, isOurBowling } of parsedInningsList) {
      if (isOurBowling) {
        const keeperNames = buildKeeperNameSet(parsed.fielders);
        const hlByBatter = new Map();
        for (const hl of (Array.isArray(rInn.highlights) ? rInn.highlights : [])) {
          if (hl?.batter && hl?.highlightId) {
            hlByBatter.set(normName(hl.batter), hl);
          }
        }
        for (const oppBat of parsed.batters) {
          const wkt = parseBowlerWicket(oppBat.dismissal, keeperNames);
          if (!wkt) continue;
          const canon = resolveOurExisting(wkt.bowler);
          if (!canon) continue;
          const row = getRow(canon);
          row.wickets_detail[wkt.type] = (row.wickets_detail[wkt.type] || 0) + 1;
          const hl = hlByBatter.get(normName(oppBat.name));
          if (hl && !row.wicket_highlights.some(x => x.highlight_id === hl.highlightId)) {
            row.wicket_highlights.push({
              batter: oppBat.name,
              highlight_id: hl.highlightId,
              url: hl.url || (game.matchId ? `https://play.cricket.com.au/match/${game.matchId}?tab=highlights&highlightId=${hl.highlightId}` : '')
            });
          }
        }
        if (rInn.playhqText) {
          const textWktsByBowler = new Map();
          for (const ev of parsePlayhqDismissalEvents(rInn.playhqText, keeperNames)) {
            if (!ev.isBowlerWicket || !ev.bowler) continue;
            const canon = resolveOurExisting(ev.bowler);
            if (!canon) continue;
            if (!textWktsByBowler.has(canon)) textWktsByBowler.set(canon, {});
            const map = textWktsByBowler.get(canon);
            map[ev.type] = (map[ev.type] || 0) + 1;
          }
          for (const [canon, detail] of textWktsByBowler.entries()) {
            const row = getRow(canon);
            if (Object.keys(row.wickets_detail).length === 0) {
              row.wickets_detail = detail;
            }
          }
        }
      }

      // Attach FrogBox dismissal highlightId to our batters when present in scraped scorecard highlights
      if (isOurBatting && Array.isArray(rInn.highlights) && rInn.highlights.length > 0) {
        for (const hl of rInn.highlights) {
          if (!hl?.batter || !hl?.highlightId) continue;
          const canon = resolveOurExisting(hl.batter);
          if (!canon) continue;
          const row = getRow(canon);
          if (!row.dismissal_highlight_id) row.dismissal_highlight_id = hl.highlightId;
        }
      }

      // Stage 1 pairs batting: batters keep batting after getting out, so scorecard shows "retired not out".
      // Extract actual per-batter dismissals from PlayHQ / PlayCricket ball-by-ball commentary.
      if (isOurBatting && stage1 && rInn.playhqText) {
        const oppKeepers = buildKeeperNameSet(parsed.fielders);
        const batDismByPlayer = new Map();
        for (const ev of parsePlayhqDismissalEvents(rInn.playhqText, oppKeepers)) {
          if (!ev.batter) continue;
          const canon = resolveOurExisting(ev.batter);
          if (!canon) continue;
          if (!batDismByPlayer.has(canon)) batDismByPlayer.set(canon, { total: 0, detail: {} });
          const entry = batDismByPlayer.get(canon);
          entry.total += 1;
          entry.detail[ev.type] = (entry.detail[ev.type] || 0) + 1;
        }
        for (const [canon, { total, detail }] of batDismByPlayer.entries()) {
          const row = getRow(canon);
          if (!row.batted || total <= 0) continue;
          row.times_out = total;
          row.dismissals_detail = detail;
          row.not_out = false;
          const sortedTypes = Object.entries(detail).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
          row.dismissal_type = sortedTypes[0][0];
          const summary = sortedTypes
            .map(([t, c]) => (c > 1 ? `${t.replace(/_/g, ' ')} x${c}` : t.replace(/_/g, ' ')))
            .join(', ');
          row.dismissal = `${summary} (Stage 1)`;
        }
      }
    }

    // Fallback to CSV innings summary if no scraped scorecard exists
    if (!parsedAnyScorecard && Array.isArray(game.innings)) {
      for (const inn of game.innings) {
        if (teamNameMatches(inn.team, teamCfg.libraryTeam)) {
          (inn.batters || []).forEach((b, idx) => {
            const canon = resolvePlayer(b.name);
            if (!canon) return;
            const row = getRow(canon);
            row.batted = true;
            row.batting_order = idx + 1;
            row.runs = b.runs || 0;
            row.balls = b.balls || 0;
            row.fours = b.fours || 0;
            row.sixes = b.sixes || 0;
            row.not_out = Boolean(b.notOut);
            row.dismissal_type = b.notOut ? 'not_out' : '';
            row.times_out = b.notOut ? 0 : 1;
          });
        }
        if (teamNameMatches(inn.against, teamCfg.libraryTeam)) {
          (inn.bowlers || []).forEach((bw) => {
            const canon = resolvePlayer(bw.name);
            if (!canon) return;
            const ballsBowled = oversToBalls(bw.overs);
            if (ballsBowled === 0) return;
            const row = getRow(canon);
            row.bowled = true;
            row.overs = String(bw.overs || '0');
            row.balls_bowled = ballsBowled;
            row.maidens = bw.maidens || 0;
            row.runs_conceded = bw.runs || 0;
            row.wickets = bw.wickets || 0;
            row.wides = bw.wides || 0;
            row.no_balls = bw.noBalls || 0;
          });
        }
      }
    }

    // Pass 3: compute exact dot_balls_faced and dot_balls_bowled from ball-by-ball deliveries
    if (Array.isArray(game.innings)) {
      for (const inn of game.innings) {
        const isOurBat = teamNameMatches(inn.team, teamCfg.libraryTeam);
        const isOurBowl = teamNameMatches(inn.against, teamCfg.libraryTeam)
          || (!isOurBat && /^opponent$/i.test(String(inn.against || '').trim()));
        for (const d of (inn.deliveries || [])) {
          if (isOurBat && d.batter && d.wideRuns === 0 && d.batterRuns === 0) {
            const canon = resolveOurExisting(d.batter);
            if (canon) getRow(canon).dot_balls_faced += 1;
          }
          if (isOurBowl && d.bowler && d.isLegal && d.batterRuns === 0 && d.wideRuns === 0 && d.nbRuns === 0 && d.byeRuns === 0 && d.lbRuns === 0) {
            const canon = resolveOurExisting(d.bowler);
            if (canon) getRow(canon).dot_balls_bowled += 1;
          }
        }
      }
    }

    // Guardrail clamps + spin/pace classification across all games
    // Players who only bowl in T20 or Stage 1 games (not in eligibleBowlerSet) remain '' (unclassified)
    const spinnerSet = opts.spinnerSet || new Set();
    const eligibleBowlerSet = opts.eligibleBowlerSet ?? null;
    for (const row of perPlayer.values()) {
      if (row.batted && row.balls > 0 && row.dot_balls_faced > row.balls) {
        row.dot_balls_faced = row.balls;
      }
      if (row.bowled && row.balls_bowled > 0 && row.dot_balls_bowled > row.balls_bowled) {
        row.dot_balls_bowled = row.balls_bowled;
      }
      const bType = classifyBowlerType(row.player_name, spinnerSet, eligibleBowlerSet);
      row.bowling_type = (bType === 'spin' || row.bowled) ? bType : '';
      stats.push(row);
    }

    if (!opts.skipInnings) {
      const { inningsRows, deliveryRows } = extractInningsAndDeliveries(game, matchKey, teamCfg.librarySeason, resolveDeliveryName, spinnerSet, stage1, eligibleBowlerSet);
      innings.push(...inningsRows);
      if (!opts.skipDeliveries) deliveries.push(...deliveryRows);
    }
  }

  return { matches, innings, stats, deliveries };
}

function buildSupabaseHeaders(serviceKey, prefer) {
  const headers = {
    'Content-Type': 'application/json',
    'apikey': serviceKey
  };
  if (prefer) headers['Prefer'] = prefer;
  // Legacy JWT service_role keys (eyJ...) require Authorization: Bearer; sb_secret_ keys must NOT be sent as Bearer JWT
  if (!serviceKey.startsWith('sb_secret_')) {
    headers['Authorization'] = `Bearer ${serviceKey}`;
  }
  return headers;
}

function getSupabaseOrigin(baseUrl) {
  let cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  try {
    cleanBase = new URL(cleanBase).origin;
  } catch {}
  return cleanBase;
}

async function fetchWithRetry(url, init, attempts = 3) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok || (res.status < 500 && res.status !== 429)) return res;
      lastErr = new Error(`HTTP ${res.status}: ${await res.text()}`);
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts) {
      await new Promise(r => setTimeout(r, 800 * i * i));
    }
  }
  throw lastErr;
}

async function supabaseUpsert(baseUrl, serviceKey, table, onConflict, rows, { batchSize = 250, optional = false } = {}) {
  if (rows.length === 0) return true;
  const cleanBase = getSupabaseOrigin(baseUrl);
  const endpoint = `${cleanBase}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
  const headers = buildSupabaseHeaders(serviceKey, 'resolution=merge-duplicates,return=minimal');

  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const res = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(batch)
    });
    if (!res.ok) {
      const txt = await res.text();
      if (optional && (res.status === 404 || txt.includes('PGRST205') || txt.includes('Could not find the table'))) {
        console.warn(`[WARN] Skipping optional table "${table}" (run supabase/explorer-schema.sql first).`);
        return false;
      }
      // Graceful fallback if optional newer columns haven't been migrated in Supabase yet
      if (table === 'matches' && (txt.includes('club') || txt.includes('toss') || txt.includes('umpires'))) {
        const stripped = rows.map(({ club, toss, umpires, ...rest }) => rest);
        console.warn('[WARN] matches.club / toss / umpires not in Supabase yet — retrying without them.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'matches' && (txt.includes('highlights_url') || txt.includes('video_url'))) {
        const stripped = rows.map(({ highlights_url, video_url, ...rest }) => rest);
        console.warn('[WARN] matches.highlights_url / video_url not in Supabase yet — retrying without them.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'matches' && (txt.includes('competition_level') || txt.includes('PGRST204'))) {
        const stripped = rows.map(({ competition_level, ...rest }) => rest);
        console.warn('[WARN] matches.competition_level not in Supabase yet — retrying without it.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'player_match_stats' && (txt.includes('dismissal_highlight_id') || txt.includes('wicket_highlights'))) {
        const stripped = rows.map(({ dismissal_highlight_id, wicket_highlights, ...rest }) => rest);
        console.warn('[WARN] player_match_stats.dismissal_highlight_id / wicket_highlights not in Supabase yet — retrying without them.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'player_match_stats' && txt.includes('bowling_type')) {
        const stripped = rows.map(({ bowling_type, ...rest }) => rest);
        console.warn('[WARN] player_match_stats.bowling_type not in Supabase yet — retrying without it.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'player_match_stats' && (txt.includes('times_out') || txt.includes('dismissals_detail'))) {
        const stripped = rows.map(({ times_out, dismissals_detail, ...rest }) => rest);
        console.warn('[WARN] player_match_stats.times_out / dismissals_detail not in Supabase yet — retrying without them.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      if (table === 'deliveries' && txt.includes('bowler_type')) {
        const stripped = rows.map(({ bowler_type, ...rest }) => rest);
        console.warn('[WARN] deliveries.bowler_type not in Supabase yet — retrying without it.');
        return supabaseUpsert(baseUrl, serviceKey, table, onConflict, stripped, { batchSize, optional });
      }
      throw new Error(`Supabase upsert into ${table} failed (${res.status}): ${txt}`);
    }
  }
  return true;
}

async function supabasePruneTeamStaleData(baseUrl, serviceKey, season, team, validMatchIds, validStatsRows = []) {
  if (!validMatchIds || validMatchIds.length === 0) return;
  const cleanBase = getSupabaseOrigin(baseUrl);
  const headers = buildSupabaseHeaders(serviceKey, 'return=minimal');

  // 1. Prune stale matches removed from the local library (cascades innings, deliveries, player_match_stats)
  const listUrl = `${cleanBase}/rest/v1/matches?select=id&season=eq.${encodeURIComponent(season)}&team=eq.${encodeURIComponent(team)}`;
  const listRes = await fetchWithRetry(listUrl, { headers });
  if (listRes.ok) {
    const existing = await listRes.json();
    const validSet = new Set(validMatchIds);
    const staleIds = existing.map(r => r.id).filter(id => !validSet.has(id));
    for (const staleId of staleIds) {
      const delUrl = `${cleanBase}/rest/v1/matches?id=eq.${encodeURIComponent(staleId)}`;
      const delRes = await fetchWithRetry(delUrl, { method: 'DELETE', headers });
      if (delRes.ok) console.log(`  Pruned stale match from Supabase: ${staleId}`);
    }
  }

  // 2. Reconcile player_match_stats rows for this (season, team):
  //    Deletes any orphaned/stale (match_key, player_name) rows (e.g. old un-aliased names like
  //    "Theodore Edwards" after aliasing to "Theo Edwards", or legacy short-name stubs).
  if (validStatsRows.length > 0) {
    const pmsUrl = `${cleanBase}/rest/v1/player_match_stats?select=match_key,player_name&season=eq.${encodeURIComponent(season)}&team=eq.${encodeURIComponent(team)}&limit=10000`;
    const pmsRes = await fetchWithRetry(pmsUrl, { headers });
    if (pmsRes.ok) {
      const existingRows = await pmsRes.json();
      const validPairs = new Set(validStatsRows.map(r => `${r.match_key}:::${r.player_name}`));
      const stalePlayersByName = new Set();
      const stalePairs = [];
      for (const ex of existingRows) {
        if (!validPairs.has(`${ex.match_key}:::${ex.player_name}`)) {
          stalePairs.push(ex);
          stalePlayersByName.add(ex.player_name);
        }
      }
      if (stalePairs.length > 0) {
        // Fast path: if an entire player_name has zero valid rows for this (season, team), delete by player_name in 1 call
        const validNames = new Set(validStatsRows.map(r => r.player_name));
        const whollyStaleNames = [...stalePlayersByName].filter(n => !validNames.has(n));
        for (const staleName of whollyStaleNames) {
          const delUrl =
            `${cleanBase}/rest/v1/player_match_stats` +
            `?season=eq.${encodeURIComponent(season)}` +
            `&team=eq.${encodeURIComponent(team)}` +
            `&player_name=eq.${encodeURIComponent(staleName)}`;
          const delRes = await fetchWithRetry(delUrl, { method: 'DELETE', headers });
          if (delRes.ok) console.log(`  Pruned stale/aliased player "${staleName}" from ${season}/${team}`);
        }
        const whollyStaleSet = new Set(whollyStaleNames);
        for (const pair of stalePairs) {
          if (whollyStaleSet.has(pair.player_name)) continue;
          const delUrl =
            `${cleanBase}/rest/v1/player_match_stats` +
            `?match_key=eq.${encodeURIComponent(pair.match_key)}` +
            `&team=eq.${encodeURIComponent(team)}` +
            `&player_name=eq.${encodeURIComponent(pair.player_name)}`;
          await fetchWithRetry(delUrl, { method: 'DELETE', headers }).catch(() => {});
        }
      }
    }
  }
}

function getChangedTeamKeysSince(gitRef) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', gitRef, 'HEAD', '--', 'data/seasons/', 'data/upcoming/'], {
      cwd: repoRoot,
      encoding: 'utf8'
    });
    const keys = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^data\/(?:seasons|upcoming)\/([^/]+)\/([^/.]+)/);
      if (m) keys.add(`${m[1]}::${m[2]}`);
    }
    return keys;
  } catch {
    return null;
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const syncAll = argv.includes('--all');
  const skipDeliveries = argv.includes('--skip-deliveries');
  const seasonFilter = getArg(argv, '--season', syncAll ? '' : '2026-27');
  const changedSince = getArg(argv, '--changed-since', '');
  const teamFilter = getArg(argv, '--team-filter', '').toLowerCase();

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  const cfg = loadTrackedConfig(repoRoot);
  const defaultPlayers = Array.isArray(cfg.players) ? cfg.players : [];
  const syncAllPlayers = syncAll || cfg.syncAllPlayers !== false;
  const { spinners: spinnerSet, eligibleBowlers: eligibleBowlerSet } = buildGlobalBowlerSets(repoRoot, { trackedConfig: cfg });
  console.log(`Identified ${spinnerSet.size} spinner(s) across ${eligibleBowlerSet.size} eligible bowler(s) (excluding T20-only & Stage 1-only).`);

  let teams = discoverLibraryTeams(repoRoot, {
    seasonFilter,
    trackedConfig: cfg
  });

  if (teamFilter) {
    teams = teams.filter(t => String(t.libraryTeam || '').toLowerCase().includes(teamFilter));
  }

  if (changedSince) {
    const changedKeys = getChangedTeamKeysSince(changedSince);
    if (changedKeys && changedKeys.size > 0) {
      const before = teams.length;
      teams = teams.filter(t => changedKeys.has(`${t.librarySeason}::${t.teamSlug}`));
      console.log(`Changed-since ${changedSince}: syncing ${teams.length} modified team(s) (out of ${before}).`);
    } else if (changedKeys && changedKeys.size === 0) {
      console.log(`Changed-since ${changedSince}: no data/seasons/ team files changed; running full ${seasonFilter || 'library'} sync.`);
    }
  }

  console.log(
    `Supabase sync (${syncAll ? '--all' : `season=${seasonFilter || 'all'}`}` +
    `${skipDeliveries ? ' --skip-deliveries' : ''}${dryRun ? ' --dry-run' : ''}): ${teams.length} team(s)`
  );

  let totalMatches = 0, totalInnings = 0, totalStats = 0, totalDeliveries = 0;
  let inningsAvailable = true;
  let deliveriesAvailable = !skipDeliveries;
  const dryRunSummaryStats = [];

  for (let i = 0; i < teams.length; i++) {
    const teamCfg = teams[i];
    const { matches, innings, stats, deliveries } = extractTeamData(teamCfg, defaultPlayers, {
      skipDeliveries,
      syncAllPlayers,
      spinnerSet,
      eligibleBowlerSet
    });
    totalMatches += matches.length;
    totalInnings += innings.length;
    totalStats += stats.length;
    totalDeliveries += deliveries.length;

    if (dryRun) {
      if (!syncAll) dryRunSummaryStats.push(...stats);
    } else if (supabaseUrl && serviceKey) {
      await supabaseUpsert(supabaseUrl, serviceKey, 'matches', 'id', matches, { batchSize: 200 });
      await supabaseUpsert(supabaseUrl, serviceKey, 'player_match_stats', 'match_key,team,player_name', stats, { batchSize: 250 });
      if (inningsAvailable) {
        inningsAvailable = await supabaseUpsert(supabaseUrl, serviceKey, 'innings', 'match_key,innings_number', innings, { batchSize: 100, optional: true });
      }
      if (deliveriesAvailable) {
        deliveriesAvailable = await supabaseUpsert(supabaseUrl, serviceKey, 'deliveries', 'match_key,innings_number,seq', deliveries, { batchSize: 500, optional: true });
      }
      await supabasePruneTeamStaleData(
        supabaseUrl,
        serviceKey,
        teamCfg.librarySeason,
        teamCfg.libraryTeam,
        matches.map(m => m.id),
        stats
      );
    }

    if ((i + 1) % 20 === 0 || i === teams.length - 1 || teams.length <= 10) {
      console.log(
        `  [${i + 1}/${teams.length}] ${teamCfg.librarySeason}/${teamCfg.libraryTeam} — ` +
        `Cumulative: ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player rows, ${totalDeliveries} deliveries`
      );
    }
  }

  if (dryRun) {
    if (!syncAll && dryRunSummaryStats.length > 0) {
      const totals = new Map();
      for (const r of dryRunSummaryStats) {
        const key = `${r.season} | ${r.team} | ${r.player_name}`;
        if (!totals.has(key)) {
          totals.set(key, {
            matches: 0, innBat: 0, notOut: 0, runs: 0, balls: 0, dotBat: 0, hs: 0, fours: 0, sixes: 0,
            innBowl: 0, ballsBowled: 0, dotBowl: 0, maidens: 0, runsConc: 0, wkts: 0, wktTypes: {}, wd: 0, nb: 0,
            catches: 0, runOuts: 0, stumpings: 0
          });
        }
        const t = totals.get(key);
        t.matches++;
        if (r.batted) {
          t.innBat++;
          if (r.not_out) t.notOut++;
          t.runs += r.runs;
          t.balls += r.balls;
          t.dotBat += r.dot_balls_faced;
          t.hs = Math.max(t.hs, r.runs);
          t.fours += r.fours;
          t.sixes += r.sixes;
        }
        if (r.bowled) {
          t.innBowl++;
          t.ballsBowled += r.balls_bowled;
          t.dotBowl += r.dot_balls_bowled;
          t.maidens += r.maidens;
          t.runsConc += r.runs_conceded;
          t.wkts += r.wickets;
          for (const [wt, cnt] of Object.entries(r.wickets_detail || {})) {
            t.wktTypes[wt] = (t.wktTypes[wt] || 0) + cnt;
          }
          t.wd += r.wides;
          t.nb += r.no_balls;
        }
        t.catches += r.catches;
        t.runOuts += r.run_outs;
        t.stumpings += r.stumpings;
      }
      console.log(`\nDry-run summary (${totals.size} player-team records across ${teams.length} teams).`);
    } else {
      console.log(`\nDry-run complete: ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player rows, ${totalDeliveries} deliveries.`);
    }
    return;
  }

  if (!supabaseUrl || !serviceKey) {
    console.log('Skipping Supabase upsert: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set.');
    return;
  }

  console.log(`\nSupabase sync complete! Upserted ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player rows, ${totalDeliveries} deliveries.`);
}

// Allow importing extractTeamData in verification tests without executing CLI
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
