import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE, cookieOptions, isHttps } from '@/server/web-auth';

export const dynamic = 'force-dynamic';

/** Signs this browser out of the web interface (not out of Proton). */
export async function POST(req: NextRequest) {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(COOKIE, '', cookieOptions(isHttps(req)));
  return res;
}
