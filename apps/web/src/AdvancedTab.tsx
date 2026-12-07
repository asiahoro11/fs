import { useEffect, useState } from 'react';
import { api, type AuthProviders } from './api';
import { extraAdvancedSections } from './advancedSections';
import { useFeatures } from './features';
import { useT } from './i18n';
import { AgentSettings } from './AgentSettings';
import { CloudSyncTab } from './CloudSyncTab';
import { MailTab } from './MailTab';
import { SyncAdminTab } from './SyncAdminTab';

/** Read-only status of the sign-in providers. They are configured on the server (environment / file) for now. */
function SignInProviders() {
  const { t } = useT();
  const [p, setP] = useState<AuthProviders | null>(null);
  useEffect(() => void api.authProviders().then(setP).catch(() => setP({ local: true, registration: false, providers: [] })), []);
  if (!p) return <p className="muted pad">{t('loading')}</p>;
  const rows = [
    { key: 'local', label: t('advLocal'), on: p.local },
    { key: 'oidc', label: t('advOidc'), on: p.providers.some((x) => x.type === 'oidc') },
    { key: 'ldap', label: t('advLdap'), on: p.providers.some((x) => x.type === 'ldap') },
  ];
  return (
    <div className="admin-mail">
      <section className="mail-card">
        <h2>{t('advSignInTitle')}</h2>
        <p className="muted small">{t('advSignInNote')}</p>
        <ul className="mail-prio">
          {rows.map((r) => (
            <li key={r.key} className={r.on ? 'current' : undefined}>
              <span>{r.label}</span>
              <span className="badge">{r.on ? t('advEnabled') : t('advNotConfigured')}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** Admin "Advanced" page: server-level settings in one place (outgoing mail, single sign-on, and any section a build registers). */
export function AdvancedTab() {
  const { t } = useT();
  const features = useFeatures();
  const sections = [
    { id: 'smtp', label: t('adminMail'), Component: MailTab },
    { id: 'sso', label: t('advSignIn'), Component: SignInProviders },
    { id: 'gsync', label: t('advGoogleSync'), Component: () => <CloudSyncTab provider="google" /> },
    { id: 'msync', label: t('advM365Sync'), Component: () => <CloudSyncTab provider="m365" /> },
    ...(features.sync ? [{ id: 'syncall', label: t('advSyncAll'), Component: SyncAdminTab }] : []),
    ...(features.agentAdmin ? [{ id: 'agent', label: t('advAgent'), Component: AgentSettings }] : []),
    ...extraAdvancedSections(),
  ];
  // /agent/admin (the old address of the connection settings) opens this section
  const [id, setId] = useState(location.pathname.startsWith('/agent/admin') && features.agentAdmin ? 'agent' : sections[0]!.id);
  const cur = sections.find((s) => s.id === id) ?? sections[0]!;
  return (
    <>
      <div role="tablist" className="tabs sub-tabs" aria-label={t('adminAdvanced')}>
        {sections.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={cur.id === s.id} className={cur.id === s.id ? 'active' : undefined} onClick={() => setId(s.id)}>
            {s.label}
          </button>
        ))}
      </div>
      <cur.Component />
    </>
  );
}
