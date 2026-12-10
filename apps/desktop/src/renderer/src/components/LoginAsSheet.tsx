/*
 * Log In As… (T74, a site's context menu and its ⋯ menu): the administrators WordPress lists for a running site set up
 * in Navette (main asks WP-CLI, read-only; logins and display names only, never emails). A click opens WP Admin logged
 * in as that user, in the browser of Settings › Open sites in; ⌥-click or right-click picks a browser once. The
 * renderer sends the site id and the login: main builds the one-time login URL (the token never comes here).
 */
import { ChevronRight, RotateCw, UserRound, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { WpAdminUser } from '../../../shared/wp-admin';
import { openWpAdmin, siteLinkHandlers } from '../lib/actions';
import { api, errorMessage } from '../lib/api';
import { setState, useStore } from '../lib/store';
import { OUTSIDE_CLICK_CLOSES } from '../lib/sheet-dismiss';
import { Banner } from './SyncSheet';
import { Button, CloseButton, Group, Sheet, SheetFooter, Spinner } from './ui';

type Load = { phase: 'loading' } | { phase: 'ready'; users: WpAdminUser[] } | { phase: 'error'; message: string };

/** Two letters for a user's avatar (display name words, else the login). */
function userInitials(user: WpAdminUser): string {
  const words = (user.displayName || user.login)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words[1]?.[0] ?? words[0]?.[1] ?? '')).toUpperCase() || '?';
}

export function LoginAsSheet({ siteId }: { siteId: string }) {
  const site = useStore((s) => s.sites.find((x) => x.id === siteId));
  const running = useStore((s) => s.statuses[siteId]?.state === 'running');
  const close = useCallback(() => setState({ sheet: undefined }), []);
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setLoad({ phase: 'loading' });
    api.sites.adminUsers(siteId).then(
      (users) => current && setLoad({ phase: 'ready', users }),
      (err: unknown) => current && setLoad({ phase: 'error', message: errorMessage(err) }),
    );
    return () => {
      current = false;
    };
  }, [siteId, attempt]);

  if (!site) return null;

  const logInAs = (user: WpAdminUser) => {
    close();
    void openWpAdmin(siteId, user.login);
  };

  return (
    <Sheet onClose={close} dismissOnOutsideClick={OUTSIDE_CLICK_CLOSES['login-as']} width={480} label={`Log In As · ${site.name}`}>
      <div className="flex shrink-0 items-center gap-3 border-b border-sep px-5 pt-4 pb-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-[9px] bg-accent text-white shadow-[0_1px_2px_rgb(0_0_0/0.15)]">
          <Users className="size-[18px]" strokeWidth={1.9} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-tight font-semibold">Log In As</div>
          <div className="truncate text-[12.5px] text-fg-2">{site.name} · Choose an administrator</div>
        </div>
        <CloseButton onClick={close} />
      </div>

      <div className="scroll-thin min-h-[150px] flex-1 overflow-y-auto px-5 py-4" data-login-as={load.phase === 'ready' && load.users.length === 0 ? 'empty' : load.phase}>
        {load.phase === 'loading' ? (
          <div className="flex items-center gap-2.5 py-6 text-[13px] text-fg-2">
            <Spinner className="size-4" />
            Asking WordPress for its administrators…
          </div>
        ) : load.phase === 'error' ? (
          <div className="space-y-3">
            <Banner level="danger" message={load.message} />
            {!running && <div className="text-[12.5px] text-fg-2">Start {site.name}, then try again: WordPress lists its users only while the site runs.</div>}
          </div>
        ) : load.users.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-6 text-center">
            <UserRound className="size-6 text-fg-3" strokeWidth={1.7} />
            <div className="text-[13px] font-medium">No administrator</div>
            <div className="max-w-[340px] text-[12.5px] text-fg-2">WordPress lists no user with the Administrator role on {site.name}. WP Admin still opens its login page.</div>
          </div>
        ) : (
          <Group>
            {load.users.map((user) => {
              const named = user.displayName && user.displayName !== user.login;
              // ⌥-click or right-click: "Open in ▸" (main builds the URL once a browser is picked).
              const openIn = siteLinkHandlers(() => ({ kind: 'wpAdmin', siteId, user: user.login }));
              return (
                <button
                  key={user.login}
                  type="button"
                  data-admin-user={user.login}
                  aria-label={named ? `${user.displayName} (${user.login})` : user.login}
                  title="Open WP Admin logged in as this user (⌥-click: choose the browser)"
                  className="flex w-full items-center gap-3 border-b border-sep px-3.5 py-2.5 text-left last:border-b-0 hover:bg-fill focus-visible:bg-fill focus-visible:outline-none"
                  onContextMenu={openIn.onContextMenu}
                  onClick={(e) => (e.altKey ? openIn.onClick(e) : logInAs(user))}
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[12px] font-semibold text-accent">{userInitials(user)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">{named ? user.displayName : user.login}</span>
                    {named && <span className="block truncate text-[12px] text-fg-2">{user.login}</span>}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-fg-3" strokeWidth={2} />
                </button>
              );
            })}
          </Group>
        )}
      </div>

      <SheetFooter left={load.phase === 'ready' && load.users.length > 0 ? 'A one-time link that works for 60 seconds: no password asked.' : undefined}>
        {load.phase === 'error' && (
          <Button icon={RotateCw} onClick={() => setAttempt((n) => n + 1)}>
            Try Again
          </Button>
        )}
        <Button variant={load.phase === 'ready' && load.users.length === 0 ? 'primary' : 'default'} onClick={close}>
          {load.phase === 'ready' && load.users.length > 0 ? 'Cancel' : 'Close'}
        </Button>
      </SheetFooter>
    </Sheet>
  );
}
