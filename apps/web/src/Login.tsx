import { useEffect, useState } from 'react';
import { api, setToken, type AuthProviders, type SignInStep, type User } from './api';
import { navigate } from './router';
import { useT } from './i18n';
import { BindTotp } from './Security';
import { AuthFooter, AuthHero } from './brand';
import { Icon, LangSwitch } from './ui';

/** Password box with a button that shows the text while it is held on. */
function PasswordInput(p: { value: string; onChange: (v: string) => void; autoComplete: string; minLength?: number }) {
  const { t } = useT();
  const [shown, setShown] = useState(false);
  return (
    <span className="pw-wrap">
      <input type={shown ? 'text' : 'password'} value={p.value} onChange={(e) => p.onChange(e.target.value)} autoComplete={p.autoComplete} minLength={p.minLength} required />
      <button type="button" className="icon-btn pw-toggle" aria-label={shown ? t('hidePassword') : t('showPassword')} title={shown ? t('hidePassword') : t('showPassword')} aria-pressed={shown} onClick={() => setShown(!shown)}>
        <Icon name={shown ? 'eyeOff' : 'eye'} />
      </button>
    </span>
  );
}

export function Login({ onLogin, initialError }: { onLogin: (u: User) => void; initialError?: string }) {
  const { t, err } = useT();
  const [providers, setProviders] = useState<AuthProviders | null>(null);
  const [kind, setKind] = useState<'local' | 'ldap'>('local');
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError ? err({ code: initialError }) : '');
  const [busy, setBusy] = useState(false);
  // Set after the password step when the account has two-step verification: the code is asked on a second screen.
  const [challenge, setChallenge] = useState<string | null>(null);
  const [code, setCode] = useState('');
  // An approved sign-up that still has to bind an authenticator app.
  const [bind, setBind] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [forgot, setForgot] = useState(false);

  useEffect(() => {
    api
      .authProviders()
      .then((p) => {
        setProviders(p);
        // Directory sign-in is the normal path when it exists; local accounts remain reachable via the link.
        if (p.providers.some((x) => x.type === 'ldap') || !p.local) setKind(p.providers.some((x) => x.type === 'ldap') ? 'ldap' : 'local');
      })
      .catch(() => setProviders({ local: true, registration: true, providers: [] })); // older server: plain login
  }, []);

  if (!providers) return null;
  const ldap = providers.providers.find((p) => p.type === 'ldap');
  const oidc = providers.providers.filter((p) => p.type === 'oidc');
  const showLdap = !!ldap && (kind === 'ldap' || !providers.local);
  const showLocal = providers.local && !showLdap;
  const signUp = showLocal && mode === 'up';

  if (forgot) {
    return (
      <main className="auth">
        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              await api.requestPasswordReset(email);
              setNotice(t('forgotSent'));
              setForgot(false);
            } catch (ex) {
              setError(err(ex));
            }
            setBusy(false);
          }}
        >
          <AuthHero />
          <h1>{t('forgotTitle')}</h1>
          <p className="muted">{t('forgotBody')}</p>
          <label className="field">
            <span>{t('email')}</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" autoCapitalize="off" spellCheck={false} required autoFocus />
          </label>
          <p className="form-error" role="alert">
            {error}
          </p>
          <button type="submit" className="primary block" disabled={busy}>
            {t('forgotSend')}
          </button>
          <button type="button" className="link" onClick={() => (setForgot(false), setError(''))}>
            {t('twoFactorBack')}
          </button>
        </form>
        <LangSwitch />
        <AuthFooter />
      </main>
    );
  }

  if (bind) {
    return (
      <BindTotp
        challenge={bind}
        onDone={onLogin}
        onCancel={(reason) => (setBind(null), setPassword(''), setError(reason ?? ''))}
      />
    );
  }

  if (challenge) {
    return (
      <main className="auth">
        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              const r = await api.twoFactorLogin(challenge, code);
              setToken(r.token);
              onLogin(r.user);
            } catch (ex) {
              setError(err(ex));
              setCode('');
              setBusy(false);
              // The challenge is gone after too many tries or after 5 minutes: start over from the password.
              const c = (ex as { code?: string })?.code;
              if (c === 'challenge_expired' || c === 'too_many_attempts') setChallenge(null);
            }
          }}
        >
          <AuthHero />
          <h1>{t('twoFactorVerifyTitle')}</h1>
          <p className="muted">{t('twoFactorVerifyBody')}</p>
          <label className="field">
            <span>{t('twoFactorCodeOrRecovery')}</span>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              inputMode="text"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={32}
              required
              autoFocus
            />
          </label>
          <p className="form-error" role="alert">
            {error}
          </p>
          <button type="submit" className="primary block" disabled={busy || code.trim().length < 6}>
            {t('twoFactorVerify')}
          </button>
          <button type="button" className="link" onClick={() => (setChallenge(null), setCode(''), setError(''))}>
            {t('twoFactorBack')}
          </button>
        </form>
        <LangSwitch />
        <AuthFooter />
      </main>
    );
  }

  return (
    <main className="auth">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            if (signUp) {
              const reg = await api.register(email, name, password, username.trim());
              if (reg.status === 'pending') {
                // Waiting for an administrator: nothing to sign in to yet.
                setNotice(t('signUpPending'));
                setMode('in');
                setPassword('');
                setBusy(false);
                return;
              }
            }
            setNotice('');
            const r: SignInStep = showLdap ? await api.ldapLogin(email, password) : await api.login(email, password);
            if ('setupRequired' in r) {
              setBind(r.challenge);
              setPassword('');
              setBusy(false);
              return;
            }
            if ('twoFactor' in r) {
              setChallenge(r.challenge);
              setPassword('');
              setBusy(false);
              return;
            }
            setToken(r.token);
            onLogin(r.user);
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <AuthHero sub={signUp ? undefined : t('signInSub')} />
        <h1 className={signUp ? undefined : 'sr-only'}>{signUp ? t('signUp') : t('signIn')}</h1>

        {oidc.map((p) => (
          <a key={p.id} className="button primary block sso-btn" href="/api/auth/oidc/login">
            {t('signInWith', { name: p.label })}
          </a>
        ))}
        {oidc.length > 0 && (showLdap || showLocal) && <p className="sso-or muted">{t('orUse')}</p>}

        {(showLdap || showLocal) && (
          <>
            {signUp && (
              <label className="field">
                <span>{t('name')}</span>
                <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required maxLength={100} />
              </label>
            )}
            <label className="field">
              <span>{showLdap ? `${ldap!.label}: ${t('username')}` : signUp ? t('email') : t('loginIdOrEmail')}</span>
              <input
                type={showLdap || !signUp ? 'text' : 'email'}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                required
                autoFocus={oidc.length === 0}
              />
            </label>
            {signUp && (
              <label className="field">
                <span>{t('loginIdOptional')}</span>
                <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9._\-]{2,31}" />
                <small className="muted">{t('loginIdHint')}</small>
              </label>
            )}
            <label className="field">
              <span>{t('password')}</span>
              <PasswordInput
                value={password}
                onChange={setPassword}
                autoComplete={signUp ? 'new-password' : 'current-password'}
                minLength={signUp ? 8 : undefined}
              />
              {signUp && <small className="muted">{t('passwordHint')}</small>}
            </label>
          </>
        )}
        {notice && (
          <p className="form-notice" role="status">
            {notice}
          </p>
        )}
        <p className="form-error" role="alert">
          {error}
        </p>
        {(showLdap || showLocal) && (
          <button type="submit" className="primary block" disabled={busy}>
            {signUp ? t('signUp') : t('signIn')}
          </button>
        )}
        {showLocal && providers.passwordReset && mode === 'in' && (
          <button type="button" className="link" onClick={() => (setForgot(true), setError(''), setNotice(''))}>
            {t('forgotLink')}
          </button>
        )}
        {showLocal && providers.registration && (
          <button type="button" className="link" onClick={() => (setMode(mode === 'in' ? 'up' : 'in'), setError(''))}>
            {mode === 'in' ? t('noAccount') : t('haveAccount')}
          </button>
        )}
        {ldap && providers.local && (
          <button type="button" className="link" onClick={() => (setKind(showLdap ? 'local' : 'ldap'), setMode('in'), setError(''))}>
            {showLdap ? t('useLocalAccount') : t('useDirectoryAccount', { name: ldap.label })}
          </button>
        )}
      </form>
      <LangSwitch />
      <AuthFooter />
    </main>
  );
}

/** Page behind the link in the reset email: choose a new password. Signing in afterwards works as usual (two-step still applies). */
export function ResetPassword() {
  const { t, err } = useT();
  const token = new URLSearchParams(location.search).get('token') ?? '';
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  if (done) {
    return (
      <main className="auth">
        <div className="card">
          <AuthHero />
          <h1>{t('resetDoneTitle')}</h1>
          <p>{t('resetDoneBody')}</p>
          <button type="button" className="primary block" onClick={() => navigate('/')}>
            {t('signIn')}
          </button>
        </div>
        <LangSwitch />
        <AuthFooter />
      </main>
    );
  }
  return (
    <main className="auth">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          if (password !== again) return setError(t('resetMismatch'));
          setBusy(true);
          setError('');
          try {
            await api.completePasswordReset(token, password);
            setToken(null);
            setDone(true);
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <AuthHero />
        <h1>{t('resetTitle')}</h1>
        <label className="field">
          <span>{t('resetNewPassword')}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={8} required autoFocus />
          <small className="muted">{t('passwordHint')}</small>
        </label>
        <label className="field">
          <span>{t('resetRepeat')}</span>
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" minLength={8} required />
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <button type="submit" className="primary block" disabled={busy || !token}>
          {t('resetSubmit')}
        </button>
        <button type="button" className="link" onClick={() => navigate('/')}>
          {t('twoFactorBack')}
        </button>
      </form>
      <LangSwitch />
      <AuthFooter />
    </main>
  );
}
