'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { WEB_AUTH_CHANGED } from './WebSignOut';

/**
 * Shown on every page while web access is not protected at all (no password, no
 * single sign-on), so an open install is impossible to miss. Links to Settings →
 * Security.
 */
export default function OpenAccessBanner() {
  const [open, setOpen] = useState(false);
  // Settings lives on /files; before Proton is connected (onboarding) there is nothing to link to yet.
  const onboarding = usePathname() === '/onboarding';
  useEffect(() => {
    const load = () =>
      fetch('/api/web-auth', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d: { methods?: string[]; configError?: boolean }) => setOpen(!d.configError && Array.isArray(d.methods) && d.methods.length === 0))
        .catch(() => {});
    load();
    window.addEventListener(WEB_AUTH_CHANGED, load);
    return () => window.removeEventListener(WEB_AUTH_CHANGED, load);
  }, []);
  if (!open) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-[0.8125rem] text-amber-100">
      <span className="min-w-0 flex-1">Web access is not protected. Anyone who can reach this page can use it.</span>
      {onboarding ? (
        <span className="text-amber-200/80">After connecting: Settings → Security.</span>
      ) : (
        <a href="/files?webAccess=open" className="font-medium text-amber-200 underline-offset-2 hover:underline">
          Set up a password or single sign-on
        </a>
      )}
    </div>
  );
}
