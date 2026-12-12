import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { proxy, config as proxyConfig } from '@/proxy';
import { PUBLIC_PATHS } from '@/server/web-access';
import { passes, req, resetAuth } from './helpers';

/**
 * Every page and API route under src/app, with every HTTP method it exports, must be
 * refused by the proxy without a session. A new route is covered automatically; the
 * public list is pinned, so widening it is a deliberate, reviewed change.
 */

const APP = path.join(process.cwd(), 'src', 'app');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

interface Route {
  url: string;
  kind: 'page' | 'api';
  methods: string[];
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/^(page|route)\.(tsx?|jsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}

function routes(): Route[] {
  return walk(APP).map((file) => {
    const rel = path.relative(APP, path.dirname(file)).split(path.sep).filter(Boolean);
    const segs = rel
      .filter((s) => !/^\(.*\)$/.test(s)) // route groups
      .map((s) => s.replace(/^\[\[?\.\.\.(.+?)\]?\]$/, 'x/y').replace(/^\[(.+)\]$/, 'test-id'));
    const url = '/' + segs.join('/');
    if (path.basename(file).startsWith('page.')) return { url, kind: 'page', methods: ['GET'] };
    const src = fs.readFileSync(file, 'utf8');
    const methods = METHODS.filter((m) => new RegExp(`export\\s+(async\\s+)?(function\\s+${m}\\b|const\\s+${m}\\b)|export\\s*\\{[^}]*\\b${m}\\b`).test(src));
    return { url, kind: 'api', methods: methods.length ? methods : ['GET'] };
  });
}

const all = routes();

beforeAll(() => {
  resetAuth();
  process.env.WEB_PASSWORD = crypto.randomUUID();
});
afterAll(resetAuth);

describe('route inventory', () => {
  it('finds the app routes', () => {
    expect(all.length).toBeGreaterThan(30);
    expect(all.map((r) => r.url)).toContain('/api/drive/download');
    expect(all.map((r) => r.url)).toContain('/files');
  });

  it('the public list is exactly the sign-in surface and the healthcheck', () => {
    expect([...PUBLIC_PATHS].sort()).toEqual(
      [
        '/login',
        '/api/health',
        '/api/web-auth',
        '/api/web-auth/login',
        '/api/web-auth/logout',
        '/api/auth/oidc/login',
        '/api/auth/oidc/callback',
        '/api/auth/oidc/logout',
      ].sort(),
    );
    // each public path is a real route (no stale entries)
    for (const p of PUBLIC_PATHS) expect(all.map((r) => r.url), p).toContain(p);
  });

  it('the proxy matcher covers every route (static assets only are excluded)', () => {
    const src = proxyConfig.matcher[0];
    const re = new RegExp(`^${src}$`);
    for (const r of all) expect(re.test(r.url), r.url).toBe(true);
    for (const asset of ['/_next/static/chunks/a.js', '/icon.svg', '/favicon.ico']) expect(re.test(asset), asset).toBe(false);
    // anchored: look-alike paths are not excluded
    for (const p of ['/icon.svg.json', '/icon.svgx/api', '/favicon.ico/x', '/_next/image', '/_next/staticx']) expect(re.test(p), p).toBe(true);
  });
});

describe('without a session every protected route is refused', () => {
  const protectedRoutes = all.filter((r) => !PUBLIC_PATHS.has(r.url));
  it.each(protectedRoutes.flatMap((r) => r.methods.map((m) => [m, r.url, r.kind] as const)))('%s %s', async (method, url, kind) => {
    const res = await proxy(req(url, { method, headers: { 'sec-fetch-site': 'same-origin' } }));
    expect(passes(res)).toBe(false);
    if (kind === 'page' || !url.startsWith('/api/')) {
      expect(res.status).toBe(307);
      expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
    } else {
      expect(res.status).toBe(401);
      expect(res.headers.get('x-web-auth')).toBe('required');
    }
  });

  it('server actions and unknown paths are covered too (POST to a page, a path that does not exist)', async () => {
    expect(passes(await proxy(req('/files', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin', 'next-action': 'abc' } })))).toBe(false);
    expect(passes(await proxy(req('/api/does-not-exist-yet')))).toBe(false);
    expect(passes(await proxy(req('/api/web-auth/access')))).toBe(false);
    expect(passes(await proxy(req('/api/web-auth/login/../access')))).toBe(false);
  });
});
