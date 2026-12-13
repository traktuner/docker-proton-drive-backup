import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { resetAuthConfigCache } from '@/server/auth-config';
import { authFile } from '@/server/web-auth-file';
import { resetThrottle } from '@/server/web-auth';
import { deleteAllSessions } from '@/server/web-session';

export const BASE = 'http://app.local';

/** Removes every auth env var and file, so each test starts from "open". */
export function resetAuth() {
  for (const k of Object.keys(process.env)) if (/^(AUTH_METHODS|WEB_PASSWORD|WEB_SESSION_|OIDC_|PUBLIC_URL)/.test(k)) delete process.env[k];
  fs.rmSync(authFile(), { force: true });
  resetAuthConfigCache();
  resetThrottle();
  deleteAllSessions();
}

export function req(
  path: string,
  init: { method?: string; headers?: Record<string, string>; cookies?: Record<string, string>; body?: unknown; base?: string } = {},
): NextRequest {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookies) headers.cookie = Object.entries(init.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`${init.base ?? BASE}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** True when the proxy let the request through to the route. */
export const passes = (r: Response) => r.headers.get('x-middleware-next') === '1';

/** The value a response sets for a cookie (undefined = not set). */
export function setCookie(res: Response, name: string): { value: string; attrs: string } | undefined {
  const all = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
  for (const c of all) {
    const [pair, ...attrs] = c.split(';');
    const eq = pair.indexOf('=');
    if (pair.slice(0, eq).trim() === name) return { value: decodeURIComponent(pair.slice(eq + 1)), attrs: attrs.join(';') };
  }
  return undefined;
}

export const basic = (user: string, pw: string) => 'Basic ' + Buffer.from(`${user}:${pw}`).toString('base64');
