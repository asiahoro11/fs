import { useEffect, useState } from 'react';
import { api, type User } from './api';
import { useT } from './i18n';
import { Modal, useToast } from './ui';

/** The signed-in person's security settings: two-step verification (TOTP). */
export function SecurityDialog({ user, onClose, onChanged }: { user: User; onClose: () => void; onChanged: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const [status, setStatus] = useState<{ enabled: boolean; recoveryCodesLeft: number } | null>(null);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () =>
    api
      .twoFactorStatus()
      .then(setStatus)
      .catch((e) => toast(err(e), 'error'));
  useEffect(() => void load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  };

  // The recovery codes are shown exactly once; closing this view is a deliberate act (they have to confirm they saved them).
  if (codes) {
    const text = codes.join('\n') + '\n';
    return (
      <Modal title={t('twoFactorRecoveryTitle')} onClose={() => undefined} wide persistent>
        <p>{t('twoFactorRecoveryBody')}</p>
        <pre className="recovery-codes">{text}</pre>
        <div className="actions">
          <button
            type="button"
            onClick={() => {
              const a = document.createElement('a');
              a.href = URL.createObjectURL(new Blob([`${user.email}\n${text}`], { type: 'text/plain' }));
              a.download = 'fs-recovery-codes.txt';
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
            }}
          >
            {t('twoFactorDownload')}
          </button>
          <button type="button" className="primary" onClick={() => (setCodes(null), onChanged(), onClose())}>
            {t('twoFactorSaved')}
          </button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={t('twoFactorTitle')} onClose={onClose} wide>
      {!status ? (
        <p className="muted">{t('loading')}</p>
      ) : setup ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const r = await api.twoFactorEnable(code);
              setSetup(null);
              setCode('');
              setCodes(r.recoveryCodes);
            });
          }}
        >
          <p>{t('twoFactorStep1')}</p>
          <label className="field">
            <span>{t('twoFactorKey')}</span>
            <input readOnly value={setup.secret.replace(/(.{4})/g, '$1 ').trim()} onFocus={(e) => e.currentTarget.select()} spellCheck={false} />
          </label>
          <p>
            <a href={setup.uri}>{t('twoFactorOpenApp')}</a>
          </p>
          <p>{t('twoFactorStep2')}</p>
          <label className="field">
            <span>{t('twoFactorCode')}</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={8} required autoFocus />
          </label>
          <p className="form-error" role="alert">
            {error}
          </p>
          <div className="actions">
            <button type="button" onClick={() => (setSetup(null), setCode(''), setError(''))}>
              {t('twoFactorBack')}
            </button>
            <button type="submit" className="primary" disabled={busy || code.replace(/\s/g, '').length !== 6}>
              {t('twoFactorConfirm')}
            </button>
          </div>
        </form>
      ) : disabling ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api.twoFactorDisable(password, code);
              onChanged();
              onClose();
            });
          }}
        >
          <p>{t('twoFactorDisableBody')}</p>
          <label className="field">
            <span>{t('password')}</span>
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required autoFocus />
          </label>
          <label className="field">
            <span>{t('twoFactorCodeOrRecovery')}</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" autoCapitalize="off" spellCheck={false} maxLength={32} required />
          </label>
          <p className="form-error" role="alert">
            {error}
          </p>
          <div className="actions">
            <button type="button" onClick={() => (setDisabling(false), setPassword(''), setCode(''), setError(''))}>
              {t('twoFactorBack')}
            </button>
            <button type="submit" className="danger" disabled={busy}>
              {t('twoFactorDisable')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>{t('twoFactorIntro')}</p>
          <p>
            <strong>{status.enabled ? t('twoFactorOn') : t('twoFactorOff')}</strong>
            {status.enabled && <span className="muted"> · {t('twoFactorRecoveryLeft', { n: status.recoveryCodesLeft })}</span>}
          </p>
          <p className="form-error" role="alert">
            {error}
          </p>
          <div className="actions">
            {status.enabled ? (
              <button type="button" className="danger" onClick={() => setDisabling(true)}>
                {t('twoFactorDisable')}
              </button>
            ) : (
              <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => setSetup(await api.twoFactorSetup()))}>
                {t('twoFactorEnable')}
              </button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
