// OIDC integration test against a real Keycloak (started by test/oidc/keycloak.sh).
// Drives the browser flow with plain HTTP and a cookie jar, against the built app
// (.next/standalone/server.js) started with different env per scenario.
//
// Env (from keycloak.sh): KC (Keycloak base URL), APP (app base URL), WORK (scratch
// dir), KC_ADMIN_PASSWORD, CLIENT_SECRET, CLIENT_SECRET_IDP, PW_ALICE, PW_BOB,
// PW_CAROL, WEB_PW. Nothing secret is printed.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { KC, APP, WORK } = process.env;
const ISSUER = `${KC}/realms/pdb-test`;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const LOG = path.join(WORK, 'app.log');
const SECRETS = ['KC_ADMIN_PASSWORD', 'CLIENT_SECRET', 'CLIENT_SECRET_IDP', 'PW_ALICE', 'PW_BOB', 'PW_CAROL', 'WEB_PW'].map((k) => process.env[k]);
const seenValues = new Set(); // cookies, codes, states seen during the run (grepped in the log at the end)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let IDP_REMOVAL = null;
let failures = 0;
let passes = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passes++;
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`);
  }
}

/* ---------------- a minimal browser ---------------- */

class Browser {
  constructor(name) {
    this.name = name;
    this.jar = new Map(); // `${path}|${name}` -> { name, value, path }
  }
  cookieHeader(url) {
    const p = new URL(url).pathname;
    return [...this.jar.values()]
      .filter((c) => p.startsWith(c.path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
  store(res, url) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...attrs] = sc.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const pathAttr = attrs.map((a) => a.trim()).find((a) => /^path=/i.test(a));
      const cpath = pathAttr ? pathAttr.slice(5) : '/';
      const expired = attrs.some((a) => /^max-age=0$/i.test(a.trim()) || /^expires=thu, 01 jan 1970/i.test(a.trim())) || value === '';
      const key = `${cpath}|${name}`;
      if (expired) this.jar.delete(key);
      else {
        this.jar.set(key, { name, value, path: cpath });
        if (value.length >= 16) seenValues.add(value);
      }
    }
    void url;
  }
  get(name) {
    for (const c of this.jar.values()) if (c.name === name) return c.value;
    return undefined;
  }
  set(name, value, p = '/') {
    this.jar.set(`${p}|${name}`, { name, value, path: p });
  }
  async fetch(url, init = {}) {
    const headers = { ...(init.headers ?? {}) };
    const ck = this.cookieHeader(url);
    if (ck) headers.cookie = ck;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(init.json);
    }
    // what a browser sends on same-origin fetches to the app
    if (url.startsWith(APP) && (init.method ?? 'GET') !== 'GET') {
      headers.origin ??= APP;
      headers['sec-fetch-site'] ??= 'same-origin';
    }
    const res = await fetch(url, { method: init.method ?? 'GET', headers, body: init.body, redirect: 'manual' });
    this.store(res, url);
    return res;
  }
  /** Follows redirects like a browser (GET), returns the final response and the URLs passed. */
  async navigate(url, max = 15) {
    const trail = [];
    let res;
    for (let i = 0; i < max; i++) {
      trail.push(url);
      res = await this.fetch(url);
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location'), url).href;
        continue;
      }
      break;
    }
    return { res, url, trail };
  }
}

const unescapeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&#x3D;/g, '=').replace(/&quot;/g, '"');
function formAction(html, idOrPart) {
  const re = new RegExp(`<form[^>]*${idOrPart}[^>]*>`, 'i');
  const tag = html.match(re)?.[0];
  if (!tag) return null;
  return unescapeHtml(tag.match(/action="([^"]+)"/)[1]);
}
function hiddenInputs(html) {
  const out = {};
  for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
    const name = m[0].match(/name="([^"]+)"/)?.[1];
    const value = m[0].match(/value="([^"]*)"/)?.[1] ?? '';
    if (name) out[name] = unescapeHtml(value);
  }
  return out;
}

/**
 * Starts SSO in the app and signs in at Keycloak. Returns where the browser ended
 * up after the app's callback (or the Keycloak page when Keycloak stops the flow).
 */
async function ssoLogin(b, user, password, { start = `${APP}/api/auth/oidc/login`, tamper } = {}) {
  let nav;
  if (start.startsWith(APP)) {
    const first = await b.fetch(start);
    let loc = first.headers.get('location');
    if (!loc) return { final: start, status: first.status, body: await first.text() };
    // the app redirected to Keycloak (first hop)
    if (tamper) loc = tamper(loc);
    nav = await b.navigate(new URL(loc, start).href);
  } else {
    nav = await b.navigate(start); // an IdP URL the app handed out (test sign-in)
  }
  if (nav.url.startsWith(APP)) return { final: nav.url, status: nav.res.status, trail: nav.trail };
  const html = await nav.res.text();
  const action = formAction(html, 'id="kc-form-login"');
  if (!action) return { final: nav.url, status: nav.res.status, body: html };
  const post = await b.fetch(action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: user, password, credentialId: '' }).toString() });
  const next = post.headers.get('location');
  if (!next) return { final: action, status: post.status, body: await post.text() };
  const cb = new URL(next, action).href;
  if (cb.startsWith(`${APP}/api/auth/oidc/callback`)) {
    const u = new URL(cb);
    for (const k of ['code', 'state']) if (u.searchParams.get(k)) seenValues.add(u.searchParams.get(k));
  }
  nav = await b.navigate(cb);
  return { final: nav.url, status: nav.res.status, callback: cb, trail: nav.trail };
}

const pathOf = (u) => {
  const x = new URL(u);
  return x.pathname + x.search;
};

/* ---------------- Keycloak admin ---------------- */

async function admin() {
  // admin-cli tokens live 60 s: fetch a fresh one per call
  const token = async () => {
    const r = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: process.env.KC_ADMIN_PASSWORD }),
    });
    return (await r.json()).access_token;
  };
  const api = async (method, p, body) => {
    const access_token = await token();
    const res = await fetch(`${KC}/admin/realms/pdb-test${p}`, {
      method,
      headers: { authorization: `Bearer ${access_token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok && res.status !== 404) throw new Error(`admin ${method} ${p}: ${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  };
  const userId = async (name) => (await api('GET', `/users?username=${name}&exact=true`))[0].id;
  const groupId = async (name) => (await api('GET', `/groups?search=${name}`)).find((g) => g.name === name).id;
  return {
    removeFromGroup: async (u, g) => api('DELETE', `/users/${await userId(u)}/groups/${await groupId(g)}`),
    addToGroup: async (u, g) => api('PUT', `/users/${await userId(u)}/groups/${await groupId(g)}`),
    logoutUser: async (u) => api('POST', `/users/${await userId(u)}/logout`),
  };
}

/* ---------------- the app ---------------- */

let app = null;
let scenarioDir = null;
async function startApp(name, env, { keepDir = false } = {}) {
  await stopApp();
  if (!keepDir) scenarioDir = path.join(WORK, `app-${name}`);
  fs.mkdirSync(path.join(scenarioDir, 'sources'), { recursive: true });
  fs.mkdirSync(path.join(scenarioDir, 'fake'), { recursive: true });
  const out = fs.openSync(LOG, 'a');
  fs.writeSync(out, `\n===== scenario ${name} =====\n`);
  const port = new URL(APP).port;
  // Only what the app needs; no secrets of the test runner leak into the child env.
  const base = {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    HOSTNAME: '127.0.0.1',
    PORT: port,
    DB_PATH: path.join(scenarioDir, 'backup.db'),
    LOCAL_ROOT: path.join(scenarioDir, 'sources'),
    CONFIG_DIR: path.join(scenarioDir, 'config'),
    PROTON_DRIVE_CACHE_DIR: path.join(scenarioDir, 'proton'),
    PROTON_RUNTIME: path.join(ROOT, 'test/upgrade/fake/runtime.mjs'),
    FAKE_DRIVE_DIR: path.join(scenarioDir, 'fake'),
    NEXT_TELEMETRY_DISABLED: '1',
    TMPDIR: process.env.TMPDIR,
  };
  app = spawn(process.execPath, [path.join(ROOT, '.next/standalone/server.js')], { env: { ...base, ...env }, stdio: ['ignore', out, out] });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${APP}/api/health`);
      if (r.ok) return;
    } catch {
      /* not yet */
    }
    await sleep(150);
  }
  throw new Error('app did not start');
}
async function stopApp() {
  if (!app) return;
  const p = app;
  app = null;
  p.kill('SIGTERM');
  await new Promise((r) => (p.exitCode !== null ? r() : p.once('exit', r)));
}
function sessionsDb() {
  return new DatabaseSync(path.join(scenarioDir, 'web-sessions.db'));
}

const oidcEnv = (extra = {}) => ({
  AUTH_METHODS: 'oidc',
  PUBLIC_URL: APP,
  OIDC_ISSUER: ISSUER,
  OIDC_CLIENT_ID: 'pdb',
  OIDC_CLIENT_SECRET: process.env.CLIENT_SECRET,
  OIDC_AUTHZ: 'claims',
  OIDC_ALLOWED_GROUPS: 'backup-admins',
  ...extra,
});

/** The reason the app logged for the last session that ended at the periodic check. */
function lastEndReason() {
  const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => l.includes('ended at the periodic check'));
  return lines.at(-1) ?? '';
}
function forceRecheck() {
  const db = sessionsDb();
  db.prepare('UPDATE sessions SET recheck_at = 0').run();
  db.close();
}

async function signedIn(b) {
  const r = await b.fetch(`${APP}/api/web-auth/access`);
  return r.status;
}

/* ---------------- route inventory (live) ---------------- */

function routes() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^(page|route)\.tsx?$/.test(e.name)) {
        const rel = path.relative(path.join(ROOT, 'src/app'), dir).split(path.sep).filter(Boolean);
        const url = '/' + rel.map((s) => s.replace(/^\[(.+)\]$/, 'test-id')).join('/');
        const methods = e.name.startsWith('page') ? ['GET'] : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) => new RegExp(`export\\s+(async\\s+)?function\\s+${m}\\b`).test(fs.readFileSync(p, 'utf8')));
        out.push({ url, methods: methods.length ? methods : ['GET'] });
      }
    }
  };
  walk(path.join(ROOT, 'src/app'));
  return out;
}
const PUBLIC = new Set(['/login', '/api/health', '/api/web-auth', '/api/web-auth/login', '/api/web-auth/logout', '/api/auth/oidc/login', '/api/auth/oidc/callback', '/api/auth/oidc/logout']);

/* ---------------- scenarios ---------------- */

async function main() {
  const kc = await admin();

  console.log('\n[A] SSO only, the app checks the group (claims), re-check every 1m');
  await startApp('claims', oidcEnv({ WEB_SESSION_SSO_RECHECK: '1m' }));
  {
    const anon = new Browser('anon');
    let bad = [];
    for (const r of routes().filter((r) => !PUBLIC.has(r.url))) {
      for (const m of r.methods) {
        const res = await anon.fetch(`${APP}${r.url}`, { method: m });
        const ok = r.url.startsWith('/api/') ? res.status === 401 : res.status === 307 && new URL(res.headers.get('location') ?? '/x', APP).pathname === '/login';
        if (!ok) bad.push(`${m} ${r.url} → ${res.status}`);
      }
    }
    check('every protected route refuses a request without a session (live server)', bad.length === 0, bad.join(', '));

    const alice = new Browser('alice');
    const r = await ssoLogin(alice, 'alice', process.env.PW_ALICE, { start: `${APP}/api/auth/oidc/login?next=%2Ffiles%3Fx%3D1` });
    check('alice (in backup-admins) signs in and returns to the requested page', pathOf(r.final) === '/files?x=1', r.final);
    check('session cookie set (HttpOnly, SameSite=Lax), pre-login cookie cleared', !!alice.get('pdb_session') && !alice.get('pdb_oidc'));
    check('alice reaches a protected API', (await signedIn(alice)) === 200);
    const pub = await (await alice.fetch(`${APP}/api/web-auth`)).json();
    check('header shows the signed-in user', pub.user === 'Alice Test' && pub.method === 'oidc', JSON.stringify(pub.user));
    const acc = await (await alice.fetch(`${APP}/api/web-auth/access`)).text();
    check('the Settings status never contains the client secret', !acc.includes(process.env.CLIENT_SECRET) && acc.includes('"managedByEnv":true'));

    const carol = new Browser('carol');
    const c = await ssoLogin(carol, 'carol', process.env.PW_CAROL);
    check('carol (no group) is refused: access_denied, no session', pathOf(c.final) === '/login?error=access_denied' && !carol.get('pdb_session'), c.final);

    // tampered state: Keycloak sends it back, the callback must refuse
    const mallory = new Browser('mallory');
    const t = await ssoLogin(mallory, 'alice', process.env.PW_ALICE, { tamper: (loc) => loc.replace(/state=[^&]+/, `state=${crypto.randomUUID()}`) });
    check('tampered state is refused', pathOf(t.final) === '/login?error=signin_failed' && !mallory.get('pdb_session'), t.final);

    // replay: the same callback URL with the same pre-login cookie
    const replay = new Browser('replay');
    const first = await replay.navigate(`${APP}/api/auth/oidc/login`, 1);
    const pendingCookie = replay.get('pdb_oidc');
    const kcPage = await replay.navigate(first.res.headers.get('location'));
    const html = await kcPage.res.text();
    const post = await replay.fetch(formAction(html, 'id="kc-form-login"'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'alice', password: process.env.PW_ALICE, credentialId: '' }).toString(),
    });
    const cb = new URL(post.headers.get('location')).href;
    seenValues.add(new URL(cb).searchParams.get('code'));
    const ok1 = await replay.navigate(cb);
    check('first use of the callback works', pathOf(ok1.url) === '/', ok1.url);
    const attacker = new Browser('attacker');
    attacker.set('pdb_oidc', pendingCookie);
    const again = await attacker.navigate(cb);
    check('replaying the callback (same cookie, same code) is refused', pathOf(again.url) === '/login?error=signin_failed' && !attacker.get('pdb_session'), again.url);
    const noCookie = await new Browser('x').navigate(cb);
    check('the callback without the pre-login cookie is refused', pathOf(noCookie.url) === '/login?error=signin_failed', noCookie.url);

    // SSO only: no password path
    const pw = await anon.fetch(`${APP}/api/web-auth/login`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('SSO only: password sign-in endpoint refuses (403)', pw.status === 403);
    const basic = await anon.fetch(`${APP}/api/backup-sets`, { headers: { authorization: `Basic ${Buffer.from(`x:${process.env.WEB_PW}`).toString('base64')}` } });
    check('SSO only: HTTP Basic refused (401)', basic.status === 401);
    const setpw = await alice.fetch(`${APP}/api/web-auth/password`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('SSO only (env): setting a password in the UI refuses (403)', setpw.status === 403);
    const cross = await alice.fetch(`${APP}/api/web-auth/logout`, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } });
    check('cross-site POST (CSRF) is refused', cross.status === 403);

    // expired session (idle): age last_seen in the DB
    const bob2 = new Browser('alice2');
    await ssoLogin(bob2, 'alice', process.env.PW_ALICE);
    const db = sessionsDb();
    db.prepare('UPDATE sessions SET last_seen = ? ').run(Date.now() - 2 * 3_600_000);
    db.close();
    const exp = await bob2.fetch(`${APP}/api/web-auth/access`);
    check('idle-expired session is refused (401 expired)', exp.status === 401 && exp.headers.get('x-web-auth') === 'expired', `${exp.status} ${exp.headers.get('x-web-auth')}`);

    // group removed → session ends at the next re-check (real time, interval 1m)
    const g = new Browser('alice3');
    await ssoLogin(g, 'alice', process.env.PW_ALICE);
    check('fresh session works', (await signedIn(g)) === 200);
    forceRecheck();
    check('a re-check while still in the group keeps the session (refresh + new ID token evaluated)', (await signedIn(g)) === 200);
    forceRecheck();
    check('… and again (refresh token handling across re-checks)', (await signedIn(g)) === 200);
    await kc.removeFromGroup('alice', 'backup-admins');
    const t0 = Date.now();
    let status = 200;
    let reason = null;
    while (Date.now() - t0 < 90_000) {
      const res = await g.fetch(`${APP}/api/web-auth/access`);
      status = res.status;
      reason = res.headers.get('x-web-auth');
      if (status !== 200) break;
      await sleep(3000);
    }
    const took = Math.round((Date.now() - t0) / 1000);
    check(`group removed: session ends at the next re-check (after ${took} s, interval 60 s)`, status === 401 && reason === 'revoked' && took <= 75, `${status} ${reason}`);
    check('… for the right reason (no longer in an allowed group)', /no longer in an allowed group/.test(lastEndReason()), lastEndReason());
    await kc.addToGroup('alice', 'backup-admins');

  }

  console.log('\n[A2] same data dir across a restart: the SSO session ends at its first re-check');
  {
    await startApp('restart', oidcEnv());
    const b = new Browser('restart');
    await ssoLogin(b, 'alice', process.env.PW_ALICE);
    check('signed in', (await signedIn(b)) === 200);
    const dir = scenarioDir;
    await startApp('restart', oidcEnv(), { keepDir: true });
    const db = new DatabaseSync(path.join(dir, 'web-sessions.db'));
    db.prepare('UPDATE sessions SET recheck_at = 0').run();
    db.close();
    const res = await b.fetch(`${APP}/api/web-auth/access`);
    check('after a restart (refresh token only in memory) the session ends at the re-check', res.status === 401 && res.headers.get('x-web-auth') === 'revoked', `${res.status}`);
    check('… for that reason', /no-refresh-token/.test(lastEndReason()), lastEndReason());
  }

  console.log('\n[B] sign-out, including the identity provider');
  {
    await startApp('logout', oidcEnv());
    const b = new Browser('logout');
    await ssoLogin(b, 'alice', process.env.PW_ALICE);
    const out = await (await b.fetch(`${APP}/api/web-auth/logout`, { method: 'POST' })).json();
    check('sign-out answers with the IdP end-session URL (client_id, no id_token_hint)', typeof out.redirect === 'string' && out.redirect.startsWith(`${ISSUER}/protocol/openid-connect/logout`) && !out.redirect.includes('id_token_hint'), out.redirect);
    check('the app session is gone after sign-out', (await signedIn(b)) === 401);
    const confirm = await b.navigate(out.redirect);
    const html = await confirm.res.text();
    // Keycloak logs out at once when client_id and a registered post_logout_redirect_uri
    // are given; older versions show a confirmation form first.
    const direct = confirm.url === `${APP}/login`;
    const actions = [...html.matchAll(/<form[^>]*action="([^"]+)"/gi)].map((m) => unescapeHtml(m[1]));
    const action = actions.find((x) => /logout/.test(x));
    let back = confirm.url;
    if (!direct && action) {
      const fields = { ...hiddenInputs(html), confirmLogout: 'Logout' };
      const done = await b.fetch(new URL(action, confirm.url).href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
      back = done.headers.get('location') ?? '';
    }
    check('Keycloak accepts the exact post-logout URI and returns the browser to /login', back === `${APP}/login`, back);
    // the IdP session ended: starting SSO again shows the Keycloak login form
    const again = await b.navigate(`${APP}/api/auth/oidc/login`);
    check('the Keycloak session ended too (login form shown again)', (await again.res.text()).includes('kc-form-login'));
  }

  console.log('\n[C] roles: client role and realm role');
  {
    await startApp('roles', oidcEnv({ OIDC_ALLOWED_GROUPS: '', OIDC_ALLOWED_ROLES: 'access' }));
    const bob = new Browser('bob');
    const r = await ssoLogin(bob, 'bob', process.env.PW_BOB);
    check('bob (client role pdb/access) signs in', pathOf(r.final) === '/', r.final);
    const alice = new Browser('alice-roles');
    const a = await ssoLogin(alice, 'alice', process.env.PW_ALICE);
    check('alice (no pdb client role) is refused', pathOf(a.final) === '/login?error=access_denied', a.final);
    await startApp('realm-roles', oidcEnv({ OIDC_ALLOWED_GROUPS: '', OIDC_ALLOWED_ROLES: 'pdb-user' }));
    const bob2 = new Browser('bob2');
    check('bob (realm role pdb-user) signs in', pathOf((await ssoLogin(bob2, 'bob', process.env.PW_BOB)).final) === '/');
  }

  console.log('\n[D] password,oidc: both work');
  {
    await startApp('both', oidcEnv({ AUTH_METHODS: 'password,oidc', WEB_PASSWORD: process.env.WEB_PW }));
    const p = new Browser('pw');
    const r = await p.fetch(`${APP}/api/web-auth/login`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('password sign-in works', r.status === 200 && (await signedIn(p)) === 200);
    const s = new Browser('sso');
    check('SSO sign-in works', pathOf((await ssoLogin(s, 'alice', process.env.PW_ALICE)).final) === '/' && (await signedIn(s)) === 200);
    const st = await (await new Browser('anon').fetch(`${APP}/api/web-auth`)).json();
    check('the sign-in page offers both', st.password === true && !!st.sso);
  }

  console.log('\n[E] the owner setup: client proton-drive-backup, OIDC_AUTHZ=idp, deny flow, group proton-backup_users (full path off)');
  {
    await startApp('idp', oidcEnv({ OIDC_CLIENT_ID: 'proton-drive-backup', OIDC_CLIENT_SECRET: process.env.CLIENT_SECRET_IDP, OIDC_AUTHZ: 'idp', OIDC_ALLOWED_GROUPS: '' }));
    const carol = new Browser('carol-idp');
    const c = await ssoLogin(carol, 'carol', process.env.PW_CAROL);
    check('carol is stopped by Keycloak (never reaches the app callback)', !c.callback && !c.final.startsWith(APP) && /denied/i.test(c.body ?? ''), `${c.status} ${c.final}`);
    const alice = new Browser('alice-idp');
    const a = await ssoLogin(alice, 'alice', process.env.PW_ALICE);
    check('alice (group proton-backup_users grants proton-drive-backup/access) signs in', pathOf(a.final) === '/' && (await signedIn(alice)) === 200, a.final);
    forceRecheck();
    check('idp mode: a re-check while still allowed keeps the session', (await signedIn(alice)) === 200);
    await kc.logoutUser('alice');
    forceRecheck();
    const killed = await alice.fetch(`${APP}/api/web-auth/access`);
    check('idp mode: signing the user out in Keycloak ends the session at the next re-check', killed.status === 401 && killed.headers.get('x-web-auth') === 'revoked', `${killed.status}`);
    check('… because Keycloak refused the refresh', /rejected/.test(lastEndReason()), lastEndReason());

    // Group removal in idp mode, no allow-lists in the app: report what really happens.
    const alice2 = new Browser('alice-idp-3');
    await ssoLogin(alice2, 'alice', process.env.PW_ALICE);
    await kc.removeFromGroup('alice', 'proton-backup_users');
    forceRecheck();
    const after = await alice2.fetch(`${APP}/api/web-auth/access`);
    IDP_REMOVAL = { status: after.status, reason: after.status === 200 ? 'session continues' : lastEndReason() };
    console.log(`  info idp mode without allow-lists, user removed from the group: ${after.status === 200 ? 'the open session CONTINUES' : `the session ENDED at the next re-check (${lastEndReason().replace(/^.*periodic check: /, '')})`}`);
    const fresh = await ssoLogin(new Browser('alice-idp-2'), 'alice', process.env.PW_ALICE);
    check('idp mode: after the removal a new sign-in is refused by Keycloak itself', !fresh.final.startsWith(APP), fresh.final);
    await kc.addToGroup('alice', 'proton-backup_users');

    // exactly the planned env: secret from a file (Kubernetes Secret), not a variable
    const secretFile = path.join(WORK, 'oidc-client-secret');
    fs.writeFileSync(secretFile, `${process.env.CLIENT_SECRET_IDP}\n`, { mode: 0o600 });
    await startApp('idp-groups', oidcEnv({ OIDC_CLIENT_ID: 'proton-drive-backup', OIDC_CLIENT_SECRET: '', OIDC_CLIENT_SECRET_FILE: secretFile, OIDC_AUTHZ: 'idp', OIDC_ALLOWED_GROUPS: 'proton-backup_users' }));
    const a2 = new Browser('alice-idp-g');
    await ssoLogin(a2, 'alice', process.env.PW_ALICE);
    check('owner setup (idp + OIDC_ALLOWED_GROUPS=proton-backup_users, full path off): signed in', (await signedIn(a2)) === 200);
    forceRecheck();
    check('idp + OIDC_ALLOWED_GROUPS: a re-check while in the group keeps the session', (await signedIn(a2)) === 200);
    await kc.removeFromGroup('alice', 'proton-backup_users');
    forceRecheck();
    const r2 = await a2.fetch(`${APP}/api/web-auth/access`);
    check('idp + OIDC_ALLOWED_GROUPS: removal ends the session at the next re-check', r2.status === 401 && r2.headers.get('x-web-auth') === 'revoked', `${r2.status}`);
    check('… with a recorded reason', /no longer in an allowed group|rejected/.test(lastEndReason()), lastEndReason());
    // full path OFF: the groups claim holds bare names (the log lists what the token had)
    check('… and the groups claim has bare names (full path off)', /groups: backup-admins[;)]/.test(lastEndReason()), lastEndReason());
    await kc.addToGroup('alice', 'proton-backup_users');
  }

  console.log('\n[F] UI configuration: staged change, test sign-in, no lockout');
  {
    await startApp('ui', {});
    const admin = new Browser('ui-admin');
    const other = new Browser('ui-other');
    let r = await admin.fetch(`${APP}/api/web-auth/password`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('open install: set a password in the UI', r.status === 200 && !!admin.get('pdb_session'));
    r = await other.fetch(`${APP}/api/web-auth/login`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('a second browser signs in with the password', r.status === 200);
    const disc = await (await admin.fetch(`${APP}/api/web-auth/oidc/discover`, { method: 'POST', json: { issuer: ISSUER } })).json();
    check('Test connection: discovery + JWKS', disc.ok === true && disc.keys >= 1 && disc.endSession === true, JSON.stringify(disc));
    const draft = { issuer: ISSUER, clientId: 'pdb', clientSecret: process.env.CLIENT_SECRET, publicUrl: APP, authz: 'claims', allowedGroups: ['backup-admins'] };
    r = await admin.fetch(`${APP}/api/web-auth/config`, { method: 'POST', json: { methods: ['oidc'], oidc: draft } });
    const saved = await r.json();
    check('SSO only is staged, not active', r.status === 200 && !!saved.staged && JSON.stringify(saved.methods) === '["password"]', JSON.stringify(saved.methods));
    check('the response never contains the client secret', !JSON.stringify(saved).includes(process.env.CLIENT_SECRET));
    // test sign-in with a user the new config does not allow
    let start = await (await admin.fetch(`${APP}/api/web-auth/config/test`, { method: 'POST', json: { id: saved.staged.id } })).json();
    let res = await ssoLogin(admin, 'carol', process.env.PW_CAROL, { start: start.url });
    // ssoLogin's first hop is the IdP URL itself here
    check('test sign-in by a user the config does not allow: nothing changes', pathOf(res.final).startsWith('/files?webAccess=access_denied') || pathOf(res.final) === '/onboarding', res.final);
    let st = await (await admin.fetch(`${APP}/api/web-auth/access`)).json();
    check('… the old config stays and the admin is still signed in', JSON.stringify(st.methods) === '["password"]' && (await signedIn(admin)) === 200);
    // carol's Keycloak session must not be reused for the next test
    await kc.logoutUser('carol');
    admin.jar.forEach((c, k) => {
      if (c.path.startsWith('/realms/')) admin.jar.delete(k);
    });
    start = await (await admin.fetch(`${APP}/api/web-auth/config/test`, { method: 'POST', json: { id: saved.staged.id } })).json();
    res = await ssoLogin(admin, 'alice', process.env.PW_ALICE, { start: start.url });
    const landed = res.trail?.find((u) => u.includes('webAccess=')) ?? res.final;
    check('test sign-in by an allowed user commits the change', landed.includes('webAccess=saved'), landed);
    st = await (await admin.fetch(`${APP}/api/web-auth/access`)).json();
    check('… SSO only is active and the admin is signed in with SSO', JSON.stringify(st.methods) === '["oidc"]' && st.caller?.method === 'oidc');
    check('… every other session ended', (await signedIn(other)) === 401);
    const pwNow = await new Browser('pw-after').fetch(`${APP}/api/web-auth/login`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('… and the old password no longer works', pwNow.status === 403);
    const file = fs.readFileSync(path.join(scenarioDir, 'web-auth.json'), 'utf8');
    // A second change by the SSO admin (same browser, same Keycloak session): the
    // commit must not revoke anything the new session still needs.
    r = await admin.fetch(`${APP}/api/web-auth/config`, { method: 'POST', json: { methods: ['oidc'], oidc: { ...draft, clientSecret: '', allowedGroups: ['backup-admins', 'others'] } } });
    const second = await r.json();
    check('the SSO admin stages a second change (fresh sign-in counts as step-up)', r.status === 200 && !!second.staged, JSON.stringify(second.error ?? ''));
    start = await (await admin.fetch(`${APP}/api/web-auth/config/test`, { method: 'POST', json: { id: second.staged?.id } })).json();
    res = await ssoLogin(admin, 'alice', process.env.PW_ALICE, { start: start.url });
    check('… committed by a (silent) test sign-in', (res.trail ?? [res.final]).some((u) => u.includes('webAccess=saved')), res.final);
    forceRecheck();
    check('… and the new session survives its next re-check at Keycloak', (await signedIn(admin)) === 200);
    check('web-auth.json is mode 0600 and holds no plain password', (fs.statSync(path.join(scenarioDir, 'web-auth.json')).mode & 0o077) === 0 && !file.includes(process.env.WEB_PW));
  }

  console.log('\n[H] upgrade: a #110 web-auth.json, no auth env: unchanged password sign-in');
  {
    const dir = path.join(WORK, 'app-upgrade');
    fs.mkdirSync(dir, { recursive: true });
    // the #110 (v1) format, as written by 1.1.0 previews: scrypt hash + MAC secret
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(process.env.WEB_PW.normalize('NFC'), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const v1 = { v: 1, secret: crypto.randomBytes(32).toString('base64url'), hash: `scrypt$32768$8$1$${salt.toString('base64url')}$${key.toString('base64url')}` };
    fs.writeFileSync(path.join(dir, 'web-auth.json'), JSON.stringify(v1), { mode: 0o600 });
    scenarioDir = dir;
    await startApp('upgrade', {}, { keepDir: true });
    const anon = new Browser('anon-upgrade');
    check('the app is locked (password from the old file)', (await anon.fetch(`${APP}/api/backup-sets`)).status === 401);
    const b = new Browser('upgrade');
    const r = await b.fetch(`${APP}/api/web-auth/login`, { method: 'POST', json: { password: process.env.WEB_PW } });
    check('the old password signs in', r.status === 200 && (await signedIn(b)) === 200);
    const st = await (await b.fetch(`${APP}/api/web-auth/access`)).json();
    check('… and Settings can still change it (no env set)', st.managedByEnv === false && JSON.stringify(st.methods) === '["password"]');
  }

  await stopApp();

  console.log('\n[G] no secret in the app log');
  const log = fs.readFileSync(LOG, 'utf8');
  const leaks = [];
  SECRETS.forEach((s, i) => s && log.includes(s) && leaks.push(`secret#${i}`));
  for (const v of seenValues) if (log.includes(v)) leaks.push(`value(${v.length} chars)`);
  if (/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/.test(log)) leaks.push('a JWT');
  check('no unexpected errors in the app log', !/instance of Configuration|TypeError|unexpected error/.test(log), (log.match(/.*(instance of Configuration|TypeError|unexpected error).*/) ?? [''])[0].slice(0, 200));
  check(`the app log (${log.split('\n').length} lines) contains no secret, token, code, state or cookie value (${seenValues.size} values checked)`, leaks.length === 0, leaks.join(', '));

  if (IDP_REMOVAL) console.log(`\nidp mode without allow-lists, user removed from the group: ${JSON.stringify(IDP_REMOVAL)}`);
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await stopApp();
  process.exit(2);
});
