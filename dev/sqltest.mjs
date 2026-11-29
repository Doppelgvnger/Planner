// Runs dev/supabase.sql in a real Postgres (PGlite) with a small stand-in for Supabase's auth, then checks who may see and do what.
// Run from any folder where `npm i @electric-sql/pglite` was done:  node H:/GIT/Planner/dev/sqltest.mjs
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
const { PGlite } = await import(pathToFileURL(createRequire(process.cwd() + '/').resolve('@electric-sql/pglite')));

const db = new PGlite();
const base = readFileSync(new URL('./supabase.sql', import.meta.url), 'utf8');
const extra = '';
await db.exec(`
  create role anon; create role authenticated;
  create schema auth;
  create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
  grant usage on schema auth to authenticated, anon; grant execute on function auth.uid() to authenticated, anon;
  grant usage on schema public to authenticated, anon;
  create publication supabase_realtime;
`);
await db.exec(base + extra);
await db.exec(base + extra); // safe to run again
console.log('SQL ran twice: ok');

const U = { anna: '11111111-0000-0000-0000-000000000001', kat: '11111111-0000-0000-0000-000000000002', bob: '11111111-0000-0000-0000-000000000003',
  gm: '11111111-0000-0000-0000-000000000004', eve: '11111111-0000-0000-0000-000000000005', zed: '11111111-0000-0000-0000-000000000006' };
await db.exec(`insert into auth.users values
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

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
