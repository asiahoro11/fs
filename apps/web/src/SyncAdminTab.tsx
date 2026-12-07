import { useCallback, useEffect, useState } from 'react';
import { api, type SyncAccess, type SyncPairAdmin } from './api';
import { formatDate } from './format';
import { useT } from './i18n';
import { useToast } from './ui';

/**
 * Admin > Advanced > Cloud sync: who may use it (everybody, or only members of chosen groups) and every connection people have made.
 * The OAuth keys of each cloud are on the Google Drive / OneDrive tabs.
 */
export function SyncAdminTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [access, setAccess] = useState<SyncAccess | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [pairs, setPairs] = useState<SyncPairAdmin[] | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, p] = await Promise.all([api.adminSyncAccess(), api.adminSyncPairs()]);
      setAccess(a);
      setChosen(a.groupIds);
      setPairs(p.pairs);
    } catch (e) {
      toast(err(e), 'error');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  // Connections that are syncing right now: look again soon.
  useEffect(() => {
    if (!pairs?.some((p) => p.running)) return;
    const id = setTimeout(() => void load(), 3000);
    return () => clearTimeout(id);
  }, [pairs, load]);

  if (!access || !pairs) return <p className="muted pad">{t('loading')}</p>;
  const dirty = chosen.length !== access.groupIds.length || chosen.some((g) => !access.groupIds.includes(g));
  const cloud = (p: string) => (p === 'm365' ? t('syncProviderM365') : t('syncProviderGoogle'));

  return (
    <div className="admin-mail">
      <section className="mail-card">
        <h2>{t('syncAccessTitle')}</h2>
        <p className="muted small">{t(access.groupIds.length ? 'syncAccessLimited' : 'syncAccessOpen')}</p>
        {access.groups.length === 0 ? (
          <p className="muted small">{t('syncAccessNoGroups')}</p>
        ) : (
          <fieldset className="field">
            <legend>{t('syncAccessGroups')}</legend>
            {access.groups.map((g) => (
              <label key={g.id} className="check">
                <input type="checkbox" checked={chosen.includes(g.id)} onChange={(e) => setChosen(e.target.checked ? [...chosen, g.id] : chosen.filter((x) => x !== g.id))} /> {g.name}
              </label>
            ))}
            <small className="muted">{t('syncAccessHint')}</small>
          </fieldset>
        )}
        <div className="actions left">
          <button
            type="button"
            className="primary"
            disabled={busy || !dirty}
            onClick={async () => {
              setBusy(true);
              try {
                const a = await api.adminSaveSyncAccess(chosen);
                setAccess(a);
                setChosen(a.groupIds);
                toast(t('syncAccessSaved'));
              } catch (e) {
                toast(err(e), 'error');
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('mailSave')}
          </button>
        </div>
      </section>

      <section className="mail-card">
        <div className="agent-head">
          <h2>{t('syncAllTitle')}</h2>
          <button type="button" onClick={() => void load()}>{t('agRefresh')}</button>
        </div>
        <p className="muted small">{t('syncAllHelp')}</p>
        {pairs.length === 0 ? (
          <p className="muted">{t('syncAllNone')}</p>
        ) : (
          <div className="table-wrap">
            <table className="sync-all">
              <thead>
                <tr>
                  <th>{t('syncAllPerson')}</th>
                  <th>{t('syncAllFolder')}</th>
                  <th>{t('syncCloud')}</th>
                  <th>{t('syncAllStatus')}</th>
                  <th>{t('syncAllFiles')}</th>
                </tr>
              </thead>
              <tbody>
                {pairs.map((p) => (
                  <tr key={p.id}>
                    <td>
                      {p.user}
                      <div className="muted small">{p.email}</div>
                    </td>
                    <td>{p.folder}</td>
                    <td>{cloud(p.provider)}</td>
                    <td>
                      {p.running ? t('syncRunning') : p.lastRunAt ? t('syncLast', { when: formatDate(p.lastRunAt) }) : t('syncNever')}
                      {!p.enabled && ` · ${t('syncPaused')}`}
                      {p.lastError && <div className="form-error small">{p.lastError === 'deletions_held' ? t('syncHeld') : p.lastError}</div>}
                    </td>
                    <td>{p.items}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
