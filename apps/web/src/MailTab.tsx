import { useCallback, useEffect, useState } from 'react';
import { api, type MailAdminStatus } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

/**
 * Outgoing-mail (SMTP) settings. The form always starts from the defaults: it never shows what is configured or saved
 * (the server does not even return it), and the password is write-only. Saving replaces the settings in effect.
 */
export function MailTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [st, setSt] = useState<MailAdminStatus | null>(null);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('465');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [from, setFrom] = useState('');
  const [testTo, setTestTo] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | 'reset' | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = useCallback(() => api.adminMail().then(setSt).catch((e) => toast(err(e), 'error')), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!st) return <p className="muted pad">{t('loading')}</p>;

  const portNum = Number(port);
  const portOk = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  const complete = host.trim() && portOk && user.trim() && password && from.trim();
  const defaultForm = () => {
    setHost('');
    setPort(String(st.defaults.port));
    setUser('');
    setPassword('');
    setFrom('');
  };

  return (
    <div className="admin-mail">
      <p className="muted">{t('mailIntro')}</p>

      <dl className="kv">
        <dt>{t('mailStatus')}</dt>
        <dd>{t(`mailSource_${st.source}` as const)}</dd>
      </dl>
      {st.error && (
        <p className="notice" role="alert">
          {t('mailBroken', { error: st.error })}
        </p>
      )}
      {!st.available && <p className="notice">{t('mailUnavailable')}</p>}

      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!complete) return;
          setBusy('save');
          try {
            setSt(await api.adminSaveMail({ host: host.trim(), port: portNum, user: user.trim(), password, from: from.trim() }));
            defaultForm(); // back to the defaults: nothing that was typed stays on screen
            toast(t('mailSaved'));
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(null);
          }
        }}
      >
        <p className="muted small">{t('mailFormNote')}</p>
        <label className="field">
          <span>{t('mailHost')}</span>
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="smtp.example.com" maxLength={253} autoComplete="off" spellCheck={false} disabled={!st.available} />
        </label>
        <label className="field">
          <span>{t('mailPort')}</span>
          <input list="mail-ports" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} autoComplete="off" disabled={!st.available} />
          <datalist id="mail-ports">
            <option value="465" />
            <option value="587" />
          </datalist>
          <small className="muted">{t('mailPortHint')}</small>
        </label>
        <label className="field">
          <span>{t('mailUser')}</span>
          <input value={user} onChange={(e) => setUser(e.target.value)} maxLength={254} autoComplete="off" spellCheck={false} disabled={!st.available} />
        </label>
        <label className="field">
          <span>{t('mailPassword')}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={500} autoComplete="new-password" disabled={!st.available} />
          <small className="muted">{t('mailPasswordHint')}</small>
        </label>
        <label className="field">
          <span>{t('mailFrom')}</span>
          <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="fs <admin@example.com>" maxLength={320} autoComplete="off" spellCheck={false} disabled={!st.available} />
          <small className="muted">{t('mailFromHint')}</small>
        </label>
        <div className="actions left">
          <button type="submit" className="primary" disabled={!st.available || busy !== null || !complete}>
            {t('mailSave')}
          </button>
          {st.hasSaved && (
            <button type="button" disabled={busy !== null} onClick={() => setConfirmReset(true)}>
              {t('mailReset')}
            </button>
          )}
        </div>
      </form>

      {st.active && (
        <>
          <h2 className="share-subhead">{t('mailTestSend')}</h2>
          <div className="inline-form">
            <input type="email" aria-label={t('mailTestTo')} placeholder={t('mailTestPlaceholder')} value={testTo} onChange={(e) => setTestTo(e.target.value)} maxLength={254} />
            <button
              type="button"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('test');
                try {
                  await api.adminTestMail(testTo.trim() || undefined);
                  toast(t('mailTestOk'));
                } catch (ex) {
                  const code = (ex as { code?: string }).code;
                  toast(code === 'mail_failed' ? t('mailTestFailed', { reason: (ex as Error).message }) : err(ex), 'error');
                } finally {
                  setBusy(null);
                }
              }}
            >
              {t('mailTestSend')}
            </button>
          </div>
        </>
      )}

      {confirmReset && (
        <ConfirmDialog
          title={t('mailReset')}
          message={t('mailResetConfirm')}
          confirmLabel={t('mailReset')}
          danger
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            setBusy('reset');
            try {
              setSt(await api.adminResetMail());
              toast(t('mailResetDone'));
            } catch (ex) {
              toast(err(ex), 'error');
            } finally {
              setBusy(null);
            }
          }}
        />
      )}
    </div>
  );
}
