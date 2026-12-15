import { useCallback, useEffect, useState } from 'react';
import { api, type MailAdminStatus } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

const PRESETS = [
  { id: 'Gmail', host: 'smtp.gmail.com', port: 465, user: '' },
  { id: 'M365', host: 'smtp.office365.com', port: 587, user: '' },
  { id: 'Sendgrid', host: 'smtp.sendgrid.net', port: 587, user: 'apikey' },
  { id: 'Mailgun', host: 'smtp.mailgun.org', port: 587, user: '' },
] as const;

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
  const [showPw, setShowPw] = useState(false);
  const [from, setFrom] = useState('');
  const [preset, setPreset] = useState<string | null>(null);
  const [testTo, setTestTo] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | 'reset' | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = useCallback(() => api.adminMail().then(setSt).catch((e) => toast(err(e), 'error')), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!st) return <p className="muted pad">{t('loading')}</p>;

  const portNum = Number(port);
  const portOk = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  const complete = host.trim() && portOk && user.trim() && password && from.trim();
  const off = !st.available;
  const state = st.error ? 'broken' : st.active ? 'on' : 'off';
  const defaultForm = () => {
    setHost('');
    setPort(String(st.defaults.port));
    setUser('');
    setPassword('');
    setShowPw(false);
    setFrom('');
    setPreset(null);
  };
  const pick = (p: (typeof PRESETS)[number]) => {
    setPreset(p.id);
    setHost(p.host);
    setPort(String(p.port));
    if (p.user) setUser(p.user);
  };
  const presetNote = PRESETS.find((p) => p.id === preset);
  const sources = ['ui', 'file', 'env'] as const;

  return (
    <div className="admin-mail">
      <section className={`mail-card mail-hero ${state}`} aria-live="polite">
        <span className="mail-dot" aria-hidden="true" />
        <div>
          <strong>{t(state === 'on' ? 'mailStateOn' : state === 'broken' ? 'mailStateBroken' : 'mailStateOff')}</strong>
          <p className="muted">{state === 'on' ? t('mailStateOnHint') : state === 'off' ? t('mailStateOffHint') : t('mailBroken', { error: st.error ?? '' })}</p>
          <p className="muted small">{t('mailIntro')}</p>
          {off && (
            <p className="small" role="alert">
              {t('mailUnavailable')}
            </p>
          )}
        </div>
      </section>

      <section className="mail-card">
        <h2>{t('mailPriorityTitle')}</h2>
        <p className="muted small">{t('mailPriorityNote')}</p>
        <ol className="mail-prio">
          {sources.map((k, i) => (
            <li key={k} className={st.source === k ? 'current' : undefined}>
              <span className="n">{i + 1}</span>
              <span>{t(`mailSource_${k}` as const)}</span>
              {st.source === k && <span className="badge">{t('mailInEffect')}</span>}
            </li>
          ))}
        </ol>
      </section>

      <form
        className="mail-card mail-form"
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
        <h2>{t('adminMail')}</h2>
        <p className="muted small">{t('mailFormNote')}</p>

        <fieldset disabled={off}>
          <legend>{t('mailPresets')}</legend>
          <div className="mail-presets" role="group" aria-label={t('mailPresets')}>
            {PRESETS.map((p) => (
              <button key={p.id} type="button" aria-pressed={preset === p.id} onClick={() => pick(p)}>
                {t(`mailPreset${p.id}` as const)}
              </button>
            ))}
          </div>
          <p className="muted small">{presetNote ? t(`mailPreset${presetNote.id}Note` as const) : t('mailPresetHint')}</p>
        </fieldset>

        <fieldset disabled={off}>
          <legend>{t('mailSectionServer')}</legend>
          <div className="mail-row">
            <label className="field">
              <span>{t('mailHost')}</span>
              <input value={host} onChange={(e) => { setHost(e.target.value); setPreset(null); }} placeholder="smtp.example.com" maxLength={253} autoComplete="off" spellCheck={false} />
            </label>
            <label className="field">
              <span>{t('mailPort')}</span>
              <input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} autoComplete="off" aria-invalid={!portOk} />
              <span className="mail-seg">
                {[465, 587].map((n) => (
                  <button key={n} type="button" aria-pressed={portNum === n} onClick={() => setPort(String(n))}>
                    {n}
                  </button>
                ))}
              </span>
            </label>
          </div>
          <small className="muted">{t('mailPortHint')}</small>
        </fieldset>

        <fieldset disabled={off}>
          <legend>{t('mailSectionLogin')}</legend>
          <div className="mail-row even">
            <label className="field">
              <span>{t('mailUser')}</span>
              <input value={user} onChange={(e) => setUser(e.target.value)} maxLength={254} autoComplete="off" spellCheck={false} />
            </label>
            <label className="field">
              <span>{t('mailPassword')}</span>
              <span className="mail-pw">
                <input type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} maxLength={500} autoComplete="new-password" />
                <button type="button" onClick={() => setShowPw((v) => !v)}>
                  {t(showPw ? 'mailHidePassword' : 'mailShowPassword')}
                </button>
              </span>
              <small className="muted">{t('mailPasswordHint')}</small>
            </label>
          </div>
        </fieldset>

        <fieldset disabled={off}>
          <legend>{t('mailSectionSender')}</legend>
          <label className="field">
            <span>{t('mailFrom')}</span>
            <input value={from} onChange={(e) => setFrom(e.target.value)} placeholder="fs <admin@example.com>" maxLength={320} autoComplete="off" spellCheck={false} />
            <small className="muted">{t('mailFromHint')}</small>
          </label>
          {from.trim() && <p className="mail-preview">✉ {from.trim()}</p>}
        </fieldset>

        <div className="actions left">
          <button type="submit" className="primary" disabled={off || busy !== null || !complete}>
            {t('mailSave')}
          </button>
          {!complete && !off && <span className="muted small">{t('mailFillAll')}</span>}
        </div>
      </form>

      {st.active && (
        <section className="mail-card">
          <h2>{t('mailTestSend')}</h2>
          <p className="muted small">{t('mailTestIntro')}</p>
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
        </section>
      )}

      {st.hasSaved && (
        <section className="mail-card danger-zone">
          <div>
            <h2>{t('mailDangerTitle')}</h2>
            <p className="muted small">{t('mailDangerBody')}</p>
          </div>
          <button type="button" className="danger-text" disabled={busy !== null} onClick={() => setConfirmReset(true)}>
            {t('mailReset')}
          </button>
        </section>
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
