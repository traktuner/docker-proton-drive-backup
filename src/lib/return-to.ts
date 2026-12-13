/**
 * The one rule for "where to go after signing in" (login page, SSO start, callback):
 * same-origin relative paths only, never an open redirect. Browsers drop tabs and
 * newlines while parsing a URL, so "/\t/evil.example" would become "//evil.example":
 * control characters and backslashes are refused before parsing, and the parsed
 * result must stay on the given origin. Not the sign-in page or any API path.
 */
export function safeReturnTo(raw: string | null | undefined, origin = 'http://app.invalid'): string {
  if (!raw || raw.length > 2048) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return '/';
  let u: URL;
  try {
    u = new URL(raw, origin);
  } catch {
    return '/';
  }
  if (u.origin !== new URL(origin).origin) return '/';
  // Dot segments ("/.//evil", "/x/..//evil", "/%2e//evil") can leave a "//host" path.
  if (u.pathname.startsWith('//')) return '/';
  if (u.pathname === '/login' || u.pathname.startsWith('/api/')) return '/';
  return u.pathname + u.search + u.hash;
}
