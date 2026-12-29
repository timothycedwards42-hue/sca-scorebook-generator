/**
 * Shared cricket parsing, normalization, player-name resolution, and library discovery
 * utilities used across download, import, index, and Supabase sync scripts.
 */

import fs from 'node:fs';
import path from 'node:path';

export const MONTHS_MAP = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
};

export function slugify(str, fallback = 'unknown') {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

export function cleanPlayerName(name) {
  return String(name || '')
    .replace(/\s*\((?:c|wk|vc|c\/wk|wk\/c)\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normName(name) {
  return cleanPlayerName(name).toLowerCase();
}

export function toIsoDate(ddmmyyyy) {
  const m = String(ddmmyyyy || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

export function parseDateMs(ddmmyyyy) {
  const iso = toIsoDate(ddmmyyyy);
  return iso ? Date.parse(`${iso}T00:00:00Z`) : 0;
}

export function oversToBalls(oversStr) {
  const s = String(oversStr || '0').trim();
  if (!s || s === '-') return 0;
  const parts = s.split('.');
  const full = parseInt(parts[0], 10) || 0;
  const rem = parseInt(parts[1], 10) || 0;
  return full * 6 + rem;
}

export function normalizeMatchText(s) {
  return String(s || '').toLowerCase().replace(/[\/\-–—]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function canonicalizeTokens(s) {
  const cleaned = String(s || '')
    .toLowerCase()
    .replace(/\b(\d{1,2})[:.](\d{2})\s*(am|pm)\b/g, '$1$2$3')
    .replace(/\b(\d{1,2})\s*(am|pm)\b/g, '$1$2')
    .replace(/\bu\s+(\d+)\b/g, 'u$1')
    .replace(/\bstage\s*(\d+)\b/g, 's$1')
    .replace(/\bdiv(?:ision)?\s*(\d+)\b/g, 'd$1')
    .replace(/\bovers\b/g, 'over')
    .replace(/\bsat\b/g, 'saturday')
    .replace(/\bsun\b/g, 'sunday')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return cleaned ? cleaned.split(/\s+/) : [];
}

export function tokensMatchAll(candidateStr, queryStr) {
  const qTokens = canonicalizeTokens(queryStr);
  if (qTokens.length === 0) return false;
  const cSet = new Set(canonicalizeTokens(candidateStr));
  return qTokens.every(t => cSet.has(t));
}

export function teamNameMatches(candidate, targetTeam) {
  const c = String(candidate || '').toLowerCase().trim();
  const t = String(targetTeam || '').toLowerCase().trim();
  if (!c || !t) return false;
  if (c === t || c.includes(t) || t.includes(c)) return true;
  const generic = new Set([
    'u09', 'u10', 'u11', 'u12', 'u13', 'u14', 'u15', 'u16', 'u17', 'u18',
    'div', 'stage', 'boys', 'girls', 'mixed', 'shield', 'gee', 'cawsey',
    'moore', 'weblin', 'cooper', 'creak', 'watson', 'cup', 'team', 'teams',
    'club', 'cricket', 'district', 'junior', 'association', 'rep'
  ]);
  const words = t.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !generic.has(w));
  return words.length > 0 && words.every(w => c.includes(w));
}

export function inferCompetitionLevel({ club = '', comp = '', grade = '', team = '' } = {}) {
  const hay = `${club} ${comp} ${grade} ${team}`;
  if (/\b(nsw\s*premier|premier\s*cricket|belvidere|albert\s*cup|mitchell\s*cup|reid\s*cup|david\s*sherwood|poidevin[\s-]*gray|aw\s*green|green\s*shield|brewer\s*shield|ruth\s*preddey|kingsgrove\s*sports|first\s*grade|second\s*grade|third\s*grade|fourth\s*grade|fifth\s*grade|1st\s*grade|2nd\s*grade|3rd\s*grade)\b/i.test(hay)) {
    return 'premier';
  }
  if (/\b(rep\s*teams?|representative|shield|gee|cawsey|moore|weblin|colin\s*cooper|creak|archdale|mollie|watson|presidents?\s*cup)\b/i.test(hay)) {
    return 'rep';
  }
  return 'club';
}

/**
 * Return all raw innings objects from a match JSON in order (innings1..innings4+).
 */
export function getRawInningsList(game) {
  const raw = game?.raw;
  if (!raw || typeof raw !== 'object') return [];
  const keys = Object.keys(raw)
    .filter(k => /^innings\d+$/i.test(k))
    .sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
  return keys.map(k => raw[k]).filter(Boolean);
}

/**
 * Compute each bowler's longest consecutive spell (in overs bowled from one end,
 * i.e. consecutive over numbers differing by 2) within a single innings.
 */
export function computeMaxSpellsInInnings(deliveries, resolveName = cleanPlayerName) {
  const seenOver = new Map();
  for (const d of (deliveries || [])) {
    if (!d.bowler || !d.over) continue;
    const ov = Number(d.over);
    if (!Number.isFinite(ov) || ov <= 0) continue;
    const bowler = resolveName(d.bowler);
    if (!bowler) continue;
    if (!seenOver.has(ov)) seenOver.set(ov, new Map());
    const counts = seenOver.get(ov);
    counts.set(bowler, (counts.get(bowler) || 0) + 1);
  }

  const oversByBowler = new Map();
  for (const [ov, counts] of seenOver.entries()) {
    // Majority bowler for that over (handles rare mid-over injury replacements)
    const topBowler = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (!oversByBowler.has(topBowler)) oversByBowler.set(topBowler, []);
    oversByBowler.get(topBowler).push(ov);
  }

  const maxSpell = new Map();
  for (const [bowler, overs] of oversByBowler.entries()) {
    overs.sort((a, b) => a - b);
    let best = 1;
    let cur = 1;
    for (let i = 1; i < overs.length; i++) {
      if (overs[i] - overs[i - 1] === 2) {
        cur++;
        if (cur > best) best = cur;
      } else if (overs[i] !== overs[i - 1]) {
        cur = 1;
      }
    }
    maxSpell.set(bowler, best);
  }
  return maxSpell;
}

/**
 * Detect whether a match is Stage 1 junior cricket (pairs batting where batters
 * keep batting after being dismissed, so multiple dismissals per innings are possible).
 */
export function isStage1Match(game, teamSlug = '') {
  const hay = `${teamSlug} ${game?.team || ''} ${game?.match?.grade || ''} ${game?.match?.comp || ''} ${game?.match?.title || ''}`;
  if (/\b(stage\s*1|s1)\b/i.test(hay)) return true;
  if ((game?.innings || []).some(inn => Boolean(inn?.isStage1))) return true;
  return false;
}

/**
 * Determine the fast-bowler max spell length for a match under CA junior guidelines:
 *   - T20 / 20-over / Stage 1 games: returns null (skip — T20s have no 40/50-over spell-cap signal)
 *   - U14 / U15+ (50-over formats: Moore Shield, Weblin Shield, etc.): 5 overs (>5 = spin)
 *   - U13 and under (40-over / 30-over formats: Gee, Creak, Cawsey, Cooper): 4 overs (>4 = spin)
 */
export function getPaceMaxSpellForMatch(game, teamSlug = '') {
  if (isStage1Match(game, teamSlug)) return null;
  if (inferCompetitionLevel({
    club: game?.match?.club || '',
    comp: game?.match?.comp || '',
    grade: game?.match?.grade || '',
    team: `${teamSlug} ${game?.team || ''}`
  }) === 'premier') {
    return null;
  }
  const hay = `${teamSlug} ${game?.team || ''} ${game?.match?.grade || ''} ${game?.match?.comp || ''} ${game?.match?.title || ''} ${game?.match?.format || ''}`;
  if (/\b(t20|twenty\s*20|20\/20|20\s*overs?)\b/i.test(hay)) {
    return null;
  }
  if (/\b(u\s*1[4-9]|1[4-9]s|moore|weblin|foster|peden|green\s*shield|50\s*over)/i.test(hay)) {
    return 5;
  }
  const maxInnOvers = Math.max(0, ...(game?.innings || []).map(inn => Number(inn?.totalOvers) || 0));
  if (maxInnOvers > 40) return 5;
  return 4;
}

/**
 * Scan all non-T20, non-Stage-1 games in data/seasons/ and return:
 *   - spinners: Set of normalized bowler names who exceeded the fast-bowler max spell length
 *               (>5 overs in U14/U15 50-over games; >4 overs in U13 & under 40-over games)
 *               within their last `recentGames` (default 6) eligible games played
 *   - eligibleBowlers: Set of normalized bowler names who have bowled in at least one
 *               eligible (non-T20, non-Stage-1) game
 * Bowlers who ONLY play T20 or Stage 1 cricket are in neither set and get '' (unclassified).
 */
export function buildGlobalBowlerSets(repoRoot, { trackedConfig = null, recentGames = 6 } = {}) {
  const cfg = trackedConfig || loadTrackedConfig(repoRoot);
  const aliasResolve = buildPlayerMatcher(cfg.players || [], true);
  const spinners = new Set();
  const eligibleBowlers = new Set();
  // nk -> Map(matchUid -> { dateIso, formatCap, exceeded })
  const historyByPlayer = new Map();
  const seasonsRoot = path.join(repoRoot, 'data', 'seasons');
  if (!fs.existsSync(seasonsRoot)) return { spinners, eligibleBowlers };

  const recordAppearance = (nk, matchUid, dateIso, formatCap, exceeded) => {
    if (!nk) return;
    if (!historyByPlayer.has(nk)) historyByPlayer.set(nk, new Map());
    const byMatch = historyByPlayer.get(nk);
    const prev = byMatch.get(matchUid);
    if (!prev) {
      byMatch.set(matchUid, { dateIso, formatCap, exceeded: Boolean(exceeded) });
    } else {
      if (dateIso > prev.dateIso) prev.dateIso = dateIso;
      if (exceeded) prev.exceeded = true;
    }
  };

  for (const season of fs.readdirSync(seasonsRoot).filter(s => !s.startsWith('.'))) {
    const sDir = path.join(seasonsRoot, season);
    if (!fs.statSync(sDir).isDirectory()) continue;
    for (const teamSlug of fs.readdirSync(sDir).filter(t => !t.startsWith('.'))) {
      const tDir = path.join(sDir, teamSlug);
      if (!fs.statSync(tDir).isDirectory()) continue;
      for (const f of fs.readdirSync(tDir).filter(x => x.endsWith('.json'))) {
        try {
          const g = JSON.parse(fs.readFileSync(path.join(tDir, f), 'utf8'));
          const paceMaxSpell = getPaceMaxSpellForMatch(g, teamSlug);
          if (paceMaxSpell === null) continue;
          const dateIso = toIsoDate(g.match?.date) || `${season}-00-00`;
          const matchUid = String(g.matchId || `${season}/${teamSlug}/${f}`).trim();

          const scNames = new Set();
          const playedInMatch = new Set();
          for (const r of getRawInningsList(g)) {
            if (r?.scorecard) {
              const p = parseScorecardText(r.scorecard);
              for (const b of p.batters) {
                const resolved = aliasResolve(b.name);
                scNames.add(resolved);
                const nk = normName(resolved);
                if (nk) playedInMatch.add(nk);
              }
              for (const bw of p.bowlers) {
                const resolved = aliasResolve(bw.name);
                scNames.add(resolved);
                const nk = normName(resolved);
                if (nk) {
                  eligibleBowlers.add(nk);
                  playedInMatch.add(nk);
                }
              }
              for (const fl of (p.fielders || [])) {
                const resolved = aliasResolve(fl.name);
                scNames.add(resolved);
                const nk = normName(resolved);
                if (nk) playedInMatch.add(nk);
              }
            }
          }
          const sMap = buildShortToFullMap(scNames);
          const resolveName = (raw) => {
            const rawClean = cleanPlayerName(raw);
            if (!rawClean) return '';
            // Resolve short names against this match's own scorecard FIRST before global aliases
            // (prevents e.g. another team's "T Edwards" / Tom Edwards from aliasing to "Theo Edwards")
            const fromCard = sMap.get(normName(rawClean));
            if (fromCard) return fromCard;
            if (scNames.has(rawClean)) return rawClean;
            const c = aliasResolve(rawClean);
            if (!c) return '';
            if (scNames.has(c)) return c;
            return sMap.get(normName(c)) || c;
          };

          const exceededInMatch = new Set();
          for (const inn of (g.innings || [])) {
            for (const d of (inn.deliveries || [])) {
              if (d.batter) {
                const nk = normName(resolveName(d.batter));
                if (nk) playedInMatch.add(nk);
              }
            }
            const spells = computeMaxSpellsInInnings(inn.deliveries, resolveName);
            for (const [bowler, maxOv] of spells.entries()) {
              const nk = normName(bowler);
              if (nk) {
                eligibleBowlers.add(nk);
                playedInMatch.add(nk);
              }
              if (maxOv > paceMaxSpell) {
                exceededInMatch.add(nk);
              }
            }
          }

          for (const nk of playedInMatch) {
            recordAppearance(nk, matchUid, dateIso, paceMaxSpell, exceededInMatch.has(nk));
          }
        } catch {}
      }
    }
  }

  // Classify as 'spin' only if the bowler exceeded the pace max spell in their last N eligible games played
  const windowSize = Math.max(1, Number(recentGames) || 6);
  for (const [nk, byMatch] of historyByPlayer.entries()) {
    if (!eligibleBowlers.has(nk)) continue;
    const ordered = Array.from(byMatch.values())
      .sort((a, b) => String(b.dateIso || '').localeCompare(String(a.dateIso || '')));
    const recent = ordered.slice(0, windowSize);
    if (recent.some(m => m.exceeded)) {
      spinners.add(nk);
    }
  }

  return { spinners, eligibleBowlers };
}

export function buildGlobalSpinnerSet(repoRoot, opts = {}) {
  return buildGlobalBowlerSets(repoRoot, opts).spinners;
}

/**
 * Classify a bowler as 'spin', 'pace', or '' (unclassified, e.g. T20-only or Stage 1-only).
 */
export function classifyBowlerType(playerName, spinnerSet = new Set(), eligibleBowlerSet = null) {
  const nk = normName(playerName);
  if (!nk) return '';
  if (spinnerSet.has(nk)) return 'spin';
  if (eligibleBowlerSet === null || eligibleBowlerSet.has(nk)) return 'pace';
  return '';
}

/**
 * Parse a PlayCricket scraped scorecard string into { batters, bowlers, fielders }.
 */
export function parseScorecardText(scText) {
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
      if (/^(Extras|Total)$/i.test(line)) {
        section = '';
        continue;
      }
      const name = cleanPlayerName(line);
      i++;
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

export function parseBowlerWicket(dismissal, keeperNamesSet = new Set()) {
  const d = String(dismissal || '').trim();
  if (!d || /^(?:not out|did not bat|retired|run out)/i.test(d)) return null;

  let m = d.match(/^c\s*&\s*b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'caught_and_bowled' };

  m = d.match(/^st\s*:\s*(.+?)\s+b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[2]), type: 'stumped' };

  m = d.match(/^c\s*:\s*(.+?)\s+b\s*:\s*(.+)$/i);
  if (m) {
    const catcherRaw = m[1].trim();
    const isWk = /\(wk\)/i.test(catcherRaw) || keeperNamesSet.has(normName(catcherRaw));
    return { bowler: cleanPlayerName(m[2]), type: isWk ? 'caught_behind' : 'caught_field' };
  }

  m = d.match(/^lbw(?:\s+b)?\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'lbw' };

  m = d.match(/^(?:hit\s+wicket|hw)(?:\s+b)?\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'hit_wicket' };

  m = d.match(/^b\s*:\s*(.+)$/i);
  if (m) return { bowler: cleanPlayerName(m[1]), type: 'bowled' };

  return null;
}

function parseBowlerBatterContext(prevLine) {
  const p = String(prevLine || '').trim();
  if (!p) return { bowler: '', batter: '' };
  const m = p.match(/^(.+?)\s+to\s+(.+?)(?:\s*[:(]|$)/i);
  if (!m) return { bowler: '', batter: '' };
  return { bowler: cleanPlayerName(m[1]), batter: cleanPlayerName(m[2]) };
}

/**
 * Parse a single PlayHQ or PlayCricket commentary wicket line (with optional preceding
 * "<bowler> to <batter>" context line) into { batter, bowler, type, isBowlerWicket }.
 * Returns null if the line is not a dismissal (e.g. retired not out, normal runs).
 */
export function parsePlayhqDismissalLine(line, keeperNamesSet = new Set(), prevLine = '') {
  const s = String(line || '').trim();
  if (!s || /\bretired\s+not\s+out\b/i.test(s)) return null;

  // Format A: PlayCricket live commentary ("Out! Caught. T Hinchey to A Packwood : A Packwood dismissed")
  let m = s.match(/^Out!\s*([^.]+)\.\s*(.+?)\s+to\s+(.+?)\s*:\s*(.+?)\s+dismissed\b/i);
  if (m) {
    const rawKind = m[1].trim().toLowerCase();
    const bowler = cleanPlayerName(m[2]);
    const striker = cleanPlayerName(m[3]);
    const dismissed = cleanPlayerName(m[4]) || striker;
    if (/caught\s*(&|and)\s*bowled/.test(rawKind)) {
      return { batter: dismissed, bowler, type: 'caught_and_bowled', isBowlerWicket: true };
    }
    if (rawKind === 'caught') {
      return { batter: dismissed, bowler, type: 'caught_field', isBowlerWicket: true };
    }
    if (rawKind === 'bowled') {
      return { batter: dismissed, bowler, type: 'bowled', isBowlerWicket: true };
    }
    if (rawKind === 'lbw') {
      return { batter: dismissed, bowler, type: 'lbw', isBowlerWicket: true };
    }
    if (rawKind === 'stumped') {
      return { batter: dismissed, bowler, type: 'stumped', isBowlerWicket: true };
    }
    if (/hit\s*wicket/.test(rawKind)) {
      return { batter: dismissed, bowler, type: 'hit_wicket', isBowlerWicket: true };
    }
    if (/run\s*out/.test(rawKind)) {
      return { batter: dismissed, bowler: '', type: 'run_out', isBowlerWicket: false };
    }
    return { batter: dismissed, bowler: '', type: 'other', isBowlerWicket: false };
  }

  // Format B: PlayHQ descriptive commentary ("<Batter> [made X and] was <dismissal> ...")
  const ctx = parseBowlerBatterContext(prevLine);
  const batterMatch = s.match(/^(.+?)\s+(?:made\s+.+?\s+and\s+)?was\s+/i);
  const batter = batterMatch ? cleanPlayerName(batterMatch[1]) : ctx.batter;

  if (/\bwas\s+run\s+out\b/i.test(s)) {
    return { batter, bowler: '', type: 'run_out', isBowlerWicket: false };
  }

  m = s.match(/was\s+caught\s+and\s+bowled\s+by\s+(.+?)(?:\s*\(|$)/i);
  if (m) {
    return { batter, bowler: cleanPlayerName(m[1]), type: 'caught_and_bowled', isBowlerWicket: true };
  }

  m = s.match(/was\s+caught\s+by\s+(.+?)\s+(?:off|bowled\s+by)\s+(.+?)(?:\s*\(|$)/i);
  if (m) {
    const catcher = cleanPlayerName(m[1]);
    const bowler = cleanPlayerName(m[2]);
    const isSelf = bowler && normName(catcher) === normName(bowler);
    const isWk = /\(wk\)/i.test(m[1]) || keeperNamesSet.has(normName(catcher));
    const type = isSelf ? 'caught_and_bowled' : (isWk ? 'caught_behind' : 'caught_field');
    return { batter, bowler, type, isBowlerWicket: true };
  }

  // PlayHQ Stage 1 / standard format without "off <bowler>" — bowler comes from prevLine
  m = s.match(/was\s+caught\s+by\s+(.+?)(?:\s+(?:on\s+a|with\s+\d)|\s*\(|$)/i);
  if (m) {
    const catcher = cleanPlayerName(m[1]);
    const bowler = ctx.bowler;
    const isSelf = bowler && normName(catcher) === normName(bowler);
    const isWk = /\(wk\)/i.test(m[1]) || keeperNamesSet.has(normName(catcher));
    const type = isSelf ? 'caught_and_bowled' : (isWk ? 'caught_behind' : 'caught_field');
    return { batter, bowler, type, isBowlerWicket: true };
  }

  if (/\bwas\s+caught\b/i.test(s)) {
    return { batter, bowler: ctx.bowler, type: 'caught_field', isBowlerWicket: true };
  }

  m = s.match(/was\s+stumped\s+by\s+(.+?)\s+(?:off|bowled\s+by)\s+(.+?)(?:\s*\(|$)/i);
  if (m) {
    return { batter, bowler: cleanPlayerName(m[2]), type: 'stumped', isBowlerWicket: true };
  }

  m = s.match(/was\s+stumped\s+by\s+(.+?)(?:\s+(?:on\s+a|with\s+\d)|\s*\(|$)/i);
  if (m) {
    return { batter, bowler: ctx.bowler, type: 'stumped', isBowlerWicket: true };
  }

  m = s.match(/was\s+lbw(?:\s+(?:by|off)\s+(.+?))?(?:\s*\(|$)/i);
  if (m) {
    const bowler = m[1] ? cleanPlayerName(m[1]) : ctx.bowler;
    return { batter, bowler, type: 'lbw', isBowlerWicket: true };
  }

  m = s.match(/was\s+hit\s+wicket(?:\s+(?:off|bowled\s+by|by)\s+(.+?))?(?:\s*\(|$)/i);
  if (m) {
    const bowler = m[1] ? cleanPlayerName(m[1]) : ctx.bowler;
    return { batter, bowler, type: 'hit_wicket', isBowlerWicket: true };
  }

  m = s.match(/^(.+?)\s+hit\s+(?:their|his|her)\s+wicket\b/i);
  if (m) {
    return { batter: cleanPlayerName(m[1]), bowler: ctx.bowler, type: 'hit_wicket', isBowlerWicket: true };
  }

  m = s.match(/was\s+bowled\s+by\s+(.+?)(?:\s*\(|$)/i);
  if (m) {
    return { batter, bowler: cleanPlayerName(m[1]), type: 'bowled', isBowlerWicket: true };
  }

  return null;
}

/**
 * Backwards-compatible wrapper returning only bowler-credited wickets ({ bowler, type }).
 */
export function parsePlayhqWicketLine(line, keeperNamesSet = new Set(), prevLine = '') {
  const ev = parsePlayhqDismissalLine(line, keeperNamesSet, prevLine);
  if (!ev || !ev.isBowlerWicket || !ev.bowler) return null;
  return { bowler: ev.bowler, type: ev.type };
}

/**
 * Parse all dismissal events from a PlayHQ / PlayCricket commentary block,
 * automatically tracking preceding "<bowler> to <batter>" lines.
 */
export function parsePlayhqDismissalEvents(playhqText, keeperNamesSet = new Set()) {
  const lines = String(playhqText || '').split(/\r?\n/);
  const events = [];
  for (let i = 0; i < lines.length; i++) {
    const prev = i > 0 ? lines[i - 1] : '';
    const ev = parsePlayhqDismissalLine(lines[i], keeperNamesSet, prev);
    if (ev) events.push(ev);
  }
  return events;
}

export function classifyBatterDismissal(dismissal, notOut, didNotBat, oppKeeperNamesSet = new Set()) {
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

export function buildPlayerMatcher(playersConfig, syncAllPlayers = false) {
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

/**
 * Build a map from "initial surname" (lowercased, e.g. "a augustine") to full name ("Asher Augustine").
 * Only considers full names whose first token has >1 character, and marks collisions as null (ambiguous).
 */
export function buildShortToFullMap(fullNamesIterable) {
  const map = new Map();
  for (const fullName of fullNamesIterable) {
    const cleaned = cleanPlayerName(fullName);
    const parts = cleaned.split(/\s+/);
    if (parts.length >= 2 && parts[0].length > 1) {
      const shortKey = `${parts[0][0]} ${parts.slice(1).join(' ')}`.toLowerCase();
      if (!map.has(shortKey)) map.set(shortKey, cleaned);
      else if (map.get(shortKey) !== cleaned) map.set(shortKey, null);
    }
  }
  return map;
}

/**
 * Add both full name and "initial surname" of keepers into a Set for caught_behind detection.
 */
export function buildKeeperNameSet(fielders) {
  const set = new Set();
  for (const fl of (fielders || [])) {
    if (fl.catchesWk > 0 || fl.stumpings > 0) {
      const cleaned = cleanPlayerName(fl.name);
      set.add(cleaned.toLowerCase());
      const parts = cleaned.split(/\s+/);
      if (parts.length >= 2 && parts[0].length > 1) {
        set.add(`${parts[0][0]} ${parts.slice(1).join(' ')}`.toLowerCase());
      }
    }
  }
  return set;
}

/**
 * Load data/tracked-teams.json safely (returns sensible defaults if absent).
 */
export function loadTrackedConfig(repoRoot) {
  const p = path.join(repoRoot, 'data', 'tracked-teams.json');
  if (!fs.existsSync(p)) return { syncAllPlayers: true, players: [], teams: [] };
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Discover teams in data/seasons/ merged with overrides from data/tracked-teams.json.
 * Guarantees weekly PlayCricket sync and Supabase sync see the exact same set of teams.
 */
export function discoverLibraryTeams(repoRoot, { seasonFilter = '', playcricketSeason = 'Summer 2026/27', trackedConfig = null } = {}) {
  const cfg = trackedConfig || loadTrackedConfig(repoRoot);
  const byKey = new Map();

  for (const t of (cfg.teams || [])) {
    if (seasonFilter && t.librarySeason !== seasonFilter) continue;
    const key = `${t.librarySeason}::${slugify(t.libraryTeam)}`;
    byKey.set(key, { ...t, teamSlug: slugify(t.libraryTeam) });
  }

  const seasonsRoot = path.join(repoRoot, 'data', 'seasons');
  if (fs.existsSync(seasonsRoot)) {
    const seasons = fs.readdirSync(seasonsRoot).filter(s => !s.startsWith('.')).sort();
    for (const season of seasons) {
      if (seasonFilter && season !== seasonFilter) continue;
      const seasonDir = path.join(seasonsRoot, season);
      if (!fs.statSync(seasonDir).isDirectory()) continue;
      for (const dirSlug of fs.readdirSync(seasonDir).filter(d => !d.startsWith('.')).sort()) {
        const full = path.join(seasonDir, dirSlug);
        if (!fs.statSync(full).isDirectory()) continue;
        const key = `${season}::${dirSlug}`;
        if (byKey.has(key)) continue;

        const firstJson = fs.readdirSync(full).find(f => f.endsWith('.json'));
        if (!firstJson) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(full, firstJson), 'utf8'));
          const teamName = (j.team || dirSlug).trim();
          const org = (j.match?.club || '').trim();
          const grade = (j.match?.grade || teamName).trim();
          const isAssociationGrade = grade.toLowerCase() !== teamName.toLowerCase() && !/rep\s*teams?/i.test(org);
          byKey.set(key, {
            org,
            season: playcricketSeason,
            grade,
            ...(isAssociationGrade ? { team: teamName } : {}),
            librarySeason: season,
            libraryTeam: teamName,
            teamSlug: dirSlug
          });
        } catch {}
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) =>
    a.librarySeason !== b.librarySeason
      ? b.librarySeason.localeCompare(a.librarySeason)
      : a.libraryTeam.localeCompare(b.libraryTeam)
  );
}
