begin;

create table if not exists public.orbit_leaderboard_control (
  singleton boolean primary key default true check (singleton),
  reset_at timestamptz not null default '-infinity'::timestamptz
);

insert into public.orbit_leaderboard_control (singleton)
values (true)
on conflict (singleton) do nothing;

alter table public.orbit_leaderboard_control enable row level security;
revoke all on public.orbit_leaderboard_control from anon, authenticated;

create or replace function public.get_leaderboard()
returns table (
  rank bigint,
  display_name text,
  credits bigint,
  completed_sessions integer
)
language sql
stable
security definer
set search_path = ''
as $$
  with monthly_scores as (
    select s.user_id, sum(s.credits)::bigint as credits, count(*)::integer as completed_sessions
    from public.orbit_focus_sessions s
    cross join public.orbit_leaderboard_control c
    where s.completed_at >= greatest(
      date_trunc('month', now() at time zone 'UTC') at time zone 'UTC',
      c.reset_at
    )
    group by s.user_id, c.reset_at
  )
  select row_number() over (
           order by coalesce(m.credits, 0) desc, coalesce(m.completed_sessions, 0) desc, p.created_at asc
         ),
         p.display_name, coalesce(m.credits, 0), coalesce(m.completed_sessions, 0)
  from public.orbit_profiles p
  left join monthly_scores m on m.user_id = p.user_id
  where p.is_public = true
  order by coalesce(m.credits, 0) desc, coalesce(m.completed_sessions, 0) desc, p.created_at asc
  limit 50;
$$;

create or replace function public.reset_leaderboard()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  removed_count bigint;
begin
  if auth.uid() is null
      or lower(coalesce(auth.jwt() ->> 'email', '')) <> 'asersahem20111@gmail.com' then
    raise exception 'You are not authorized to reset the leaderboard.';
  end if;

  update public.orbit_profiles
  set is_public = false
  where is_public = true;
  get diagnostics removed_count = row_count;

  insert into public.orbit_leaderboard_control (singleton, reset_at)
  values (true, now())
  on conflict (singleton) do update set reset_at = excluded.reset_at;

  return jsonb_build_object('removed_from_leaderboard', removed_count);
end;
$$;

revoke all on function public.get_leaderboard() from public;
revoke all on function public.reset_leaderboard() from public;
grant execute on function public.get_leaderboard() to anon, authenticated;
grant execute on function public.reset_leaderboard() to authenticated;

commit;
