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
-- colleagues' pages draw these two: only a real picture and a plain colour (anything else that is there already goes first)
do $$ begin
  lock table public.profiles in access exclusive mode;
  update public.profiles set avatar = null where avatar !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$';
  update public.profiles set color = null where color !~ '^#[0-9A-Fa-f]{6}$';
  alter table public.profiles drop constraint if exists avatar_shape, drop constraint if exists color_shape,
    add constraint avatar_shape check (avatar ~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$'), -- (null passes)
    add constraint color_shape check (color ~ '^#[0-9A-Fa-f]{6}$');
end $$;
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
-- mail anybody can get (gmail.com, yahoo.ca, comcast.net ...): never a company's own. The big names in every country by their shape,
-- the rest from the list in dev/mail-domains.sql (run it after this file; safe to run again)
create table if not exists public.mail_domains (domain text primary key);
alter table public.mail_domains enable row level security;
revoke all on public.mail_domains from anon, authenticated;
create or replace function public.anybodys_mail(d text) returns boolean language sql stable security definer set search_path = '' as $$
  select d ~ '^(gmail|googlemail|yahoo|ymail|rocketmail|hotmail|outlook|live|msn|aol|gmx|icloud|yandex|protonmail|proton|zoho|zohomail|mail|inbox|tutanota|tuta)\.((com?|net|org)\.)?[a-z]{2,4}$'
    or exists (select 1 from public.mail_domains m where d = m.domain or d like '%.' || m.domain);
$$;
revoke execute on function public.anybodys_mail(text) from public, anon, authenticated;
-- my email's domain, if it's a company's own (and confirmed)
create or replace function public.my_domain() returns text language sql stable security definer set search_path = '' as $$
  select d from (select lower(split_part(email, '@', 2)) as d from auth.users where id = (select auth.uid()) and email_confirmed_at is not null) x
  where d <> '' and not public.anybodys_mail(d);
$$;
-- people an admin removed: by their email's fingerprint, so a new account with the same address counts too. They may ask to come back,
-- but an admin has to let them in
create table if not exists public.removed (
  company_id uuid not null references public.companies (id) on delete cascade,
  mail text not null,
  at timestamptz not null default now(),
  primary key (company_id, mail)
);
alter table public.removed enable row level security;
revoke all on public.removed from anon, authenticated;
create or replace function public.mail_print(who uuid) returns text language sql stable security definer set search_path = '' as $$
  select encode(sha256(convert_to(coalesce(regexp_replace(lower(email), '\+[^@]*@', '@'), id::text), 'UTF8')), 'hex') from auth.users where id = who; -- (joe+2@ is joe@)
$$;
-- may I walk straight into this company (my email is on its domain, and nobody removed me)?
create or replace function public.walks_in(company uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.companies where id = company and domain = public.my_domain())
     and not exists (select 1 from public.removed where company_id = company and mail = public.mail_print((select auth.uid())));
$$;
revoke execute on function public.mail_print(uuid) from public, anon, authenticated;
revoke execute on function public.walks_in(uuid) from public, anon, authenticated;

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
  where public.walks_in(c.id) and not exists (select 1 from public.members m where m.user_id = (select auth.uid()));
$$;
-- the company behind an invite link, and whether I'd be let in straight away
create or replace function public.company_by_code(code text) returns table (id uuid, name text, direct boolean) language sql stable security definer set search_path = '' as $$
  select c.id, c.name, public.walks_in(c.id) from public.companies c where c.invite_code = code;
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
  r := case when public.walks_in(c.id) then 'member' else 'pending' end;
  delete from public.members where user_id = uid;
  insert into public.members (company_id, user_id, role) values (c.id, uid, r);
  return r;
end $$;

create or replace function public.leave_company() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); m public.members;
begin
  -- one at a time per company: two people leaving together, or leaving while a campaign is being shared
  perform 1 from public.companies where id = (select company_id from public.members where user_id = uid) for no key update;
  select * into m from public.members where user_id = uid;
  if m.user_id is null then return; end if;
  if m.role = 'admin' and not exists (select 1 from public.members where company_id = m.company_id and role = 'admin' and user_id <> uid)
     and exists (select 1 from public.members where company_id = m.company_id and role = 'member') then
    raise exception 'You are the only admin. Make someone else an admin first.';
  end if;
  -- the last one out takes the company down, and its shared campaigns with it
  if m.role <> 'pending' and not exists (select 1 from public.members where company_id = m.company_id and role <> 'pending' and user_id <> uid)
     and exists (select 1 from public.shared_campaigns where company_id = m.company_id) then
    raise exception 'Stop sharing its campaigns first.';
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
  if found then delete from public.removed where company_id = public.my_company() and mail = public.mail_print(who); end if;
end $$;
create or replace function public.remove_member(who uuid) returns void language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.my_company();
begin
  if not public.is_company_admin() then raise exception 'Only admins can do this.'; end if;
  if who = auth.uid() then raise exception 'Use Leave company instead.'; end if;
  perform 1 from public.companies where id = cid for no key update; -- (one at a time, like leaving)
  delete from public.team_members where user_id = who and company_id = cid;
  delete from public.members where user_id = who and company_id = cid;
  if found then insert into public.removed (company_id, mail) values (cid, public.mail_print(who)) on conflict do nothing; end if;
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
  perform 1 from public.teams where id = team for update; -- (nobody shares with it meanwhile)
  if exists (select 1 from public.shared_campaigns where team_id = team) then raise exception 'Stop sharing its campaigns first.'; end if;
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

-- ---------- shared campaigns: a campaign shared with one team, edited by everybody in it ----------
-- The campaign and its tasks leave the owner's own rows and live here. Who sees them: the people of the team and the owner.
-- The owner (whoever shared it), or a company admin who is in the team, may delete it, stop sharing it or hand it over.
-- Read-only for the app, like the company: every change goes through the functions below.
-- Locks, always in this order: company, team, campaigns (by id). Whoever writes a campaign or its tasks holds the campaign's row,
-- so its tasks need no locks of their own.

-- the company's markets ('seg') and destinations ('dest'): shared campaigns use these ids, each person's own list points at them
create table if not exists public.catalog (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  kind text not null check (kind in ('seg', 'dest')),
  code text not null default '' check (length(code) <= 40),
  name text not null default '' check (length(name) <= 60),
  flag text not null default '' check (length(flag) <= 40),
  color text not null default '' check (length(color) <= 40),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint catalog_named check (btrim(case kind when 'seg' then code else name end) <> '')
);
create unique index if not exists catalog_seg on public.catalog (company_id, lower(btrim(code))) where kind = 'seg';
create unique index if not exists catalog_dest on public.catalog (company_id, lower(btrim(name))) where kind = 'dest';

create table if not exists public.shared_campaigns (
  id text primary key check (length(id) between 1 and 100),
  company_id uuid not null references public.companies (id) on delete cascade,
  -- a team with campaigns can't go; checked at the very end, so that deleting a whole company still works
  team_id uuid not null references public.teams (id) deferrable initially deferred,
  owner uuid references auth.users (id) on delete set null,
  data jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  updated_by uuid references auth.users (id) on delete set null
);
create index if not exists shared_campaigns_company on public.shared_campaigns (company_id);
create index if not exists shared_campaigns_team on public.shared_campaigns (team_id);
create index if not exists shared_campaigns_owner on public.shared_campaigns (owner);

create table if not exists public.shared_tasks (
  id text primary key check (length(id) between 1 and 100),
  campaign_id text not null references public.shared_campaigns (id) on delete cascade,
  pos integer not null default 0,
  data jsonb not null,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  updated_by uuid references auth.users (id) on delete set null
);
create index if not exists shared_tasks_campaign on public.shared_tasks (campaign_id);

-- updated_at is a row's version: it moves on with every change (the row is locked by the time this runs) and never goes back
create or replace function public.touch_shared() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at = greatest(clock_timestamp(), old.updated_at + interval '1 microsecond'); return new; end $$;
drop trigger if exists touch on public.shared_campaigns;
drop trigger if exists touch on public.shared_tasks;
create trigger touch before update on public.shared_campaigns for each row execute function public.touch_shared();
create trigger touch before update on public.shared_tasks for each row execute function public.touch_shared();

-- the shared campaigns I see
create or replace function public.my_shared() returns setof text language sql stable security definer set search_path = '' as $$
  select c.id from public.shared_campaigns c
  where c.company_id = public.my_company()
    and (c.owner = (select auth.uid()) or c.team_id in (select team_id from public.team_members where user_id = (select auth.uid())));
$$;
create or replace function public.can_see_shared(cid text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.my_shared() s where s = cid);
$$;
-- (for the functions below, not for the app) everybody who sees a campaign, and whether I may delete it, stop sharing it or hand it over
create or replace function public.shared_people(cid text) returns setof uuid language sql stable security definer set search_path = '' as $$
  select m.user_id from public.shared_campaigns c join public.members m on m.company_id = c.company_id and m.role <> 'pending'
  where c.id = cid and (m.user_id = c.owner or exists (select 1 from public.team_members t where t.team_id = c.team_id and t.user_id = m.user_id));
$$;
create or replace function public.can_manage_shared(cid text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.shared_campaigns c join public.members m on m.company_id = c.company_id and m.user_id = (select auth.uid())
    where c.id = cid and m.role <> 'pending' and (c.owner = m.user_id
      or (m.role = 'admin' and exists (select 1 from public.team_members t where t.team_id = c.team_id and t.user_id = m.user_id))));
$$;

alter table public.catalog enable row level security;
alter table public.shared_campaigns enable row level security;
alter table public.shared_tasks enable row level security;
drop policy if exists "my company" on public.catalog;
drop policy if exists "shared with me" on public.shared_campaigns;
drop policy if exists "shared with me" on public.shared_tasks;
create policy "my company" on public.catalog for select to authenticated using (company_id = (select public.my_company()));
create policy "shared with me" on public.shared_campaigns for select to authenticated using (id = any (array(select public.my_shared())));
create policy "shared with me" on public.shared_tasks for select to authenticated using (campaign_id = any (array(select public.my_shared())));
revoke all on public.catalog, public.shared_campaigns, public.shared_tasks from anon, authenticated;
grant select on public.catalog, public.shared_campaigns, public.shared_tasks to authenticated;

-- a market or destination for the company's list; when it is there already (same code or name), that one comes back.
-- Codes and flags are drawn on colleagues' pages: < > " & and control characters are left out of them.
create or replace function public.add_catalog(kind text, code text, name text, flag text, color text) returns public.catalog
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare cid uuid := public.my_company(); r public.catalog;
  k text := add_catalog.kind; c text := btrim(regexp_replace(coalesce(add_catalog.code, ''), '[<>"&\u0001-\u001f\u007f-\u009f]', '', 'g')); n text := btrim(coalesce(add_catalog.name, ''));
  f text := regexp_replace(coalesce(add_catalog.flag, ''), '[<>"&\u0001-\u001f\u007f-\u009f]', '', 'g');
begin
  if cid is null then raise exception 'Join a company first.'; end if;
  if k is null or k not in ('seg', 'dest') then raise exception 'It has to be a market or a destination.'; end if;
  if k = 'seg' and c = '' then raise exception 'A market needs a code.'; end if;
  if k = 'dest' and n = '' then raise exception 'A destination needs a name.'; end if;
  if coalesce(add_catalog.color, '') !~ '^(#[0-9A-Fa-f]{6})?$' then raise exception 'This colour can''t be used.'; end if;
  insert into public.catalog (company_id, kind, code, name, flag, color, created_by)
    values (cid, k, c, n, f, coalesce(add_catalog.color, ''), auth.uid())
    on conflict do nothing returning * into r;
  if r.id is null then
    select * into r from public.catalog x where x.company_id = cid and x.kind = k
      and ((k = 'seg' and lower(btrim(x.code)) = lower(c)) or (k = 'dest' and lower(btrim(x.name)) = lower(n)));
  end if;
  return r;
end $$;

-- (for the functions below) what a row may hold: an object of a sane size; null = it can't be kept
create or replace function public.shared_ok(d jsonb) returns boolean language sql immutable set search_path = '' as $$
  select coalesce(jsonb_typeof(d) = 'object' and octet_length(d::text) <= 500000, false);
$$;
-- (for the functions below) one bad row would break the page of the whole team, so what a page reads has to be of the right kind.
-- rules: {field: kind}; "!" = has to be there, "?" = may be null. Fields without a rule are let through (newer pages add some).
create or replace function public.shared_fits(d jsonb, rules jsonb) returns boolean language plpgsql immutable set search_path = '' as $$
declare k text; r text; v jsonb; s text; ty text; fine boolean; id constant text := '^[A-Za-z0-9_:.-]{1,100}$'; day constant text := '^[0-9]{4,6}-[0-9]{2}-[0-9]{2}$';
begin
  if jsonb_typeof(d) is distinct from 'object' then return false; end if;
  for k, r in select * from jsonb_each_text(rules) loop
    v := d -> k; ty := jsonb_typeof(v);
    if ty is null then
      if right(r, 1) = '!' then return false; end if;
      continue;
    end if;
    if ty = 'null' then
      if right(r, 1) <> '?' then return false; end if;
      continue;
    end if;
    r := rtrim(r, '!?'); s := d ->> k;
    fine := case r
      when 'text' then ty = 'string'
      when 'id' then ty = 'string' and s ~ id
      when 'id or empty' then ty = 'string' and (s = '' or s ~ id)
      when 'day' then ty = 'string' and s ~ day
      when 'day or empty' then ty = 'string' and (s = '' or s ~ day)
      when 'color' then ty = 'string' and s ~ '^([a-z]{1,20}|#[0-9A-Fa-f]{6})$'
      when 'flag' then ty in ('boolean', 'number')
      when 'number' then ty = 'number'
      when 'days' then ty = 'object' -- {market: {start, end}}
      when 'part' then ty = 'object' -- the lead gen
      else ty = 'array' end;
    if not fine then return false; end if;
    if r = 'ids' then
      if exists (select 1 from jsonb_array_elements(v) x where jsonb_typeof(x.value) <> 'string' or x.value #>> '{}' !~ id) then return false; end if;
    elsif r = 'days' then
      if exists (select 1 from jsonb_each(v) x where x.key !~ id or not public.shared_fits(x.value, '{"start": "day!", "end": "day!"}')) then return false; end if;
    elsif r = 'part' then
      if not public.shared_fits(v, '{"segments": "ids!", "start": "day!", "end": "day!", "overrides": "days?"}') then return false; end if;
    elsif r = 'subs' then
      if exists (select 1 from jsonb_array_elements(v) x where not public.shared_fits(x.value,
        '{"id": "id!", "name": "text!", "segments": "ids!", "start": "day!", "end": "day!", "overrides": "days?"}')) then return false; end if;
    elsif r = 'subtasks' then
      if exists (select 1 from jsonb_array_elements(v) x where not public.shared_fits(x.value, '{"id": "id!", "text": "text!", "done": "flag?"}')) then return false; end if;
    end if;
  end loop;
  return true;
end $$;
create or replace function public.shared_camp_ok(d jsonb) returns boolean language sql immutable set search_path = '' as $$
  select public.shared_ok(d) and public.shared_fits(d, '{"name": "text!", "color": "color!", "segments": "ids!", "destinations": "ids", "start": "day!", "end": "day!",
    "overrides": "days?", "leadgen": "part?", "subs": "subs"}');
$$;
create or replace function public.shared_task_ok(d jsonb) returns boolean language sql immutable set search_path = '' as $$
  select public.shared_ok(d) and public.shared_fits(d, '{"text": "text", "desc": "text?", "due": "day or empty?", "segments": "ids", "subtasks": "subtasks", "sub": "id or empty?",
    "done": "flag?", "urgent": "flag?", "archived": "flag?", "showSegs": "flag?", "rich": "flag?", "example": "flag?", "createdAt": "number?", "doneAt": "number?", "doneBy": "id?"}');
$$;
-- a campaign without what lives elsewhere (its tasks, the personal bits)
create or replace function public.shared_camp_data(d jsonb, id text) returns jsonb language sql immutable set search_path = '' as $$
  select (d - array['tasks', 'shared', 'cat', 'parked', 'compact']) || jsonb_build_object('id', id);
$$;
-- a task without what the row itself says (who added it and when); someone newly assigned ("was" = the task before) has to be one of the campaign's people
create or replace function public.shared_task_data(d jsonb, id text, cid text, was jsonb default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  d := (d - array['by', 'at']) || jsonb_build_object('id', id);
  if d ? 'who' and d -> 'who' is distinct from was -> 'who'
     and not (jsonb_typeof(d -> 'who') = 'string' and exists (select 1 from public.shared_people(cid) p where p::text = d ->> 'who')) then
    d := d || '{"who": null}';
  end if;
  return d;
end $$;
create or replace function public.shared_pos(p jsonb, otherwise integer) returns integer language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p) = 'number' then least(greatest(round((p #>> '{}')::numeric), -2147483648), 2147483647)::integer else otherwise end;
$$;
-- the version a client last knew: null = none; something unreadable is a version that never matches
create or replace function public.shared_at(p jsonb) returns timestamptz language plpgsql stable set search_path = '' as $$
begin
  return (p #>> '{}')::timestamptz;
exception when others then return '-infinity';
end $$;

-- share one of my campaigns with a team I am in: it moves from my own rows to the shared ones, with its tasks [{id, pos, data}].
-- seen = the newest updated_at my page knows of these rows: when another computer of mine has changed one since, nothing happens (P0409)
drop function if exists public.share_campaign(text, uuid, jsonb, jsonb); -- (an earlier version)
create or replace function public.share_campaign(cid text, team uuid, data jsonb, tasks jsonb, seen timestamptz default null) returns void
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare uid uuid := auth.uid(); com uuid := public.my_company(); e record; n text; ids text[];
begin
  if com is null then raise exception 'Join a company first.'; end if;
  if cid is null or cid !~ '^[A-Za-z0-9_:.-]{1,100}$' or cid = 'general' or not public.shared_camp_ok(share_campaign.data)
     or jsonb_typeof(coalesce(share_campaign.tasks, '[]')) <> 'array' then raise exception 'This campaign can''t be shared.'; end if;
  if jsonb_array_length(coalesce(share_campaign.tasks, '[]')) > 2000 then raise exception 'This campaign has too many tasks to share.'; end if;
  ids := array(select x.value ->> 'id' from jsonb_array_elements(coalesce(share_campaign.tasks, '[]')) x where x.value ->> 'id' is not null);
  perform 1 from public.companies where id = com for no key update;
  perform 1 from public.teams where id = share_campaign.team and company_id = com for key share;
  if not found or public.my_company() is distinct from com
     or not exists (select 1 from public.team_members where team_id = share_campaign.team and user_id = uid) then
    raise exception 'You aren''t in that team.';
  end if;
  -- my own rows of it, held until they are gone
  perform 1 from public.campaigns where user_id = uid and id = cid for update;
  perform 1 from public.tasks t where t.user_id = uid and (t.campaign_id = cid or t.id = any (ids)) order by t.id for update;
  if exists (select 1 from public.campaigns where user_id = uid and id = cid and updated_at > seen)
     or exists (select 1 from public.tasks t where t.user_id = uid and (t.campaign_id = cid or t.id = any (ids)) and t.updated_at > seen) then
    raise exception 'It just changed on another computer. Try again.' using errcode = 'P0409';
  end if;
  insert into public.shared_campaigns (id, company_id, team_id, owner, data, updated_by)
    values (cid, com, share_campaign.team, uid, public.shared_camp_data(share_campaign.data, cid), uid) on conflict do nothing;
  if not found then raise exception 'This campaign is already shared.'; end if;
  -- its tasks, plus any that only my own rows know (added on another computer a moment ago)
  for e in
    select x.value ->> 'id' as id, public.shared_pos(x.value -> 'pos', x.ordinality::integer - 1) as pos, x.value -> 'data' as data,
           jsonb_typeof(x.value -> 'id') = 'string' and x.value ->> 'id' ~ '^[A-Za-z0-9_:.-]{1,100}$' and public.shared_task_ok(x.value -> 'data') as fine
      from jsonb_array_elements(coalesce(share_campaign.tasks, '[]')) with ordinality x
    union all
    select t.id, t.pos, t.data, public.shared_task_ok(t.data) and t.id ~ '^[A-Za-z0-9_:.-]{1,100}$' from public.tasks t
      where t.user_id = uid and t.campaign_id = cid
        and t.id <> all (ids)
    order by 1
  loop
    if e.fine is not true then raise exception 'One of its tasks can''t be shared.'; end if;
    insert into public.shared_tasks (id, campaign_id, pos, data, created_by, updated_by)
      values (e.id, cid, e.pos, public.shared_task_data(e.data, e.id, cid), uid, uid) on conflict do nothing;
    if not found then -- the id is taken by a task of another shared campaign: this one gets a new id
      n := gen_random_uuid()::text;
      insert into public.shared_tasks (id, campaign_id, pos, data, created_by, updated_by)
        values (n, cid, e.pos, public.shared_task_data(e.data, n, cid), uid, uid);
    end if;
    delete from public.tasks where user_id = uid and id = e.id;
  end loop;
  delete from public.campaigns where user_id = uid and id = cid;
end $$;

-- (for the three below) the campaign, locked, if I may manage it
create or replace function public.lock_shared(cid text) returns public.shared_campaigns language plpgsql security definer set search_path = '' as $$
declare c public.shared_campaigns;
begin
  if public.can_see_shared(cid) then select * into c from public.shared_campaigns where id = cid for update; end if;
  if c.id is null or not public.can_see_shared(cid) then raise exception 'This campaign isn''t shared with you any more.'; end if;
  if not public.can_manage_shared(cid) then raise exception 'Only its owner or a company admin in the team can do this.'; end if;
  return c;
end $$;

-- stop sharing: back into the owner's own rows (without an owner: into mine). "cat" tells the page that the market ids are the company's.
-- Nothing of the owner's is ever written over: an id they already have gets a new one.
create or replace function public.unshare_campaign(cid text) returns void language plpgsql security definer set search_path = '' as $$
declare c public.shared_campaigns := public.lock_shared(cid); u uuid := coalesce(c.owner, auth.uid()); n text := cid;
begin
  if exists (select 1 from public.campaigns where user_id = u and id = cid) then n := gen_random_uuid()::text; end if;
  insert into public.campaigns (user_id, id, pos, data)
    values (u, n, (select coalesce(max(pos) + 1, 0) from public.campaigns where user_id = u), c.data || jsonb_build_object('id', n, 'cat', true));
  insert into public.tasks (user_id, id, campaign_id, pos, data)
    select u, x.nid, n, x.pos, x.data || jsonb_build_object('id', x.nid) from (
      select t.pos, t.data, case when exists (select 1 from public.tasks p where p.user_id = u and p.id = t.id) then gen_random_uuid()::text else t.id end as nid
      from public.shared_tasks t where t.campaign_id = cid offset 0) x;
  delete from public.shared_campaigns where id = cid;
end $$;

create or replace function public.delete_shared(cid text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.lock_shared(cid);
  delete from public.shared_campaigns where id = cid;
end $$;

create or replace function public.hand_over(cid text, who uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.companies where id = public.my_company() for no key update; -- (they can't be leaving meanwhile)
  perform public.lock_shared(cid);
  if who is null or who not in (select public.shared_people(cid)) then raise exception 'They aren''t in the team.'; end if;
  update public.shared_campaigns set owner = who, updated_by = auth.uid() where id = cid and owner is distinct from who;
end $$;

-- save what I changed: camps [{id, at, data}], tasks [{id, campaign_id, pos, at, data}] (no at = a new one), gone [{id, at}] (deleted tasks).
-- "at" = the updated_at I last knew. A row that has changed since is left alone and comes back in "stale" as it is now.
-- What I may not touch, or can't be kept, comes back in "denied" and doesn't stop the rest.
create or replace function public.save_shared(camps jsonb, tasks jsonb, gone jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  uid uuid := auth.uid(); mine text[]; sees text[]; e jsonb; i text; target text; at timestamptz; moved boolean;
  c public.shared_campaigns; t public.shared_tasks; was jsonb;
  ok_c jsonb[] := '{}'; ok_t jsonb[] := '{}'; ok_g text[] := '{}'; st_c jsonb[] := '{}'; st_t jsonb[] := '{}'; st_g jsonb[] := '{}'; no text[] := '{}';
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  camps := case when jsonb_typeof(camps) = 'null' then '[]' else coalesce(camps, '[]') end;
  tasks := case when jsonb_typeof(tasks) = 'null' then '[]' else coalesce(tasks, '[]') end;
  gone := case when jsonb_typeof(gone) = 'null' then '[]' else coalesce(gone, '[]') end;
  if jsonb_typeof(camps) <> 'array' or jsonb_typeof(tasks) <> 'array' or jsonb_typeof(gone) <> 'array' then raise exception 'These changes can''t be read.'; end if;
  if jsonb_array_length(camps) + jsonb_array_length(tasks) + jsonb_array_length(gone) > 2000 then raise exception 'Too many changes at once.'; end if;
  if exists (select 1 from jsonb_array_elements(camps || tasks || gone) x where jsonb_typeof(x.value -> 'id') is distinct from 'string') then
    raise exception 'These changes can''t be read.';
  end if;

  -- lock every campaign this touches: the ones changed, the ones the tasks go to, the ones the tasks are in
  select array_agg(l.id) into mine from (
    select s.id from public.shared_campaigns s
    where s.id = any (array(select public.my_shared())) and s.id = any (array(
      select x.value ->> 'id' from jsonb_array_elements(camps) x
      union select x.value ->> 'campaign_id' from jsonb_array_elements(tasks) x
      union select s2.campaign_id from public.shared_tasks s2 where s2.id = any (array(select x.value ->> 'id' from jsonb_array_elements(tasks || gone) x))))
    order by s.id for no key update) l;
  sees := array(select public.my_shared()); -- (asked again: the wait may have been long)
  mine := array(select unnest(mine) intersect select unnest(sees));

  for e in select x.value from jsonb_array_elements(camps) x loop
    i := e ->> 'id'; at := public.shared_at(e -> 'at');
    if not i = any (mine) or not public.shared_camp_ok(e -> 'data') then no := array_append(no, i); continue; end if;
    select * into c from public.shared_campaigns where id = i;
    if c.updated_at is distinct from at then st_c := array_append(st_c, to_jsonb(c)); continue; end if;
    update public.shared_campaigns set data = public.shared_camp_data(e -> 'data', i), updated_by = uid where id = i returning * into c;
    ok_c := array_append(ok_c, to_jsonb(c));
  end loop;

  -- (by id: two people adding the same tasks wait for each other in one order)
  for e in select x.value from jsonb_array_elements(tasks) with ordinality x order by x.value ->> 'id', x.ordinality loop
    i := e ->> 'id'; target := e ->> 'campaign_id'; at := public.shared_at(e -> 'at');
    if target is null or not target = any (mine) or i !~ '^[A-Za-z0-9_:.-]{1,100}$' or not public.shared_task_ok(e -> 'data') then
      no := array_append(no, i); continue;
    end if;
    select * into t from public.shared_tasks where id = i;
    if t.id is null then -- new, or deleted meanwhile: an edit beats a delete
      insert into public.shared_tasks (id, campaign_id, pos, data, created_by, updated_by)
        values (i, target, public.shared_pos(e -> 'pos', 0), public.shared_task_data(e -> 'data', i, target), uid, uid)
        on conflict do nothing returning * into t;
      if t.id is not null then ok_t := array_append(ok_t, to_jsonb(t)); continue; end if;
      select * into t from public.shared_tasks where id = i; -- someone added it this very moment
    end if;
    if t.id is null or not t.campaign_id = any (sees) then no := array_append(no, i); continue; end if;
    if t.updated_at is distinct from at or not t.campaign_id = any (mine) then st_t := array_append(st_t, to_jsonb(t)); continue; end if;
    e := jsonb_set(e, '{data}', public.shared_task_data(e -> 'data', i, target, case when t.campaign_id = target then t.data end));
    moved := t.campaign_id <> target and exists (select public.shared_people(t.campaign_id) except select public.shared_people(target));
    if moved then
      -- it leaves the sight of some people: they only hear of a row that is deleted, so it is deleted and added again
      was := t.data;
      delete from public.shared_tasks where id = i;
      insert into public.shared_tasks (id, campaign_id, pos, data, created_by, created_at, updated_at, updated_by)
        values (i, target, public.shared_pos(e -> 'pos', t.pos), e -> 'data', t.created_by, t.created_at,
          greatest(clock_timestamp(), t.updated_at + interval '1 microsecond'), uid) returning * into t;
      perform public.tell_change(t, was);
    else
      update public.shared_tasks set campaign_id = target, pos = public.shared_pos(e -> 'pos', t.pos), data = e -> 'data', updated_by = uid
        where id = i returning * into t;
    end if;
    ok_t := array_append(ok_t, to_jsonb(t));
  end loop;

  for e in select x.value from jsonb_array_elements(gone) x loop
    i := e ->> 'id'; at := public.shared_at(e -> 'at');
    select * into t from public.shared_tasks where id = i;
    if t.id is null or not t.campaign_id = any (sees) then ok_g := array_append(ok_g, i); continue; end if; -- (gone for me; never says that it exists)
    if t.updated_at is distinct from at or not t.campaign_id = any (mine) then st_g := array_append(st_g, to_jsonb(t)); continue; end if;
    delete from public.shared_tasks where id = i;
    ok_g := array_append(ok_g, i);
  end loop;

  return jsonb_build_object('camps', to_jsonb(ok_c), 'tasks', to_jsonb(ok_t), 'gone', to_jsonb(ok_g),
    'stale', jsonb_build_object('camps', to_jsonb(st_c), 'tasks', to_jsonb(st_t), 'gone', to_jsonb(st_g)), 'denied', to_jsonb(no));
end $$;

-- someone leaves the company (by themselves, removed, or their account is deleted): their shared campaigns go to the team's admin who has
-- been there longest, else to anybody in the team, else to a company admin
create or replace function public.pass_on_shared() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.companies where id = old.company_id for no key update;
  if not found then return null; end if; -- the company itself is going
  perform 1 from public.shared_campaigns where company_id = old.company_id and (owner = old.user_id or owner is null) order by id for no key update;
  update public.shared_campaigns c set owner = (
    select m.user_id from public.members m left join public.team_members t on t.team_id = c.team_id and t.user_id = m.user_id
    where m.company_id = c.company_id and m.role <> 'pending' and m.user_id <> old.user_id
    order by case when t.role = 'admin' then 0 when t.role is not null then 1 when m.role = 'admin' then 2 else 3 end,
      coalesce(t.created_at, m.created_at), m.user_id limit 1)
    where c.company_id = old.company_id and (c.owner = old.user_id or c.owner is null);
  return null;
end $$;
drop trigger if exists pass_on_shared on public.members;
create trigger pass_on_shared after delete on public.members for each row when (old.role <> 'pending') execute function public.pass_on_shared();

do $$ declare f text; begin
  foreach f in array array['my_shared()', 'can_see_shared(text)', 'add_catalog(text, text, text, text, text)', 'share_campaign(text, uuid, jsonb, jsonb, timestamptz)',
    'unshare_campaign(text)', 'delete_shared(text)', 'hand_over(text, uuid)', 'save_shared(jsonb, jsonb, jsonb)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
  -- (only for the functions above: Supabase gives every new function to everybody, so this has to be said)
  foreach f in array array['shared_people(text)', 'can_manage_shared(text)', 'lock_shared(text)', 'shared_ok(jsonb)', 'shared_fits(jsonb, jsonb)', 'shared_camp_ok(jsonb)', 'shared_task_ok(jsonb)', 'shared_camp_data(jsonb, text)',
    'shared_task_data(jsonb, text, text, jsonb)', 'shared_pos(jsonb, integer)', 'shared_at(jsonb)', 'touch_shared()', 'pass_on_shared()'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
end $$;

-- live updates: a colleague's change reaches everybody in the team
do $$ begin
  begin alter publication supabase_realtime add table public.catalog; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.shared_campaigns; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.shared_tasks; exception when duplicate_object then null; end;
end $$;

-- ---------- notices: what happened that concerns me (the bell) ----------
-- Written here, by the change itself, so they come even when nobody's page is open. One row per person, kind and thing: the same thing
-- happening again brings its row back up instead of adding another. Never about what I did myself. Names are not kept here: the page
-- looks them up in what the person may see, and hides a notice whose task, campaign or team is out of their sight.
create table if not exists public.notices (
  id uuid primary key default gen_random_uuid(), -- (says nothing: everybody's realtime hears the key of a deleted row)
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('assigned', 'due', 'shared', 'owner', 'team', 'join')),
  ref text not null, -- the task (assigned, due), campaign (shared, owner), team (team) or person (join)
  actor uuid references auth.users (id) on delete set null,
  was text, -- (due) the date before
  at timestamptz not null default clock_timestamp(),
  seen boolean not null default false,
  unique (user_id, kind, ref)
);
alter table public.notices enable row level security;
drop policy if exists "own rows" on public.notices;
create policy "own rows" on public.notices for select to authenticated using (user_id = (select auth.uid()));
revoke all on public.notices from anon, authenticated;
grant select on public.notices to authenticated;

create or replace function public.tell(who uuid, kind text, ref text, was text default null) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if tell.who is null or tell.who = auth.uid() then return; end if;
  insert into public.notices as n (user_id, kind, ref, actor, was) values (tell.who, tell.kind, tell.ref, auth.uid(), tell.was)
    on conflict (user_id, kind, ref) do update set actor = excluded.actor, at = excluded.at, seen = false,
      was = case when n.seen then excluded.was else n.was end; -- (moved twice before I looked: from the date I knew)
end $$;

-- a task is given to somebody, or the date of theirs moves (was = the task before; null = a new one)
create or replace function public.tell_change(t public.shared_tasks, was jsonb) returns void language plpgsql security definer set search_path = '' as $$
declare w text := t.data ->> 'who'; b text := was ->> 'who'; d text := coalesce(t.data ->> 'due', ''); o text := coalesce(was ->> 'due', ''); u uuid;
begin
  if was is not null and b is not distinct from w and o = d then return; end if;
  if b is distinct from w then delete from public.notices where user_id::text = b and kind in ('assigned', 'due') and ref = t.id; end if;
  if w is null or t.data -> 'done' = 'true' or t.data -> 'archived' = 'true' then return; end if;
  select p into u from public.shared_people(t.campaign_id) p where p::text = w;
  if u is null then return; end if;
  if b is distinct from w then
    -- (a new one they have heard of already was deleted and put back)
    if was is null and exists (select 1 from public.notices where user_id = u and kind = 'assigned' and ref = t.id) then return; end if;
    perform public.tell(u, 'assigned', t.id);
    return;
  end if;
  -- back on the date they know, or they moved it themselves: nothing to tell any more
  delete from public.notices where user_id = u and kind = 'due' and ref = t.id and (u = auth.uid() or (not seen and notices.was = d));
  -- (a task they haven't heard of yet shows its new date anyway)
  if not found and not exists (select 1 from public.notices where user_id = u and kind = 'assigned' and ref = t.id and not seen and at > now() - interval '30 days') then
    perform public.tell(u, 'due', t.id, o);
  end if;
end $$;
create or replace function public.tell_task() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- (added again on its way to another campaign: save_shared knows what it was, and tells)
  if tg_op = 'INSERT' and new.created_at < now() then return null; end if;
  perform public.tell_change(new, case when tg_op = 'UPDATE' then old.data end);
  return null;
end $$;
drop trigger if exists tell on public.shared_tasks;
create trigger tell after insert or update of data on public.shared_tasks for each row execute function public.tell_task();

-- a campaign is shared with my team, or becomes mine
create or replace function public.tell_campaign() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public.tell(m.user_id, 'shared', new.id) from public.team_members m where m.team_id = new.team_id order by m.user_id;
  elsif new.owner is distinct from old.owner then
    delete from public.notices where user_id = old.owner and kind = 'owner' and ref = new.id;
    perform public.tell(new.owner, 'owner', new.id);
  end if;
  return null;
end $$;
drop trigger if exists tell on public.shared_campaigns;
create trigger tell after insert or update of owner on public.shared_campaigns for each row execute function public.tell_campaign();

create or replace function public.tell_team() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.tell(new.user_id, 'team', new.team_id::text);
  return null;
end $$;
drop trigger if exists tell on public.team_members;
create trigger tell after insert on public.team_members for each row execute function public.tell_team();

-- somebody asks to join: the admins hear of it, until one of them has answered. Whoever leaves takes no notices along
create or replace function public.tell_member() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public.tell(m.user_id, 'join', new.user_id::text) from public.members m where m.company_id = new.company_id and m.role = 'admin' order by m.user_id;
  elsif old.role = 'pending' then
    delete from public.notices where kind = 'join' and ref = old.user_id::text;
  else
    delete from public.notices n using (select x.id from public.notices x where x.user_id = old.user_id for update skip locked) g where n.id = g.id;
  end if;
  return null;
end $$;
drop trigger if exists tell_new on public.members;
drop trigger if exists tell_let_in on public.members;
drop trigger if exists tell_gone on public.members;
create trigger tell_new after insert on public.members for each row when (new.role = 'pending') execute function public.tell_member();
create trigger tell_let_in after update of role on public.members for each row when (old.role = 'pending' and new.role <> 'pending') execute function public.tell_member();
create trigger tell_gone after delete on public.members for each row execute function public.tell_member();

-- I have opened the bell: what I was shown (which = 'kind ref', upto = the newest) is seen, and what is older than 30 days goes.
-- (skip locked: one that is being written this moment is news again anyway, and nobody waits for anybody)
create or replace function public.read_notices(upto timestamptz, which text[]) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.notices n set seen = true
    from (select x.id from public.notices x where x.user_id = auth.uid() and not x.seen and x.at <= upto and x.kind || ' ' || x.ref = any (which) for update skip locked) g
    where n.id = g.id;
  delete from public.notices n
    using (select x.id from public.notices x where x.user_id = auth.uid() and x.at < now() - interval '30 days' for update skip locked) g
    where n.id = g.id;
end $$;

do $$ declare f text; begin
  foreach f in array array['tell(uuid, text, text, text)', 'tell_change(public.shared_tasks, jsonb)', 'tell_task()', 'tell_campaign()', 'tell_team()', 'tell_member()', 'read_notices(timestamptz, text[])'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
  grant execute on function public.read_notices(timestamptz, text[]) to authenticated;
  begin alter publication supabase_realtime add table public.notices; exception when duplicate_object then null; end;
end $$;

-- ---------- the end of an account ----------
-- Everything of mine goes with me (campaigns, tasks, notes, the monster, my profile); what I shared stays with the team, as when leaving.
-- The page asks for the password first; here only somebody who signed in a moment ago gets through.
create or replace function public.delete_account() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); m public.members;
begin
  if uid is null then raise exception 'Sign in first.'; end if;
  if not exists (select 1 from auth.users where id = uid and last_sign_in_at > now() - interval '10 minutes') then
    raise exception 'Type your password again.';
  end if;
  perform 1 from public.companies where id = (select company_id from public.members where user_id = uid) for no key update;
  select * into m from public.members where user_id = uid;
  -- nobody else is in the company: it goes too, with what it shared (people still waiting go with it)
  if m.role <> 'pending' and not exists (select 1 from public.members where company_id = m.company_id and role <> 'pending' and user_id <> uid) then
    delete from public.companies where id = m.company_id;
  else
    perform public.leave_company(); -- (the only admin has to choose another one first)
  end if;
  delete from auth.users where id = uid;
end $$;
revoke execute on function public.delete_account() from public, anon;
grant execute on function public.delete_account() to authenticated;
