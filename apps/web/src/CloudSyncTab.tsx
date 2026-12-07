import { useCallback, useEffect, useState } from 'react';
import { api, type SyncClientAdmin, type SyncProvider } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

/** Admin: the OAuth client that lets people connect their Google Drive / OneDrive. The secret is write-only. */
export function CloudSyncTab({ provider }: { provider: SyncProvider }) {
  const k = provider === 'google' ? 'gsync' : 'msync';
  const { t, err } = useT();
  const toast = useToast();
  const [st, setSt] = useState<SyncClientAdmin | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [tenant, setTenant] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const load = useCallback(() => api.adminSyncClient(provider).then(setSt).catch((e) => toast(err(e), 'error')), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!st) return <p className="muted pad">{t('loading')}</p>;

  return (
    <div className="admin-mail">
      <section className={`mail-card mail-hero ${st.configured ? 'on' : 'off'}`} aria-live="polite">
        <span className="mail-dot" aria-hidden="true" />
        <div>
          <strong>{t(`${k}${st.configured ? 'On' : 'Off'}` as 'gsyncOn')}</strong>
          <p className="muted">{t(`${k}${st.configured ? 'OnHint' : 'OffHint'}` as 'gsyncOnHint')}</p>
          {!st.redirectUri && <p className="small" role="alert">{t(`${k}NoPublicUrl` as 'gsyncNoPublicUrl')}</p>}
        </div>
      </section>

      <section className="mail-card">
        <h2>{t(`${k}SetupTitle` as 'gsyncSetupTitle')}</h2>
        <ol className="small">
          <li>{t(`${k}Step1` as 'gsyncStep1')}</li>
          <li>{t(`${k}Step2` as 'gsyncStep2')}</li>
          <li>
            {t(`${k}Step3` as 'gsyncStep3')}
            {st.redirectUri && (
              <span className="inline-form">
                <input readOnly value={st.redirectUri} aria-label={t(`${k}Redirect` as 'gsyncRedirect')} onFocus={(e) => e.currentTarget.select()} />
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
            setSt(await api.adminSaveSyncClient(provider, clientId, secret, tenant));
            setClientId('');
            setSecret('');
            setTenant('');
            toast(t(`${k}Saved` as 'gsyncSaved'));
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>{t(`${k}Client` as 'gsyncClient')}</h2>
        <p className="muted small">{t(`${k}SourceNote` as 'gsyncSourceNote')}</p>
        <label className="field">
          <span>{t(`${k}ClientId` as 'gsyncClientId')}</span>
          <input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} maxLength={300} required />
        </label>
        {provider === 'm365' && (
          <label className="field">
            <span>{t('msyncTenant')}</span>
            <input value={tenant} onChange={(e) => setTenant(e.target.value)} placeholder="common" autoComplete="off" spellCheck={false} maxLength={100} />
            <small className="muted">{t('msyncTenantHint')}</small>
          </label>
        )}
        <label className="field">
          <span>{t(`${k}ClientSecret` as 'gsyncClientSecret')}</span>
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
            <p className="muted small">{t(`${k}ResetBody` as 'gsyncResetBody')}</p>
          </div>
          <button type="button" className="danger-text" onClick={() => setConfirmReset(true)}>
            {t('mailReset')}
          </button>
        </section>
      )}
      {confirmReset && (
        <ConfirmDialog
          title={t('mailReset')}
          message={t(`${k}ResetConfirm` as 'gsyncResetConfirm')}
          confirmLabel={t('mailReset')}
          danger
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            try {
              setSt(await api.adminResetSyncClient(provider));
            } catch (ex) {
              toast(err(ex), 'error');
            }
          }}
        />
      )}
    </div>
  );
}
