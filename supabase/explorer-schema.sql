-- SCA Digital Scorebook -> Supabase AI Data Explorer Foundation
-- Run this once in your Supabase Dashboard -> SQL Editor (safe to re-run).
-- Adds: pg_trgm fuzzy search, innings, ball-by-ball deliveries, match_tags,
--       query_sessions, saved_queries, and a locked-down run_readonly_query() RPC.

-- 1. Fuzzy text search extension (enables similarity(), %, and fast ILIKE)
create extension if not exists pg_trgm;

-- 2. Innings summary table (includes raw_scorecard for exploratory marker discovery)
create table if not exists public.innings (
  match_key text not null references public.matches(id) on delete cascade,
  innings_number smallint not null check (innings_number in (1, 2)),
  season text not null,
  batting_team text not null,
  bowling_team text not null,
  total_score integer not null default 0,
  total_wickets integer not null default 0,
  total_overs numeric(5,1) not null default 0,
  byes integer not null default 0,
  leg_byes integer not null default 0,
  wides integer not null default 0,
  no_balls integer not null default 0,
  penalty_extras integer not null default 0,
  total_extras integer not null default 0,
  is_stage_1 boolean not null default false,
  raw_scorecard text not null default '',
  updated_at timestamptz not null default now(),
  primary key (match_key, innings_number)
);

create index if not exists idx_innings_season_batting
  on public.innings (season, batting_team);
create index if not exists idx_innings_season_bowling
  on public.innings (season, bowling_team);

-- 3. Ball-by-ball deliveries table
create table if not exists public.deliveries (
  match_key text not null references public.matches(id) on delete cascade,
  innings_number smallint not null check (innings_number in (1, 2)),
  seq integer not null,
  season text not null,
  batting_team text not null,
  bowling_team text not null,
  over_number smallint not null default 0,
  ball_label text not null default '',
  score_after text not null default '',
  bowler_name text not null default '',
  bowler_type text not null default 'pace',
  batter_name text not null default '',
  batter_runs smallint not null default 0,
  wide_runs smallint not null default 0,
  no_ball_runs smallint not null default 0,
  bye_runs smallint not null default 0,
  leg_bye_runs smallint not null default 0,
  extras smallint not null default 0,
  is_legal boolean not null default true,
  is_wicket boolean not null default false,
  outcome_text text not null default '',
  primary key (match_key, innings_number, seq)
);

create index if not exists idx_deliveries_season_batter
  on public.deliveries (season, batter_name);
create index if not exists idx_deliveries_season_bowler
  on public.deliveries (season, bowler_name);
create index if not exists idx_deliveries_match_over
  on public.deliveries (match_key, innings_number, over_number);

alter table public.deliveries
  add column if not exists bowler_type text not null default 'pace';

create index if not exists idx_deliveries_season_bowler_type
  on public.deliveries (season, bowler_type);

-- Fuzzy trigram indexes for fast ILIKE / similarity() searches at 10k+ games
create index if not exists idx_matches_team_trgm
  on public.matches using gin (team gin_trgm_ops);
create index if not exists idx_matches_grade_trgm
  on public.matches using gin (grade gin_trgm_ops);
create index if not exists idx_pms_player_name_trgm
  on public.player_match_stats using gin (player_name gin_trgm_ops);

-- 4. Stateful Explorer tables: match_tags, query_sessions, saved_queries
create table if not exists public.match_tags (
  match_key text not null references public.matches(id) on delete cascade,
  tag text not null,
  confidence numeric(3,2) not null default 1.00,
  reason text not null default '',
  source text not null default 'explorer',
  created_at timestamptz not null default now(),
  primary key (match_key, tag)
);

create index if not exists idx_match_tags_tag
  on public.match_tags (tag);

create table if not exists public.query_sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'New Exploration',
  mode text not null default 'stateful' check (mode in ('stateful', 'stateless')),
  messages jsonb not null default '[]'::jsonb,
  last_sql text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.saved_queries (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null default '',
  sql_query text not null,
  chart_config jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 5. Locked-down Read-Only SQL RPC for the AI Data Explorer backend (service_role only)
create or replace function public.run_readonly_query(
  query_sql text,
  max_rows integer default 500
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  cleaned text;
  capped integer;
  result jsonb;
begin
  cleaned := btrim(regexp_replace(coalesce(query_sql, ''), ';+\s*$', ''));
  if cleaned = '' then
    raise exception 'Empty query';
  end if;

  -- Must start with SELECT or WITH and contain no stacked statements (semicolons)
  if cleaned !~* '^(select|with)\s' then
    raise exception 'Only SELECT or WITH read-only queries are permitted';
  end if;
  if position(';' in cleaned) > 0 then
    raise exception 'Multiple statements (semicolons) are not permitted';
  end if;

  capped := least(greatest(coalesce(max_rows, 500), 1), 1000);

  -- Enforce read-only transaction and strict 8-second statement timeout
  execute 'set local transaction_read_only = on';
  execute 'set local statement_timeout = ''8s''';

  execute format(
    'select coalesce(jsonb_agg(row_to_json(t)), ''[]''::jsonb) from (select * from (%s) _sub limit %s) t',
    cleaned,
    capped
  ) into result;

  return result;
end;
$$;

-- Lock down run_readonly_query strictly to service_role (Edge Function / backend only)
revoke all on function public.run_readonly_query(text, integer) from public, anon, authenticated;
grant execute on function public.run_readonly_query(text, integer) to service_role;

-- 6. Row Level Security (read-only for anon + authenticated; writes locked to service_role)
alter table public.innings enable row level security;
alter table public.deliveries enable row level security;
alter table public.match_tags enable row level security;
alter table public.query_sessions enable row level security;
alter table public.saved_queries enable row level security;

drop policy if exists "Public can read innings" on public.innings;
create policy "Public can read innings"
  on public.innings for select to anon, authenticated using (true);

drop policy if exists "Public can read deliveries" on public.deliveries;
create policy "Public can read deliveries"
  on public.deliveries for select to anon, authenticated using (true);

drop policy if exists "Public can read match_tags" on public.match_tags;
create policy "Public can read match_tags"
  on public.match_tags for select to anon, authenticated using (true);

drop policy if exists "Public can read query_sessions" on public.query_sessions;
create policy "Public can read query_sessions"
  on public.query_sessions for select to anon, authenticated using (true);

drop policy if exists "Public can read saved_queries" on public.saved_queries;
create policy "Public can read saved_queries"
  on public.saved_queries for select to anon, authenticated using (true);
