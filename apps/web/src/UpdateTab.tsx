import { useCallback, useEffect, useState } from 'react';
import { api, type UpdateCheck, type UpdateStatus } from './api';
import { formatSize } from './format';
import { useT } from './i18n';
import { ConfirmDialog, Icon, useToast } from './ui';

/** After an update or rollback the server restarts: wait until it stops answering and answers again, then reload. */
async function waitForRestart(): Promise<void> {
  const up = () => fetch('/healthz', { cache: 'no-store' }).then((r) => r.ok, () => false);
  const start = Date.now();
  let wentDown = false;
  while (Date.now() - start < 3 * 60_000) {
    await new Promise((r) => setTimeout(r, 2000));
    const ok = await up();
    if (!ok) wentDown = true;
    else if (wentDown || Date.now() - start > 20_000) break;
  }
  location.reload();
}

/** Admin → Updates: installed version, check a signed manifest on the update server, update, go back. */
export function UpdateTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'apply' | 'rollback' | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [url, setUrl] = useState('');
  const [keys, setKeys] = useState('');

  const apply = useCallback((s: UpdateStatus) => {
    setStatus(s);
    setUrl(s.source.isDefault ? '' : s.source.url);
    setKeys(s.source.extraKeys.join('\n'));
  }, []);
  useEffect(() => {
    api.adminUpdate().then(apply).catch((e) => toast(err(e), 'error'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (restarting) {
    return (
      <section className="admin-section update-restarting" role="status">
        <h2>{t('updRestarting')}</h2>
        <p className="muted">{t('updRestartingBody')}</p>
      </section>
    );
  }
  if (!status) return null;

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
    }
    setBusy(false);
  };
  const restart = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
      return;
    }
    setRestarting(true);
    void waitForRestart();
  };

  const rev = status.current.revision;
  return (
    <section className="admin-section update">
      <dl className="update-facts">
        <dt>{t('updCurrent')}</dt>
        <dd>
          <strong>{status.current.version}</strong>
          {rev && <span className="muted"> ({rev})</span>}
        </dd>
      </dl>

      {!status.canApply && status.reason && <p className="form-notice">{t('updWhyNot', { why: t(`updWhy_${status.reason}` as 'updWhy_no_tar') })}</p>}

      <div className="row-gap">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() =>
            void guard(async () => {
              setCheck(null);
              setCheck(await api.adminCheckUpdate());
            })
          }
        >
          <Icon name="sync" /> {busy && !check ? t('updChecking') : t('updCheck')}
        </button>
        {status.hasPrevious && status.canApply && (
          <button type="button" className="link" onClick={() => setDialog('rollback')}>
            {t('updRollback')}
          </button>
        )}
      </div>
      <p className="muted small">{t('updPrivacy')}</p>

      {check && (
        <div className={`update-result ${check.newer ? 'newer' : ''}`}>
          <p>
            <strong>{check.newer ? t('updAvailable') : t('updUpToDate')}</strong>
          </p>
          <dl className="update-facts">
            <dt>{t('updLatest')}</dt>
            <dd>
              {check.version}
              {check.releasedAt && <span className="muted"> · {check.releasedAt}</span>}
              <span className="muted"> · {formatSize(check.size)}</span>
            </dd>
          </dl>
          <p className={check.verified ? 'ok-text' : 'form-error'}>
            <Icon name={check.verified ? 'check' : 'alert'} /> {check.verified ? t('updVerified') : t('updUnverified')}
          </p>
          {check.notes && (
            <>
              <h3>{t('updNotes')}</h3>
              <pre className="update-notes">{check.notes}</pre>
            </>
          )}
          {check.notesUrl && /^https?:\/\//.test(check.notesUrl) && (
            <p>
              <a href={check.notesUrl} target="_blank" rel="noopener noreferrer">
                {t('updNotesLink')}
              </a>
            </p>
          )}
          {check.newer && check.verified && status.canApply && (
            <button type="button" className="primary" disabled={busy} onClick={() => setDialog('apply')}>
              {t('updInstall')}
            </button>
          )}
        </div>
      )}

      <form
        className="brand-text update-source"
        onSubmit={(e) => {
          e.preventDefault();
          void guard(async () => {
            apply(await api.adminSaveUpdateSource({ url: url.trim() || null, keys: keys.split('\n').map((k) => k.trim()).filter(Boolean) }));
            setCheck(null);
            toast(t('updSaved'));
          });
        }}
      >
        <label className="field">
          <span>{t('updSource')}</span>
          <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={status.source.defaultUrl} maxLength={1000} spellCheck={false} />
          <small className="muted">{t('updSourceHint')}</small>
        </label>
        <label className="field">
          <span>{t('updKeys')}</span>
          <textarea value={keys} onChange={(e) => setKeys(e.target.value)} rows={3} spellCheck={false} />
          <small className="muted">{t('updKeysHint')}</small>
        </label>
        <div className="row-gap">
          <button type="submit" className="primary" disabled={busy}>
            {t('save')}
          </button>
          {(url || keys) && (
            <button type="button" className="link" onClick={() => (setUrl(''), setKeys(''))}>
              {t('updUseDefault')}
            </button>
          )}
        </div>
      </form>

      {dialog === 'apply' && check && (
        <ConfirmDialog title={t('updConfirmTitle', { version: check.version })} message={t('updConfirmBody')} confirmLabel={t('updInstall')} onClose={() => setDialog(null)} onConfirm={() => restart(() => api.adminApplyUpdate(check.version))} />
      )}
      {dialog === 'rollback' && <ConfirmDialog title={t('updRollbackTitle')} message={t('updRollbackBody')} confirmLabel={t('updRollback')} danger onClose={() => setDialog(null)} onConfirm={() => restart(() => api.adminRollbackUpdate())} />}
    </section>
  );
}
