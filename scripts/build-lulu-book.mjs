#!/usr/bin/env node
/**
 * Build Lulu-ready A4 Landscape Left-Coil-Bound Season Scorebook PDFs:
 *   - Cover.pdf            (2-page Front + Back Cover with 3.2mm bleed & 14mm coil safe zone)
 *   - Interior.pdf         (A4 Landscape 297x210mm with alternating 14mm left/right duplex coil gutter)
 *   - Proof-With-Guides.pdf (Interior with red dashed trim & 12.7mm coil punch zone overlay for review)
 *
 * Usage:
 *   node scripts/build-lulu-book.mjs --season "2026-27" --team "North Shore U13/1"
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = { season: '', team: '', out: '', subtitle: '', accent: '#1b2a4a', theme: 'auto' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--season' && argv[i + 1]) args.season = argv[++i];
    else if (a === '--team' && argv[i + 1]) args.team = argv[++i];
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '--subtitle' && argv[i + 1]) args.subtitle = argv[++i];
    else if (a === '--accent' && argv[i + 1]) args.accent = argv[++i];
    else if (a === '--theme' && argv[i + 1]) args.theme = String(argv[++i]).toLowerCase();
  }
  return args;
}

function resolveCoverTheme(requested, team, grade) {
  if (requested === 'junior' || requested === 'heritage') return requested;
  const hay = `${team || ''} ${grade || ''}`;
  if (/\b(u\s?[6-9]|u\s?10|u\s?11|under\s?(?:6|7|8|9|10|11)|stage\s*1|blast|master\s*blasters|junior\s*blasters)\b/i.test(hay)) {
    return 'junior';
  }
  return 'heritage';
}

function slugify(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatSeasonLabel(s) {
  return String(s || '').replace('-', '/');
}

function extractTeamSquad(games, teamName) {
  const teamLow = String(teamName || '').toLowerCase();
  const teamTokens = teamLow.split(/[^a-z0-9]+/).filter(t => t.length >= 3 && !/^(u\d+|div|grade|boys|girls|shield|gee|cup|xi|1st|2nd|3rd)$/.test(t));
  const seen = new Map(); // canonical key -> display name

  const addName = (raw) => {
    const cleaned = String(raw || '')
      .replace(/^\d+\s*runs?,\s*/i, '')
      .replace(/\s*\((?:c|wk|vc|sub|fill-?in)\)\s*/gi, ' ')
      .replace(/[†*+]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2 || /\d|,/.test(cleaned)) return;
    if (/^(unsure|unknown|fill[\s-]*in|sub|substitute|player\s*\d*|tbc|n\/a|extras?)$/i.test(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) seen.set(key, cleaned);
  };

  const isOurInnings = (innTeam, oppName) => {
    const it = String(innTeam || '').toLowerCase().trim();
    const op = String(oppName || '').toLowerCase().trim();
    if (!it || it === 'opponent') return false;
    if (it === teamLow) return true;
    if (op && it === op) return false;
    if (teamTokens.length > 0 && teamTokens.some(tok => it.includes(tok))) return true;
    if (op && op.length >= 4 && it.includes(op.slice(0, Math.min(op.length, 8)))) return false;
    return false;
  };

  for (const g of (games || [])) {
    const opp = g.opponent || '';
    const inningsList = Array.isArray(g.innings) ? g.innings : Object.values(g.innings || {});
    for (const inn of inningsList) {
      if (!inn) continue;
      const ours = isOurInnings(inn.team, opp);
      if (ours) {
        (inn.batters || inn.scorecard?.batters || inn.scorecard?.batting || []).forEach(b => addName(b?.name || b));
      } else if (inn.team && String(inn.team).toLowerCase() !== 'opponent') {
        (inn.bowlers || inn.scorecard?.bowlers || inn.scorecard?.bowling || []).forEach(b => addName(b?.name || b));
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function buildJuniorCoverHtml({ team, season, club, grade, games, showGuides }) {
  const seasonLabel = formatSeasonLabel(season);
  const completedCount = games.length;
  const squad = extractTeamSquad(games, team);
  const showGrade = Boolean(grade && String(grade).trim().toLowerCase() !== String(team || '').trim().toLowerCase());
  const topClub = (club && club.trim()) ? club.trim() : 'Junior Cricket Club';

  const rowsHtml = games.map((g, idx) => {
    const rd = g.match?.round ? `Rd ${g.match.round}` : `Game ${idx + 1}`;
    const dt = g.match?.date || '';
    const opp = g.opponent || 'Opponent';
    const res = g.match?.result || '';
    return `<tr>
      <td class="c-rd">${escHtml(rd)}</td>
      <td class="c-dt">${escHtml(dt)}</td>
      <td class="c-opp">${escHtml(opp)}</td>
      <td class="c-res">${escHtml(res)}</td>
    </tr>`;
  }).join('\n');

  const pillPalette = [
    { bg: '#e0f2fe', border: '#7dd3fc', fg: '#0369a1' },
    { bg: '#dcfce7', border: '#86efac', fg: '#15803d' },
    { bg: '#fef3c7', border: '#fcd34d', fg: '#b45309' },
    { bg: '#ede9fe', border: '#c4b5fd', fg: '#6d28d9' },
    { bg: '#ffe4e6', border: '#fda4af', fg: '#be123c' }
  ];
  const squadHtml = squad.length > 0 ? `
      <div class="squad-box">
        <div class="squad-header">Our Team Squad · ${squad.length} Player${squad.length === 1 ? '' : 's'}</div>
        <div class="squad-pills">
          ${squad.map((name, i) => {
            const p = pillPalette[i % pillPalette.length];
            return `<span class="squad-pill" style="background:${p.bg}; border-color:${p.border}; color:${p.fg};">${escHtml(name)}</span>`;
          }).join('')}
        </div>
      </div>` : '';

  const guideOverlayFront = showGuides ? `
    <div class="guide-bleed"></div>
    <div class="guide-coil-left"><span>COIL PUNCH ZONE (12.7mm)</span></div>` : '';
  const guideOverlayBack = showGuides ? `
    <div class="guide-bleed"></div>
    <div class="guide-coil-right"><span>COIL PUNCH ZONE (12.7mm)</span></div>` : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  /* Lulu A4 Landscape Coil-Bound 1-page full wrap cover: exact 23.63in x 8.52in (600.2mm x 216.41mm) */
  @page { size: 23.63in 8.52in; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 23.63in;
    height: 8.52in;
    overflow: hidden;
    font-family: "Avenir Next", "Nunito", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #0ea5e9;
  }
  .cover-spread {
    display: flex;
    flex-direction: row;
    width: 23.63in;
    height: 8.52in;
    overflow: hidden;
  }
  .cover-half {
    position: relative;
    width: 11.815in;
    height: 8.52in;
    overflow: hidden;
  }

  /* BACK COVER (left half; coil along center/RIGHT edge -> 23mm right safe padding) */
  .back {
    background: #f5fbff;
    color: #0f2942;
    padding: 14mm 23mm 14mm 16mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .back-stripe-green {
    position: absolute;
    right: 14mm;
    top: 0;
    bottom: 0;
    width: 2.6mm;
    background: #16a34a;
  }
  .back-stripe-gold {
    position: absolute;
    right: 17.2mm;
    top: 0;
    bottom: 0;
    width: 1.2mm;
    background: #f59e0b;
  }
  .back-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    border-bottom: 0.8mm solid #38bdf8;
    padding-bottom: 2.8mm;
    margin-bottom: 4mm;
  }
  .back h2 {
    margin: 0 0 1mm 0;
    font-size: 16.5pt;
    font-weight: 800;
    color: #0369a1;
    letter-spacing: -0.2px;
  }
  .back .sub {
    margin: 0;
    font-size: 8.8pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.9px;
    color: #16a34a;
  }
  .back-pill {
    font-size: 8.5pt;
    font-weight: 800;
    padding: 1.4mm 3.8mm;
    border-radius: 999px;
    background: #fef3c7;
    border: 0.4mm solid #f59e0b;
    color: #b45309;
    white-space: nowrap;
  }
  table.summary {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: 8.4pt;
    border-radius: 2.2mm;
    overflow: hidden;
    border: 0.35mm solid #bae6fd;
  }
  table.summary th {
    text-align: left;
    background: #0284c7;
    color: #ffffff;
    border-bottom: 0.7mm solid #f59e0b;
    padding: 2mm 2.8mm;
    font-size: 7.5pt;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.7px;
  }
  table.summary td {
    padding: 1.75mm 2.8mm;
    border-bottom: 0.25mm solid #dbeafe;
    background: #ffffff;
    vertical-align: top;
  }
  table.summary tr:nth-child(even) td { background: #f0f9ff; }
  table.summary tr:last-child td { border-bottom: none; }
  .c-rd { width: 11%; font-weight: 800; color: #0284c7; white-space: nowrap; }
  .c-dt { width: 15%; white-space: nowrap; color: #475569; }
  .c-opp { width: 37%; font-weight: 700; color: #0f2942; }
  .c-res { width: 37%; color: #1e3a5f; font-weight: 500; }

  .squad-box {
    margin-top: 4.5mm;
    background: #ffffff;
    border: 0.4mm solid #bae6fd;
    border-left: 1.8mm solid #16a34a;
    border-radius: 2.5mm;
    padding: 3mm 4mm;
  }
  .squad-header {
    font-size: 7.8pt;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 1px;
    color: #15803d;
    margin-bottom: 2.2mm;
  }
  .squad-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 1.8mm 2.2mm;
  }
  .squad-pill {
    display: inline-block;
    padding: 1mm 3.2mm;
    border-radius: 999px;
    border: 0.35mm solid #7dd3fc;
    font-size: 8.4pt;
    font-weight: 700;
  }

  .back-footer {
    font-size: 8pt;
    font-weight: 600;
    color: #64748b;
    display: flex;
    justify-content: space-between;
    border-top: 0.35mm solid #cbd5e1;
    padding-top: 2.5mm;
    margin-top: 3mm;
  }

  /* FRONT COVER (right half; coil along center/LEFT edge -> 24mm left safe padding) */
  .front {
    background: linear-gradient(155deg, #0284c7 0%, #0ea5e9 46%, #38bdf8 78%, #7dd3fc 100%);
    color: #ffffff;
    padding: 15mm 16mm 14mm 25mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  /* Bright playful turf hills & sunbeams (solid print-safe vector SVG) */
  .front-scene {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .front-stripe-gold {
    position: absolute;
    left: 14.5mm;
    top: 0;
    bottom: 0;
    width: 2.6mm;
    background: #fbbf24;
    z-index: 3;
  }
  .front-stripe-green {
    position: absolute;
    left: 17.7mm;
    top: 0;
    bottom: 0;
    width: 1.2mm;
    background: #22c55e;
    z-index: 3;
  }
  .front-top {
    position: relative;
    z-index: 4;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .club-pill {
    font-size: 9pt;
    font-weight: 800;
    letter-spacing: 1.4px;
    text-transform: uppercase;
    color: #0f2942;
    background: #fef3c7;
    border: 0.45mm solid #f59e0b;
    padding: 1.8mm 4.6mm;
    border-radius: 999px;
  }
  .season-pill {
    font-size: 9.8pt;
    font-weight: 800;
    letter-spacing: 0.8px;
    text-transform: uppercase;
    padding: 1.8mm 4.8mm;
    border-radius: 999px;
    background: #0f2942;
    border: 0.45mm solid #fbbf24;
    color: #fde68a;
  }
  .front-center {
    position: relative;
    z-index: 4;
    margin: auto 0;
    padding: 4mm 0 10mm 0;
    max-width: 158mm;
  }
  .kicker-badge {
    display: inline-block;
    font-size: 9.2pt;
    font-weight: 800;
    letter-spacing: 2px;
    text-transform: uppercase;
    color: #ffffff;
    background: #16a34a;
    border: 0.45mm solid #bbf7d0;
    padding: 1.4mm 4mm;
    border-radius: 999px;
    margin-bottom: 4.5mm;
  }
  .team-title {
    font-size: 42pt;
    font-weight: 900;
    line-height: 1.04;
    margin: 0 0 4.5mm 0;
    color: #ffffff;
    letter-spacing: -0.6px;
    text-shadow: 0 1.2mm 0 #0369a1;
  }
  .grade-sub {
    display: inline-block;
    font-size: 13.5pt;
    font-weight: 800;
    color: #0f2942;
    background: #fde047;
    padding: 1.6mm 4.5mm;
    border-radius: 2.2mm;
    margin: 0 0 3.5mm 0;
  }
  .club-sub {
    font-size: 11.5pt;
    font-weight: 700;
    color: #f0f9ff;
    margin: 0;
  }
  .front-bottom {
    position: relative;
    z-index: 4;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-top: 3.5mm;
    font-size: 10pt;
    font-weight: 700;
    color: #ecfdf5;
  }
  .front-bottom strong { color: #fef08a; font-weight: 900; }
</style>
</head>
<body>
  <div class="cover-spread">
    <div class="cover-half back">
      <div class="back-stripe-green"></div>
      <div class="back-stripe-gold"></div>
      <div>
        <div class="back-header">
          <div>
            <h2>${escHtml(team)} — ${escHtml(seasonLabel)} Schedule</h2>
            <p class="sub">${escHtml(club || (showGrade ? grade : 'Season Match Summary'))}</p>
          </div>
          <span class="back-pill">${completedCount} Match${completedCount === 1 ? '' : 'es'}</span>
        </div>
        <table class="summary">
          <thead>
            <tr><th>Round</th><th>Date</th><th>Opponent</th><th>Result</th></tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
        ${squadHtml}
      </div>
      <div class="back-footer">
        <span>${escHtml(club || team)}</span>
        <span>${escHtml(team)} · Season ${escHtml(seasonLabel)}</span>
      </div>
      ${guideOverlayBack}
    </div>

    <div class="cover-half front">
      <div class="front-stripe-gold"></div>
      <div class="front-stripe-green"></div>

      <!-- Bright Playful Vector Cricket Scene (100% solid print-safe fills, zero transparency) -->
      <svg class="front-scene" viewBox="0 0 1182 852" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <!-- Sunny rays top-right (clear of Season pill) -->
        <circle cx="945" cy="178" r="96" fill="#38bdf8" />
        <circle cx="945" cy="178" r="66" fill="#fde047" />
        <circle cx="945" cy="178" r="45" fill="#fef08a" />

        <!-- Playful soft clouds -->
        <g fill="#e0f2fe">
          <ellipse cx="640" cy="150" rx="56" ry="20" />
          <ellipse cx="674" cy="140" rx="38" ry="18" />
          <ellipse cx="614" cy="146" rx="30" ry="15" />
          <ellipse cx="430" cy="210" rx="44" ry="15" />
          <ellipse cx="456" cy="202" rx="28" ry="13" />
        </g>

        <!-- Playful golden stars & dots -->
        <polygon points="780,220 785,232 798,233 788,242 791,255 780,248 769,255 772,242 762,233 775,232" fill="#fef08a" />
        <polygon points="1085,295 1089,304 1099,305 1091,312 1094,322 1085,316 1076,322 1079,312 1071,305 1081,304" fill="#fde047" />
        <circle cx="715" cy="288" r="6" fill="#fef08a" />
        <circle cx="858" cy="186" r="5" fill="#bae6fd" />
        <circle cx="1055" cy="395" r="7" fill="#fef08a" />

        <!-- Lush rolling cricket outfield & bottom turf band -->
        <path d="M0 665 Q300 615 620 650 T1182 620 L1182 852 L0 852 Z" fill="#22c55e" />
        <path d="M0 715 Q380 680 760 708 T1182 690 L1182 852 L0 852 Z" fill="#16a34a" />
        <path d="M0 768 Q450 752 900 766 T1182 758 L1182 852 L0 852 Z" fill="#15803d" />

        <!-- Pitch crease line on turf -->
        <ellipse cx="915" cy="688" rx="145" ry="26" fill="#4ade80" />
        <line x1="805" y1="688" x2="1025" y2="688" stroke="#f0fdf4" stroke-width="5" stroke-linecap="round" />

        <!-- Cheerful Wooden Stumps & Flying Bails (Right Side) -->
        <g transform="translate(865, 430)">
          <!-- Three stumps -->
          <rect x="0" y="34" width="18" height="224" rx="8" fill="#f59e0b" stroke="#b45309" stroke-width="3.5" />
          <rect x="42" y="34" width="18" height="224" rx="8" fill="#fbbf24" stroke="#b45309" stroke-width="3.5" />
          <rect x="84" y="34" width="18" height="224" rx="8" fill="#f59e0b" stroke="#b45309" stroke-width="3.5" />
          <!-- Left bail -->
          <rect x="-4" y="20" width="52" height="13" rx="6" fill="#fef08a" stroke="#b45309" stroke-width="3" />
          <!-- Right bail popping slightly in celebration -->
          <rect x="56" y="10" width="52" height="13" rx="6" transform="rotate(-12 82 16)" fill="#fef08a" stroke="#b45309" stroke-width="3" />
        </g>

        <!-- Willow Cricket Bat leaning cheerfully beside stumps -->
        <g transform="translate(768, 415) rotate(-18)">
          <!-- Handle -->
          <rect x="24" y="0" width="16" height="86" rx="7" fill="#0f2942" stroke="#ffffff" stroke-width="3" />
          <line x1="25" y1="22" x2="39" y2="22" stroke="#38bdf8" stroke-width="3.5" />
          <line x1="25" y1="40" x2="39" y2="40" stroke="#fbbf24" stroke-width="3.5" />
          <line x1="25" y1="58" x2="39" y2="58" stroke="#38bdf8" stroke-width="3.5" />
          <!-- Blade -->
          <path d="M12 84 L52 84 L58 258 Q58 274 32 276 Q6 274 6 258 Z" fill="#fef3c7" stroke="#d97706" stroke-width="4" />
          <!-- Spine & sticker stripe -->
          <line x1="32" y1="88" x2="32" y2="262" stroke="#f59e0b" stroke-width="3" />
          <polygon points="10,136 54,122 55,154 9,168" fill="#0284c7" />
          <polygon points="9,168 55,154 56,170 8,184" fill="#22c55e" />
        </g>

        <!-- Flying Red Cricket Ball + Golden Motion Arc (clear of team title) -->
        <path d="M785 372 Q865 268 972 328" fill="none" stroke="#fef08a" stroke-width="6" stroke-dasharray="14 12" stroke-linecap="round" />
        <g transform="translate(972, 328)">
          <circle cx="0" cy="0" r="34" fill="#dc2626" stroke="#991b1b" stroke-width="4" />
          <circle cx="-10" cy="-10" r="9" fill="#f87171" />
          <path d="M-24 -20 Q0 4 24 20" fill="none" stroke="#fef3c7" stroke-width="4" stroke-dasharray="6 5" stroke-linecap="round" />
        </g>
      </svg>

      <div class="front-top">
        <div class="club-pill">${escHtml(topClub)}</div>
        <div class="season-pill">Season ${escHtml(seasonLabel)}</div>
      </div>

      <div class="front-center">
        <div class="kicker-badge">Season Scorebook</div>
        <h1 class="team-title">${escHtml(team)}</h1>
        ${showGrade ? `<div class="grade-sub">${escHtml(grade)}</div>` : ''}
        ${club ? `<p class="club-sub">${escHtml(club)}</p>` : ''}
      </div>

      <div class="front-bottom">
        <div><strong>${completedCount} Match${completedCount === 1 ? '' : 'es'}</strong>${squad.length ? ` · ${squad.length} Players` : ''}</div>
        <div>Season ${escHtml(seasonLabel)}</div>
      </div>
      ${guideOverlayFront}
    </div>
  </div>
</body>
</html>`;
}

function buildCoverHtml(opts) {
  const theme = resolveCoverTheme(opts.theme, opts.team, opts.grade);
  if (theme === 'junior') return buildJuniorCoverHtml(opts);
  return buildHeritageCoverHtml(opts);
}

function buildHeritageCoverHtml({ team, season, club, grade, games, accent, showGuides }) {
  const seasonLabel = formatSeasonLabel(season);
  const completedCount = games.length;
  const squad = extractTeamSquad(games, team);
  const showGrade = Boolean(grade && String(grade).trim().toLowerCase() !== String(team || '').trim().toLowerCase());
  const topAssociation = (club && club.trim()) ? club.trim() : 'Official Season Scorebook';

  const rowsHtml = games.map((g, idx) => {
    const rd = g.match?.round ? `Rd ${g.match.round}` : `Game ${idx + 1}`;
    const dt = g.match?.date || '';
    const opp = g.opponent || 'Opponent';
    const res = g.match?.result || '';
    return `<tr>
      <td class="c-rd">${escHtml(rd)}</td>
      <td class="c-dt">${escHtml(dt)}</td>
      <td class="c-opp">${escHtml(opp)}</td>
      <td class="c-res">${escHtml(res)}</td>
    </tr>`;
  }).join('\n');

  const squadHtml = squad.length > 0 ? `
      <div class="squad-box">
        <div class="squad-header">Season Squad · ${squad.length} Player${squad.length === 1 ? '' : 's'}</div>
        <div class="squad-grid">
          ${squad.map(name => `<span class="squad-name">${escHtml(name)}</span>`).join('')}
        </div>
      </div>` : '';

  const guideOverlayFront = showGuides ? `
    <div class="guide-bleed"></div>
    <div class="guide-coil-left"><span>COIL PUNCH ZONE (12.7mm)</span></div>` : '';
  const guideOverlayBack = showGuides ? `
    <div class="guide-bleed"></div>
    <div class="guide-coil-right"><span>COIL PUNCH ZONE (12.7mm)</span></div>` : '';

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  /* Lulu A4 Landscape Coil-Bound 1-page full wrap cover: exact 23.63in x 8.52in (600.2mm x 216.41mm) */
  @page { size: 23.63in 8.52in; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 23.63in;
    height: 8.52in;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #0e192d;
  }
  .cover-spread {
    display: flex;
    flex-direction: row;
    width: 23.63in;
    height: 8.52in;
    overflow: hidden;
  }
  .cover-half {
    position: relative;
    width: 11.815in;
    height: 8.52in;
    overflow: hidden;
  }

  /* BACK COVER (left half of spread; coil is along center/RIGHT edge -> 22mm right safe padding) */
  .back {
    background: #faf8f3;
    color: #101d34;
    padding: 15mm 23mm 14mm 16mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .back-accent {
    position: absolute;
    right: 14mm;
    top: 0;
    bottom: 0;
    width: 2.2mm;
    background: #101d34;
  }
  .back-accent-gold {
    position: absolute;
    right: 16.8mm;
    top: 0;
    bottom: 0;
    width: 0.65mm;
    background: #c8963e;
  }
  .back-header {
    border-bottom: 0.6mm solid #c8963e;
    padding-bottom: 3mm;
    margin-bottom: 4.5mm;
  }
  .back h2 {
    margin: 0 0 1.2mm 0;
    font-family: Georgia, "Times New Roman", serif;
    font-size: 16.5pt;
    font-weight: 700;
    color: #101d34;
    letter-spacing: 0.2px;
  }
  .back .sub {
    margin: 0;
    font-size: 8.8pt;
    font-weight: 600;
    letter-spacing: 0.8px;
    text-transform: uppercase;
    color: #7c5d27;
  }
  table.summary {
    width: 100%;
    border-collapse: collapse;
    font-size: 8.4pt;
  }
  table.summary th {
    text-align: left;
    background: #101d34;
    color: #f4d694;
    border-bottom: 0.6mm solid #c8963e;
    padding: 2mm 2.8mm;
    font-size: 7.4pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.8px;
  }
  table.summary td {
    padding: 1.75mm 2.8mm;
    border-bottom: 0.25mm solid #dfd7c7;
    vertical-align: top;
  }
  table.summary tr:nth-child(even) td { background: #f3efe6; }
  .c-rd { width: 11%; font-weight: 700; color: #101d34; white-space: nowrap; }
  .c-dt { width: 15%; white-space: nowrap; color: #526074; }
  .c-opp { width: 37%; font-weight: 600; color: #101d34; }
  .c-res { width: 37%; color: #334155; }

  .squad-box {
    margin-top: 4.5mm;
    background: #f3efe6;
    border: 0.3mm solid #dcd2bf;
    border-left: 1.4mm solid #c8963e;
    border-radius: 1.5mm;
    padding: 3mm 4mm;
  }
  .squad-header {
    font-size: 7.6pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 1.2px;
    color: #7c5d27;
    margin-bottom: 2mm;
  }
  .squad-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1.2mm 4mm;
  }
  .squad-name {
    font-size: 8.3pt;
    font-weight: 600;
    color: #16243d;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .back-footer {
    font-size: 8pt;
    color: #64748b;
    display: flex;
    justify-content: space-between;
    border-top: 0.3mm solid #d8cfbe;
    padding-top: 2.6mm;
    margin-top: 3mm;
  }

  /* FRONT COVER (right half of spread; coil is along center/LEFT edge -> 22mm left safe padding) */
  .front {
    background: linear-gradient(135deg, ${accent} 0%, #0d182b 58%, #09101f 100%);
    color: #ffffff;
    padding: 16mm 18mm 16mm 25mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  /* Heritage coil-edge gold ribbons (safely outside 12.7mm coil punch zone) */
  .accent-bar {
    position: absolute;
    left: 14.5mm;
    top: 0;
    bottom: 0;
    width: 2.2mm;
    background: #c8963e;
  }
  .accent-bar-thin {
    position: absolute;
    left: 17.6mm;
    top: 0;
    bottom: 0;
    width: 0.55mm;
    background: #6b5530;
  }
  /* Subtle heritage inner hairline frame */
  .front-frame {
    position: absolute;
    top: 10mm;
    right: 11mm;
    bottom: 10mm;
    left: 20.5mm;
    border: 0.35mm solid #2a3c5c;
    pointer-events: none;
  }
  /* Subtle vector cricket oval & stumps watermark on right side (solid print-safe fills, zero opacity) */
  .front-watermark {
    position: absolute;
    right: -12mm;
    top: 50%;
    transform: translateY(-50%);
    width: 126mm;
    height: 126mm;
    pointer-events: none;
  }
  .front-top {
    position: relative;
    z-index: 2;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 0.35mm solid #2e4366;
    padding-bottom: 4.5mm;
  }
  .badge {
    font-size: 9pt;
    font-weight: 700;
    letter-spacing: 2px;
    text-transform: uppercase;
    color: #e5b863;
  }
  .season-pill {
    font-size: 9.8pt;
    font-weight: 700;
    letter-spacing: 1px;
    text-transform: uppercase;
    padding: 1.8mm 4.8mm;
    border: 0.4mm solid #c8963e;
    border-radius: 1.5mm;
    color: #f7e2b2;
    background: #13223b;
  }
  .front-center {
    position: relative;
    z-index: 2;
    margin: auto 0;
    padding: 6mm 0;
    max-width: 175mm;
  }
  .crest-mark {
    margin-bottom: 5mm;
  }
  .kicker {
    font-size: 10pt;
    font-weight: 600;
    letter-spacing: 3.4px;
    text-transform: uppercase;
    color: #b7c4d8;
    margin-bottom: 3.5mm;
  }
  .gold-rule {
    width: 26mm;
    height: 0.75mm;
    background: #c8963e;
    margin-bottom: 5mm;
  }
  .team-title {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 40pt;
    font-weight: 700;
    line-height: 1.06;
    margin: 0 0 4.5mm 0;
    color: #ffffff;
    letter-spacing: -0.3px;
  }
  .grade-sub {
    font-size: 14.5pt;
    font-weight: 600;
    color: #e5b863;
    margin: 0 0 2.5mm 0;
    letter-spacing: 0.4px;
  }
  .club-sub {
    font-size: 11.5pt;
    font-weight: 500;
    color: #cbd5e1;
    margin: 0;
    letter-spacing: 0.4px;
  }
  .front-bottom {
    position: relative;
    z-index: 2;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-top: 0.35mm solid #2e4366;
    padding-top: 4.5mm;
    font-size: 9.5pt;
    letter-spacing: 0.6px;
    color: #9fb0c8;
  }
  .front-bottom strong { color: #f8fafc; font-weight: 700; }
</style>
</head>
<body>
  <div class="cover-spread">
    <div class="cover-half back">
      <div class="back-accent"></div>
      <div class="back-accent-gold"></div>
      <div>
        <div class="back-header">
          <h2>${escHtml(team)} — ${escHtml(seasonLabel)} Season Schedule</h2>
          <p class="sub">${escHtml(club || (showGrade ? grade : 'Season Match Summary'))}</p>
        </div>
        <table class="summary">
          <thead>
            <tr><th>Round</th><th>Date</th><th>Opponent</th><th>Result</th></tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
        ${squadHtml}
      </div>
      <div class="back-footer">
        <span>${escHtml(club || team)}</span>
        <span>${escHtml(team)} · Season ${escHtml(seasonLabel)}</span>
      </div>
      ${guideOverlayBack}
    </div>

    <div class="cover-half front">
      <div class="accent-bar"></div>
      <div class="accent-bar-thin"></div>
      <div class="front-frame"></div>

      <!-- Heritage Cricket Oval & Stumps Vector Watermark (solid print-safe colors) -->
      <svg class="front-watermark" viewBox="0 0 360 360" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <ellipse cx="195" cy="180" rx="148" ry="126" fill="none" stroke="#1b2c4a" stroke-width="2.2" />
        <ellipse cx="195" cy="180" rx="136" ry="114" fill="none" stroke="#162540" stroke-width="1.2" />
        <ellipse cx="195" cy="180" rx="74" ry="60" fill="none" stroke="#1d3050" stroke-width="1.4" stroke-dasharray="6 6" />
        <!-- Pitch rectangle & creases -->
        <rect x="184" y="138" width="22" height="84" rx="2" fill="#13223b" stroke="#243a60" stroke-width="1.4" />
        <line x1="176" y1="150" x2="214" y2="150" stroke="#2a436d" stroke-width="1.4" />
        <line x1="176" y1="210" x2="214" y2="210" stroke="#2a436d" stroke-width="1.4" />
        <!-- Minimalist crossed heritage stumps silhouette -->
        <line x1="191" y1="154" x2="191" y2="206" stroke="#233759" stroke-width="2" />
        <line x1="195" y1="154" x2="195" y2="206" stroke="#233759" stroke-width="2" />
        <line x1="199" y1="154" x2="199" y2="206" stroke="#233759" stroke-width="2" />
      </svg>

      <div class="front-top">
        <div class="badge">${escHtml(topAssociation)}</div>
        <div class="season-pill">Season ${escHtml(seasonLabel)}</div>
      </div>

      <div class="front-center">
        <!-- Gold Stumps & Ball Heritage Crest -->
        <svg class="crest-mark" width="44" height="36" viewBox="0 0 44 36" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <rect x="6" y="7" width="2.6" height="25" rx="1.3" fill="#c8963e" />
          <rect x="13" y="7" width="2.6" height="25" rx="1.3" fill="#c8963e" />
          <rect x="20" y="7" width="2.6" height="25" rx="1.3" fill="#c8963e" />
          <rect x="5" y="4.5" width="9.2" height="2" rx="1" fill="#e5b863" />
          <rect x="14.6" y="4.5" width="9.2" height="2" rx="1" fill="#e5b863" />
          <circle cx="33" cy="24" r="7.5" fill="none" stroke="#c8963e" stroke-width="2" />
          <path d="M27.8 18.8 Q33 24 38.2 29.2" fill="none" stroke="#e5b863" stroke-width="1.2" stroke-dasharray="2 1.8" />
        </svg>
        <div class="kicker">Official Season Scorebook</div>
        <div class="gold-rule"></div>
        <h1 class="team-title">${escHtml(team)}</h1>
        ${showGrade ? `<p class="grade-sub">${escHtml(grade)}</p>` : ''}
        ${club ? `<p class="club-sub">${escHtml(club)}</p>` : ''}
      </div>

      <div class="front-bottom">
        <div><strong>${completedCount} Match${completedCount === 1 ? '' : 'es'}</strong>${squad.length ? ` · ${squad.length} Players` : ''}</div>
        <div>Season ${escHtml(seasonLabel)}</div>
      </div>
      ${guideOverlayFront}
    </div>
  </div>
</body>
</html>`;
}

function buildInteriorHtml({ team, season, club, grade, games, renderedPages, accent, showGuides }) {
  const seasonLabel = formatSeasonLabel(season);

  // Page 1 (Odd / Right-hand page -> 14mm LEFT coil gutter): Title & Contents page
  const indexRows = games.map((g, idx) => {
    const rd = g.match?.round ? `Rd ${g.match.round}` : `Game ${idx + 1}`;
    const dt = g.match?.date || '';
    const opp = g.opponent || 'Opponent';
    const res = g.match?.result || '';
    const startPg = 2 + idx * 2;
    return `<tr>
      <td class="i-rd">${escHtml(rd)}</td>
      <td class="i-dt">${escHtml(dt)}</td>
      <td class="i-opp">${escHtml(opp)}</td>
      <td class="i-res">${escHtml(res)}</td>
      <td class="i-pg">pp. ${startPg}–${startPg + 1}</td>
    </tr>`;
  }).join('\n');

  const makeGuide = (isOdd) => {
    if (!showGuides) return '';
    const sideClass = isOdd ? 'guide-coil-left' : 'guide-coil-right';
    return `<div class="guide-trim"></div><div class="${sideClass}"><span>COIL PUNCH ZONE (12.7mm)</span></div>`;
  };

  // Build pages array: Page 1 is contents (odd), then each scorebook SVG page
  const pageBlocks = [];
  pageBlocks.push(`
    <div class="sheet odd">
      <div class="contents-wrap">
        <div class="contents-header">
          <div>
            <div class="contents-kicker">Season ${escHtml(seasonLabel)} · Official Scorebook</div>
            <h1>${escHtml(team)}</h1>
            <div class="contents-sub">${escHtml([grade, club].filter(Boolean).join(' · '))}</div>
          </div>
          <div class="contents-count">${games.length} Matches</div>
        </div>
        <table class="idx-table">
          <thead>
            <tr><th>Round</th><th>Date</th><th>Opponent</th><th>Result</th><th>Pages</th></tr>
          </thead>
          <tbody>
            ${indexRows}
          </tbody>
        </table>
      </div>
      <div class="page-foot"><span>${escHtml(team)} — Season ${escHtml(seasonLabel)}</span><span>Page 1</span></div>
      ${makeGuide(true)}
    </div>
  `);

  renderedPages.forEach((p, idx) => {
    const pageNum = idx + 2; // Page 2 = even (left-hand, coil on RIGHT), Page 3 = odd (right-hand, coil on LEFT)
    const isOdd = (pageNum % 2) === 1;
    const cls = isOdd ? 'odd' : 'even';
    pageBlocks.push(`
      <div class="sheet ${cls}">
        <div class="svg-slot">${p.svg}</div>
        <div class="page-foot">
          <span>${escHtml(p.caption)}</span>
          <span>Page ${pageNum}</span>
        </div>
        ${makeGuide(isOdd)}
      </div>
    `);
  });

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  /* Standard A4 Landscape trim: 297mm x 210mm */
  @page { size: 297mm 210mm; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #fff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  .sheet {
    position: relative;
    width: 297mm;
    height: 210mm;
    overflow: hidden;
    page-break-inside: avoid;
    break-inside: avoid;
    page-break-after: always;
    break-after: page;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .sheet:last-child { page-break-after: auto; break-after: auto; }

  /* Duplex alternating 14mm coil gutter:
     - Odd (right-hand) pages: coil on LEFT  -> 14mm left, 6mm right
     - Even (left-hand) pages: coil on RIGHT -> 6mm left, 14mm right */
  .sheet.odd  { padding: 5.5mm 6mm 4mm 14mm; }
  .sheet.even { padding: 5.5mm 14mm 4mm 6mm; }

  .svg-slot {
    width: 277mm;
    height: 194.5mm;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .svg-slot svg {
    width: 277mm;
    height: 194.5mm;
    display: block;
  }
  .page-foot {
    height: 5mm;
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 7.2pt;
    color: #64748b;
    padding: 0 1mm;
  }

  /* Contents page */
  .contents-wrap {
    flex: 1;
    display: flex;
    flex-direction: column;
    padding: 4mm 2mm;
  }
  .contents-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    border-bottom: 0.7mm solid ${accent};
    padding-bottom: 4mm;
    margin-bottom: 6mm;
  }
  .contents-kicker {
    font-size: 8.5pt;
    font-weight: 700;
    letter-spacing: 1.6px;
    text-transform: uppercase;
    color: #d97706;
    margin-bottom: 1.5mm;
  }
  .contents-header h1 {
    margin: 0;
    font-size: 24pt;
    color: ${accent};
  }
  .contents-sub {
    font-size: 10pt;
    color: #475569;
    margin-top: 1.5mm;
  }
  .contents-count {
    font-size: 11pt;
    font-weight: 700;
    color: ${accent};
    background: #eff6ff;
    border: 0.35mm solid #bfdbfe;
    padding: 2mm 4.5mm;
    border-radius: 2mm;
  }
  table.idx-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 9pt;
  }
  table.idx-table th {
    text-align: left;
    background: #e2e8f0;
    color: ${accent};
    border-bottom: 0.5mm solid ${accent};
    padding: 2.3mm 3mm;
    font-size: 8pt;
    text-transform: uppercase;
    letter-spacing: 0.6px;
  }
  table.idx-table td {
    padding: 2.1mm 3mm;
    border-bottom: 0.25mm solid #e2e8f0;
  }
  table.idx-table tr:nth-child(even) td { background: #f8fafc; }
  .i-rd { width: 10%; font-weight: 700; color: ${accent}; white-space: nowrap; }
  .i-dt { width: 13%; color: #475569; white-space: nowrap; }
  .i-opp { width: 35%; font-weight: 600; }
  .i-res { width: 32%; color: #334155; }
  .i-pg { width: 10%; text-align: right; font-weight: 600; color: #475569; white-space: nowrap; }

  /* PROOF GUIDES */
  .guide-trim {
    position: absolute;
    inset: 0;
    border: 0.35mm dashed #ef4444;
    pointer-events: none;
  }
  .guide-coil-left, .guide-coil-right {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 12.7mm;
    background: rgba(239, 68, 68, 0.14);
    border: 0.35mm dashed #dc2626;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  .guide-coil-left { left: 0; }
  .guide-coil-right { right: 0; }
  .guide-coil-left span, .guide-coil-right span {
    writing-mode: vertical-rl;
    transform: rotate(180deg);
    font-size: 7pt;
    font-weight: 700;
    color: #dc2626;
    letter-spacing: 1px;
  }
</style>
</head>
<body>
${pageBlocks.join('\n')}
</body>
</html>`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.season || !args.team) {
    console.error('Usage: node scripts/build-lulu-book.mjs --season "2026-27" --team "North Shore U13/1"');
    process.exit(1);
  }

  const indexPath = path.join(repoRoot, 'data', 'index.json');
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const teamLow = args.team.toLowerCase();
  const seasonLow = args.season.toLowerCase();

  const matching = idx.games
    .filter(g => String(g.season || '').toLowerCase() === seasonLow && String(g.team || '').toLowerCase() === teamLow)
    .sort((a, b) => {
      const ra = parseInt(a.round, 10) || 999;
      const rb = parseInt(b.round, 10) || 999;
      if (ra !== rb) return ra - rb;
      return String(a.path || '').localeCompare(String(b.path || ''));
    });

  if (matching.length === 0) {
    console.error(`No games found in data/index.json for season="${args.season}" team="${args.team}".`);
    process.exit(1);
  }

  const games = matching.map(g => JSON.parse(fs.readFileSync(path.join(repoRoot, g.path), 'utf8')));
  const firstMeta = games[0]?.match || {};
  const club = firstMeta.club || '';
  const grade = args.subtitle || firstMeta.grade || firstMeta.comp || '';

  const outDir = args.out
    ? path.resolve(args.out)
    : path.join(repoRoot, 'scorebooks', 'lulu', slugify(args.season), slugify(args.team));
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`Building Lulu A4 Landscape Left-Coil Book for "${args.team}" (${args.season}) — ${games.length} match(es)...`);

  const playwright = await import('playwright');
  const browser = await playwright.chromium.launch({ headless: true });

  try {
    // 1. Render all match scorebook SVGs using index.html's exact rendering engine
    const renderPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await renderPage.goto(`file://${path.join(repoRoot, 'index.html')}`, { waitUntil: 'domcontentloaded' });
    await renderPage.waitForTimeout(300);

    const renderedPages = [];
    for (let i = 0; i < games.length; i++) {
      const g = games[i];
      const svgs = await renderPage.evaluate((gameDoc) => {
        loadGameArchiveObject(gameDoc);
        const host = document.getElementById('printContainer') || document.body;
        const out = [];
        for (const sideNum of [1, 2]) {
          const st = inningsStore[sideNum];
          if (!st || (!st.csv && !st.scorecard)) continue;
          const svg = svgEl('svg', {
            viewBox: '16 16 968 718',
            preserveAspectRatio: 'none',
            xmlns: 'http://www.w3.org/2000/svg'
          });
          // Attach to live DOM before rendering so SVG getComputedTextLength() works accurately!
          svg.style.width = '1000px';
          svg.style.height = '750px';
          host.appendChild(svg);
          renderScorebookTo(svg, st, sharedMeta);
          // Lulu print preflight hardening:
          // 1. Flatten all opacity / stroke-opacity / fill-opacity into solid white-blended colors (zero transparency)
          const blendWhite = (hex, alpha) => {
            const m = String(hex || '').trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
            if (!m) return '#8c95a6';
            let h = m[1];
            if (h.length === 3) h = h.split('').map(c => c + c).join('');
            const r = Math.round(parseInt(h.slice(0, 2), 16) * alpha + 255 * (1 - alpha));
            const g = Math.round(parseInt(h.slice(2, 4), 16) * alpha + 255 * (1 - alpha));
            const b = Math.round(parseInt(h.slice(4, 6), 16) * alpha + 255 * (1 - alpha));
            return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
          };
          svg.querySelectorAll('*').forEach(el => {
            const so = parseFloat(el.getAttribute('stroke-opacity'));
            if (!isNaN(so) && so < 1) {
              el.setAttribute('stroke', blendWhite(el.getAttribute('stroke') || '#1a2b4c', so));
              el.removeAttribute('stroke-opacity');
            }
            const fo = parseFloat(el.getAttribute('fill-opacity'));
            if (!isNaN(fo) && fo < 1) {
              el.setAttribute('fill', blendWhite(el.getAttribute('fill') || '#1a2b4c', fo));
              el.removeAttribute('fill-opacity');
            }
            const op = parseFloat(el.getAttribute('opacity'));
            if (!isNaN(op) && op < 1) {
              if (el.getAttribute('stroke') && el.getAttribute('stroke') !== 'none') {
                el.setAttribute('stroke', blendWhite(el.getAttribute('stroke'), op));
              }
              if (el.getAttribute('fill') && el.getAttribute('fill') !== 'none') {
                el.setAttribute('fill', blendWhite(el.getAttribute('fill'), op));
              }
              el.removeAttribute('opacity');
            }
            // 2. Reduce solid black ink density on large filled spine bars for Standard Color paper
            if (el.tagName.toLowerCase() === 'rect') {
              const fill = (el.getAttribute('fill') || '').toLowerCase();
              if (fill === '#000' || fill === '#000000' || fill === 'black') {
                el.setAttribute('fill', '#334155');
              }
            }
            // 3. Ensure all text is >= 6.0 SVG units (~5.1pt in A4 PDF) to avoid Lulu <5pt warning
            if (el.tagName.toLowerCase() === 'text') {
              const fsVal = parseFloat(el.getAttribute('font-size'));
              if (!isNaN(fsVal) && fsVal < 6.0) {
                el.setAttribute('font-size', '6.0');
              }
            }
          });
          svg.removeAttribute('style');
          out.push({ sideNum, team: st.team, against: st.against, svg: svg.outerHTML });
          svg.remove();
        }
        return out;
      }, g);

      const rdLabel = g.match?.round ? `Rd ${g.match.round}` : `Game ${i + 1}`;
      const dtLabel = g.match?.date ? ` (${g.match.date})` : '';
      svgs.forEach(s => {
        renderedPages.push({
          svg: s.svg,
          caption: `${rdLabel}${dtLabel} · Innings ${s.sideNum}: ${s.team} vs ${s.against || g.opponent || ''}`
        });
      });
    }
    await renderPage.close();

    // 2. Render Cover.pdf, Interior.pdf, and Proof-With-Guides.pdf
    const pdfPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    const resolvedTheme = resolveCoverTheme(args.theme, args.team, grade);
    const coverPath = path.join(outDir, 'Cover.pdf');
    await pdfPage.setContent(buildCoverHtml({
      team: args.team, season: args.season, club, grade, games, accent: args.accent, theme: resolvedTheme, showGuides: false
    }), { waitUntil: 'load' });
    await pdfPage.pdf({ path: coverPath, width: '23.63in', height: '8.52in', printBackground: true });

    const interiorPath = path.join(outDir, 'Interior.pdf');
    await pdfPage.setContent(buildInteriorHtml({
      team: args.team, season: args.season, club, grade, games, renderedPages, accent: args.accent, showGuides: false
    }), { waitUntil: 'load' });
    await pdfPage.pdf({ path: interiorPath, preferCSSPageSize: true, printBackground: true });

    const proofPath = path.join(outDir, 'Proof-With-Guides.pdf');
    await pdfPage.setContent(buildInteriorHtml({
      team: args.team, season: args.season, club, grade, games, renderedPages, accent: args.accent, showGuides: true
    }), { waitUntil: 'load' });
    await pdfPage.pdf({ path: proofPath, preferCSSPageSize: true, printBackground: true });

    await pdfPage.close();

    const totalInteriorPages = 1 + renderedPages.length;
    const readmeText = [
      `Lulu Print-Ready Scorebook — ${args.team} (${formatSeasonLabel(args.season)})`,
      `================================================================`,
      ``,
      `Files generated:`,
      `  1. Cover.pdf             — Front & Back Cover (303.4mm x 216.4mm incl. 3.2mm bleed)`,
      `  2. Interior.pdf          — ${totalInteriorPages} pages (A4 Landscape 297mm x 210mm, 14mm alternating left/right coil gutter)`,
      `  3. Proof-With-Guides.pdf — Visual proof with red dashed 12.7mm coil punch zone overlay`,
      ``,
      `Recommended Lulu.com settings:`,
      `  - Book Size:     A4 Landscape (297 x 210 mm / 11.69 x 8.27 in)`,
      `  - Binding Type:  Coil Bound (Left Edge)`,
      `  - Interior:      Standard Color or Premium Color, 80# White Uncoated`,
      `  - Cover Finish:  Matte or Glossy`,
      ``,
      `Review Proof-With-Guides.pdf in macOS Preview first to confirm no text/borders enter the red coil punch zone.`,
      ``
    ].join('\n');
    fs.writeFileSync(path.join(outDir, 'LULU-SPECS.txt'), readmeText, 'utf8');

    const relDir = path.relative(repoRoot, outDir);
    console.log(`\nDone! Generated Lulu Book in ${relDir}/:`);
    console.log(`  - ${path.join(relDir, 'Cover.pdf')} (2 pages)`);
    console.log(`  - ${path.join(relDir, 'Interior.pdf')} (${totalInteriorPages} pages)`);
    console.log(`  - ${path.join(relDir, 'Proof-With-Guides.pdf')} (${totalInteriorPages} pages with coil/trim guides)`);
  } finally {
    await browser.close();
  }
}

main().catch(err => {
  console.error('Error building Lulu book:', err.message);
  process.exit(1);
});
