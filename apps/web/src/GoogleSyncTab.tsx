import { useCallback, useEffect, useState } from 'react';
import { api, type GoogleSyncAdmin } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

/** Admin: the Google OAuth client that lets people connect their Drive. The secret is write-only. */
export function GoogleSyncTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [st, setSt] = useState<GoogleSyncAdmin | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const load = useCallback(() => api.adminSyncGoogle().then(setSt).catch((e) => toast(err(e), 'error')), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!st) return <p className="muted pad">{t('loading')}</p>;

  return (
    <div className="admin-mail">
      <section className={`mail-card mail-hero ${st.configured ? 'on' : 'off'}`} aria-live="polite">
        <span className="mail-dot" aria-hidden="true" />
        <div>
          <strong>{t(st.configured ? 'gsyncOn' : 'gsyncOff')}</strong>
          <p className="muted">{t(st.configured ? 'gsyncOnHint' : 'gsyncOffHint')}</p>
          {!st.redirectUri && <p className="small" role="alert">{t('gsyncNoPublicUrl')}</p>}
        </div>
      </section>

      <section className="mail-card">
        <h2>{t('gsyncSetupTitle')}</h2>
        <ol className="small">
          <li>{t('gsyncStep1')}</li>
          <li>{t('gsyncStep2')}</li>
          <li>
            {t('gsyncStep3')}
            {st.redirectUri && (
              <span className="inline-form">
                <input readOnly value={st.redirectUri} aria-label={t('gsyncRedirect')} onFocus={(e) => e.currentTarget.select()} />
                <button type="button" onClick={() => void navigator.clipboard?.writeText(st.redirectUri!).then(() => toast(t('copied')))}>
                  {t('copy')}
                </button>
              </span>
            )}
          </li>
        </ol>
      </section>

      <form
        className="mail-card mail-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            setSt(await api.adminSaveSyncGoogle(clientId, secret));
            setClientId('');
            setSecret('');
            toast(t('gsyncSaved'));
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>{t('gsyncClient')}</h2>
        <p className="muted small">{t('gsyncSourceNote')}</p>
        <label className="field">
          <span>{t('gsyncClientId')}</span>
          <input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} maxLength={300} required />
        </label>
        <label className="field">
          <span>{t('gsyncClientSecret')}</span>
          <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" maxLength={300} required />
          <small className="muted">{t('mailPasswordHint')}</small>
        </label>
        <div className="actions left">
          <button type="submit" className="primary" disabled={busy || !clientId.trim() || !secret}>
            {t('mailSave')}
          </button>
        </div>
      </form>

      {st.source === 'ui' && (
        <section className="mail-card danger-zone">
          <div>
            <h2>{t('mailDangerTitle')}</h2>
            <p className="muted small">{t('gsyncResetBody')}</p>
          </div>
          <button type="button" className="danger-text" onClick={() => setConfirmReset(true)}>
            {t('mailReset')}
          </button>
        </section>
      )}
      {confirmReset && (
        <ConfirmDialog
          title={t('mailReset')}
          message={t('gsyncResetConfirm')}
          confirmLabel={t('mailReset')}
          danger
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            try {
              setSt(await api.adminResetSyncGoogle());
            } catch (ex) {
              toast(err(ex), 'error');
            }
          }}
        />
      )}
    </div>
  );
}
