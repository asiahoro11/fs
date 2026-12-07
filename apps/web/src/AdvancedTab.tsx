import { useState } from 'react';
import { extraAdvancedSections } from './advancedSections';
import { useFeatures } from './features';
import { useT } from './i18n';
import { AgentSettings } from './AgentSettings';
import { AgentView } from './AgentView';
import { CloudSyncTab } from './CloudSyncTab';
import { MailTab } from './MailTab';
import { SsoSettings } from './SsoSettings';
import { SyncAdminTab } from './SyncAdminTab';
import { SyncDialog } from './SyncDialog';

/** The administrator's own cloud-sync pairs (everyone else reaches them from the sidebar): a button that opens the same dialog. */
function MySync() {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="pad">
      <p className="muted">{t('advMySyncNote')}</p>
      <button type="button" className="primary" onClick={() => setOpen(true)}>
        {t('syncNav')}
      </button>
      {open && <SyncDialog onClose={() => setOpen(false)} />}
    </div>
  );
}

/** Admin "Advanced" page: server-level settings in one place (outgoing mail, single sign-on, and any section a build registers). */
export function AdvancedTab() {
  const { t } = useT();
  const features = useFeatures();
  const sections = [
    { id: 'smtp', label: t('adminMail'), Component: MailTab },
    { id: 'sso', label: t('advSignIn'), Component: SsoSettings },
    { id: 'gsync', label: t('advGoogleSync'), Component: () => <CloudSyncTab provider="google" /> },
    { id: 'msync', label: t('advM365Sync'), Component: () => <CloudSyncTab provider="m365" /> },
    ...(features.sync ? [{ id: 'mysync', label: t('advMySync'), Component: MySync }] : []),
    ...(features.sync ? [{ id: 'syncall', label: t('advSyncAll'), Component: SyncAdminTab }] : []),
    ...(features.agent ? [{ id: 'myagent', label: t('advMyAgent'), Component: AgentView }] : []),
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
