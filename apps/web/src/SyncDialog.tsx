import { useCallback, useEffect, useState } from 'react';
import { api, type SyncPairDto, type SyncProvider, type SyncState } from './api';
import { FolderPicker, type PickedFolder } from './FolderPicker';
import { formatDate } from './format';
import { useT } from './i18n';
import { ConfirmDialog, Modal, useToast } from './ui';

/** Cloud sync for the signed-in person: their folders paired with a Google Drive folder, kept equal in both directions. */
export function SyncDialog({ onClose }: { onClose: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const [state, setState] = useState<SyncState | null>(null);
  const [provider, setProvider] = useState<SyncProvider>('google');
  const [picked, setPicked] = useState<PickedFolder | null>(null);
  const [shareGroup, setShareGroup] = useState('');
  const [shareRole, setShareRole] = useState<'viewer' | 'editor'>('viewer');
  const [remote, setRemote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SyncPairDto | null>(null);

  const load = useCallback(
    () => api.syncState().then(setState).catch((e) => toast(err(e), 'error')),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => void load(), [load]);
  // When sync is limited to groups the folder has to go to one of them: start on the first.
  useEffect(() => {
    if (state?.restricted && !shareGroup && state.shareGroups[0]) setShareGroup(state.shareGroups[0].id);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  // Start on a cloud the administrator has actually enabled.
  useEffect(() => {
    if (state && !state[provider].available) setProvider(state.google.available ? 'google' : 'm365');
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  // While something runs, look again soon.
  useEffect(() => {
    if (!state?.pairs.some((p) => p.running)) return;
    const id = setTimeout(() => void load(), 2000);
    return () => clearTimeout(id);
  }, [state, load]);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title={t('syncTitle')} onClose={onClose} wide>
      {!state ? (
        <p className="muted">{t('loading')}</p>
      ) : (
        <div className="sync">
          <p className="muted small">{t('syncIntro')}</p>

          {state.pairs.length === 0 ? (
            <p className="empty">{t('syncNone')}</p>
          ) : (
            <ul className="sync-list">
              {state.pairs.map((p) => (
                <li key={p.id} className={p.lastError ? 'bad' : undefined}>
                  <div>
                    <strong>{p.localName}</strong> <span className="muted">↔ {p.provider === 'm365' ? t('syncProviderM365') : t('syncProviderGoogle')}</span>
                    <small className="muted">
                      {p.running ? t('syncRunning') : p.lastRunAt ? t('syncLast', { when: formatDate(p.lastRunAt) }) : t('syncNever')}
                      {!p.enabled && ` · ${t('syncPaused')}`}
                    </small>
                    {p.lastError && <small className="form-error">{p.lastError === 'deletions_held' ? t('syncHeld') : p.lastError}</small>}
                  </div>
                  <div className="actions">
                    <button type="button" disabled={busy !== null || p.running} onClick={() => act(`run${p.id}`, async () => {
                      const r = await api.syncRun(p.id);
                      toast(r.report ? t('syncDone', { up: r.report.uploaded, down: r.report.downloaded, conflicts: r.report.conflicts }) : t('syncRunning'));
                      await load();
                    })}>
                      {t('syncNow')}
                    </button>
                    <button type="button" disabled={busy !== null} onClick={() => act(`en${p.id}`, async () => (await api.syncSetEnabled(p.id, !p.enabled), load()))}>
                      {p.enabled ? t('syncPause') : t('syncResume')}
                    </button>
                    <button type="button" className="danger-text" disabled={busy !== null} onClick={() => setRemoving(p)}>
                      {t('syncDisconnect')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <h2>{t('syncAddTitle')}</h2>
          {!state.allowed ? (
            <p className="muted" role="note">{t('syncNotAllowed')}</p>
          ) : !state.google.available && !state.m365.available ? (
            <p className="muted" role="note">{t('syncUnavailable')}</p>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act('connect', async () => {
                  if (!picked) return;
                  const r = await api.syncConnect(provider, picked.id, remote, shareGroup ? { groupId: shareGroup, role: shareRole } : undefined);
                  window.location.assign(r.url); // Google's consent page; it sends the person back here
                });
              }}
            >
              <label className="field">
                <span>{t('syncCloud')}</span>
                <select value={provider} onChange={(e) => setProvider(e.target.value as SyncProvider)}>
                  {state.google.available && <option value="google">{t('syncProviderGoogle')}</option>}
                  {state.m365.available && <option value="m365">{t('syncProviderM365')}</option>}
                </select>
              </label>
              <div className="field">
                <span>{t('syncLocalFolder')}</span>
                <FolderPicker value={picked} onChange={setPicked} />
              </div>
              <label className="field">
                <span>{t('syncShareWith')}</span>
                <select value={shareGroup} onChange={(e) => setShareGroup(e.target.value)}>
                  {!state.restricted && <option value="">{t('syncShareNone')}</option>}
                  {state.shareGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <small className="muted">{t(state.restricted ? 'syncShareRequired' : 'syncShareHint')}</small>
              </label>
              {shareGroup && (
                <label className="field">
                  <span>{t('syncShareRole')}</span>
                  <select value={shareRole} onChange={(e) => setShareRole(e.target.value as 'viewer' | 'editor')}>
                    <option value="viewer">{t('syncRoleViewer')}</option>
                    <option value="editor">{t('syncRoleEditor')}</option>
                  </select>
                </label>
              )}
              <label className="field">
                <span>{t(provider === 'm365' ? 'syncRemoteFolderM365' : 'syncRemoteFolder')}</span>
                <input value={remote} onChange={(e) => setRemote(e.target.value)} placeholder={provider === 'm365' ? 'Documents/Work' : 'https://drive.google.com/drive/folders/…'} autoComplete="off" spellCheck={false} maxLength={500} />
                <small className="muted">{t(provider === 'm365' ? 'syncRemoteHintM365' : 'syncRemoteHint')}</small>
              </label>
              <div className="actions left">
                <button type="submit" className="primary" disabled={busy !== null || !picked || (state.restricted && !shareGroup)}>
                  {t('syncConnect', { name: provider === 'm365' ? t('syncProviderM365') : t('syncProviderGoogle') })}
                </button>
              </div>
            </form>
          )}
          <p className="muted small">{t('syncRules')}</p>
        </div>
      )}
      {removing && (
        <ConfirmDialog
          title={t('syncDisconnect')}
          message={t('syncDisconnectBody', { name: removing.localName })}
          confirmLabel={t('syncDisconnect')}
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await api.syncRemove(removing.id);
            await load();
          }}
        />
      )}
    </Modal>
  );
}
