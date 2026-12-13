import type { NextRequest } from 'next/server';
import { authConfig } from '@/server/auth-config';
import { currentSession } from '@/server/web-access';
import { accessStatus } from '@/server/web-access-admin';

export const dynamic = 'force-dynamic';

/** Settings → Security → Web access (behind the gate). Never contains the client secret. */
export async function GET(req: NextRequest) {
  const config = authConfig();
  return Response.json(accessStatus(config, currentSession(req, config)), { headers: { 'cache-control': 'no-store' } });
}
