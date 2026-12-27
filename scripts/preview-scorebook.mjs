#!/usr/bin/env node
/**
 * Unified CLI for SCA Scorebook Previews & Single-Game Scorecards
 *
 * Generates self-contained interactive HTML previews (and optional A4 Landscape PDFs)
 * using index.html's exact SVG scorebook rendering engine — no GUI or server required.
 *
 * Usage:
 *   # Discover seasons, teams, and games
 *   node scripts/preview-scorebook.mjs --list
 *   node scripts/preview-scorebook.mjs --list --season "2026-27" --team "North Shore"
 *   node scripts/preview-scorebook.mjs --list --season "2026-27" --team "North Shore U13/1"
 *
 *   # Season scorebook preview (interactive HTML, optional --pdf)
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1"
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1" --pdf
 *
 *   # Single-game scorecard preview (filter by --round, --opponent, --date, or --game)
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1" --round 1
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1" --opponent "Mosman"
 *   node scripts/preview-scorebook.mjs --game "2026-27/north-shore-u13-1/rd01-..."
 *
 *   # Custom output path (.html file or output directory)
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1" --out /path/to/preview.html
 *
 *   # Print-ready Lulu coil-bound book (delegates to build-lulu-book.mjs)
 *   node scripts/preview-scorebook.mjs --season "2026-27" --team "North Shore U13/1" --lulu
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { enrichGameEntries } from './enrich-match-metadata.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const args = {
    list: false,
    season: '',
    team: '',
    round: '',
    opponent: '',
    date: '',
    game: '',
    out: '',
    pdf: false,
    pngs: false,
    lulu: false,
    noEnrich: false,
    accent: '#1b2a4a',
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list' || a === '-l') args.list = true;
    else if (a === '--pdf') args.pdf = true;
    else if (a === '--pngs') args.pngs = true;
    else if (a === '--lulu') args.lulu = true;
    else if (a === '--no-enrich') args.noEnrich = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--season' && argv[i + 1]) args.season = argv[++i];
    else if (a === '--team' && argv[i + 1]) args.team = argv[++i];
    else if (a === '--round' && argv[i + 1]) args.round = argv[++i];
    else if (a === '--opponent' && argv[i + 1]) args.opponent = argv[++i];
    else if (a === '--date' && argv[i + 1]) args.date = argv[++i];
    else if ((a === '--game' || a === '--id') && argv[i + 1]) args.game = argv[++i];
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '--accent' && argv[i + 1]) args.accent = argv[++i];
  }
  return args;
}

function printHelp() {
  console.log(`SCA Scorebook Preview & Scorecard CLI

Discovery:
  npm run scorebook -- --list
  npm run scorebook -- --list --season "2026-27" [--team "search"]

Season Scorebook Preview:
  npm run scorebook -- --season "2026-27" --team "North Shore U13/1" [--pdf] [--lulu] [--out <path>]

Single-Game Scorecard Preview:
  npm run scorebook -- --season "2026-27" --team "North Shore U13/1" --round 3 [--pdf] [--out <path>]
  npm run scorebook -- --season "2026-27" --team "North Shore U13/1" --opponent "Mosman" [--date "17/10/2026"]
  npm run scorebook -- --game "<game-id-or-substring>" [--pdf] [--out <path>]
`);
}

function slugify(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';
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

function sortGames(games) {
  return [...games].sort((a, b) => {
    const ra = parseInt(a.round, 10);
    const rb = parseInt(b.round, 10);
    const na = Number.isNaN(ra) ? 999 : ra;
    const nb = Number.isNaN(rb) ? 999 : rb;
    if (na !== nb) return na - nb;
    return String(a.date || '').localeCompare(String(b.date || '')) ||
      String(a.path || '').localeCompare(String(b.path || ''));
  });
}

function normalizeDate(d) {
  return String(d || '').trim().replace(/[-.]/g, '/');
}

function findSystemChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function launchChromium() {
  const playwright = await import('playwright');
  try {
    return await playwright.chromium.launch({ headless: true });
  } catch (err) {
    const chromePath = findSystemChrome();
    if (!chromePath) throw err;
    return await playwright.chromium.launch({
      headless: true,
      executablePath: chromePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
  }
}

function resolveSeasonAndTeam(allGames, requestedSeason, requestedTeam) {
  const seasons = [...new Set(allGames.map(g => g.season).filter(Boolean))].sort();
  let season = requestedSeason.trim();

  if (season) {
    const exactS = seasons.find(s => s.toLowerCase() === season.toLowerCase());
    if (!exactS) {
      const partialS = seasons.filter(s => s.toLowerCase().includes(season.toLowerCase()));
      if (partialS.length === 1) season = partialS[0];
      else {
        throw new Error(`Season "${requestedSeason}" not found. Available seasons: ${seasons.join(', ')}`);
      }
    } else {
      season = exactS;
    }
  }

  let scoped = season
    ? allGames.filter(g => String(g.season || '').toLowerCase() === season.toLowerCase())
    : allGames;

  const uniqueTeams = [...new Set(scoped.map(g => g.team).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' })
  );

  if (!requestedTeam.trim()) {
    return { season, team: '', matches: scoped, matchingTeams: uniqueTeams };
  }

  const q = requestedTeam.trim().toLowerCase();
  const exactT = uniqueTeams.find(t => t.toLowerCase() === q);
  if (exactT) {
    const gamesForTeam = scoped.filter(g => String(g.team || '').toLowerCase() === exactT.toLowerCase());
    const resolvedSeason = season || [...new Set(gamesForTeam.map(g => g.season))].sort().pop();
    const finalGames = gamesForTeam.filter(g => g.season === resolvedSeason);
    return { season: resolvedSeason, team: exactT, matches: finalGames, matchingTeams: [exactT] };
  }

  const partialTeams = uniqueTeams.filter(t => t.toLowerCase().includes(q));
  if (partialTeams.length === 1) {
    const matchedTeam = partialTeams[0];
    const gamesForTeam = scoped.filter(g => String(g.team || '').toLowerCase() === matchedTeam.toLowerCase());
    const resolvedSeason = season || [...new Set(gamesForTeam.map(g => g.season))].sort().pop();
    const finalGames = gamesForTeam.filter(g => g.season === resolvedSeason);
    return { season: resolvedSeason, team: matchedTeam, matches: finalGames, matchingTeams: [matchedTeam] };
  }

  return { season, team: '', matches: [], matchingTeams: partialTeams };
}

function handleList(allGames, args) {
  if (!args.season && !args.team) {
    const bySeason = new Map();
    for (const g of allGames) {
      if (!bySeason.has(g.season)) bySeason.set(g.season, { games: 0, teams: new Set() });
      const entry = bySeason.get(g.season);
      entry.games++;
      if (g.team) entry.teams.add(g.team);
    }
    console.log(`Available seasons in data/index.json (${allGames.length} total games):\n`);
    for (const [s, info] of [...bySeason.entries()].sort()) {
      console.log(`  ${s}  —  ${info.teams.size} teams, ${info.games} games`);
    }
    console.log(`\nNext: pass --list --season "<season>" [--team "<search>"] to see teams or games.`);
    return;
  }

  const res = resolveSeasonAndTeam(allGames, args.season, args.team);

  if (res.team) {
    const games = sortGames(res.matches);
    console.log(`Games for "${res.team}" (${res.season}) — ${games.length} match(es):\n`);
    games.forEach((g, i) => {
      const rd = g.round ? `Rd ${String(g.round).padStart(2, ' ')}` : `Game ${i + 1}`;
      const dt = (g.date || '').padEnd(10, ' ');
      console.log(`  ${rd} | ${dt} | vs ${g.opponent || 'Opponent'}${g.result ? ` — ${g.result}` : ''}`);
      console.log(`         id: ${g.id}`);
    });
    return;
  }

  if (res.matchingTeams.length === 0) {
    console.log(`No teams matched "${args.team}"${res.season ? ` in season ${res.season}` : ''}.`);
    return;
  }

  const counts = new Map();
  for (const g of allGames) {
    if (res.season && g.season !== res.season) continue;
    counts.set(g.team, (counts.get(g.team) || 0) + 1);
  }
  console.log(
    `Matching teams${res.season ? ` in ${res.season}` : ''}${args.team ? ` for "${args.team}"` : ''} (${res.matchingTeams.length}):\n`
  );
  for (const t of res.matchingTeams) {
    console.log(`  - ${t} (${counts.get(t) || 0} games)`);
  }
}

async function renderGamesToSvgs(games) {
  const browser = await launchChromium();
  try {
    const renderPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await renderPage.goto(`file://${path.join(repoRoot, 'index.html')}`, { waitUntil: 'domcontentloaded' });
    await renderPage.waitForTimeout(250);

    const renderedGames = [];
    for (let i = 0; i < games.length; i++) {
      const g = games[i];
      const inningsSvgs = await renderPage.evaluate((gameDoc) => {
        loadGameArchiveObject(gameDoc);
        const host = document.getElementById('printContainer') || document.body;
        const out = [];
        for (const sideNum of [1, 2]) {
          const st = inningsStore[sideNum];
          if (!st || (!st.csv && !st.scorecard)) continue;
          const svg = svgEl('svg', {
            viewBox: '16 16 968 718',
            preserveAspectRatio: 'xMidYMid meet',
            xmlns: 'http://www.w3.org/2000/svg'
          });
          svg.style.width = '1000px';
          svg.style.height = '750px';
          host.appendChild(svg);
          renderScorebookTo(svg, st, sharedMeta);
          svg.removeAttribute('style');
          out.push({
            sideNum,
            team: st.team || '',
            against: st.against || '',
            svg: svg.outerHTML
          });
          svg.remove();
        }
        return out;
      }, g);

      renderedGames.push({
        game: g,
        innings: inningsSvgs
      });
    }

    await renderPage.close();
    return renderedGames;
  } finally {
    await browser.close();
  }
}

function buildInteractivePreviewHtml({ mode, team, season, club, grade, renderedGames, accent }) {
  const seasonLabel = formatSeasonLabel(season);
  const isSingleGame = mode === 'game';
  const pages = [];

  if (!isSingleGame) {
    // Build Contents page for Season Scorebook
    let nextPageNum = 2;
    const rowsHtml = renderedGames.map((rg, idx) => {
      const g = rg.game;
      const rd = g.match?.round ? `Rd ${g.match.round}` : `Game ${idx + 1}`;
      const dt = g.match?.date || '';
      const opp = g.opponent || 'Opponent';
      const res = g.match?.result || '';
      const count = rg.innings.length;
      const startPg = nextPageNum;
      const endPg = count > 0 ? startPg + count - 1 : startPg;
      if (count > 0) nextPageNum = endPg + 1;
      const pgLabel = count === 0 ? '—' : (startPg === endPg ? `p. ${startPg}` : `pp. ${startPg}–${endPg}`);
      const rowAttr = count > 0 ? `class="toc-row" data-jump="${startPg - 1}"` : `class="toc-row toc-empty"`;
      return `<tr ${rowAttr}>
        <td class="i-rd">${escHtml(rd)}</td>
        <td class="i-dt">${escHtml(dt)}</td>
        <td class="i-opp">${escHtml(opp)}</td>
        <td class="i-res">${escHtml(res)}</td>
        <td class="i-pg">${escHtml(pgLabel)}</td>
      </tr>`;
    }).join('\n');

    pages.push({
      id: 'contents',
      label: 'Contents — Season Overview',
      shortLabel: 'Contents',
      kind: 'contents',
      html: `
        <div class="contents-sheet">
          <div class="contents-header">
            <div>
              <div class="contents-kicker">Season ${escHtml(seasonLabel)} · Official Scorebook Preview</div>
              <h1>${escHtml(team)}</h1>
              <div class="contents-sub">${escHtml([grade, club].filter(Boolean).join(' · '))}</div>
            </div>
            <div class="contents-count">${renderedGames.length} Match${renderedGames.length === 1 ? '' : 'es'}</div>
          </div>
          <table class="idx-table">
            <thead>
              <tr><th>Round</th><th>Date</th><th>Opponent</th><th>Result</th><th style="text-align:right">Pages</th></tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
          <div class="contents-tip">Click any match row to jump directly to its scorecard.</div>
        </div>`
    });
  }

  renderedGames.forEach((rg, idx) => {
    const g = rg.game;
    const rdLabel = g.match?.round ? `Rd ${g.match.round}` : `Game ${idx + 1}`;
    const dtLabel = g.match?.date ? ` (${g.match.date})` : '';
    const opp = g.opponent || '';
    rg.innings.forEach(inn => {
      const caption = `${rdLabel}${dtLabel} · Innings ${inn.sideNum}: ${inn.team} vs ${inn.against || opp}`;
      pages.push({
        id: `g${idx}-i${inn.sideNum}`,
        label: caption,
        shortLabel: isSingleGame ? `Innings ${inn.sideNum}: ${inn.team}` : `${rdLabel} · Inn ${inn.sideNum} (${inn.team})`,
        kind: 'scorecard',
        caption,
        html: `<div class="svg-frame">${inn.svg}</div>`
      });
    });
  });

  const firstGame = renderedGames[0]?.game;
  const pageTitle = isSingleGame
    ? `${team} vs ${firstGame?.opponent || 'Opponent'} (${firstGame?.match?.round ? `Rd ${firstGame.match.round}` : firstGame?.match?.date || seasonLabel}) — Scorecard`
    : `${team} (${seasonLabel}) — Season Scorebook Preview`;

  const subtitleText = isSingleGame
    ? [
        firstGame?.match?.round ? `Round ${firstGame.match.round}` : '',
        firstGame?.match?.date || '',
        firstGame?.match?.venue || '',
        firstGame?.match?.result || ''
      ].filter(Boolean).join(' · ')
    : [
        `Season ${seasonLabel}`,
        grade,
        `${renderedGames.length} Match${renderedGames.length === 1 ? '' : 'es'}`,
        `${pages.length} Pages`
      ].filter(Boolean).join(' · ');

  const selectOptions = pages.map((p, i) =>
    `<option value="${i}">${i + 1}. ${escHtml(p.shortLabel)}</option>`
  ).join('\n');

  const sheetsHtml = pages.map((p, i) => `
    <section class="sheet" data-page-index="${i}">
      <div class="sheet-body">${p.html}</div>
      <footer class="sheet-foot">
        <span>${escHtml(p.caption || `${team} — Season ${seasonLabel}`)}</span>
        <span>Page ${i + 1} of ${pages.length}</span>
      </footer>
    </section>
  `).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(pageTitle)}</title>
<style>
  :root {
    --accent: ${accent};
    --bg: #eef2f7;
    --surface: #ffffff;
    --border: #d8e1ec;
    --text: #0f172a;
    --muted: #64748b;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }

  .toolbar {
    position: sticky;
    top: 0;
    z-index: 20;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    padding: 10px 18px;
    background: var(--accent);
    color: #fff;
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.16);
  }
  .tb-title {
    min-width: 220px;
  }
  .tb-title h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    line-height: 1.25;
  }
  .tb-title .tb-sub {
    font-size: 12px;
    color: rgba(255, 255, 255, 0.78);
    margin-top: 2px;
  }
  .tb-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .tb-btn, .tb-select {
    appearance: none;
    border: 1px solid rgba(255, 255, 255, 0.25);
    background: rgba(255, 255, 255, 0.12);
    color: #fff;
    font-size: 12.5px;
    font-weight: 600;
    padding: 6px 11px;
    border-radius: 6px;
    cursor: pointer;
  }
  .tb-btn:hover:not(:disabled), .tb-select:hover {
    background: rgba(255, 255, 255, 0.22);
  }
  .tb-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
  .tb-btn.active {
    background: #fff;
    color: var(--accent);
    border-color: #fff;
  }
  .tb-select {
    max-width: 280px;
    padding-right: 26px;
  }
  .tb-select option {
    color: #0f172a;
    background: #fff;
  }
  .tb-counter {
    font-size: 12px;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.9);
    min-width: 58px;
    text-align: center;
  }

  .stage {
    max-width: 1320px;
    margin: 0 auto;
    padding: 18px 16px 36px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 20px;
  }

  .sheet {
    width: 100%;
    max-width: 1180px;
    aspect-ratio: 297 / 210;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    box-shadow: 0 6px 20px rgba(15, 23, 42, 0.08);
    padding: 14px 16px 10px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: hidden;
  }
  body.mode-flip .sheet {
    display: none;
  }
  body.mode-flip .sheet.is-current {
    display: flex;
  }

  .sheet-body {
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .svg-frame {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .svg-frame svg {
    width: 100%;
    height: 100%;
    display: block;
  }
  .sheet-foot {
    height: 20px;
    margin-top: 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
    color: var(--muted);
    border-top: 1px solid #f1f5f9;
    padding-top: 4px;
  }

  /* Contents page styling */
  .contents-sheet {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    padding: 10px 14px;
    overflow: auto;
  }
  .contents-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    border-bottom: 2px solid var(--accent);
    padding-bottom: 10px;
    margin-bottom: 14px;
  }
  .contents-kicker {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 1.4px;
    text-transform: uppercase;
    color: #d97706;
    margin-bottom: 4px;
  }
  .contents-header h1 {
    margin: 0;
    font-size: 26px;
    color: var(--accent);
  }
  .contents-sub {
    font-size: 13px;
    color: #475569;
    margin-top: 3px;
  }
  .contents-count {
    font-size: 13px;
    font-weight: 700;
    color: var(--accent);
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    padding: 6px 12px;
    border-radius: 6px;
    white-space: nowrap;
  }
  table.idx-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  table.idx-table th {
    text-align: left;
    background: #e2e8f0;
    color: var(--accent);
    border-bottom: 2px solid var(--accent);
    padding: 7px 9px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  table.idx-table td {
    padding: 6px 9px;
    border-bottom: 1px solid #e2e8f0;
  }
  table.idx-table tbody tr:nth-child(even) td {
    background: #f8fafc;
  }
  table.idx-table tbody tr.toc-row {
    cursor: pointer;
  }
  table.idx-table tbody tr.toc-row:hover td {
    background: #e0f2fe;
  }
  .i-rd { width: 10%; font-weight: 700; color: var(--accent); white-space: nowrap; }
  .i-dt { width: 13%; color: #475569; white-space: nowrap; }
  .i-opp { width: 34%; font-weight: 600; }
  .i-res { width: 33%; color: #334155; }
  .i-pg { width: 10%; text-align: right; font-weight: 600; color: #475569; white-space: nowrap; }
  .contents-tip {
    margin-top: auto;
    padding-top: 10px;
    font-size: 11.5px;
    color: var(--muted);
  }

  @page {
    size: A4 landscape;
    margin: 5mm;
  }
  @media print {
    html, body {
      background: #fff;
    }
    .toolbar, .contents-tip {
      display: none !important;
    }
    .stage {
      padding: 0;
      gap: 0;
      max-width: none;
    }
    body.mode-flip .sheet,
    .sheet {
      display: flex !important;
      width: 287mm;
      height: 200mm;
      max-width: none;
      aspect-ratio: auto;
      border: none;
      border-radius: 0;
      box-shadow: none;
      padding: 0;
      page-break-after: always;
      break-after: page;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .sheet:last-child {
      page-break-after: auto;
      break-after: auto;
    }
  }
</style>
</head>
<body class="${isSingleGame ? 'mode-scroll' : 'mode-flip'}">
  <header class="toolbar">
    <div class="tb-title">
      <h1>${escHtml(isSingleGame ? `${team} vs ${firstGame?.opponent || 'Opponent'}` : team)}</h1>
      <div class="tb-sub">${escHtml(subtitleText)}</div>
    </div>
    <div class="tb-controls">
      <button id="btnPrev" class="tb-btn" type="button" title="Previous page (Left arrow)">← Prev</button>
      <select id="pageSelect" class="tb-select" aria-label="Jump to page">
        ${selectOptions}
      </select>
      <span id="pageCounter" class="tb-counter">1 / ${pages.length}</span>
      <button id="btnNext" class="tb-btn" type="button" title="Next page (Right arrow)">Next →</button>
      <button id="btnModeFlip" class="tb-btn ${isSingleGame ? '' : 'active'}" type="button">Flip</button>
      <button id="btnModeScroll" class="tb-btn ${isSingleGame ? 'active' : ''}" type="button">All Pages</button>
      <button id="btnPrint" class="tb-btn" type="button" onclick="window.print()">Print / PDF</button>
    </div>
  </header>

  <main class="stage">
    ${sheetsHtml}
  </main>

  <script>
    (function () {
      const sheets = Array.from(document.querySelectorAll('.sheet'));
      const select = document.getElementById('pageSelect');
      const counter = document.getElementById('pageCounter');
      const btnPrev = document.getElementById('btnPrev');
      const btnNext = document.getElementById('btnNext');
      const btnFlip = document.getElementById('btnModeFlip');
      const btnScroll = document.getElementById('btnModeScroll');

      let current = 0;
      let mode = document.body.classList.contains('mode-flip') ? 'flip' : 'scroll';

      function updateView() {
        sheets.forEach((s, i) => s.classList.toggle('is-current', i === current));
        select.value = String(current);
        counter.textContent = (current + 1) + ' / ' + sheets.length;
        btnPrev.disabled = (mode === 'flip' && current <= 0);
        btnNext.disabled = (mode === 'flip' && current >= sheets.length - 1);
        btnFlip.classList.toggle('active', mode === 'flip');
        btnScroll.classList.toggle('active', mode === 'scroll');
      }

      function goTo(idx) {
        current = Math.max(0, Math.min(sheets.length - 1, idx));
        updateView();
        if (mode === 'scroll') {
          sheets[current]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          window.scrollTo({ top: 0, behavior: 'instant' });
        }
      }

      btnPrev.addEventListener('click', () => goTo(current - 1));
      btnNext.addEventListener('click', () => goTo(current + 1));
      select.addEventListener('change', () => goTo(parseInt(select.value, 10) || 0));

      btnFlip.addEventListener('click', () => {
        mode = 'flip';
        document.body.classList.add('mode-flip');
        document.body.classList.remove('mode-scroll');
        updateView();
      });
      btnScroll.addEventListener('click', () => {
        mode = 'scroll';
        document.body.classList.remove('mode-flip');
        document.body.classList.add('mode-scroll');
        updateView();
      });

      document.querySelectorAll('.toc-row').forEach(row => {
        row.addEventListener('click', () => {
          const target = parseInt(row.getAttribute('data-jump'), 10);
          if (!Number.isNaN(target)) goTo(target);
        });
      });

      window.addEventListener('keydown', (e) => {
        if (e.target && (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT')) return;
        if (e.key === 'ArrowRight') goTo(current + 1);
        else if (e.key === 'ArrowLeft') goTo(current - 1);
      });

      updateView();
    })();
  </script>
</body>
</html>`;
}

async function writePdfFromHtml(htmlPath, pdfPath) {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`file://${path.resolve(htmlPath)}`, { waitUntil: 'load' });
    await page.pdf({
      path: pdfPath,
      preferCSSPageSize: true,
      printBackground: true
    });
    await page.close();
  } finally {
    await browser.close();
  }
}

async function writePngPagesFromHtml(htmlPath, outDir, prefix) {
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1.5 });
    await page.goto(`file://${path.resolve(htmlPath)}`, { waitUntil: 'load' });
    // Switch to scroll mode so every .sheet is visible for screenshotting
    await page.evaluate(() => {
      document.body.classList.remove('mode-flip');
      document.body.classList.add('mode-scroll');
    });
    const sheets = page.locator('.sheet');
    const count = await sheets.count();
    const written = [];
    for (let i = 0; i < count; i++) {
      const sheet = sheets.nth(i);
      const caption = await sheet.locator('.sheet-foot span').first().innerText().catch(() => `Page ${i + 1}`);
      const pngPath = path.join(outDir, `${prefix}-p${String(i + 1).padStart(2, '0')}.png`);
      await sheet.screenshot({ path: pngPath });
      written.push({ page: i + 1, caption, path: pngPath });
    }
    await page.close();
    return written;
  } finally {
    await browser.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const indexPath = path.join(repoRoot, 'data', 'index.json');
  const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const allGames = idx.games || [];

  if (args.list) {
    handleList(allGames, args);
    return;
  }

  // Direct --game lookup (works even without --season / --team)
  const hasSingleGameFilter = Boolean(args.game || args.round || args.opponent || args.date);
  let selectedEntries = [];
  let resolvedSeason = '';
  let resolvedTeam = '';

  if (args.game && !args.team) {
    const q = args.game.trim().toLowerCase();
    const exact = allGames.filter(g => String(g.id || '').toLowerCase() === q);
    const hits = exact.length > 0
      ? exact
      : allGames.filter(g =>
          String(g.id || '').toLowerCase().includes(q) ||
          String(g.path || '').toLowerCase().includes(q)
        );
    if (hits.length === 0) {
      console.error(`No game found matching "${args.game}".`);
      process.exit(1);
    }
    if (hits.length > 1) {
      console.error(`Multiple games (${hits.length}) matched "${args.game}". Be more specific:`);
      hits.slice(0, 15).forEach(g => console.error(`  - ${g.id} (${g.date} vs ${g.opponent})`));
      process.exit(1);
    }
    selectedEntries = hits;
    resolvedSeason = hits[0].season;
    resolvedTeam = hits[0].team;
  } else {
    if (!args.team) {
      printHelp();
      process.exit(1);
    }

    const res = resolveSeasonAndTeam(allGames, args.season, args.team);
    if (!res.team) {
      if (res.matchingTeams.length === 0) {
        console.error(`No team found matching "${args.team}"${res.season ? ` in season "${res.season}"` : ''}.`);
      } else {
        console.error(`Multiple teams matched "${args.team}"${res.season ? ` in ${res.season}` : ''}. Please specify one:`);
        res.matchingTeams.slice(0, 20).forEach(t => console.error(`  - ${t}`));
      }
      process.exit(1);
    }

    resolvedSeason = res.season;
    resolvedTeam = res.team;
    selectedEntries = sortGames(res.matches);

    if (hasSingleGameFilter) {
      if (args.game) {
        const q = args.game.trim().toLowerCase();
        selectedEntries = selectedEntries.filter(g =>
          String(g.id || '').toLowerCase().includes(q) ||
          String(g.path || '').toLowerCase().includes(q)
        );
      }
      if (args.round) {
        const rClean = String(args.round).trim().replace(/^rd\s*/i, '').replace(/^0+/, '');
        selectedEntries = selectedEntries.filter(g =>
          String(g.round || '').trim().replace(/^0+/, '') === rClean
        );
      }
      if (args.opponent) {
        const oq = args.opponent.trim().toLowerCase();
        selectedEntries = selectedEntries.filter(g =>
          String(g.opponent || '').toLowerCase().includes(oq)
        );
      }
      if (args.date) {
        const dq = normalizeDate(args.date);
        selectedEntries = selectedEntries.filter(g =>
          normalizeDate(g.date).includes(dq)
        );
      }

      if (selectedEntries.length === 0) {
        console.error(`No game matched those filters for "${resolvedTeam}" (${resolvedSeason}).`);
        console.error(`Run with --list --season "${resolvedSeason}" --team "${resolvedTeam}" to see available games.`);
        process.exit(1);
      }
      if (selectedEntries.length > 1) {
        console.error(`Matched ${selectedEntries.length} games for "${resolvedTeam}" (${resolvedSeason}). Narrow with --round, --date, or --game:`);
        selectedEntries.forEach(g => {
          console.error(`  - Rd ${g.round || '?'} | ${g.date || ''} | vs ${g.opponent} | id: ${g.id}`);
        });
        process.exit(1);
      }
    }
  }

  // Optional Lulu book delegation
  if (args.lulu) {
    if (hasSingleGameFilter) {
      console.error('--lulu is for full season books only (omit single-game filters, or use --pdf for a single-game PDF).');
      process.exit(1);
    }
    const luluArgs = [
      path.join(__dirname, 'build-lulu-book.mjs'),
      '--season', resolvedSeason,
      '--team', resolvedTeam
    ];
    if (args.out) luluArgs.push('--out', args.out);
    if (args.accent) luluArgs.push('--accent', args.accent);
    if (args.noEnrich) luluArgs.push('--no-enrich');
    execFileSync(process.execPath, luluArgs, { stdio: 'inherit', cwd: repoRoot });
    return;
  }

  if (!args.noEnrich) {
    const siblingEntries = allGames.filter(g =>
      g.season === resolvedSeason && g.team === resolvedTeam
    );
    try {
      await enrichGameEntries(selectedEntries, {
        rebuildIndex: true,
        siblingEntries
      });
    } catch (err) {
      console.warn(`[WARN] Auto-backfill skipped: ${err.message}`);
    }
  }

  const mode = hasSingleGameFilter ? 'game' : 'season';
  const games = selectedEntries.map(e => JSON.parse(fs.readFileSync(path.join(repoRoot, e.path), 'utf8')));
  const firstMeta = games[0]?.match || {};
  const club = firstMeta.club || selectedEntries[0]?.club || '';
  const grade = firstMeta.grade || firstMeta.comp || selectedEntries[0]?.grade || '';

  console.log(
    mode === 'game'
      ? `Rendering single-game scorecard: ${resolvedTeam} vs ${selectedEntries[0].opponent} (${resolvedSeason}, Rd ${selectedEntries[0].round || '?'})...`
      : `Rendering season scorebook preview: ${resolvedTeam} (${resolvedSeason}) — ${games.length} match(es)...`
  );

  const renderedGames = await renderGamesToSvgs(games);
  const totalInnings = renderedGames.reduce((sum, rg) => sum + rg.innings.length, 0);
  if (totalInnings === 0) {
    console.error('No innings data could be rendered for the selected match(es).');
    process.exit(1);
  }

  const html = buildInteractivePreviewHtml({
    mode,
    team: resolvedTeam,
    season: resolvedSeason,
    club,
    grade,
    renderedGames,
    accent: args.accent
  });

  // Resolve output path
  const defaultFileName = mode === 'game'
    ? `${slugify(path.basename(selectedEntries[0].path, '.json'))}.html`
    : 'season-scorebook.html';
  let outHtmlPath;
  if (args.out) {
    const resolved = path.resolve(args.out);
    outHtmlPath = resolved.toLowerCase().endsWith('.html')
      ? resolved
      : path.join(resolved, defaultFileName);
  } else {
    outHtmlPath = path.join(
      repoRoot,
      'scorebooks',
      'previews',
      slugify(resolvedSeason),
      slugify(resolvedTeam),
      defaultFileName
    );
  }

  fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
  fs.writeFileSync(outHtmlPath, html, 'utf8');
  console.log(`Preview HTML written: ${outHtmlPath} (${totalInnings} scorecard page${totalInnings === 1 ? '' : 's'})`);

  if (args.pdf) {
    const pdfPath = outHtmlPath.replace(/\.html$/i, '.pdf');
    await writePdfFromHtml(outHtmlPath, pdfPath);
    console.log(`PDF written:          ${pdfPath}`);
  }

  if (args.pngs) {
    const prefix = path.basename(outHtmlPath, '.html');
    const outDir = path.dirname(outHtmlPath);
    const pages = await writePngPagesFromHtml(outHtmlPath, outDir, prefix);
    console.log(`PNG pages written:    ${pages.length} file(s) in ${outDir}`);
    pages.forEach(p => console.log(`  [p${String(p.page).padStart(2, '0')}] ${p.caption} -> ${p.path}`));
  }
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
