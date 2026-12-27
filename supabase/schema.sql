-- SCA Digital Scorebook -> Supabase Player Stats Schema
-- Paste and run this once in your Supabase Dashboard -> SQL Editor.

-- 1. Matches table
create table if not exists public.matches (
  id text primary key,
  match_id text,
  season text not null,
  team text not null,
  opponent text not null,
  club text,
  grade text,
  competition_level text,
  round integer,
  match_date date,
  date_display text,
  result text,
  venue text,
  toss text,
  umpires text,
  highlights_url text,
  video_url text,
  updated_at timestamptz not null default now()
);

create index if not exists idx_matches_season_team
  on public.matches (season, team);

-- 2. Per-player, per-match stats table
create table if not exists public.player_match_stats (
  match_key text not null references public.matches(id) on delete cascade,
  match_id text,
  season text not null,
  team text not null,
  opponent text not null,
  round integer,
  match_date date,
  player_name text not null,

  -- Batting
  batted boolean not null default false,
  batting_order integer,
  runs integer not null default 0,
  balls integer not null default 0,
  dot_balls_faced integer not null default 0,
  fours integer not null default 0,
  sixes integer not null default 0,
  dismissal text not null default '',
  dismissal_type text not null default '',
  not_out boolean not null default false,
  times_out integer not null default 0,
  dismissals_detail jsonb not null default '{}'::jsonb,
  dismissal_highlight_id text not null default '',

  -- Bowling
  bowled boolean not null default false,
  bowling_type text not null default '',
  overs text not null default '0',
  balls_bowled integer not null default 0,
  dot_balls_bowled integer not null default 0,
  maidens integer not null default 0,
  runs_conceded integer not null default 0,
  wickets integer not null default 0,
  wickets_detail jsonb not null default '{}'::jsonb,
  wicket_highlights jsonb not null default '[]'::jsonb,
  wides integer not null default 0,
  no_balls integer not null default 0,

  -- Fielding
  catches integer not null default 0,
  catches_wk integer not null default 0,
  run_outs integer not null default 0,
  run_outs_unassisted integer not null default 0,
  run_outs_assisted integer not null default 0,
  stumpings integer not null default 0,

  updated_at timestamptz not null default now(),
  primary key (match_key, team, player_name)
);

create index if not exists idx_player_match_stats_player
  on public.player_match_stats (player_name, season);

create index if not exists idx_player_match_stats_season_team
  on public.player_match_stats (season, team);

-- Safe migrations for existing installations
alter table public.matches
  add column if not exists club text,
  add column if not exists grade text,
  add column if not exists competition_level text,
  add column if not exists toss text,
  add column if not exists umpires text,
  add column if not exists highlights_url text,
  add column if not exists video_url text;

create index if not exists idx_matches_competition_level
  on public.matches (season, competition_level);

alter table public.player_match_stats
  add column if not exists dot_balls_faced integer not null default 0,
  add column if not exists dot_balls_bowled integer not null default 0,
  add column if not exists wickets_detail jsonb not null default '{}'::jsonb,
  add column if not exists dismissal_type text not null default '',
  add column if not exists bowling_type text not null default '',
  add column if not exists times_out integer not null default 0,
  add column if not exists dismissals_detail jsonb not null default '{}'::jsonb,
  add column if not exists dismissal_highlight_id text not null default '',
  add column if not exists wicket_highlights jsonb not null default '[]'::jsonb;

create index if not exists idx_pms_season_bowling_type
  on public.player_match_stats (season, bowling_type);

-- 3. Live season-aggregated view per player
create or replace view public.player_season_stats as
select
  season,
  team,
  player_name,
  count(*)::integer as matches_played,

  -- Batting aggregates
  count(*) filter (where batted)::integer as innings_batted,
  count(*) filter (where batted and not_out)::integer as not_outs,
  coalesce(sum(runs) filter (where batted), 0)::integer as runs,
  coalesce(sum(balls) filter (where batted), 0)::integer as balls_faced,
  coalesce(max(runs) filter (where batted), 0)::integer as high_score,
  coalesce(sum(fours) filter (where batted), 0)::integer as fours,
  coalesce(sum(sixes) filter (where batted), 0)::integer as sixes,
  case
    when coalesce(sum(times_out) filter (where batted), 0) > 0
      then round(
        (sum(runs) filter (where batted))::numeric
        / (sum(times_out) filter (where batted))::numeric,
        2
      )
    else null
  end as batting_average,
  case
    when coalesce(sum(balls) filter (where batted), 0) > 0
      then round(
        (sum(runs) filter (where batted))::numeric * 100.0
        / (sum(balls) filter (where batted))::numeric,
        2
      )
    else null
  end as strike_rate,

  -- Bowling aggregates
  count(*) filter (where bowled)::integer as innings_bowled,
  coalesce(sum(balls_bowled), 0)::integer as balls_bowled,
  ((coalesce(sum(balls_bowled), 0) / 6)::text || '.' || (coalesce(sum(balls_bowled), 0) % 6)::text) as overs_bowled,
  coalesce(sum(maidens), 0)::integer as maidens,
  coalesce(sum(runs_conceded), 0)::integer as runs_conceded,
  coalesce(sum(wickets), 0)::integer as wickets,
  coalesce(sum(wides), 0)::integer as wides,
  coalesce(sum(no_balls), 0)::integer as no_balls,
  case
    when coalesce(sum(wickets), 0) > 0
      then round(sum(runs_conceded)::numeric / sum(wickets)::numeric, 2)
    else null
  end as bowling_average,
  case
    when coalesce(sum(balls_bowled), 0) > 0
      then round(sum(runs_conceded)::numeric * 6.0 / sum(balls_bowled)::numeric, 2)
    else null
  end as economy,

  -- Fielding aggregates
  coalesce(sum(catches), 0)::integer as catches,
  coalesce(sum(catches_wk), 0)::integer as catches_wk,
  coalesce(sum(run_outs), 0)::integer as run_outs,
  coalesce(sum(stumpings), 0)::integer as stumpings,

  -- Dot balls & bowler wicket-type breakdown (appended for CREATE OR REPLACE VIEW compatibility)
  coalesce(sum(dot_balls_faced) filter (where batted), 0)::integer as dot_balls_faced,
  case
    when coalesce(sum(balls) filter (where batted), 0) > 0
      then round(
        (sum(dot_balls_faced) filter (where batted))::numeric * 100.0
        / (sum(balls) filter (where batted))::numeric,
        2
      )
    else null
  end as dot_ball_pct_batting,
  coalesce(sum(dot_balls_bowled), 0)::integer as dot_balls_bowled,
  case
    when coalesce(sum(balls_bowled), 0) > 0
      then round(sum(dot_balls_bowled)::numeric * 100.0 / sum(balls_bowled)::numeric, 2)
    else null
  end as dot_ball_pct_bowling,
  coalesce(sum((wickets_detail->>'bowled')::integer), 0)::integer as wickets_bowled,
  coalesce(sum((wickets_detail->>'lbw')::integer), 0)::integer as wickets_lbw,
  coalesce(sum((wickets_detail->>'caught_field')::integer), 0)::integer as wickets_caught_field,
  coalesce(sum((wickets_detail->>'caught_behind')::integer), 0)::integer as wickets_caught_behind,
  coalesce(sum((wickets_detail->>'caught_and_bowled')::integer), 0)::integer as wickets_caught_and_bowled,
  coalesce(sum((wickets_detail->>'stumped')::integer), 0)::integer as wickets_stumped,
  coalesce(sum((wickets_detail->>'hit_wicket')::integer), 0)::integer as wickets_hit_wicket,
  case
    when bool_or(bowling_type = 'spin') then 'spin'
    when bool_or(bowling_type = 'pace') then 'pace'
    else ''
  end as bowling_type,
  coalesce(sum(times_out) filter (where batted), 0)::integer as times_out
from public.player_match_stats
group by season, team, player_name;

-- 4. Row Level Security (GitHub Actions uses service_role key which bypasses RLS)
alter table public.matches enable row level security;
alter table public.player_match_stats enable row level security;

-- Allow signed-in users in your Supabase app to read stats
drop policy if exists "Authenticated users can read matches" on public.matches;
create policy "Authenticated users can read matches"
  on public.matches for select
  to authenticated
  using (true);

drop policy if exists "Authenticated users can read player_match_stats" on public.player_match_stats;
create policy "Authenticated users can read player_match_stats"
  on public.player_match_stats for select
  to authenticated
  using (true);

-- Allow read-only access via the anon key (writes remain locked to service_role)
drop policy if exists "Public can read matches" on public.matches;
create policy "Public can read matches"
  on public.matches for select
  to anon
  using (true);

drop policy if exists "Public can read player_match_stats" on public.player_match_stats;
create policy "Public can read player_match_stats"
  on public.player_match_stats for select
  to anon
  using (true);

-- 5. Optional canonical player name aliases (e.g. 'R Edwards' -> 'Roman Edwards', 'Thomas Brownie' -> 'Tom Brownie')
create table if not exists public.player_aliases (
  alias_name text primary key,
  canonical_name text not null,
  updated_at timestamptz not null default now()
);

alter table public.player_aliases enable row level security;

drop policy if exists "Public can read player_aliases" on public.player_aliases;
create policy "Public can read player_aliases"
  on public.player_aliases for select
  to anon, authenticated
  using (true);
