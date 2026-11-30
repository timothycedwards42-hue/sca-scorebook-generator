#!/usr/bin/env node
/**
 * Extract per-player match statistics for tracked teams in data/tracked-teams.json
 * and upsert them into Supabase (tables: matches, player_match_stats).
 *
 * Usage:
 *   node scripts/sync-to-supabase.mjs --dry-run
 *   SUPABASE_URL=https://xxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=... node scripts/sync-to-supabase.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function slugify(str, fallback = 'unknown') {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

function cleanPlayerName(name) {
  return String(name || '')
    .replace(/\s*\((?:c|wk|vc|c\/wk|wk\/c)\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normName(name) {
  return cleanPlayerName(name).toLowerCase();
}

function toIsoDate(ddmmyyyy) {
  const m = String(ddmmyyyy || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function oversToBalls(oversStr) {
  const s = String(oversStr || '0').trim();
  if (!s || s === '-') return 0;
  const parts = s.split('.');
  const full = parseInt(parts[0], 10) || 0;
  const rem = parseInt(parts[1], 10) || 0;
  return full * 6 + rem;
}

/**
 * Parse a PlayCricket scraped scorecard string into { batters, bowlers, fielders }.
 */
function parseScorecardText(scText) {
  const batters = [];
  const bowlers = [];
  const fielders = [];
  if (!scText || !scText.trim()) return { batters, bowlers, fielders };

  const lines = scText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let section = '';
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line === 'Batters' && lines[i + 1] === 'R') {
      section = 'bat';
      i += 6; // Batters, R, B, 4S, 6s, SR
      continue;
    }
    if (line === 'Extras' || line === 'Total' || line === 'Fall of Wickets') {
      section = '';
      i++;
      continue;
    }
    if (line === 'Bowlers' && lines[i + 1] === 'O') {
      section = 'bowl';
      i += 9; // Bowlers, O, M, R, W, HT, E, WD, NB
      continue;
    }
    if (line === 'Fielders' && lines[i + 1] === 'CF') {
      section = 'field';
      i += 6; // Fielders, CF, CWK, ROU, ROA, S
      continue;
    }

    if (section === 'bat') {
      if (/^Extras$/i.test(line) || /^Total$/i.test(line)) {
        section = '';
        continue;
      }
      const name = cleanPlayerName(line);
      i++;
      // Collect dismissal lines until we hit a stat line (number, number*, or '-')
      const dismLines = [];
      while (i < lines.length && !/^(?:-|\d+\*?|\d+\.\d+)$/.test(lines[i])) {
        if (/^(Extras|Total|Fall of Wickets|Bowlers|Fielders)$/i.test(lines[i])) break;
        dismLines.push(lines[i]);
        i++;
      }
      const statTokens = [];
      while (i < lines.length && /^(?:-|\d+\*?|\d+\.\d+)$/.test(lines[i]) && statTokens.length < 5) {
        statTokens.push(lines[i]);
        i++;
      }
      const dismissal = dismLines.join(' ').trim();
      const didNotBat = /^did not bat$/i.test(dismissal);
      let runs = 0, balls = 0, fours = 0, sixes = 0;
      if (!didNotBat) {
        if (statTokens.length === 5) {
          runs = parseInt(statTokens[0].replace('*', ''), 10) || 0;
          balls = parseInt(statTokens[1], 10) || 0;
          fours = parseInt(statTokens[2], 10) || 0;
          sixes = parseInt(statTokens[3], 10) || 0;
        } else if (statTokens.length === 4) {
          // PlayCricket occasionally omits '0' for runs on a duck
          runs = 0;
          balls = parseInt(statTokens[0], 10) || 0;
          fours = parseInt(statTokens[1], 10) || 0;
          sixes = parseInt(statTokens[2], 10) || 0;
        }
      }
      const notOut = !didNotBat && (/not out|retired not out/i.test(dismissal) || (statTokens[0] || '').includes('*'));
      batters.push({
        name,
        batted: !didNotBat,
        battingOrder: batters.length + 1,
        runs,
        balls,
        fours,
        sixes,
        dismissal,
        notOut
      });
      continue;
    }

    if (section === 'bowl') {
      if (/^Fielders$/i.test(line)) {
        section = '';
        continue;
      }
      if (i + 8 < lines.length && /^\d+(?:\.\d+)?$/.test(lines[i + 1])) {
        const name = cleanPlayerName(line);
        const overs = lines[i + 1];
        const maidens = parseInt(lines[i + 2], 10) || 0;
        const runs = parseInt(lines[i + 3], 10) || 0;
        const wickets = parseInt(lines[i + 4], 10) || 0;
        // i + 5 is HT, i + 6 is Economy
        const wides = parseInt(lines[i + 7], 10) || 0;
        const noBalls = parseInt(lines[i + 8], 10) || 0;
        const ballsBowled = oversToBalls(overs);
        if (ballsBowled > 0) {
          bowlers.push({
            name,
            overs,
            ballsBowled,
            maidens,
            runsConceded: runs,
            wickets,
            wides,
            noBalls
          });
        }
        i += 9;
        continue;
      }
      i++;
      continue;
    }

    if (section === 'field') {
      if (/^No fielders selected$/i.test(line)) {
        i++;
        continue;
      }
      if (i + 5 < lines.length && /^\d+$/.test(lines[i + 1])) {
        const name = cleanPlayerName(line);
        const cf = parseInt(lines[i + 1], 10) || 0;
        const cwk = parseInt(lines[i + 2], 10) || 0;
        const rou = parseInt(lines[i + 3], 10) || 0;
        const roa = parseInt(lines[i + 4], 10) || 0;
        const s = parseInt(lines[i + 5], 10) || 0;
        fielders.push({
          name,
          catches: cf + cwk,
          catchesWk: cwk,
          runOuts: rou + roa,
          runOutsUnassisted: rou,
          runOutsAssisted: roa,
          stumpings: s
        });
        i += 6;
        continue;
      }
      i++;
      continue;
    }

    i++;
  }

  return { batters, bowlers, fielders };
}

function buildPlayerMatcher(playersConfig, syncAllPlayers = false) {
  const aliasMap = new Map();
  if (Array.isArray(playersConfig)) {
    for (const entry of playersConfig) {
      const canonical = typeof entry === 'string' ? entry.trim() : String(entry.name || '').trim();
      if (!canonical) continue;
      aliasMap.set(normName(canonical), canonical);
      if (entry && Array.isArray(entry.aliases)) {
        for (const a of entry.aliases) {
          if (a) aliasMap.set(normName(a), canonical);
        }
      }
    }
  }
  if (syncAllPlayers || !Array.isArray(playersConfig) || playersConfig.length === 0) {
    return (rawName) => {
      const cleaned = cleanPlayerName(rawName);
      if (!cleaned) return null;
      return aliasMap.get(normName(cleaned)) || cleaned;
    };
  }
  return (rawName) => aliasMap.get(normName(rawName)) || null;
}

function parseBowlerWicket(dismissal, keeperNamesSet) {
  const d = String(dismissal || '').trim();
  if (!d || /^(?:not out|did not bat|retired|run out)/i.test(d)) return null;

  // c&b: Bowler
  let m = d.match(/^c\s*&\s*b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'caught_and_bowled' };

  // st: Keeper b: Bowler
  m = d.match(/^st\s*:\s*(.+?)\s+b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[2]), type: 'stumped' };

  // c: Catcher b: Bowler
  m = d.match(/^c\s*:\s*(.+?)\s+b\s*:\s*(.+)$/i);
  if (m) {
    const catcherRaw = m[1].trim();
    const isWk = /\(wk\)/i.test(catcherRaw) || keeperNamesSet.has(normName(catcherRaw));
    return { bowler: cleanPlayerName(m[2]), type: isWk ? 'caught_behind' : 'caught_field' };
  }

  // lbw: Bowler  or  lbw b: Bowler
  m = d.match(/^lbw(?:\s+b)?\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'lbw' };

  // hit wicket b: Bowler
  m = d.match(/^(?:hit\s+wicket|hw)(?:\s+b)?\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'hit_wicket' };

  // b: Bowler
  m = d.match(/^b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'bowled' };

  return null;
}

function parsePlayhqWicketLine(line, keeperNamesSet) {
  const s = String(line || '').trim();
  if (!s || /retired|run out/i.test(s)) return null;
  let m = s.match(/was\s+caught\s+and\s+bowled\s+by\s+(.+?)(?:\s*\(|$)/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'caught_and_bowled' };
  m = s.match(/was\s+caught\s+by\s+(.+?)\s+(?:off|bowled\s+by)\s+(.+?)(?:\s*\(|$)/i);
  if (m) {
    const isWk = /\(wk\)/i.test(m[1]) || keeperNamesSet.has(normName(m[1]));
    return { bowler: cleanPlayerName(m[2]), type: isWk ? 'caught_behind' : 'caught_field' };
  }
  m = s.match(/was\s+stumped\s+by\s+(.+?)\s+(?:off|bowled\s+by)\s+(.+?)(?:\s*\(|$)/i);
  if (m) return { bowler: cleanPlayerName(m[2]), type: 'stumped' };
  m = s.match(/was\s+lbw(?:\s+by|\s+off)?\s+(.+?)(?:\s*\(|$)/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'lbw' };
  m = s.match(/was\s+hit\s+wicket\s+(?:off|bowled\s+by)\s+(.+?)(?:\s*\(|$)/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'hit_wicket' };
  m = s.match(/was\s+bowled\s+by\s+(.+?)(?:\s*\(|$)/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'bowled' };
  return null;
}

function classifyBatterDismissal(dismissal, notOut, didNotBat, oppKeeperNamesSet) {
  if (didNotBat) return 'did_not_bat';
  if (notOut) return 'not_out';
  const d = String(dismissal || '').trim();
  if (!d) return '';
  if (/^run\s+out/i.test(d)) return 'run_out';
  if (/^retired\s+out/i.test(d)) return 'retired_out';
  if (/^retired/i.test(d)) return 'not_out';
  const wkt = parseBowlerWicket(d, oppKeeperNamesSet);
  if (wkt) return wkt.type;
  return 'other';
}

function teamNameMatches(candidate, targetTeam) {
  const c = String(candidate || '').toLowerCase();
  const t = String(targetTeam || '').toLowerCase();
  if (!c || !t) return false;
  if (c === t || c.includes(t) || t.includes(c)) return true;
  const generic = new Set(['u09','u10','u11','u12','u13','u14','u15','u16','u17','u18','div','stage','boys','girls','mixed','shield','gee','team','teams','club','cricket']);
  const words = t.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !generic.has(w));
  return words.length > 0 && words.every(w => c.includes(w));
}

function extractInningsAndDeliveries(game, matchKey, season) {
  const inningsRows = [];
  const deliveryRows = [];
  const rawArr = [game.raw?.innings1, game.raw?.innings2];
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
      is_stage_1: Boolean(inn?.isStage1),
      raw_scorecard: String(rawInn?.scorecard || '')
    });

    const delivs = Array.isArray(inn?.deliveries) ? inn.deliveries : [];
    for (let i = 0; i < delivs.length; i++) {
      const d = delivs[i];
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
        bowler_name: cleanPlayerName(d.bowler || ''),
        batter_name: cleanPlayerName(d.batter || ''),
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

function extractTeamData(teamCfg, defaultPlayers, opts = {}) {
  const seasonSlug = slugify(teamCfg.librarySeason);
  const teamSlug = slugify(teamCfg.libraryTeam);
  const dir = path.join(repoRoot, 'data', 'seasons', seasonSlug, teamSlug);

  if (!fs.existsSync(dir)) {
    console.warn(`[WARN] Library folder not found: ${path.relative(repoRoot, dir)}`);
    return { matches: [], innings: [], stats: [], deliveries: [] };
  }

  const effectivePlayers = Array.isArray(teamCfg.players) ? teamCfg.players : defaultPlayers;
  const resolvePlayer = buildPlayerMatcher(effectivePlayers, Boolean(opts.syncAllPlayers));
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

    matches.push({
      id: matchKey,
      match_id: game.matchId || null,
      season: teamCfg.librarySeason,
      team: teamCfg.libraryTeam,
      opponent: game.opponent || 'Opponent',
      grade: game.match?.grade || teamCfg.grade || teamCfg.libraryTeam,
      round: Number.isNaN(roundNum) ? null : roundNum,
      match_date: isoDate,
      date_display: game.match?.date || '',
      result: game.match?.result || '',
      venue: game.match?.venue || ''
    });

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
          bowled: false,
          overs: '0',
          balls_bowled: 0,
          dot_balls_bowled: 0,
          maidens: 0,
          runs_conceded: 0,
          wickets: 0,
          wickets_detail: {},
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

    const rawInnings = [game.raw?.innings1, game.raw?.innings2].filter(Boolean);
    let parsedAnyScorecard = false;

    for (let idx = 0; idx < rawInnings.length; idx++) {
      const rInn = rawInnings[idx];
      const scText = rInn.scorecard || '';
      if (!scText.trim()) continue;
      parsedAnyScorecard = true;

      const parsed = parseScorecardText(scText);
      const scBatHeader = (scText.match(/^([^\r\n]+?)\s+Batting$/m) || [])[1] || '';
      const scBowlHeader = (scText.match(/^([^\r\n]+?)\s+Bowling$/m) || [])[1] || '';
      const isOurBatting = teamNameMatches(rInn.team, teamCfg.libraryTeam) || teamNameMatches(scBatHeader, teamCfg.libraryTeam);
      const isOurBowling = teamNameMatches(rInn.against, teamCfg.libraryTeam)
        || teamNameMatches(scBowlHeader, teamCfg.libraryTeam)
        || (!isOurBatting && /^opponent$/i.test(String(rInn.against || '').trim()));

      if (isOurBatting) {
        const oppKeeperNames = new Set(
          parsed.fielders.filter(fl => fl.catchesWk > 0 || fl.stumpings > 0).map(fl => normName(fl.name))
        );
        for (const b of parsed.batters) {
          const canon = resolvePlayer(b.name);
          if (!canon) continue;
          const row = getRow(canon);
          row.batted = b.batted;
          row.batting_order = b.battingOrder;
          row.runs = b.runs;
          row.balls = b.balls;
          row.fours = b.fours;
          row.sixes = b.sixes;
          row.dismissal = b.dismissal;
          row.dismissal_type = classifyBatterDismissal(b.dismissal, b.notOut, !b.batted, oppKeeperNames);
          row.not_out = b.notOut;
        }
      }

      if (isOurBowling) {
        for (const bw of parsed.bowlers) {
          const canon = resolvePlayer(bw.name);
          if (!canon) continue;
          const row = getRow(canon);
          row.bowled = true;
          row.overs = bw.overs;
          row.balls_bowled = bw.ballsBowled;
          row.maidens = bw.maidens;
          row.runs_conceded = bw.runsConceded;
          row.wickets = bw.wickets;
          row.wides = bw.wides;
          row.no_balls = bw.noBalls;
        }
        for (const fl of parsed.fielders) {
          const canon = resolvePlayer(fl.name);
          if (!canon) continue;
          const row = getRow(canon);
          row.catches = fl.catches;
          row.catches_wk = fl.catchesWk;
          row.run_outs = fl.runOuts;
          row.run_outs_unassisted = fl.runOutsUnassisted;
          row.run_outs_assisted = fl.runOutsAssisted;
          row.stumpings = fl.stumpings;
        }
        // Helper to resolve short names (e.g. "A Augustine") to full scorecard names already in perPlayer
        const buildShortToFull = () => {
          const map = new Map();
          for (const fullName of perPlayer.keys()) {
            const parts = fullName.trim().split(/\s+/);
            if (parts.length >= 2 && parts[0].length > 1) {
              const shortKey = `${parts[0][0]} ${parts.slice(1).join(' ')}`.toLowerCase();
              if (!map.has(shortKey)) map.set(shortKey, fullName);
              else map.set(shortKey, null); // ambiguous initial+surname
            }
          }
          return map;
        };
        const shortMapBowl = buildShortToFull();
        const resolveExisting = (rawName) => {
          const canon = resolvePlayer(rawName);
          if (!canon) return null;
          if (perPlayer.has(canon)) return canon;
          const mapped = shortMapBowl.get(normName(canon));
          if (mapped && perPlayer.has(mapped)) return mapped;
          return null;
        };

        // Extract bowler wicket types (bowled, lbw, caught_behind, caught_field, caught_and_bowled, stumped, hit_wicket)
        // from the opposition's batting dismissals in this innings
        const keeperNames = new Set();
        for (const fl of parsed.fielders) {
          if (fl.catchesWk > 0 || fl.stumpings > 0) {
            keeperNames.add(normName(fl.name));
            const parts = fl.name.trim().split(/\s+/);
            if (parts.length >= 2 && parts[0].length > 1) {
              keeperNames.add(`${parts[0][0]} ${parts.slice(1).join(' ')}`.toLowerCase());
            }
          }
        }
        for (const oppBat of parsed.batters) {
          const wkt = parseBowlerWicket(oppBat.dismissal, keeperNames);
          if (!wkt) continue;
          const canon = resolveExisting(wkt.bowler);
          if (!canon) continue;
          const row = getRow(canon);
          row.wickets_detail[wkt.type] = (row.wickets_detail[wkt.type] || 0) + 1;
        }
        // Stage 1 pairs cricket fallback: batters are listed as "retired not out" on the scorecard,
        // so parse wicket types from playhqText commentary lines when wickets_detail is still empty
        if (rInn.playhqText) {
          const textWktsByBowler = new Map();
          for (const ln of rInn.playhqText.split(/\r?\n/)) {
            const wkt = parsePlayhqWicketLine(ln, keeperNames);
            if (!wkt) continue;
            const canon = resolveExisting(wkt.bowler);
            if (!canon) continue;
            if (!textWktsByBowler.has(canon)) textWktsByBowler.set(canon, {});
            const map = textWktsByBowler.get(canon);
            map[wkt.type] = (map[wkt.type] || 0) + 1;
          }
          for (const [canon, detail] of textWktsByBowler.entries()) {
            const row = getRow(canon);
            if (Object.keys(row.wickets_detail).length === 0) {
              row.wickets_detail = detail;
            }
          }
        }
      }
    }

    // Compute exact dot_balls_faced and dot_balls_bowled from ball-by-ball deliveries.
    // Map CSV short names (e.g. "A Augustine", "W Burnett") to full scorecard names already in perPlayer so we never create duplicate stub rows.
    if (Array.isArray(game.innings)) {
      const shortToFull = new Map();
      for (const fullName of perPlayer.keys()) {
        const parts = fullName.trim().split(/\s+/);
        if (parts.length >= 2 && parts[0].length > 1) {
          const shortKey = `${parts[0][0]} ${parts.slice(1).join(' ')}`.toLowerCase();
          if (!shortToFull.has(shortKey)) shortToFull.set(shortKey, fullName);
          else shortToFull.set(shortKey, null); // ambiguous initial+surname
        }
      }
      const resolveDeliveryPlayer = (rawName) => {
        const canon = resolvePlayer(rawName);
        if (!canon) return null;
        if (perPlayer.has(canon)) return canon;
        const mapped = shortToFull.get(normName(canon));
        if (mapped && perPlayer.has(mapped)) return mapped;
        return parsedAnyScorecard ? null : canon;
      };

      for (const inn of game.innings) {
        const isOurBat = teamNameMatches(inn.team, teamCfg.libraryTeam);
        const isOurBowl = teamNameMatches(inn.against, teamCfg.libraryTeam)
          || (!isOurBat && /^opponent$/i.test(String(inn.against || '').trim()));
        for (const d of (inn.deliveries || [])) {
          if (isOurBat && d.batter && d.wideRuns === 0 && d.batterRuns === 0) {
            const canon = resolveDeliveryPlayer(d.batter);
            if (canon) getRow(canon).dot_balls_faced += 1;
          }
          if (isOurBowl && d.bowler && d.isLegal && d.batterRuns === 0 && d.wideRuns === 0 && d.nbRuns === 0 && d.byeRuns === 0 && d.lbRuns === 0) {
            const canon = resolveDeliveryPlayer(d.bowler);
            if (canon) getRow(canon).dot_balls_bowled += 1;
          }
        }
      }
    }

    // Fallback to CSV innings summary if no scraped scorecard exists for this match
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

    for (const row of perPlayer.values()) {
      stats.push(row);
    }

    if (!opts.skipInnings) {
      const { inningsRows, deliveryRows } = extractInningsAndDeliveries(game, matchKey, teamCfg.librarySeason);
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
  // Legacy JWT service_role keys (eyJ...) require Authorization: Bearer; new sb_secret_ keys must NOT be sent as Bearer JWT
  if (!serviceKey.startsWith('sb_secret_')) {
    headers['Authorization'] = `Bearer ${serviceKey}`;
  }
  return headers;
}

function getSupabaseOrigin(baseUrl) {
  let cleanBase = baseUrl.replace(/\/+$/, '');
  try {
    cleanBase = new URL(cleanBase).origin;
  } catch {}
  return cleanBase;
}

async function supabaseUpsert(baseUrl, serviceKey, table, onConflict, rows, { batchSize = 250, optional = false } = {}) {
  if (rows.length === 0) return true;
  const cleanBase = getSupabaseOrigin(baseUrl);
  const endpoint = `${cleanBase}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
  const headers = buildSupabaseHeaders(serviceKey, 'resolution=merge-duplicates,return=minimal');
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(batch)
    });
    if (!res.ok) {
      const txt = await res.text();
      if (optional && (res.status === 404 || txt.includes('PGRST205') || txt.includes('Could not find the table'))) {
        console.warn(`[WARN] Skipping optional table "${table}" (run supabase/explorer-schema.sql in Supabase first).`);
        return false;
      }
      throw new Error(`Supabase upsert into ${table} failed (${res.status}): ${txt}`);
    }
  }
  return true;
}

async function supabasePruneStaleMatches(baseUrl, serviceKey, season, team, validIds) {
  if (!validIds || validIds.length === 0) return;
  const cleanBase = getSupabaseOrigin(baseUrl);
  const headers = buildSupabaseHeaders(serviceKey, 'return=minimal');
  // Fetch existing match ids for this (season, team) and delete any no longer in the local library
  const listUrl = `${cleanBase}/rest/v1/matches?select=id&season=eq.${encodeURIComponent(season)}&team=eq.${encodeURIComponent(team)}`;
  const listRes = await fetch(listUrl, { headers });
  if (!listRes.ok) return;
  const existing = await listRes.json();
  const validSet = new Set(validIds);
  const staleIds = existing.map(r => r.id).filter(id => !validSet.has(id));
  for (const staleId of staleIds) {
    const delUrl = `${cleanBase}/rest/v1/matches?id=eq.${encodeURIComponent(staleId)}`;
    const delRes = await fetch(delUrl, { method: 'DELETE', headers });
    if (delRes.ok) {
      console.log(`Pruned stale match from Supabase: ${staleId}`);
    }
  }
}

function discoverAllLibraryTeams(seasonFilter) {
  const seasonsRoot = path.join(repoRoot, 'data', 'seasons');
  if (!fs.existsSync(seasonsRoot)) return [];
  const teams = [];
  const seasons = fs.readdirSync(seasonsRoot).filter(s => !s.startsWith('.')).sort();
  for (const season of seasons) {
    if (seasonFilter && season !== seasonFilter) continue;
    const seasonPath = path.join(seasonsRoot, season);
    if (!fs.statSync(seasonPath).isDirectory()) continue;
    const teamDirs = fs.readdirSync(seasonPath).filter(t => !t.startsWith('.')).sort();
    for (const teamSlug of teamDirs) {
      const tPath = path.join(seasonPath, teamSlug);
      if (!fs.statSync(tPath).isDirectory()) continue;
      const firstJson = fs.readdirSync(tPath).find(f => f.endsWith('.json'));
      if (!firstJson) continue;
      let teamName = teamSlug;
      let grade = teamSlug;
      try {
        const sample = JSON.parse(fs.readFileSync(path.join(tPath, firstJson), 'utf8'));
        if (sample.team) teamName = sample.team;
        if (sample.match?.grade) grade = sample.match.grade;
      } catch {}
      teams.push({
        librarySeason: season,
        libraryTeam: teamName,
        grade,
        players: [] // empty = all players on the team
      });
    }
  }
  return teams;
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const syncAll = argv.includes('--all');
  const skipDeliveries = argv.includes('--skip-deliveries');
  const seasonIdx = argv.indexOf('--season');
  const seasonFilter = seasonIdx !== -1 && argv[seasonIdx + 1] ? argv[seasonIdx + 1].trim() : '';

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (syncAll) {
    const allTeams = discoverAllLibraryTeams(seasonFilter);
    console.log(`Bulk library sync (--all${seasonFilter ? ` --season ${seasonFilter}` : ''}${skipDeliveries ? ' --skip-deliveries' : ''}): ${allTeams.length} team(s) found.`);
    let totalMatches = 0, totalInnings = 0, totalStats = 0, totalDeliveries = 0;
    let inningsAvailable = true;
    let deliveriesAvailable = !skipDeliveries;

    for (let i = 0; i < allTeams.length; i++) {
      const teamCfg = allTeams[i];
      const { matches, innings, stats, deliveries } = extractTeamData(teamCfg, [], { skipDeliveries });
      totalMatches += matches.length;
      totalInnings += innings.length;
      totalStats += stats.length;
      totalDeliveries += deliveries.length;

      if (!dryRun && supabaseUrl && serviceKey) {
        await supabaseUpsert(supabaseUrl, serviceKey, 'matches', 'id', matches, { batchSize: 200 });
        await supabaseUpsert(supabaseUrl, serviceKey, 'player_match_stats', 'match_key,team,player_name', stats, { batchSize: 250 });
        if (inningsAvailable) {
          inningsAvailable = await supabaseUpsert(supabaseUrl, serviceKey, 'innings', 'match_key,innings_number', innings, { batchSize: 100, optional: true });
        }
        if (deliveriesAvailable) {
          deliveriesAvailable = await supabaseUpsert(supabaseUrl, serviceKey, 'deliveries', 'match_key,innings_number,seq', deliveries, { batchSize: 500, optional: true });
        }
      }
      if ((i + 1) % 25 === 0 || i === allTeams.length - 1) {
        console.log(`  [${i + 1}/${allTeams.length}] Cumulative: ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player-match rows, ${totalDeliveries} deliveries`);
      }
    }

    if (dryRun) {
      console.log(`\nDry-run (--all) complete: ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player-match rows, ${totalDeliveries} deliveries.`);
    } else if (!supabaseUrl || !serviceKey) {
      console.log('Skipping Supabase upsert: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set.');
    } else {
      console.log(`\nBulk sync complete! Upserted ${totalMatches} matches, ${totalInnings} innings, ${totalStats} player-match rows, ${totalDeliveries} deliveries.`);
    }
    return;
  }

  const configPath = path.join(repoRoot, 'data', 'tracked-teams.json');
  if (!fs.existsSync(configPath)) {
    console.error('Missing data/tracked-teams.json');
    process.exit(1);
  }

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const allMatches = [];
  const allInnings = [];
  const allStats = [];
  const allDeliveries = [];

  const defaultPlayers = Array.isArray(cfg.players) ? cfg.players : [];
  const syncAllPlayers = Boolean(cfg.syncAllPlayers);
  for (const teamCfg of (cfg.teams || [])) {
    const { matches, innings, stats, deliveries } = extractTeamData(teamCfg, defaultPlayers, { skipDeliveries, syncAllPlayers });
    console.log(`Extracted ${teamCfg.librarySeason} / ${teamCfg.libraryTeam}: ${matches.length} matches, ${innings.length} innings, ${stats.length} player-match rows, ${deliveries.length} deliveries`);
    allMatches.push(...matches);
    allInnings.push(...innings);
    allStats.push(...stats);
    allDeliveries.push(...deliveries);
  }

  if (dryRun) {
    // Print per-player season summary table for easy verification
    const totals = new Map();
    for (const r of allStats) {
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

    console.log('\n=== Dry-Run Season Summary ===');
    for (const [key, t] of totals.entries()) {
      const ov = `${Math.floor(t.ballsBowled / 6)}.${t.ballsBowled % 6}`;
      const wktDetailStr = Object.entries(t.wktTypes).map(([k, v]) => `${k}:${v}`).join(', ') || 'none';
      console.log(
        `${key}\n` +
        `  Matches: ${t.matches} | Bat: ${t.innBat} inn (${t.notOut} NO), ${t.runs} runs (${t.balls}b, ${t.dotBat} dots, HS ${t.hs}, ${t.fours}x4, ${t.sixes}x6)\n` +
        `  Bowl: ${ov} ov (${t.dotBowl} dots), ${t.maidens}M, ${t.runsConc}R, ${t.wkts}W [${wktDetailStr}] (${t.wd}wd, ${t.nb}nb) | Field: ${t.catches}c, ${t.runOuts}ro, ${t.stumpings}st`
      );
    }
    return;
  }

  if (!supabaseUrl || !serviceKey) {
    console.log('Skipping Supabase upsert: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not set.');
    return;
  }

  await supabaseUpsert(supabaseUrl, serviceKey, 'matches', 'id', allMatches, { batchSize: 200 });
  await supabaseUpsert(supabaseUrl, serviceKey, 'player_match_stats', 'match_key,team,player_name', allStats, { batchSize: 250 });
  await supabaseUpsert(supabaseUrl, serviceKey, 'innings', 'match_key,innings_number', allInnings, { batchSize: 100, optional: true });
  if (!skipDeliveries) {
    await supabaseUpsert(supabaseUrl, serviceKey, 'deliveries', 'match_key,innings_number,seq', allDeliveries, { batchSize: 500, optional: true });
  }
  for (const teamCfg of (cfg.teams || [])) {
    const validIds = allMatches
      .filter(m => m.season === teamCfg.librarySeason && m.team === teamCfg.libraryTeam)
      .map(m => m.id);
    await supabasePruneStaleMatches(supabaseUrl, serviceKey, teamCfg.librarySeason, teamCfg.libraryTeam, validIds);
  }
  console.log(`Synced ${allMatches.length} matches, ${allInnings.length} innings, ${allStats.length} player-match rows, and ${allDeliveries.length} deliveries to Supabase!`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
