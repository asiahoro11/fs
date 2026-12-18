import { useEffect, useState } from 'react';
import qrcode from 'qrcode-generator';
import { api, setToken, type User } from './api';
import { useFeatures } from './features';
import { useT } from './i18n';
import { Modal, useToast } from './ui';

/** QR code of the otpauth:// URI as an image (drawn in the browser: the secret never goes to a third party). */
export function QrImage({ text, alt }: { text: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    try {
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      setSrc(qr.createDataURL(5, 4));
    } catch {
      setSrc(null); // too long for a QR: the setup key below still works
    }
  }, [text]);
  return src ? <img className="qr" src={src} alt={alt} width={220} height={220} /> : null;
}

/** The signed-in person's security settings: sign-in ID, two-step verification (TOTP) and, when installed, WebDAV passwords. */
export function SecurityDialog({ user, onClose, onChanged }: { user: User; onClose: () => void; onChanged: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const features = useFeatures();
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
    <Modal title={t('twoFactorMenu')} onClose={onClose} wide>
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
          <QrImage text={setup.uri} alt={t('twoFactorQrAlt')} />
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
          <LoginIdForm user={user} />
          <h2 className="security-h">{t('twoFactorTitle')}</h2>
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

/**
 * Last step of a new account: bind an authenticator app before the first session. The password step already gave a
 * `challenge`; the first correct code activates the account and signs the person in (the recovery codes are shown once).
 */
export function BindTotp({ challenge, passwordChange, onDone, onCancel }: { challenge: string; passwordChange?: boolean; onDone: (u: User) => void; onCancel: (reason?: string) => void }) {
  const { t, err } = useT();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ user: User; codes: string[] } | null>(null);

  useEffect(() => {
    api
      .setupTwoFactorBegin(challenge)
      .then(setSetup)
      .catch((e) => onCancel(err(e)));
  }, [challenge]); // eslint-disable-line react-hooks/exhaustive-deps

  if (done) {
    const text = done.codes.join('\n') + '\n';
    return (
      <main className="auth">
        <div className="card">
          <h1>{t('twoFactorRecoveryTitle')}</h1>
          <p>{t('twoFactorRecoveryBody')}</p>
          <pre className="recovery-codes">{text}</pre>
          <div className="actions">
            <button
              type="button"
              onClick={() => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(new Blob([`${done.user.email}\n${text}`], { type: 'text/plain' }));
                a.download = 'fs-recovery-codes.txt';
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
              }}
            >
              {t('twoFactorDownload')}
            </button>
            <button type="button" className="primary" onClick={() => onDone(done.user)}>
              {t('twoFactorSaved')}
            </button>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="auth">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          if (passwordChange && newPw !== newPw2) {
            setError(t('passwordMismatch'));
            return;
          }
          setBusy(true);
          setError('');
          try {
            const r = await api.setupTwoFactorComplete(challenge, code, passwordChange ? newPw : undefined);
            setToken(r.token);
            setDone({ user: r.user, codes: r.recoveryCodes });
          } catch (ex) {
            setError(err(ex));
            setCode('');
            setBusy(false);
            const c = (ex as { code?: string })?.code;
            if (c === 'challenge_expired' || c === 'too_many_attempts') onCancel(err(ex));
          }
        }}
      >
        <h1>{t(passwordChange ? 'firstLoginTitle' : 'bindTitle')}</h1>
        <p className="muted">{t(passwordChange ? 'firstLoginBody' : 'bindBody')}</p>
        {passwordChange && (
          <>
            <label className="field">
              <span>{t('newPassword')}</span>
              <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" minLength={8} required autoFocus />
              <small className="muted">{t('passwordHint')}</small>
            </label>
            <label className="field">
              <span>{t('confirmPassword')}</span>
              <input type="password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} autoComplete="new-password" minLength={8} required />
            </label>
          </>
        )}
        {!setup ? (
          <p className="muted">{t('loading')}</p>
        ) : (
          <>
            <p>{t('twoFactorStep1')}</p>
            <QrImage text={setup.uri} alt={t('twoFactorQrAlt')} />
            <label className="field">
              <span>{t('twoFactorKey')}</span>
              <input readOnly value={setup.secret.replace(/(.{4})/g, '$1 ').trim()} onFocus={(e) => e.currentTarget.select()} spellCheck={false} />
            </label>
            <p>{t('twoFactorStep2')}</p>
            <label className="field">
              <span>{t('twoFactorCode')}</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={8} required autoFocus={!passwordChange} />
            </label>
          </>
        )}
        <p className="form-error" role="alert">
          {error}
        </p>
        <button type="submit" className="primary block" disabled={busy || !setup || code.replace(/\s/g, '').length !== 6 || (!!passwordChange && newPw.length < 8)}>
          {t('twoFactorConfirm')}
        </button>
        <button type="button" className="link" onClick={() => onCancel()}>
          {t('twoFactorBack')}
        </button>
      </form>
    </main>
  );
}

/** The signed-in person's own sign-in ID: with it they can sign in by ID or by email. */
function LoginIdForm({ user }: { user: User }) {
  const { t, err } = useT();
  const toast = useToast();
  const [value, setValue] = useState(user.username ?? '');
  const [saved, setSaved] = useState(user.username ?? '');
  const [busy, setBusy] = useState(false);
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const r = await api.setUsername(value.trim() || null);
          setSaved(r.username ?? '');
          setValue(r.username ?? '');
          toast(t('loginIdSaved'));
        } catch (ex) {
          toast(err(ex), 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="field">
        <span>{t('loginIdOptional')}</span>
        <span className="inline-form">
          <input value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} disabled={!!saved} />
          <button type="submit" disabled={busy || !!saved || !value.trim()}>
            {t('save')}
          </button>
        </span>
        <small className="muted">{saved ? t('loginIdLocked') : t('loginIdHintOnce')}</small>
      </label>
    </form>
  );
}
