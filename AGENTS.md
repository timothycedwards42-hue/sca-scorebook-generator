# Agent Guidelines — SCA Scorebook Generator

## Git & Commits
- **Always commit and push code/script changes automatically** once verified, without asking for confirmation first.
- Keep commits clean and focused (do not commit temporary preview outputs or untracked `package-lock.json` unless intentionally updated).

## Scorebook Previews & Single-Game Scorecards
- Use `scripts/preview-scorebook.mjs` (`npm run scorebook -- ...`) instead of starting the legacy local GUI (`local-server.mjs`):
  - List seasons/teams/games: `npm run scorebook -- --list [--season "<season>"] [--team "<search>"]`
  - Season scorebook preview: `npm run scorebook -- --season "<season>" --team "<team>" [--pdf] [--lulu] [--out <path>]`
  - Single-game scorecard: `npm run scorebook -- --season "<season>" --team "<team>" --round <N> [--opponent "<name>"] [--date "<date>"] [--pdf] [--out <path>]`
- When generating previews in chat, pass `--out <artifact-dir>/<name>.html` so the self-contained interactive HTML preview can be linked/presented directly to the user.
