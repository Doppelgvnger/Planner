// Runs dev/supabase.sql in a real Postgres (PGlite) with a small stand-in for Supabase's auth, then checks who may see and do what.
// Run from any folder where `npm i @electric-sql/pglite` was done:  node H:/GIT/Planner/dev/sqltest.mjs
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
const { PGlite } = await import(pathToFileURL(createRequire(process.cwd() + '/').resolve('@electric-sql/pglite')));

const db = new PGlite();
const base = readFileSync(new URL('./supabase.sql', import.meta.url), 'utf8');
const extra = readFileSync(new URL('./mail-domains.sql', import.meta.url), 'utf8');
await db.exec(`
  create role anon; create role authenticated;
  create schema auth;
  create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, last_sign_in_at timestamptz);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
  grant usage on schema public to authenticated, anon;
  create publication supabase_realtime;
  -- like Supabase: every new table and function is open to everybody until the script says otherwise
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant execute on functions to anon, authenticated;
`);
await db.exec(base + extra);
await db.exec(base + extra); // safe to run again
console.log('SQL ran twice: ok');

const U = { anna: '11111111-0000-0000-0000-000000000001', kat: '11111111-0000-0000-0000-000000000002', bob: '11111111-0000-0000-0000-000000000003',
  gm: '11111111-0000-0000-0000-000000000004', eve: '11111111-0000-0000-0000-000000000005', zed: '11111111-0000-0000-0000-000000000006' };
await db.exec(`insert into auth.users (id, email, email_confirmed_at) values
  ('${U.anna}', 'anna@glowco.com', now()), ('${U.kat}', 'katya@glowco.com', now()), ('${U.bob}', 'bob@agency.io', now()),
  ('${U.gm}', 'someone@gmail.com', now()), ('${U.eve}', 'eve@glowco.com', null), ('${U.zed}', 'zed@other.org', now());`);

let fails = 0;
async function as(who, sql, params) {
  await db.exec(`reset role; select set_config('request.uid', '${who ? U[who] : ''}', false); set role ${who ? 'authenticated' : 'anon'};`);
  try { return { rows: (await db.query(sql, params)).rows }; } catch (e) { return { error: e.message }; } finally { await db.exec('reset role;'); }
}
function check(name, cond, info) { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : '  ' + JSON.stringify(info)}`); if (!cond) fails++; }

// profiles for the colleague test
for (const k of ['anna', 'kat', 'bob', 'zed']) await as(k, `insert into public.profiles (first_name, username) values ($1, $2)`, [k, k + '_u']);

let r = await as('gm', `select public.create_company('Gmail Co', true)`);
check('gmail cannot claim its domain', /company domain/.test(r.error), r);
r = await as('eve', `select public.create_company('X', true)`);
check('unconfirmed email cannot claim a domain', /company domain/.test(r.error), r);
r = await as('anna', `select public.create_company('Glow Co', true) as id`);
check('anna creates Glow Co with @glowco.com', !r.error, r);
const cid = r.rows?.[0]?.id;
r = await as('zed', `select public.create_company('Glow 2', true)`);
check('zed creates his own (other.org)', !r.error, r);
r = await as('anna', `select * from public.companies`);
check('anna sees only her company', r.rows.length === 1 && r.rows[0].domain === 'glowco.com', r);
const code = r.rows[0].invite_code;

r = await as('kat', `select * from public.company_for_me()`);
check('katya (@glowco.com) is offered Glow Co', r.rows?.[0]?.name === 'Glow Co', r);
r = await as('bob', `select * from public.company_for_me()`);
check('bob (@agency.io) is offered nothing', r.rows?.length === 0, r);
r = await as('kat', `select public.join_company() as role`);
check('katya joins by domain as member', r.rows?.[0]?.role === 'member', r);
r = await as('bob', `select * from public.company_by_code($1)`, [code]);
check('bob sees the company behind the link, not direct', r.rows?.[0]?.name === 'Glow Co' && r.rows[0].direct === false, r);
r = await as('bob', `select public.join_company($1) as role`, [code]);
check('bob by link waits for approval', r.rows?.[0]?.role === 'pending', r);
r = await as('bob', `select * from public.members`);
check('pending bob sees only his own request', r.rows.length === 1 && r.rows[0].user_id === U.bob, r);
r = await as('bob', `select * from public.profiles`);
check('pending bob sees only his own profile', r.rows.length === 1, r);
r = await as('bob', `select public.create_team('Bob team')`);
check('pending bob cannot create a team', /Join a company/.test(r.error), r);
r = await as('kat', `select public.approve_member($1)`, [U.bob]);
check('katya (not admin) cannot approve', /Only admins/.test(r.error), r);
r = await as('kat', `select * from public.profiles order by username`);
check('katya sees colleagues incl. pending bob, not zed', r.rows.map(x => x.username).join() === 'anna_u,bob_u,kat_u', r.rows.map(x => x.username));
r = await as('anna', `select public.approve_member($1)`, [U.bob]);
r = await as('bob', `select count(*)::int n from public.members`);
check('approved bob sees all 3 members', r.rows[0].n === 3, r);
r = await as('zed', `select * from public.members`);
check('zed sees nothing of Glow Co', r.rows.every(x => x.company_id !== cid), r);
r = await as('zed', `select public.join_company($1)`, [code]);
check('zed (already in a company) cannot join', /already in a company/.test(r.error), r);

// writes only through functions
r = await as('kat', `update public.members set role = 'admin' where user_id = $1`, [U.kat]);
check('katya cannot make herself admin by hand', !!r.error, r);
r = await as('kat', `insert into public.team_members (team_id, user_id, company_id) values (gen_random_uuid(), $1, $2)`, [U.kat, cid]);
check('no direct inserts', !!r.error, r);
r = await as(null, `select * from public.companies`);
check('anonymous visitors see nothing', !!r.error || r.rows.length === 0, r);
r = await as(null, `select * from public.company_by_code($1)`, [code]);
check('anonymous cannot look up a code', !!r.error, r);

// teams
r = await as('kat', `select public.create_team('Marketing') as id`);
check('katya creates Marketing', !r.error, r);
const mkt = r.rows?.[0]?.id;
r = await as('kat', `select main_team from public.members where user_id = $1`, [U.kat]);
check('it becomes her main team', r.rows[0].main_team === mkt, r);
r = await as('kat', `select public.add_to_team($1, $2)`, [mkt, U.bob]);
check('team admin katya adds bob', !r.error, r);
r = await as('bob', `select public.add_to_team($1, $2)`, [mkt, U.anna]);
check('bob (team member) cannot add people', /team's admins/.test(r.error), r);
r = await as('anna', `select public.create_team('Finance') as id`);
const fin = r.rows[0].id;
r = await as('kat', `select public.add_to_team($1, $2)`, [fin, U.bob]);
check('katya cannot manage Finance', /team's admins/.test(r.error), r);
r = await as('anna', `select public.add_to_team($1, $2)`, [mkt, U.anna]);
check('company admin anna can manage Marketing', !r.error, r);
r = await as('kat', `select public.remove_member($1)`, [U.bob]);
check('team admin katya cannot remove from company', /Only admins/.test(r.error), r);
r = await as('kat', `select public.remove_from_team($1, $2)`, [mkt, U.bob]);
check('team admin katya removes bob from the team', !r.error, r);
r = await as('bob', `select main_team from public.members where user_id = $1`, [U.bob]);
check('bob has no main team now', r.rows[0].main_team === null, r);
r = await as('bob', `select public.set_main_team($1)`, [fin]);
check('bob cannot pick a team he is not in', /aren't in that team/.test(r.error), r);
r = await as('zed', `select public.add_to_team($1, $2)`, [mkt, U.zed]);
check('outsider cannot touch Glow teams', !!r.error, r);

// admins
r = await as('anna', `select public.set_admin($1, false)`, [U.anna]);
check('the only admin cannot step down', /at least one admin/.test(r.error), r);
r = await as('anna', `select public.leave_company()`);
check('the only admin cannot leave', /only admin/.test(r.error), r);
r = await as('anna', `select public.set_admin($1, true)`, [U.kat]);
r = await as('kat', `select public.remove_member($1)`, [U.bob]);
check('new admin katya removes bob', !r.error, r);
r = await as('bob', `select * from public.companies`);
check('bob sees nothing after removal', r.rows.length === 0, r);
r = await as('anna', `select public.update_company('Glow Company', false)`);
r = await as('anna', `select name, domain from public.companies`);
check('rename + domain off', r.rows[0].name === 'Glow Company' && r.rows[0].domain === null, r);
r = await as('anna', `select public.update_company('Glow Company', true)`);
r = await as('anna', `select domain from public.companies`);
check('domain back on (her own)', r.rows[0].domain === 'glowco.com', r);
r = await as('anna', `select public.reset_invite()`);
r = await as('bob', `select public.join_company($1)`, [code]);
check('the old link stops working after reset', /doesn't work/.test(r.error), r);
r = await as('anna', `select public.leave_company()`);
check('anna leaves (katya is admin)', !r.error, r);
r = await as('kat', `select public.leave_company()`);
r = await as('kat', `select count(*)::int n from public.companies where id = $1`, [cid]);
check('last one out: company gone', r.rows[0].n === 0, r);
await db.exec('reset role');
r = (await db.query(`select count(*)::int n from public.teams where company_id = $1`, [cid])).rows;
check('its teams gone too', r[0].n === 0, r);

// ---------- mail anybody can get, people who were removed, the end of an account ----------
{
  const P = { yc: 'yahoo.ca', hc: 'hotmail.ca', yb: 'yahoo.com.br', cc: 'comcast.net', sy: 'sympatico.ca', gl: 'globo.com', tk: 'teksavvy.com', mi: 'mailinator.com', ok0: 'comcast.com', ok1: 'liveagency.com', ok2: 'mailchimp.com', ok3: 'yahoo-fans.agency', ok4: 'glow.co.uk' };
  let n = 100; const id = () => `22222222-0000-0000-0000-000000000${++n}`;
  for (const [k, d] of Object.entries(P)) { U[k] = id(); await db.query(`insert into auth.users (id, email, email_confirmed_at) values ($1, $2, now())`, [U[k], `x@${d}`]);
    r = await as(k, `select public.my_domain() as d`); check(`${d}: ${k.startsWith('ok') ? 'a company\'s own' : 'anybody\'s'}`, r.rows?.[0]?.d === (k.startsWith('ok') ? d : null), r); }
  r = await as('yc', `select * from public.mail_domains`); check('the list is closed', !!r.error, r);
  const user = async (k, mail, signed = `now()`) => { U[k] = id(); await db.query(`insert into auth.users (id, email, email_confirmed_at, last_sign_in_at) values ($1, $2, now(), ${signed})`, [U[k], mail]); };
  await user('boss', 'boss@acme.com'); await user('joe', 'joe@acme.com'); await user('sue', 'sue@acme.com');
  const ac = (await as('boss', `select public.create_company('Acme', true) as id`)).rows[0].id;
  for (const k of ['joe', 'sue']) await as(k, `select public.join_company()`);
  const cd = (await as('boss', `select invite_code from public.companies`)).rows[0].invite_code;
  await as('sue', `select public.leave_company()`); r = await as('sue', `select public.join_company() as x`); check('who left by themselves walks back in', r.rows?.[0]?.x === 'member', r);
  await as('boss', `select public.remove_member($1)`, [U.joe]);
  r = await as('joe', `select direct from public.company_by_code($1)`, [cd]); check('removed joe is told he has to wait', r.rows?.[0]?.direct === false, r);
  r = await as('joe', `select * from public.company_for_me()`); check('nor is he offered the company', r.rows?.length === 0, r);
  r = await as('joe', `select public.join_company() as x`); check('removed joe only asks', r.rows?.[0]?.x === 'pending', r);
  r = (await db.query(`select 1 from public.notices where user_id = $1 and kind = 'join' and ref = $2`, [U.boss, U.joe])).rows; check('the admin hears of it', r.length === 1, r);
  await as('joe', `select public.leave_company()`); r = await as('joe', `select public.join_company($1) as x`, [cd]); check('asking again doesn\'t help, nor the link', r.rows?.[0]?.x === 'pending', r);
  await db.query(`delete from auth.users where id = $1`, [U.joe]); await user('joe', 'Joe@acme.com');
  r = await as('joe', `select public.join_company() as x`); check('nor a new account with the same address', r.rows?.[0]?.x === 'pending', r);
  await db.query(`update auth.users set email = 'joe+1@acme.com' where id = $1`, [U.joe]); await as('joe', `select public.leave_company()`); r = await as('joe', `select public.join_company() as x`); check('nor joe+1@', r.rows?.[0]?.x === 'pending', r);
  await db.query(`update auth.users set email = 'joe@acme.com' where id = $1`, [U.joe]);
  await as('boss', `select public.approve_member($1)`, [U.joe]); await as('joe', `select public.leave_company()`);
  r = await as('joe', `select public.join_company() as x`); check('let in again: as before', r.rows?.[0]?.x === 'member', r);
  for (const t of ['removed', 'mail_domains']) { r = await as('boss', `select * from public.${t}`); check(`${t}: closed`, !!r.error, r); }
  for (const f of [`anybodys_mail('a.b')`, `mail_print('${U.joe}')`, `walks_in('${ac}')`]) { r = await as('boss', `select public.${f}`); check(`${f.split('(')[0]}: closed`, /permission/.test(r.error), r); }

  const left = async who => { let o = 0; for (const t of ['campaigns', 'tasks', 'docs', 'members', 'team_members', 'notices']) o += (await db.query(`select count(*)::int n from public.${t} where user_id = $1`, [who])).rows[0].n;
    return o + (await db.query(`select (select count(*) from public.profiles where id = $1)::int + (select count(*) from auth.users where id = $1)::int n`, [who])).rows[0].n; };
  await as('joe', `insert into public.profiles (first_name, username) values ('Joe', 'joe_a')`); await as('joe', `insert into public.docs (key, value) values ('planner.notes.v1', '[]')`);
  const tm = (await as('joe', `select public.create_team('Ads') as id`)).rows[0].id; await as('joe', `select public.add_to_team($1, $2)`, [tm, U.sue]);
  r = await as('joe', `select public.share_campaign('ac1', $1, $2, '[]')`, [tm, JSON.stringify({ id: 'ac1', name: 'x', color: 'sky', segments: [], destinations: [], start: '2026-01-01', end: '2026-02-01', overrides: {}, leadgen: null, subs: [] })]); check('joe shares', !r.error, r);
  r = await as(null, `select public.delete_account()`); check('a visitor deletes nothing', !!r.error, r);
  await db.query(`update auth.users set last_sign_in_at = now() - interval '1 day' where id = $1`, [U.joe]);
  r = await as('joe', `select public.delete_account()`); check('signed in long ago: the password first', /password/.test(r.error) && await left(U.joe) > 3, r);
  await db.query(`update auth.users set last_sign_in_at = now() where id = any($1)`, [[U.joe, U.sue]]);
  r = await as('boss', `select public.delete_account()`); check('the only admin with others there cannot', /only admin/.test(r.error) && await left(U.boss) > 0, r);
  r = await as('joe', `select public.delete_account()`); check('joe\'s account goes, all of it', !r.error && await left(U.joe) === 0, r);
  r = (await db.query(`select owner from public.shared_campaigns where id = 'ac1'`)).rows; check('what he shared stays, with sue', r[0]?.owner === U.sue, r);
  await as('boss', `select public.remove_member($1)`, [U.boss]); r = await as('sue', `select public.delete_account()`); check('sue goes', !r.error, r);
  r = (await db.query(`select owner from public.shared_campaigns where id = 'ac1'`)).rows; check('then with the admin', r[0]?.owner === U.boss, r);
  r = await as('boss', `select public.delete_account()`); check('the last one, with shared campaigns: goes too', !r.error && await left(U.boss) === 0, r);
  r = (await db.query(`select (select count(*) from public.companies where id = $1)::int + (select count(*) from public.shared_campaigns where company_id = $1)::int + (select count(*) from public.teams where company_id = $1)::int n`, [ac])).rows; check('and the company with them', r[0].n === 0, r);
  await user('solo', 'solo@gmail.com'); r = await as('solo', `select public.delete_account()`); check('somebody without a company', !r.error && await left(U.solo) === 0, r);
}

// ---------- shared campaigns ----------
Object.assign(U, { mia: '11111111-0000-0000-0000-000000000007', leo: '11111111-0000-0000-0000-000000000008', ann2: '11111111-0000-0000-0000-000000000009' });
await db.exec(`insert into auth.users (id, email, email_confirmed_at) values ('${U.mia}', 'mia@glowco.com', now()), ('${U.leo}', 'leo@glowco.com', now()), ('${U.ann2}', 'ann2@glowco.com', now())`);
const root = async (sql, params) => (await db.query(sql, params)).rows; // (the database's owner: sees everything)
const J = JSON.stringify, one = r => r.rows?.[0], pick = r => Object.values(one(r) || {})[0];
const save = async (who, camps = [], tasks = [], gone = []) => { const r = await as(who, `select public.save_shared($1, $2, $3) as r`, [J(camps), J(tasks), J(gone)]); return r.error ? r : one(r).r; };
const good = x => ({ name: 'x', color: 'sky', segments: [], destinations: [], start: '2026-01-01', end: '2026-02-01', overrides: {}, leadgen: null, subs: [], ...x });
const share = (who, id, team, data = good({ id, name: id }), tasks = []) => as(who, `select public.share_campaign($1, $2, $3, $4)`, [id, team, J(data), J(tasks)]);
const call = (who, fn, ...a) => as(who, `select public.${fn}(${a.map((_, i) => '$' + (i + 1)).join(', ')}) as r`, a);
const sees = async who => (await as(who, `select id from public.shared_campaigns order by id`)).rows?.map(x => x.id).join();
const task = async id => (await root(`select to_jsonb(t) as t from public.shared_tasks t where id = $1`, [id]))[0]?.t;
const camp = async id => (await root(`select to_jsonb(t) as t from public.shared_campaigns t where id = $1`, [id]))[0]?.t;
const shape = x => J([x.camps?.length, x.tasks?.length, x.gone?.length, x.stale?.camps.length, x.stale?.tasks.length, x.stale?.gone.length, x.denied?.length]);

const glow = pick(await call('anna', 'create_company', 'Glow Co', true)); // anna: company admin, not in the team
for (const k of ['kat', 'mia', 'leo', 'ann2']) await call(k, 'join_company', null);
const link = (await root(`select invite_code from public.companies where id = $1`, [glow]))[0].invite_code;
await call('bob', 'join_company', link); // bob: pending
const T1 = pick(await call('kat', 'create_team', 'Marketing')), T2 = pick(await call('leo', 'create_team', 'Finance'));
await call('kat', 'add_to_team', T1, U.mia);
const zt = pick(await call('zed', 'create_team', 'Zed team'));

// the tables are read-only and closed to visitors
for (const t of ['catalog', 'shared_campaigns', 'shared_tasks']) {
  for (const p of ['insert', 'update', 'delete', 'truncate']) {
    r = await root(`select has_table_privilege('authenticated', 'public.${t}', '${p}') as x`);
    check(`${t}: the app cannot ${p}`, r[0].x === false, r);
  }
  r = await as(null, `select * from public.${t}`);
  check(`${t}: visitors see nothing`, /permission denied/.test(r.error), r);
  r = await root(`select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = $1`, [t]);
  check(`${t}: live updates on`, r.length === 1, r);
}
r = await root(`select p.proname as f, has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as app
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname ~ 'shar|catalog|hand_over' order by 1`);
check('visitors can call none of the new functions', r.every(x => !x.anon), r);
check('the app can call only the ones meant for it', r.filter(x => x.app).map(x => x.f).join() ===
  'add_catalog,can_see_shared,delete_shared,hand_over,my_shared,save_shared,share_campaign,unshare_campaign', r);
r = await root(`select proname from pg_proc p where pronamespace = 'public'::regnamespace and prosecdef and not coalesce('search_path=""' = any (proconfig), false)`);
check('every definer function has an empty search_path', r.length === 0, r);

// catalog
r = await as('kat', `select * from public.add_catalog('seg', ' US ', 'United States', 'x', null)`);
const us = one(r);
check('a market goes to the catalog', us?.code === 'US' && us.company_id === glow && us.created_by === U.kat && us.color === '', r);
r = await as('mia', `select * from public.add_catalog('seg', 'us', 'Other name', '', '')`);
check('the same code in other letters gives the same row', one(r)?.id === us.id && one(r).name === 'United States', r);
const seph = one(await as('mia', `select * from public.add_catalog('dest', '', 'Sephora', null, '#000000')`));
r = await as('kat', `select * from public.add_catalog('dest', null, ' sephora', null, '#ffffff')`);
check('a destination is matched by its name', one(r)?.id === seph.id && seph.color === '#000000', r);
r = await as('kat', `select * from public.add_catalog('dest', 'US', 'US', null, null)`);
check('a market and a destination may have the same name', one(r)?.id && one(r).id !== us.id, r);
r = await as('zed', `select * from public.add_catalog('seg', 'US', 'United States', '', '')`);
check('another company has its own list', one(r)?.company_id && one(r).company_id !== glow, r);
r = await as('zed', `select * from public.catalog where company_id = $1`, [glow]);
check('an outsider does not see our catalog', r.rows.length === 0, r);
r = await as('leo', `select * from public.catalog`);
check('a colleague sees all of it', r.rows.length === 3, r);
r = await as('bob', `select * from public.catalog`);
check('pending bob sees no catalog', r.rows.length === 0, r);
r = await as('bob', `select public.add_catalog('seg', 'FR', 'France', '', '')`);
check('pending bob cannot add to it', /Join a company/.test(r.error), r);
for (const [k, c, n, f] of [['seg', ' ', 'x', ''], ['dest', 'x', null, ''], [null, 'x', 'x', ''], ['zzz', 'x', 'x', ''], ['seg', 'x'.repeat(41), '', ''], ['seg', 'x', 'x'.repeat(61), ''], ['seg', 'x', '', 'x'.repeat(41)]]) {
  r = await call('kat', 'add_catalog', k, c, n, f, '');
  check(`catalog refuses ${k} "${String(c).slice(0, 5)}" "${String(n).slice(0, 5)}"`, !!r.error, r);
}

// sharing
await as('kat', `insert into public.campaigns (id, pos, data) values ('c1', 0, '{"id":"c1"}'), ('own', 1, '{"id":"own"}')`);
await as('kat', `insert into public.tasks (id, campaign_id, data) values ('t1', 'c1', '{"id":"t1"}'), ('t2', 'c1', '{"id":"t2"}'), ('late', 'c1', '{"id":"late","text":"other computer"}'), ('g1', 'general', '{"id":"g1"}')`);
await as('mia', `insert into public.campaigns (id, data) values ('c1', '{"id":"c1","name":"mia"}')`);
r = await share('kat', 'c1', T2);
check('cannot share with a team I am not in', /aren't in that team/.test(r.error), r);
r = await share('anna', 'x', T1);
check('not even a company admin', /aren't in that team/.test(r.error), r);
r = await share('zed', 'x', T1);
check('an outsider cannot share into our team', /aren't in that team/.test(r.error), r);
r = await share('kat', 'x', zt);
check('nor we into theirs', /aren't in that team/.test(r.error), r);
r = await share('kat', 'x', null);
check('no team: refused', /aren't in that team/.test(r.error), r);
r = await share('bob', 'x', T1);
check('pending bob cannot share', /Join a company/.test(r.error), r);
r = await share(null, 'x', T1);
check('a visitor cannot share', /permission denied/.test(r.error), r);
for (const [name, id, data, tasks] of [['General', 'general', good(), []], ['no id', null, good(), []], ['an empty id', '', good(), []], ['a long id', 'x'.repeat(101), good(), []], ['an id with a tag', '<b>', good(), []], ['an id with a line end', 'x\n', good(), []], ['data that is a list', 'x', [], []],
  ['data that is null', 'x', null, []], ['tasks that are an object', 'x', good(), {}], ['a task without id', 'x', good(), [{ data: {} }]], ['a task that is a number', 'x', good(), [5]], ['a task with text for data', 'x', good(), [{ id: 'q', data: 'a' }]],
  ['a huge campaign', 'x', good({ a: 'x'.repeat(500001) }), []], ['2001 tasks', 'x', good(), Array.from({ length: 2001 }, (_, i) => ({ id: 'q' + i, data: {} }))]]) {
  r = await share('kat', id, T1, data, tasks);
  check(`refuses to share ${name}`, /can't be shared|too many tasks/.test(r.error), r);
}
check('and a refused one leaves nothing behind', (await root(`select 1 from public.shared_campaigns`)).length === 0 && (await root(`select 1 from public.shared_tasks`)).length === 0);
r = await share('kat', 'c1', T1, good({ id: 'forged', name: 'Spring', tasks: [1], parked: true, compact: true, shared: { owner: U.zed }, cat: true, segments: [us.id] }),
  [{ id: 't1', pos: 4, data: { id: 'zz', text: 'one', who: U.mia, by: U.zed, at: 'x' }, created_by: U.zed }, { id: 't2', data: { text: 'two', who: U.leo } }]);
check('katya shares her campaign', !r.error, r);
let c = await camp('c1'), t = await task('t1');
check('she is the owner, in her company', c.owner === U.kat && c.company_id === glow && c.team_id === T1 && c.updated_by === U.kat, c);
check('its data has no tasks, personal bits or false id', J(Object.keys(c.data).sort()) === '["color","destinations","end","id","leadgen","name","overrides","segments","start","subs"]' && c.data.id === 'c1', c);
check('tasks are hers, author not forged', t.created_by === U.kat && t.pos === 4 && J(Object.keys(t.data).sort()) === '["id","text","who"]' && t.data.id === 't1' && t.data.who === U.mia, t);
t = await task('t2');
check('someone outside the team is not assigned', t.data.who === null && t.pos === 1, t);
check('a task only the cloud knew comes along', (await task('late'))?.data.text === 'other computer');
r = await as('kat', `select id from public.campaigns union all select id from public.tasks order by 1`);
check('her own rows of it are gone, the rest stays', r.rows.map(x => x.id).join() === 'g1,own', r);
check('mia\'s own campaign with the same id is untouched', (await root(`select data from public.campaigns where user_id = $1`, [U.mia]))[0]?.data.name === 'mia');
r = await share('mia', 'c1', T1);
check('an id already shared: a clear error', /already shared/.test(r.error), r);
r = await share('mia', 'cm', T1, good(), [{ id: 't1', data: { text: 'twin' } }, { id: 'm1', data: {} }, { id: 'm1', data: {} }]);
r = await root(`select id, data from public.shared_tasks where campaign_id = 'cm'`);
check('a task id taken elsewhere gets a new one', r.length === 3 && r.every(x => x.id === x.data.id) && (await task('t1')).campaign_id === 'c1', r);

// who sees it
check('the team sees it', await sees('kat') === 'c1,cm' && await sees('mia') === 'c1,cm');
for (const k of ['anna', 'leo', 'bob', 'zed', 'gm']) {
  const s = await sees(k), ts = await as(k, `select id from public.shared_tasks`), f = await call(k, 'can_see_shared', 'c1');
  check(`${k} does not`, s === '' && ts.rows.length === 0 && pick(f) === false, [s, ts, f]);
}
check('can_see_shared: yes for mia, no for nothing', pick(await call('mia', 'can_see_shared', 'c1')) === true && pick(await call('mia', 'can_see_shared', null)) === false);

// saving
c = await camp('c1'); t = await task('t1');
r = await save('mia', [{ id: 'c1', at: c.updated_at, data: good({ name: 'Spring 2', owner: U.mia, parked: true }), owner: U.mia, team_id: T2, company_id: 'x' }],
  [{ id: 't1', campaign_id: 'c1', pos: 7, at: t.updated_at, data: { text: 'one!', who: U.kat }, created_by: U.mia, created_at: '2001-01-01' }, { id: 'n1', campaign_id: 'c1', pos: 0, at: null, data: { text: 'new', who: 'nobody' }, created_by: U.kat }]);
check('mia edits the campaign and a task, adds one', shape(r) === '[1,2,0,0,0,0,0]', r);
let c2 = await camp('c1'), t2 = await task('t1');
check('the answer has the rows as they are now', J(r.camps[0]) === J(c2) && r.tasks.some(x => J(x) === J(t2)), r);
check('owner, team and company do not change by saving', c2.owner === U.kat && c2.team_id === T1 && c2.company_id === glow && c2.updated_by === U.mia && c2.data.name === 'Spring 2' && !('parked' in c2.data), c2);
check('nor who added a task and when', t2.created_by === U.kat && t2.created_at === t.created_at && t2.updated_by === U.mia && t2.data.who === U.kat && t2.pos === 7, t2);
check('versions move on', c2.updated_at > c.updated_at && t2.updated_at > t.updated_at, [c, c2]);
const n1 = await task('n1');
check('a new task is by whoever adds it, an unknown assignee is dropped', n1.created_by === U.mia && n1.data.who === null, n1);

// two people saving the same row
r = await save('kat', [{ id: 'c1', at: c.updated_at, data: good({ name: 'late' }) }], [{ id: 't1', campaign_id: 'c1', at: t.updated_at, data: { text: 'late' } }, { id: 'n1', campaign_id: 'c1', at: null, data: { text: 'again' } }], [{ id: 'n1', at: t.updated_at }]);
check('an old version is not written and comes back as stale', shape(r) === '[0,0,0,1,2,1,0]' && r.stale.camps[0].data.name === 'Spring 2' && r.stale.tasks.some(x => x.data.text === 'one!'), r);
check('nothing changed there', J(await camp('c1')) === J(c2) && J(await task('t1')) === J(t2) && J(await task('n1')) === J(n1));
r = await save('kat', [{ id: 'c1', at: r.stale.camps[0].updated_at, data: good({ name: 'merged' }) }]);
check('with the new version it goes through', shape(r) === '[1,0,0,0,0,0,0]' && r.camps[0].data.name === 'merged', r);
r = await save('kat', [null, 'rubbish', { a: 1 }, undefined].map(at => ({ id: 'c1', at, data: good() })), [], [{ id: 'n1', at: null }, { id: 'n1' }, { id: 'n1', at: 'rubbish' }]);
check('no version or a senseless one never writes or deletes', shape(r) === '[0,0,0,4,0,3,0]', r);
r = await save('kat', [], [{ id: 't1', campaign_id: 'c1', at: t2.updated_at.replace('+00:00', 'Z'), data: { text: 'z', who: U.kat } }, { id: 't1', campaign_id: 'c1', at: t2.updated_at, data: { text: 'twice' } }]);
check('the same task twice in one call: the second is stale', shape(r) === '[0,1,0,0,1,0,0]' && r.tasks[0].data.text === 'z', r);
await root(`alter table public.shared_tasks disable trigger touch`);
await root(`update public.shared_tasks set updated_at = '2100-01-01' where id = 'n1'`);
await root(`alter table public.shared_tasks enable trigger touch`);
r = await save('kat', [], [{ id: 'n1', campaign_id: 'c1', at: '2100-01-01T00:00:00Z', data: { text: 'later' } }]);
check('a version never goes back, whatever the clock says', r.tasks?.[0]?.updated_at > '2100-01-01T00:00:00', r);

// a deleted task
t = await task('t2');
r = await save('mia', [], [], [{ id: 't2', at: t.updated_at }, { id: 'never', at: null }]);
check('mia deletes a task; one that is not there counts as gone', shape(r) === '[0,0,2,0,0,0,0]' && !(await task('t2')), r);
r = await save('kat', [], [{ id: 't2', campaign_id: 'c1', at: t.updated_at, data: { text: 'edited' } }]);
check('an edit beats a delete', shape(r) === '[0,1,0,0,0,0,0]' && r.tasks[0].created_by === U.kat, r);
r = await save('kat', [], [{ id: 'both', campaign_id: 'c1', at: null, data: {} }], [{ id: 'both', at: null }]);
check('added and deleted in one call: the task stays', shape(r) === '[0,1,0,0,0,1,0]', r);

// what I may not touch
await call('leo', 'add_to_team', T2, U.mia);
await share('leo', 'c2', T2, good({ name: 'Finance' }), [{ id: 'f1', data: { text: 'secret', who: U.leo } }]);
const f1 = await task('f1'), fc = await camp('c2');
r = await save('kat', [{ id: 'c2', at: fc.updated_at, data: good() }, { id: 'nope', at: null, data: good() }],
  [{ id: 'f1', campaign_id: 'c1', at: f1.updated_at, data: {} }, { id: 'a1', campaign_id: 'c2', at: null, data: {} }, { id: 'a2', campaign_id: 'nope', at: null, data: {} }, { id: 'a3', campaign_id: null, at: null, data: {} },
    { id: 't1', campaign_id: 'c2', at: (await task('t1')).updated_at, data: {} }, { id: 'a4', campaign_id: 'c1', at: null, data: { text: 'fine' } }], [{ id: 'f1', at: f1.updated_at }]);
check('a hidden campaign and one that does not exist look the same, the rest goes on', shape(r) === '[0,1,1,0,0,0,7]' && r.denied.sort().join() === 'a1,a2,a3,c2,f1,nope,t1' && r.gone[0] === 'f1', r);
check('nothing of the hidden one is told', !J(r).includes('secret') && !J(r).includes(T2) && !J(r).includes(U.leo), r);
check('and nothing of it changed', J(await task('f1')) === J(f1) && J(await camp('c2')) === J(fc));
for (const k of ['anna', 'bob', 'zed', 'gm']) {
  c = await camp('c1'); t = await task('t1');
  r = await save(k, [{ id: 'c1', at: c.updated_at, data: good({ name: 'hacked' }) }], [{ id: 't1', campaign_id: 'c1', at: t.updated_at, data: {} }, { id: 'h1', campaign_id: 'c1', at: null, data: {} }], [{ id: 't1', at: t.updated_at }]);
  check(`${k} can change nothing`, shape(r) === '[0,0,1,0,0,0,3]' && J(await camp('c1')) === J(c) && J(await task('t1')) === J(t) && !(await task('h1')), r);
  for (const [fn, ...a] of [['unshare_campaign', 'c1'], ['delete_shared', 'c1'], ['hand_over', 'c1', U.mia]]) {
    r = await call(k, fn, ...a); const no = await call(k, fn, 'nope', ...a.slice(1));
    check(`${k}: ${fn} answers the same as for nothing`, /isn't shared with you/.test(r.error) && r.error === no.error, [r, no]);
  }
}
r = await as(null, `select public.save_shared('[]', '[]', '[]')`);
check('visitors cannot save', /permission denied/.test(r.error), r);

// odd input
for (const [name, ...a] of [['an object for a list', {}, [], []], ['text for a list', [], 'x', []], ['a number in the list', [], [5], []], ['a null in the list', [], [], [null]], ['a row without id', [{ data: {} }], [], []], ['an id that is a number', [], [{ id: 5, campaign_id: 'c1', data: {} }], []],
  ['2001 rows', Array.from({ length: 1001 }, () => ({ id: 'c1' })), [], Array.from({ length: 1000 }, () => ({ id: 'c1' }))]]) {
  r = await save('kat', ...a);
  check(`save refuses ${name}`, /can't be read|Too many/.test(r.error), r);
}
r = await as('kat', `select public.save_shared(null, 'null', null) as r`);
check('nothing to save is fine', shape(one(r)?.r || {}) === '[0,0,0,0,0,0,0]', r);
c = await camp('c1');
r = await save('kat', [{ id: 'c1', at: c.updated_at, data: [] }, { id: 'c1', at: c.updated_at }, { id: 'c1', at: c.updated_at, data: good({ a: 'x'.repeat(500001) }) }], [{ id: '', campaign_id: 'c1', data: {} }, { id: 'x'.repeat(101), campaign_id: 'c1', data: {} }, { id: 'o1', campaign_id: 'c1', data: 'text' }, { id: 'o2', campaign_id: { a: 1 }, data: {} }]);
check('data that is no object, too big, ids too long or empty: denied', shape(r) === '[0,0,0,0,0,0,7]', r);
r = await save('kat', [], [{ id: 'p1', campaign_id: 'c1', pos: 1e300, data: {} }, { id: 'p2', campaign_id: 'c1', pos: 'x', data: {} }, { id: 'p3', campaign_id: 'c1', pos: 1.6, data: { who: { a: 1 } } }]);
check('odd places in the list do no harm', r.tasks?.map(x => x.pos).join() === '2147483647,0,2' && r.tasks[2].data.who === null, r);
let ms = Date.now();
r = await save('kat', [], Array.from({ length: 2000 }, (_, i) => ({ id: 'big' + i, campaign_id: 'c1', pos: i, at: null, data: { text: 'x'.repeat(500), who: U.mia } })));
ms = Date.now() - ms;
check(`2000 tasks at once (${ms} ms)`, r.tasks?.length === 2000 && ms < 8000, ms);
await root(`delete from public.shared_tasks where id like 'big%'`);

// the assignee
r = await save('kat', [], [{ id: 'w', campaign_id: 'c1', at: null, data: { who: U.mia } }]);
await call('kat', 'remove_from_team', T1, U.mia);
r = await save('kat', [], [{ id: 'w', campaign_id: 'c1', at: r.tasks[0].updated_at, data: { text: 'x', who: U.mia } }]);
check('someone who left stays on a task that is edited', r.tasks?.[0]?.data.who === U.mia, r);
r = await save('kat', [], [{ id: 'w', campaign_id: 'c1', at: r.tasks[0].updated_at, data: { who: U.zed } }, { id: 'w2', campaign_id: 'c1', at: null, data: { who: U.mia } }]);
check('but cannot be assigned anew, nor can a stranger', r.tasks?.every(x => x.data.who === null) && r.tasks.length === 2, r);
check('mia, out of the team, sees only the campaign she owns and Finance', await sees('mia') === 'c2,cm', await sees('mia'));
r = await save('kat', [], [{ id: 'cmw', campaign_id: 'cm', at: null, data: { who: U.mia } }]);
check('an owner outside the team can still be assigned', r.tasks?.[0]?.data.who === U.mia, r);

// a task moves between campaigns
await call('kat', 'add_to_team', T1, U.mia);
r = await save('mia', [], [{ id: 'mv', campaign_id: 'c1', pos: 3, at: null, data: { who: U.kat } }]);
const mv = r.tasks[0];
r = await save('mia', [], [{ id: 'mv', campaign_id: 'c2', at: mv.updated_at, data: { who: U.kat } }]);
check('mia (in both teams) moves a task: same author and age, assignee not there is dropped', shape(r) === '[0,1,0,0,0,0,0]' && r.tasks[0].campaign_id === 'c2' && r.tasks[0].created_at === mv.created_at
  && r.tasks[0].created_by === U.mia && r.tasks[0].updated_at > mv.updated_at && r.tasks[0].data.who === null && r.tasks[0].pos === 3, r);
r = await save('kat', [], [{ id: 'mv', campaign_id: 'c1', at: mv.updated_at, data: {} }]);
check('katya, who cannot see it there, does not get it back', shape(r) === '[0,0,0,0,0,0,1]' && (await task('mv')).campaign_id === 'c2', r);

// owner and admins
for (const [fn, ...a] of [['unshare_campaign', 'c1'], ['delete_shared', 'c1'], ['hand_over', 'c1', U.mia]]) {
  r = await call('mia', fn, ...a);
  check(`mia (just in the team) cannot ${fn}`, /Only its owner/.test(r.error), r);
}
await call('kat', 'set_team_admin', T1, U.mia, true);
r = await call('mia', 'delete_shared', 'c1');
check('a team admin cannot either', /Only its owner/.test(r.error), r);
await call('kat', 'set_team_admin', T1, U.mia, false);
for (const w of [U.leo, U.zed, U.bob, null]) { r = await call('kat', 'hand_over', 'c1', w); check('not to someone outside the audience', /aren't in the team/.test(r.error), r); }
c = await camp('c1');
r = await call('kat', 'hand_over', 'c1', U.mia); c2 = await camp('c1');
check('katya hands it over to mia', !r.error && c2.owner === U.mia && c2.updated_at > c.updated_at, r);
r = await call('kat', 'hand_over', 'c1', U.kat);
check('and is not its owner any more', /Only its owner/.test(r.error), r);
await call('anna', 'add_to_team', T1, U.anna);
r = await call('anna', 'hand_over', 'c1', U.kat);
check('a company admin in the team can', !r.error && (await camp('c1')).owner === U.kat, r);

// a team with campaigns can't go
r = await call('kat', 'delete_team', T1);
check('a team with shared campaigns cannot be deleted', r.error === 'Stop sharing its campaigns first.', r);
try { await root(`delete from public.teams where id = $1`, [T1]); r = 'deleted'; } catch (e) { r = e.message; }
check('not even past the functions', /violates foreign key/.test(r), r);

// stop sharing
await as('kat', `insert into public.campaigns (id, pos, data) values ('c1', 5, '{"name":"mine"}') on conflict do nothing`);
await as('kat', `insert into public.tasks (id, campaign_id, data) values ('t1', 'general', '{"text":"in General"}')`);
const n = (await root(`select count(*)::int n from public.shared_tasks where campaign_id = 'c1'`))[0].n;
r = await call('anna', 'unshare_campaign', 'c1');
check('an admin in the team stops sharing', !r.error && !(await camp('c1')) && !(await task('t1')), r);
r = await root(`select * from public.campaigns where user_id = $1 and data ? 'cat'`, [U.kat]);
check('it goes back to its owner, marked, not over a campaign of the same id', r.length === 1 && r[0].id !== 'c1' && r[0].data.id === r[0].id && r[0].data.cat === true && r[0].pos === 6
  && (await root(`select data from public.campaigns where user_id = $1 and id = 'c1'`, [U.kat]))[0].data.name === 'mine', r);
r = await root(`select * from public.tasks where user_id = $1 and campaign_id = $2`, [U.kat, r[0].id]);
check('with all its tasks', r.length === n && r.every(x => x.data.id === x.id), [n, r.length]);
check('a task of hers with the same id is not written over', (await root(`select data from public.tasks where user_id = $1 and id = 't1'`, [U.kat]))[0].data.text === 'in General');
check('the admin got nothing', (await root(`select 1 from public.campaigns where user_id = $1`, [U.anna])).length === 0);
r = await call('mia', 'unshare_campaign', 'cm');
r = await as('mia', `select id, data from public.campaigns order by id`);
check('an owner stops sharing: same id again', r.rows.map(x => x.id).join() === 'c1,cm' && r.rows[1].data.cat === true, r);
await share('kat', 'nob', T1, good(), [{ id: 'nob1', data: {} }]);
await root(`update public.shared_campaigns set owner = null where id = 'nob'`);
r = await call('mia', 'unshare_campaign', 'nob');
check('without an owner, someone in the team still cannot', /Only its owner/.test(r.error), r);
r = await call('anna', 'unshare_campaign', 'nob');
check('an admin takes it', !r.error && (await root(`select 1 from public.campaigns where user_id = $1 and id = 'nob'`, [U.anna])).length === 1, r);
await share('kat', 'del', T1, good(), [{ id: 'del1', data: {} }]);
r = await call('kat', 'delete_shared', 'del');
check('the owner deletes one, with its tasks', !r.error && !(await camp('del')) && !(await task('del1')), r);

// what a row may hold: it is drawn on other people's pages
const BAD = '"><img src=x onerror=alert(1)>', uuid = crypto.randomUUID(), D = '2026-03-04';
const badCamps = { 'no name': { name: undefined }, 'a name that is a number': { name: 5 }, 'colour with a style': { color: 'red;background:url(x)' }, 'colour with markup': { color: '#e4572e' + BAD }, 'colour null': { color: null }, 'short hex': { color: '#fff' },
  'segments null': { segments: null }, 'segments missing': { segments: undefined }, 'segments text': { segments: 'us' }, 'a market with markup': { segments: [BAD] }, 'a market that is a number': { segments: [5] }, 'a market null': { segments: [null] },
  'destinations null': { destinations: null }, 'a destination with markup': { destinations: [BAD] }, 'start missing': { start: undefined }, 'start a number': { start: 5 }, 'end with markup': { end: D + BAD }, 'end with a line end': { end: D + '\n' },
  'overrides a list': { overrides: [] }, 'an override key with markup': { overrides: { [BAD]: { start: D, end: D } } }, 'an override null': { overrides: { us: null } }, 'an override without end': { overrides: { us: { start: D } } }, 'an override with markup': { overrides: { us: { start: D, end: BAD } } },
  'leadgen true': { leadgen: true }, 'leadgen without segments': { leadgen: { start: D, end: D } }, 'leadgen with a bad date': { leadgen: { segments: [], start: D, end: 'x' } }, 'leadgen with bad overrides': { leadgen: { segments: [], start: D, end: D, overrides: { us: 5 } } },
  'subs null': { subs: null }, 'subs an object': { subs: {} }, 'a sub null': { subs: [null] }, 'a sub id with markup': { subs: [{ id: BAD, name: 's', segments: [], start: D, end: D }] }, 'a sub without segments': { subs: [{ id: 's', name: 's', start: D, end: D }] }, 'a sub named 5': { subs: [{ id: 's', name: 5, segments: [], start: D, end: D }] } };
const badTasks = { 'text 5': { text: 5 }, 'text null': { text: null }, 'desc a list': { desc: [] }, 'due 5': { due: 5 }, 'due with markup': { due: D + BAD }, 'segments null': { segments: null }, 'a segment with markup': { segments: [BAD] }, 'subtasks null': { subtasks: null }, 'subtasks an object': { subtasks: {} },
  'a subtask null': { subtasks: [null] }, 'a subtask id with markup': { subtasks: [{ id: BAD, text: 'x' }] }, 'a subtask without text': { subtasks: [{ id: 's' }] }, 'a subtask text 5': { subtasks: [{ id: 's', text: 5 }] }, 'sub with markup': { sub: BAD }, 'sub 5': { sub: 5 },
  'done text': { done: 'yes' }, 'urgent an object': { urgent: {} }, 'createdAt text': { createdAt: BAD }, 'doneAt a list': { doneAt: [] }, 'doneBy with markup': { doneBy: BAD } };
await share('kat', 'fit', T1, undefined, [{ id: 'fit1', data: { text: 'a' } }]);
c = await camp('fit'); t = await task('fit1');
for (const [name, x] of Object.entries(badCamps)) {
  r = await share('kat', 'badc', T1, good(x)); const s = await save('kat', [{ id: 'fit', at: c.updated_at, data: good(x) }]);
  check(`campaign refused: ${name}`, /can't be shared/.test(r.error) && shape(s) === '[0,0,0,0,0,0,1]', [r, s]);
}
for (const [name, x] of Object.entries(badTasks)) {
  r = await share('kat', 'badc', T1, good(), [{ id: 'badt', data: x }]); const s = await save('kat', [], [{ id: 'fit1', campaign_id: 'fit', at: t.updated_at, data: x }, { id: 'badt', campaign_id: 'fit', at: null, data: x }]);
  check(`task refused: ${name}`, /can't be shared/.test(r.error) && shape(s) === '[0,0,0,0,0,0,2]', [r, s]);
}
r = await save('kat', [], [{ id: BAD, campaign_id: 'fit', at: null, data: {} }, { id: 'a b', campaign_id: 'fit', at: null, data: {} }]);
check('a task id with markup or a space is refused', shape(r) === '[0,0,0,0,0,0,2]', r);
check('none of it got in', J(await camp('fit')) === J(c) && J(await task('fit1')) === J(t) && !(await camp('badc')) && !(await task('badt')));
// everything an honest page makes
const honest = good({ name: 'Mother\'s Day <3 & "more"', color: '#E4572e', segments: ['ca-en', 'market-x7', 'm-3f-9a', us.id], destinations: ['dtc', 'mfx2k1abcdef', seph.id], leadgen: { segments: ['us'], start: D, end: D, overrides: { us: { start: D, end: D } } },
  overrides: { 'ca-en': { start: D, end: '12026-01-01' } }, subs: [{ id: 'mfx2k1abcdeg', name: 'Ünï & co', segments: [], start: D, end: D, overrides: {}, parked: 1, compact: true }], newer: { any: ['thing'] } });
const honestTask = { id: uuid + '-own-own', text: '<b> & "q" 你好', desc: '<b>x</b>', rich: true, done: true, doneAt: 1790000000000, doneBy: U.kat, urgent: false, archived: true, due: '', segments: ['ca-en'], showSegs: true, sub: 'mfx2k1abcdeg', subtasks: [{ id: 'mfx2k1abcdeh', text: '', done: false }], createdAt: 1790000000000, example: true, who: null, newer: 1 };
r = await share('kat', 'mfx2k1abcdei', T1, honest, [{ id: honestTask.id, pos: 1024, data: honestTask }, { id: 'old', data: { text: 'from long ago', sub: '', due: null, desc: null } }]);
check('an honest campaign with everything in it is shared', !r.error, r);
const { newer, ...kept } = (await camp('mfx2k1abcdei')).data;
check('word for word, with fields only newer pages know', J(newer) === J(honest.newer) && kept.name === honest.name && J(kept.subs[0].name) === J(honest.subs[0].name) && (await task(honestTask.id)).data.text === honestTask.text, kept);
for (const color of ['lavender', 'sky', 'mint', 'peach', 'rose', 'butter', '#0c8a80']) {
  r = await save('kat', [{ id: 'mfx2k1abcdei', at: (await camp('mfx2k1abcdei')).updated_at, data: { ...honest, color } }]);
  check(`colour ${color} is fine`, r.camps?.length === 1, r);
}
await call('kat', 'delete_shared', 'fit'); await call('kat', 'delete_shared', 'mfx2k1abcdei');
r = one(await as('kat', `select * from public.add_catalog('seg', $1, $2, $3, '')`, ['<B>"&\n1', 'A & <b>', '🏴\u{e0067}\u{e0062}\u{e007f}<img>\t']));
check('a catalog code and flag lose < > " & and control characters, the name stays', r?.code === 'B1' && r.flag === '🏴\u{e0067}\u{e0062}\u{e007f}img' && r.name === 'A & <b>', r);
r = one(await as('mia', `select * from public.add_catalog('seg', 'b&1', '', '👩‍🚀🇨🇦', '')`));
check('and a twin is still found', r?.code === 'B1', r);
r = one(await as('mia', `select * from public.add_catalog('seg', 'CA·EN', 'Canada · English', '👩‍🚀🇨🇦', '#0C8a80')`));
check('the default codes, flags and colours stay as they are', r?.code === 'CA·EN' && r.flag === '👩‍🚀🇨🇦' && r.color === '#0C8a80', r);
r = await call('mia', 'add_catalog', 'seg', '<&>', 'x', '', '');
check('a code of nothing else is refused', /needs a code/.test(r.error), r);
for (const x of ['red', '#fff', '#12345g', '#123456;', BAD, '#123456\n']) { r = await call('mia', 'add_catalog', 'dest', '', 'Colour ' + x.length, '', x); check(`catalog colour ${J(x)} refused`, /colour/.test(r.error), r); }

// faces
const face = (who, col, v) => as(who, `update public.profiles set ${col} = $1 where id = $2 returning 1`, [v, U[who]]);
for (const v of ['data:image/jpeg;base64,/9j/4AAQ+/==', 'data:image/png;base64,iVBO', 'data:image/webp;base64,UklG', null]) { r = await face('kat', 'avatar', v); check(`photo ${v} is fine`, r.rows?.length === 1, r); }
for (const v of ['https://evil.example/x.png', 'data:image/svg+xml;base64,PHN2', 'data:image/png;base64,iVBO") url(x', 'data:image/png;base64,iVBO\n', '', 'data:text/html;base64,PHN2']) { r = await face('kat', 'avatar', v); check(`photo ${J(v)} is refused`, /avatar_shape/.test(r.error), r); }
for (const v of ['#7b5cd6', '#7B5CD6', null]) { r = await face('kat', 'color', v); check(`colour ${v} is fine`, r.rows?.length === 1, r); }
for (const v of ['red', '#fff', '#7b5cd6;x', '']) { r = await face('kat', 'color', v); check(`colour ${J(v)} is refused`, /color_shape/.test(r.error), r); }

// changed on another computer while it is being shared
const share5 = (seen, id = 's5') => as('kat', `select public.share_campaign($1, $2, $3, $4, $5)`, [id, T1, J(good()), J([{ id: 's5t', data: { text: 'here' } }]), seen]);
await as('kat', `insert into public.campaigns (id, data) values ('s5', '{}')`);
await as('kat', `insert into public.tasks (id, campaign_id, data) values ('s5t', 's5', '{}'), ('s5u', 's5', '{}')`);
const newest = async () => (await root(`select to_jsonb(max(u)) #>> '{}' as m from (select updated_at u from public.campaigns where user_id = $1 and id = 's5' union all select updated_at from public.tasks where user_id = $1 and id like 's5%') x`, [U.kat]))[0].m;
const code5 = async seen => { try { await db.exec(`select set_config('request.uid', '${U.kat}', false)`); await db.query(`select public.share_campaign('s5', $1, $2, '[{"id":"s5t","data":{}}]', $3)`, [T1, J(good()), seen]); return 'shared'; } catch (e) { return [e.code, e.message].join(); } };
for (const [what, sql] of [['the campaign', `update public.campaigns set updated_at = now() where user_id = '${U.kat}' and id = 's5'`], ['a task', `update public.tasks set data = '{"text":"there"}' where user_id = '${U.kat}' and id = 's5t'`],
  ['a task this page has not seen', `update public.tasks set data = '{"text":"there"}' where user_id = '${U.kat}' and id = 's5u'`], ['a task that is in General there', `update public.tasks set campaign_id = 'general' where user_id = '${U.kat}' and id = 's5t'`]]) {
  const seen = await newest(); await new Promise(f => setTimeout(f, 5)); await root(sql);
  r = await code5(seen);
  check(`${what} changed meanwhile: not shared, P0409`, r === 'P0409,It just changed on another computer. Try again.' && !(await camp('s5')) && (await root(`select 1 from public.tasks where user_id = $1 and id like 's5%'`, [U.kat])).length === 2, r);
}
r = await share5(await newest());
check('with the newest it knows it goes through', !r.error && (await task('s5t')).data.text === 'here' && !!(await task('s5u')), r);
r = await root(`select count(*)::int n from pg_proc where proname = 'share_campaign'`);
check('there is one share_campaign, not two', r[0].n === 1, r);
await call('kat', 'delete_shared', 's5');

// people leave
await call('kat', 'add_to_team', T1, U.ann2); await call('kat', 'add_to_team', T1, U.leo);
await call('kat', 'set_team_admin', T1, U.ann2, true); await call('kat', 'set_team_admin', T1, U.leo, true);
for (const [i, k] of ['ann2', 'mia', 'leo', 'anna'].entries()) await root(`update public.team_members set created_at = now() + $3 * interval '1 minute' where team_id = $1 and user_id = $2`, [T1, U[k], i]);
await share('kat', 'k1', T1, good(), [{ id: 'k1t', data: { who: U.kat } }]);
r = await call('kat', 'leave_company');
check('the owner leaves: it goes to the team admin who is there longest', !r.error && (await camp('k1')).owner === U.ann2, [r, (await camp('k1')).owner]);
check('katya sees nothing any more, her tasks keep her', await sees('kat') === '' && (await task('k1t')).data.who === U.kat && (await task('k1t')).created_by === U.kat);
r = await save('kat', [], [{ id: 'k1t', campaign_id: 'k1', at: (await task('k1t')).updated_at, data: {} }, { id: 'back', campaign_id: 'k1', at: null, data: {} }]);
check('and changes nothing', shape(r) === '[0,0,0,0,0,0,2]', r);
await call('anna', 'set_team_admin', T1, U.leo, false);
r = await call('anna', 'remove_member', U.ann2);
check('the new owner is removed, no team admin left: whoever is in the team longest', !r.error && (await camp('k1')).owner === U.mia, await camp('k1'));
for (const k of ['anna', 'leo', 'mia']) await call('anna', 'remove_from_team', T1, U[k]);
check('an owner out of the team still has it, an admin outside the team does not see it', await sees('mia') === 'c2,k1' && await sees('anna') === '', [await sees('mia'), await sees('anna')]);
r = await call('anna', 'remove_member', U.mia);
check('nobody in the team: it goes to a company admin', !r.error && (await camp('k1')).owner === U.anna && await sees('anna') === 'k1', r);
await root(`delete from auth.users where id = $1`, [U.leo]);
check('an account is deleted: its campaign is passed on, its tasks stay', (await camp('c2')).owner === U.anna && (await task('f1')).created_by === null, await camp('c2'));
r = await call('anna', 'approve_member', U.bob);
r = await call('anna', 'set_admin', U.bob, true); r = await call('anna', 'leave_company');
check('an admin leaves, the other admin takes over', !r.error && await sees('bob') === 'c2,k1', r);
r = await call('bob', 'leave_company');
check('the last one cannot leave while campaigns are shared', r.error === 'Stop sharing its campaigns first.' && await sees('bob') === 'c2,k1', r);
await call('bob', 'unshare_campaign', 'k1');
r = await call('bob', 'delete_team', T1);
check('a team without campaigns can be deleted', !r.error, r);
await call('gm', 'join_company', link);
r = await call('gm', 'leave_company');
check('somebody pending can still take back their request', !r.error && (await root(`select 1 from public.members where user_id = $1`, [U.gm])).length === 0, r);
await root(`delete from public.companies where id = $1`, [glow]);
check('a deleted company takes its catalog and campaigns with it', (await root(`select 1 from public.catalog where company_id = $1`, [glow])).length === 0 && !(await camp('c2')) && !(await task('f1')));
await share('zed', 'z1', zt, good(), []);
await call('zed', 'delete_shared', 'z1');
r = await call('zed', 'leave_company');
check('the last one leaves once nothing is shared', !r.error && (await root(`select 1 from public.companies`)).length === 0, r);
// ---------- notices ----------
await root(`delete from public.notices`);
const NAME = id => Object.keys(U).find(k => U[k] === id) || id;
const told = async who => (await as(who, `select * from public.notices order by at`)).rows.map(n => [n.kind, n.ref.length > 30 ? NAME(n.ref) : n.ref, NAME(n.actor), n.was, n.seen].filter(x => x !== null && x !== false).join(' ')).join(', ');
const hush = async (...l) => { for (const w of l) await as(w, `select public.read_notices(clock_timestamp(), (select array_agg(kind || ' ' || ref) from public.notices))`); };
const put = async (who, id, data, more = {}) => { const t = await task(id); return save(who, [], [{ id, campaign_id: 'n1', pos: 0, at: t?.updated_at ?? null, data: { ...t?.data, ...data }, ...more }]); };
await call('anna', 'create_company', 'Glow Co', true);
for (const k of ['kat', 'mia', 'ann2']) await call(k, 'join_company', null);
check('joining by the domain tells nobody', !(await root(`select 1 from public.notices`)).length);
const link2 = (await as('anna', `select invite_code from public.companies`)).rows[0].invite_code;
await call('anna', 'set_admin', U.ann2, true);
await call('bob', 'join_company', link2);
check('a request to join: every admin hears of it, nobody else', await told('anna') === 'join bob bob' && await told('ann2') === 'join bob bob' && !await told('kat') && !await told('bob'), await told('anna'));
await call('ann2', 'approve_member', U.bob);
check('one admin answers: gone for the other too', !await told('anna') && !await told('ann2'));
await call('gm', 'join_company', link2); await call('gm', 'leave_company');
check('a request taken back is gone', !await told('anna'));
const N1 = pick(await call('anna', 'create_team', 'Marketing')), N2 = pick(await call('anna', 'create_team', 'Small'));
for (const k of ['kat', 'mia']) await call('anna', 'add_to_team', N1, U[k]);
await call('anna', 'add_to_team', N2, U.kat);
check('added to a team: they are told, I am not', (await told('kat')).split(', ').every(x => /^team .* anna$/.test(x)) && (await told('kat')).split(', ').length === 2 && !await told('anna'), await told('kat'));
await hush('kat', 'mia');
check('seen', (await told('kat')).split(', ').every(x => x.endsWith('true')));
await call('anna', 'add_to_team', N1, U.kat);
check('added twice: no news', (await told('kat')).split(', ').every(x => x.endsWith('true')));
await root(`delete from public.notices`);
await share('anna', 'n1', N1, good({ name: 'S' }), [{ id: 'q1', data: { text: 'a', who: U.kat } }, { id: 'q2', data: { text: 'b' } }]);
check('shared: the team is told, and who has a task in it', await told('kat') === 'shared n1 anna, assigned q1 anna' && await told('mia') === 'shared n1 anna' && !await told('anna') && !await told('bob'), await told('kat'));
await root(`delete from public.notices`);
await put('anna', 'q2', { who: U.kat, due: '2026-03-01' });
check('given a task (with a date at once): one notice', await told('kat') === 'assigned q2 anna', await told('kat'));
await put('mia', 'q2', { due: '2026-03-02' });
check('its date moves before I looked: still one', await told('kat') === 'assigned q2 anna', await told('kat'));
await hush('kat');
await put('mia', 'q2', { text: 'new words' }); await put('mia', 'q2', { urgent: true });
check('words and the rest: silence', await told('kat') === 'assigned q2 anna true', await told('kat'));
await put('mia', 'q2', { due: '2026-03-05' }); await put('anna', 'q2', { due: '2026-03-09' });
check('the date moves twice: one notice, from the date I knew', await told('kat') === 'assigned q2 anna true, due q2 anna 2026-03-02', await told('kat'));
await put('mia', 'q2', { due: '2026-03-02' });
check('and back again: none', await told('kat') === 'assigned q2 anna true', await told('kat'));
await put('mia', 'q2', { due: '2026-03-05' }); await put('kat', 'q2', { due: '2026-03-06' });
check('I move it myself: none', await told('kat') === 'assigned q2 anna true', await told('kat'));
await put('mia', 'q2', { who: U.mia });
check('taken from me: gone; taken for oneself: silence', !await told('kat') && !await told('mia'), await told('kat'));
await put('mia', 'q2', { who: U.kat }); await put('mia', 'q2', { who: null });
check('given and taken back', !await told('kat'));
await put('mia', 'q2', { who: U.kat, done: true });
check('a finished task: silence', !await told('kat'), await told('kat'));
await put('mia', 'q2', { who: U.bob });
check('nobody outside the team is told', !(await root(`select 1 from public.notices where user_id = $1`, [U.bob])).length);
await put('mia', 'q9', { text: 'n', who: U.kat });
check('a new task for me', await told('kat') === 'assigned q9 mia', await told('kat'));
await share('anna', 'n2', N2, good({ name: 'S2' }), []); await hush('kat');
const nb = await told('kat'); r = await put('anna', 'q9', {}, { campaign_id: 'n2' });
check('my task moves to another campaign: silence', !r.error && (await task('q9')).campaign_id === 'n2' && await told('kat') === nb, [r, await told('kat')]);
await root(`delete from public.notices`);
await call('anna', 'hand_over', 'n1', U.kat);
check('handed over', await told('kat') === 'owner n1 anna', await told('kat'));
await call('kat', 'hand_over', 'n1', U.mia);
check('and on: only the last one keeps it', !await told('kat') && await told('mia') === 'owner n1 kat', [await told('kat'), await told('mia')]);
await call('mia', 'leave_company');
check('whoever leaves takes nothing along, the next owner hears of it', !(await root(`select 1 from public.notices where user_id = $1`, [U.mia])).length && await told('anna') === 'owner n1 mia', await told('anna'));
await call('anna', 'hand_over', 'n1', U.kat);
const old = (await root(`select at::text from public.notices where user_id = $1`, [U.kat]))[0].at;
await put('anna', 'q1', { who: null }); await put('anna', 'q1', { who: U.kat });
await as('kat', `select public.read_notices($1, array['owner n1', 'assigned q1'])`, [old]);
check('seen only up to the one I was shown', await told('kat') === 'owner n1 anna true, assigned q1 anna', await told('kat'));
await root(`update public.notices set at = now() - interval '31 days' where kind = 'owner'`); await hush('anna');
await as('kat', `select public.read_notices(now(), array['owner n1'])`);
check('and only what I was shown', await told('kat') === 'assigned q1 anna', await told('kat')); // (that also took the old one away)
await root(`insert into public.notices (user_id, kind, ref, at) values ($1, 'owner', 'old', now() - interval '31 days')`, [U.kat]); await hush('anna');
check('opening mine leaves other people’s alone', (await root(`select 1 from public.notices where user_id = $1 and kind = 'owner'`, [U.kat])).length === 1);
await hush('kat');
check('older than 30 days: gone', await told('kat') === 'assigned q1 anna true', await told('kat'));
await put('anna', 'q1', { due: '2026-05-01' });
check('news again once I know the task', await told('kat') === 'assigned q1 anna true, due q1 anna ', await told('kat'));
const q1 = await task('q1'); await save('anna', [], [], [{ id: 'q1', at: q1.updated_at }]); await save('anna', [], [{ id: 'q1', campaign_id: 'n1', at: null, data: q1.data }]);
check('deleted and put back: not told twice', !!(await task('q1')) && await told('kat') === 'assigned q1 anna true, due q1 anna ', await told('kat'));
await root(`delete from public.notices where kind = 'due'`); await root(`update public.notices set seen = false, at = now() - interval '40 days' where user_id = $1`, [U.kat]);
await put('anna', 'q1', { due: '2026-05-02' });
check('a task given long ago, never looked at: its new date is told', await told('kat') === 'assigned q1 anna, due q1 anna 2026-05-01', await told('kat'));
await call('anna', 'add_to_team', N1, U.ann2); await call('anna', 'add_to_team', N2, U.ann2); await root(`delete from public.notices`);
r = await put('anna', 'q1', { due: '2026-05-03' }, { campaign_id: 'n2' });
check('moved where some can’t follow, with a new date: told', !r.error && (await task('q1')).campaign_id === 'n2' && await told('kat') === 'due q1 anna 2026-05-02', [r, await told('kat')]);
r = await save('kat', [], [{ id: 'q1', campaign_id: 'n1', pos: 0, at: (await task('q1')).updated_at, data: { ...(await task('q1')).data, who: U.ann2 } }]);
check('moved and given to somebody else: told, and the first one’s notice goes', await told('ann2') === 'assigned q1 kat' && !await told('kat'), [r, await told('ann2'), await told('kat')]);
check('the key of a notice says nothing', (await root(`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey) where i.indrelid = 'public.notices'::regclass and i.indisprimary`)).map(x => x.attname).join() === 'id');
await put('anna', 'q1', { who: U.kat }); await hush('kat');
check('only my own', (await as('mia', `select * from public.notices`)).rows.length === 0 && /permission denied/.test((await as(null, `select * from public.notices`)).error));
for (const [n, sql] of [['insert', `insert into public.notices (user_id, kind, ref) values ('${U.kat}', 'team', 'x')`], ['update', `update public.notices set seen = false`], ['delete', `delete from public.notices`], ['tell', `select public.tell('${U.kat}', 'team', 'x')`]]) {
  r = await as('kat', sql); check('the app can’t ' + n, /permission denied/.test(r.error), r); }
r = await as(null, `select public.read_notices(now(), '{}')`); check('nor anybody signed out', /permission denied/.test(r.error), r);
await root(`delete from auth.users where id = $1`, [U.anna]);
check('an account is deleted: what they did stays, without them', (await root(`select 1 from public.notices where user_id = $1 and kind = 'assigned' and actor is null`, [U.kat])).length === 1);
await db.exec(base);
check('the script runs again over all this', true);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
