import { useEffect, useState } from 'react';
import { api, hasToken, setToken, setUnauthorizedHandler, type Storage, type User } from './api';
import { AdminView } from './AdminView';
import { AgentView } from './AgentView';
import { EditorView } from './EditorView';
import type { Features } from './editors';
import { FeaturesProvider, useFeatures } from './features';
import { SecurityDialog } from './Security';
import { SyncDialog } from './SyncDialog';
import { GroupsView } from './GroupsView';
import { RecoveryView } from './RecoveryView';
import { FolderView, SharedView, TrashView } from './Files';
import { useT } from './i18n';
import { Login, ResetPassword } from './Login';
import { PublicShare } from './PublicShare';
import { formatSize } from './format';
import { navigate, parse, usePath } from './router';
import { UploadProvider } from './uploads';
import { Icon, LangSwitch, useToast, type IconName } from './ui';

export function App() {
  const { t } = useT();
  const path = usePath();
  const route = parse(path);
  const [user, setUser] = useState<User | null>(null);
  // Returning from single sign-on: /?sso=<one-time code> (or ?sso_error=<code>). Read once, then clean the URL.
  const [sso] = useState(() => {
    const q = new URLSearchParams(location.search);
    return { code: q.get('sso'), error: q.get('sso_error') ?? undefined };
  });
  const [ssoError, setSsoError] = useState<string | undefined>(sso.error);
  const [checking, setChecking] = useState(hasToken() || !!sso.code);
  // What the server offers (e.g. the office editor). Routes wait for it, so /edit/:id picks the right editor.
  const [features, setFeatures] = useState<Features | null>(null);
  useEffect(() => {
    if (!user) return setFeatures(null);
    api
      .me()
      .then((r) => setFeatures(r.features ?? {}))
      .catch(() => setFeatures({}));
  }, [user]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setToken(null);
      setUser(null);
    });
    if (sso.code || sso.error) history.replaceState(null, '', location.pathname);
    if (sso.code) {
      api
        .ssoExchange(sso.code)
        .then((r) => (setToken(r.token), setUser(r.user)))
        .catch(() => setSsoError('login_expired'))
        .finally(() => setChecking(false));
      return;
    }
    if (!hasToken()) return;
    api
      .me()
      .then((r) => setUser(r.user))
      .catch(() => setToken(null))
      .finally(() => setChecking(false));
  }, []);

  if (route.page === 'public') return <PublicShare token={route.token} />;
  if (route.page === 'reset') return <ResetPassword />;
  if (checking) return null;
  if (!user) return <Login onLogin={setUser} initialError={ssoError} />;
  if (!features) return null;

  return (
    <FeaturesProvider value={features}>
    <UploadProvider>
      <Shell
        user={user}
        onLogout={async () => {
          await api.logout().catch(() => {});
          setToken(null);
          setUser(null);
          navigate('/');
        }}
      >
        {route.page === 'folder' && <FolderView user={user} folderId={route.id} />}
        {route.page === 'shared' && <SharedView />}
        {route.page === 'trash' && <TrashView />}
        {route.page === 'groups' && <GroupsView user={user} />}
        {route.page === 'agent' && (features.agent ? <AgentView /> : <p className="empty">{t('forbiddenPage')}</p>)}
        {route.page === 'recovery' && <RecoveryView onChanged={() => window.dispatchEvent(new Event('fs:recovery-changed'))} />}
        {route.page === 'admin' && (user.isAdmin ? <AdminView me={user} /> : <p className="empty">{t('forbiddenPage')}</p>)}
        {route.page === 'edit' && <EditorView key={route.id} id={route.id} />}
      </Shell>
    </UploadProvider>
    </FeaturesProvider>
  );
}

function StorageMeter() {
  const { t } = useT();
  const path = usePath();
  const [s, setS] = useState<Storage | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .me()
        .then((r) => live && setS(r.storage))
        .catch(() => {});
    void load();
    const timer = setInterval(load, 20_000); // picks up finished uploads / deletions
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [path]);
  if (!s) return null;
  const pct = s.quota > 0 ? Math.min(100, Math.round((s.used / s.quota) * 100)) : 0;
  return (
    <div className="storage-meter">
      {s.quota > 0 && (
        <progress value={pct} max={100} className={pct >= 90 ? 'full' : undefined} aria-label={t('storageUsed', { used: formatSize(s.used) })} />
      )}
      <small>
        {s.quota > 0
          ? t('storageOf', { used: formatSize(s.used), quota: formatSize(s.quota) })
          : t('storageUsed', { used: formatSize(s.used) })}
      </small>
    </div>
  );
}

/** How many held Office edits need attention (0 when the office integration is off). */
function useRecoveryCount(enabled: boolean): number {
  const path = usePath();
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const load = () =>
      api
        .recovery()
        .then((r) => live && setN(r.entries.length))
        .catch(() => {});
    void load();
    const timer = setInterval(load, 60_000);
    window.addEventListener('fs:recovery-changed', load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('fs:recovery-changed', load);
    };
  }, [enabled, path]);
  return n;
}

function Shell({ user, onLogout, children }: { user: User; onLogout: () => void; children: React.ReactNode }) {
  const { t } = useT();
  const [security, setSecurity] = useState(false);
  // Google sends the person back to /?sync=<result>: show the sync dialog with the outcome, then tidy the address.
  const [syncOpen, setSyncOpen] = useState(() => new URLSearchParams(window.location.search).has('sync'));
  const toast = useToast();
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('sync');
    if (!r) return;
    const known = ['connected', 'denied', 'expired', 'error'];
    toast(t(`syncResult_${known.includes(r) ? r : 'error'}` as 'syncResult_error'), r === 'connected' ? undefined : 'error');
    q.delete('sync');
    window.history.replaceState(null, '', `${window.location.pathname}${q.size ? `?${q}` : ''}${window.location.hash}`);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [twoFactor, setTwoFactor] = useState(!!user.twoFactor);
  const features = useFeatures();
  // Cloud sync is shown only to people an administrator allows (it can be limited to some groups).
  const [syncAllowed, setSyncAllowed] = useState(false);
  useEffect(() => {
    if (features.sync && !syncOpen) void api.syncState().then((s) => setSyncAllowed(s.allowed)).catch(() => setSyncAllowed(false));
  }, [features.sync, syncOpen]);
  const held = useRecoveryCount(!!features.office);
  const path = usePath();
  const route = parse(path);
  // Three groups, divided by a line: where the files are, tools that work on them, and administration.
  const items: Array<{ to: string; label: string; icon: IconName; active: boolean; action?: () => void; group: number }> = [
    { to: '/', label: t('myFiles'), icon: 'folder', active: route.page === 'folder', group: 0 },
    { to: '/shared', label: t('sharedWithMe'), icon: 'users', active: route.page === 'shared', group: 0 },
    { to: '/groups', label: t('groups'), icon: 'group', active: route.page === 'groups', group: 0 },
    { to: '/trash', label: t('trash'), icon: 'trash', active: route.page === 'trash', group: 0 },
    ...(features.sync && syncAllowed && !user.isAdmin ? [{ to: '/sync', label: t('syncNav'), icon: 'sync' as IconName, active: false, action: () => setSyncOpen(true), group: 1 }] : []),
    ...(features.agent && !user.isAdmin ? [{ to: '/agent', label: t('agentNav'), icon: 'code' as IconName, active: route.page === 'agent', group: 1 }] : []),
    ...(held > 0 ? [{ to: '/recovery', label: `${t('recovery')} (${held})`, icon: 'alert' as IconName, active: route.page === 'recovery', group: 1 }] : []),
    ...(user.isAdmin ? [{ to: '/admin', label: t('admin'), icon: 'settings' as IconName, active: route.page === 'admin', group: 2 }] : []),
  ];
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <Icon name="folder" size={22} /> {t('appName')}
        </div>
        <nav aria-label="Main">
          {items.map((i, n) => (
            <a
              key={i.to}
              className={n > 0 && items[n - 1]!.group !== i.group ? 'group-start' : undefined}
              href={i.to}
              aria-current={i.active ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault();
                if (i.action) i.action();
                else navigate(i.to);
              }}
            >
              <Icon name={i.icon} /> <span>{i.label}</span>
            </a>
          ))}
        </nav>
        <div className="sidebar-meter">
          <StorageMeter />
        </div>
        <div className="sidebar-foot">
          <LangSwitch />
          <div className="me">
            <div className="who">
              <strong>{user.name}</strong>
              <small>{user.email}</small>
            </div>
            <button type="button" className="icon-btn" aria-label={t('twoFactorMenu')} title={`${t('twoFactorMenu')} · ${t('twoFactorTitle')}: ${twoFactor ? t('twoFactorOn') : t('twoFactorOff')}`} onClick={() => setSecurity(true)}>
              <Icon name="shield" />
            </button>
            <button type="button" className="icon-btn" aria-label={t('signOut')} title={t('signOut')} onClick={onLogout}>
              <Icon name="logout" />
            </button>
          </div>
        </div>
      </aside>
      <main className="content">{children}</main>
      {syncOpen && <SyncDialog onClose={() => setSyncOpen(false)} />}
      {security && <SecurityDialog user={user} onClose={() => setSecurity(false)} onChanged={() => api.me().then((r) => setTwoFactor(!!r.user.twoFactor)).catch(() => {})} />}
    </div>
  );
}
