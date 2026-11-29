-- Planner: the cloud tables (Supabase). Paste into Supabase > SQL Editor and press Run. Safe to run again.
-- Every row belongs to one account (user_id); Row Level Security lets each account see and change only its own rows.
-- A planner is kept as rows: one per campaign, one per task (General's tasks have campaign_id 'general'), and one per
-- other piece of data (settings, notes, pet, trash, ...) in docs, holding the same text the browser keeps locally.

create table if not exists public.campaigns (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null,
  pos integer not null default 0,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.tasks (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null,
  campaign_id text not null,
  pos integer not null default 0,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.docs (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key text not null,
  value text,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

-- updated_at follows every change
create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
drop trigger if exists touch on public.campaigns;
drop trigger if exists touch on public.tasks;
drop trigger if exists touch on public.docs;
create trigger touch before update on public.campaigns for each row execute function public.touch_updated_at();
create trigger touch before update on public.tasks for each row execute function public.touch_updated_at();
create trigger touch before update on public.docs for each row execute function public.touch_updated_at();

-- each account sees and changes only its own rows
alter table public.campaigns enable row level security;
alter table public.tasks enable row level security;
alter table public.docs enable row level security;
drop policy if exists "own rows" on public.campaigns;
drop policy if exists "own rows" on public.tasks;
drop policy if exists "own rows" on public.docs;
create policy "own rows" on public.campaigns for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own rows" on public.tasks for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "own rows" on public.docs for all to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- only signed-in accounts reach these tables (never anonymous visitors)
revoke all on public.campaigns, public.tasks, public.docs from anon;
grant select, insert, update, delete on public.campaigns, public.tasks, public.docs to authenticated;

-- live updates: a change made on one computer reaches the others
do $$ begin
  begin alter publication supabase_realtime add table public.campaigns; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.tasks; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.docs; exception when duplicate_object then null; end;
end $$;

-- ---------- profiles: each account's name, username and face (colleagues will see these once companies arrive) ----------
create table if not exists public.profiles (
  id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  first_name text not null default '',
  last_name text not null default '',
  username text,
  avatar text,  -- a small photo as a data: URL (about 10 KB), or null for initials
  color text,   -- the colour behind the initials
  updated_at timestamptz not null default now(),
  constraint username_shape check (username is null or username ~ '^[a-z0-9._]{3,24}$'),
  constraint avatar_size check (avatar is null or length(avatar) < 100000)
);
create unique index if not exists profiles_username on public.profiles (username);
drop trigger if exists touch on public.profiles;
create trigger touch before update on public.profiles for each row execute function public.touch_updated_at();
alter table public.profiles enable row level security;
drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for all to authenticated using ((select auth.uid()) = id) with check ((select auth.uid()) = id);
revoke all on public.profiles from anon;
grant select, insert, update, delete on public.profiles to authenticated;

-- is a username free? (profiles are private, so the check runs on the server and answers only yes or no)
create or replace function public.username_free(name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from public.profiles where username = lower(name) and id <> (select auth.uid()));
$$;
revoke execute on function public.username_free(text) from public, anon;
grant execute on function public.username_free(text) to authenticated;

-- ---------- companies: people work together in a company, split into teams (Marketing, Customer Service, ...) ----------
-- One company per person. Whoever creates it is its admin; admins appoint other admins.
-- Joining: people whose email is on the company's domain join by themselves (by the invite link, or when they sign in);
-- anyone else with the link waits ('pending') until an admin approves them.
-- The tables are read-only for the app: every change goes through the functions below, which check who may do it.
create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 60),
  domain text unique,  -- people with an email on it join without approval; null = everyone waits for an admin
  invite_code text not null unique default replace(gen_random_uuid()::text, '-', ''),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  name text not null check (length(name) between 1 and 40),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create table if not exists public.members (
  company_id uuid not null references public.companies (id) on delete cascade,
  user_id uuid not null unique references auth.users (id) on delete cascade, -- (unique: one company per person)
  role text not null default 'member' check (role in ('admin', 'member', 'pending')),
  main_team uuid references public.teams (id) on delete set null, -- the team their tasks count for
  created_at timestamptz not null default now(),
  primary key (company_id, user_id)
);
create table if not exists public.team_members (
  team_id uuid not null references public.teams (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  role text not null default 'member' check (role in ('admin', 'member')),
  created_at timestamptz not null default now(),
  primary key (team_id, user_id)
);

-- who am I here (these run with the owner's rights, so the rules below don't loop into themselves)
create or replace function public.my_company() returns uuid language sql stable security definer set search_path = '' as $$
  select company_id from public.members where user_id = (select auth.uid()) and role <> 'pending';
$$;
create or replace function public.is_company_admin() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where user_id = (select auth.uid()) and role = 'admin');
$$;
create or replace function public.can_manage_team(t uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.teams where id = t and company_id = public.my_company())
     and (public.is_company_admin() or exists (select 1 from public.team_members where team_id = t and user_id = (select auth.uid()) and role = 'admin'));
$$;
-- my email's domain, if it's a company's own (confirmed, and not gmail.com and the like)
create or replace function public.my_domain() returns text language sql stable security definer set search_path = '' as $$
  select d from (select lower(split_part(email, '@', 2)) as d from auth.users where id = (select auth.uid()) and email_confirmed_at is not null) x
  where d <> '' and d not in ('gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.fr', 'ymail.com', 'rocketmail.com', 'outlook.com',
    'outlook.fr', 'hotmail.com', 'hotmail.co.uk', 'hotmail.fr', 'live.com', 'live.co.uk', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
    'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'yandex.ru', 'yandex.com', 'ya.ru', 'mail.ru',
    'bk.ru', 'inbox.ru', 'list.ru', 'rambler.ru', 'zoho.com', 'tutanota.com', 'tuta.io', 'hey.com', 'fastmail.com', 'qq.com', '163.com', '126.com',
    'naver.com', 'orange.fr', 'free.fr', 'laposte.net', 'libero.it', 'uol.com.br', 'bol.com.br', 'terra.com.br', 'example.com');
$$;

-- what each person can see: their own company (a pending person sees only their own request and the company's name)
alter table public.companies enable row level security;
alter table public.teams enable row level security;
alter table public.members enable row level security;
alter table public.team_members enable row level security;
drop policy if exists "my company" on public.companies;
drop policy if exists "my company" on public.teams;
drop policy if exists "my company" on public.members;
drop policy if exists "my company" on public.team_members;
create policy "my company" on public.companies for select to authenticated
  using (id in (select company_id from public.members where user_id = (select auth.uid())));
create policy "my company" on public.teams for select to authenticated using (company_id = (select public.my_company()));
create policy "my company" on public.members for select to authenticated
  using (company_id = (select public.my_company()) or user_id = (select auth.uid()));
create policy "my company" on public.team_members for select to authenticated using (company_id = (select public.my_company()));
-- colleagues' profiles (names and faces), including people waiting to be let in
drop policy if exists "colleagues" on public.profiles;
create policy "colleagues" on public.profiles for select to authenticated
  using (id in (select user_id from public.members where company_id = (select public.my_company())));
revoke all on public.companies, public.teams, public.members, public.team_members from anon, authenticated;
grant select on public.companies, public.teams, public.members, public.team_members to authenticated;

-- the company someone with my email could join (asked once they sign in)
create or replace function public.company_for_me() returns table (id uuid, name text) language sql stable security definer set search_path = '' as $$
  select c.id, c.name from public.companies c
  where c.domain = public.my_domain() and not exists (select 1 from public.members m where m.user_id = (select auth.uid()));
$$;
-- the company behind an invite link, and whether I'd be let in straight away
create or replace function public.company_by_code(code text) returns table (id uuid, name text, direct boolean) language sql stable security definer set search_path = '' as $$
  select c.id, c.name, c.domain is not null and c.domain = public.my_domain() from public.companies c where c.invite_code = code;
$$;

create or replace function public.create_company(name text, use_domain boolean) returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); d text; cid uuid;
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from public.members where user_id = uid and role <> 'pending') then raise exception 'You are already in a company.'; end if;
  if use_domain then
    d := public.my_domain();
    if d is null then raise exception 'Your email isn''t on a company domain.'; end if;
    if exists (select 1 from public.companies where domain = d) then raise exception 'A company for @% is already here: join it instead.', d; end if;
  end if;
  delete from public.members where user_id = uid; -- a request waiting elsewhere
  insert into public.companies (name, domain, created_by) values (btrim(create_company.name), d, uid) returning id into cid;
  insert into public.members (company_id, user_id, role) values (cid, uid, 'admin');
  return cid;
end $$;

-- join by an invite link (code), or by my email's domain (no code). Returns 'member', or 'pending' (waits for an admin).
create or replace function public.join_company(code text default null) returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); c public.companies; r text;
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from public.members where user_id = uid and role <> 'pending') then raise exception 'You are already in a company.'; end if;
  if code is null then select * into c from public.companies where domain is not null and domain = public.my_domain();
  else select * into c from public.companies where invite_code = code; end if;
  if c.id is null then raise exception 'This invite link doesn''t work any more. Ask for a new one.'; end if;
  r := case when c.domain is not null and c.domain = public.my_domain() then 'member' else 'pending' end;
  delete from public.members where user_id = uid;
  insert into public.members (company_id, user_id, role) values (c.id, uid, r);
  return r;
end $$;

create or replace function public.leave_company() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); m public.members;
begin
  select * into m from public.members where user_id = uid;
  if m.user_id is null then return; end if;
  if m.role = 'admin' and not exists (select 1 from public.members where company_id = m.company_id and role = 'admin' and user_id <> uid)
     and exists (select 1 from public.members where company_id = m.company_id and role = 'member') then
    raise exception 'You are the only admin. Make someone else an admin first.';
  end if;
  delete from public.team_members where user_id = uid and company_id = m.company_id;
  delete from public.members where user_id = uid;
  -- the last one out: the company goes (people still waiting go with it)
  if not exists (select 1 from public.members where company_id = m.company_id and role <> 'pending') then
    delete from public.companies where id = m.company_id;
  end if;
end $$;

-- admins: let people in, turn them away or remove them, appoint admins, rename, the domain, a new invite link
create or replace function public.approve_member(who uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  update public.members set role = 'member' where company_id = public.my_company() and user_id = who and role = 'pending';
end $$;
create or replace function public.remove_member(who uuid) returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.my_company();
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  if who = auth.uid() then raise exception 'Use Leave company instead.'; end if;
  delete from public.team_members where user_id = who and company_id = cid;
  delete from public.members where user_id = who and company_id = cid;
end $$;
create or replace function public.set_admin(who uuid, admin boolean) returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.my_company();
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  if not admin and not exists (select 1 from public.members where company_id = cid and role = 'admin' and user_id <> who) then
    raise exception 'A company needs at least one admin.';
  end if;
  update public.members set role = case when admin then 'admin' else 'member' end where company_id = cid and user_id = who and role <> 'pending';
end $$;
create or replace function public.update_company(name text, use_domain boolean) returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.my_company(); d text;
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  if use_domain then
    d := coalesce((select domain from public.companies where id = cid), public.my_domain());
    if d is null then raise exception 'Your email isn''t on a company domain.'; end if;
    if exists (select 1 from public.companies where domain = d and id <> cid) then raise exception 'Another company already uses @%.', d; end if;
  end if;
  update public.companies set name = btrim(update_company.name), domain = d where id = cid;
end $$;
create or replace function public.reset_invite() returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  update public.companies set invite_code = replace(gen_random_uuid()::text, '-', '') where id = public.my_company();
end $$;

-- teams: anyone in the company starts one and is its admin; team admins (and company admins) manage its people
create or replace function public.create_team(name text) returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); cid uuid := public.my_company(); tid uuid;
begin
  if cid is null then raise exception 'Join a company first.'; end if;
  insert into public.teams (company_id, name, created_by) values (cid, btrim(create_team.name), uid) returning id into tid;
  insert into public.team_members (team_id, user_id, company_id, role) values (tid, uid, cid, 'admin');
  update public.members set main_team = tid where user_id = uid and main_team is null;
  return tid;
end $$;
create or replace function public.rename_team(team uuid, name text) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.can_manage_team(team) then raise exception 'Only the team''s admins can do this.'; end if;
  update public.teams set name = btrim(rename_team.name) where id = team;
end $$;
create or replace function public.delete_team(team uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.can_manage_team(team) then raise exception 'Only the team''s admins can do this.'; end if;
  delete from public.teams where id = team;
end $$;
create or replace function public.add_to_team(team uuid, who uuid) returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.my_company();
begin
  if not public.can_manage_team(team) then raise exception 'Only the team''s admins can do this.'; end if;
  if not exists (select 1 from public.members where company_id = cid and user_id = who and role <> 'pending') then raise exception 'They aren''t in the company.'; end if;
  insert into public.team_members (team_id, user_id, company_id) values (team, who, cid) on conflict do nothing;
  update public.members set main_team = team where user_id = who and main_team is null;
end $$;
-- also leaving a team yourself
create or replace function public.remove_from_team(team uuid, who uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  if who <> auth.uid() and not public.can_manage_team(team) then raise exception 'Only the team''s admins can do this.'; end if;
  delete from public.team_members where team_id = team and user_id = who;
  update public.members set main_team = (select team_id from public.team_members where user_id = who order by created_at limit 1)
    where user_id = who and main_team = team;
end $$;
create or replace function public.set_team_admin(team uuid, who uuid, admin boolean) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.can_manage_team(team) then raise exception 'Only the team''s admins can do this.'; end if;
  update public.team_members set role = case when admin then 'admin' else 'member' end where team_id = team and user_id = who;
end $$;
create or replace function public.set_main_team(team uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  if team is not null and not exists (select 1 from public.team_members where team_id = team and user_id = auth.uid()) then
    raise exception 'You aren''t in that team.';
  end if;
  update public.members set main_team = team where user_id = auth.uid();
end $$;

do $$ declare f text; begin
  foreach f in array array['my_company()', 'is_company_admin()', 'can_manage_team(uuid)', 'my_domain()', 'company_for_me()', 'company_by_code(text)',
    'create_company(text, boolean)', 'join_company(text)', 'leave_company()', 'approve_member(uuid)', 'remove_member(uuid)', 'set_admin(uuid, boolean)',
    'update_company(text, boolean)', 'reset_invite()', 'create_team(text)', 'rename_team(uuid, text)', 'delete_team(uuid)', 'add_to_team(uuid, uuid)',
    'remove_from_team(uuid, uuid)', 'set_team_admin(uuid, uuid, boolean)', 'set_main_team(uuid)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- live updates: someone joins, is let in, or changes teams
do $$ begin
  begin alter publication supabase_realtime add table public.companies; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.teams; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.members; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.team_members; exception when duplicate_object then null; end;
end $$;
