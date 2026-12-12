import type { NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { currentSession } from '@/server/web-access';
import { publicStatus } from '@/server/web-access-admin';

export const dynamic = 'force-dynamic';

/** Public: which sign-in methods are on and whether this browser is signed in. No settings details. */
export async function GET(req: NextRequest) {
  const config = authConfig();
  return Response.json(publicStatus(config, currentSession(req, config)), { headers: { 'cache-control': 'no-store' } });
}
