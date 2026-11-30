import { useEffect, useState } from 'react';
import { api, setToken, type AuthProviders, type User } from './api';
import { useT } from './i18n';
import { LangSwitch } from './ui';

export function Login({ onLogin, initialError }: { onLogin: (u: User) => void; initialError?: string }) {
  const { t, err } = useT();
  const [providers, setProviders] = useState<AuthProviders | null>(null);
  const [kind, setKind] = useState<'local' | 'ldap'>('local');
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(initialError ? err({ code: initialError }) : '');
  const [busy, setBusy] = useState(false);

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

  return (
    <main className="auth">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            if (signUp) await api.register(email, name, password);
            const r = showLdap ? await api.ldapLogin(email, password) : await api.login(email, password);
            setToken(r.token);
            onLogin(r.user);
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <h1>{signUp ? t('signUp') : t('signIn')}</h1>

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
              <span>{showLdap ? `${ldap!.label}: ${t('username')}` : t('email')}</span>
              <input
                type={showLdap ? 'text' : 'email'}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                required
                autoFocus={oidc.length === 0}
              />
            </label>
            <label className="field">
              <span>{t('password')}</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={signUp ? 'new-password' : 'current-password'}
                minLength={signUp ? 8 : undefined}
                required
              />
              {signUp && <small className="muted">{t('passwordHint')}</small>}
            </label>
          </>
        )}
        <p className="form-error" role="alert">
          {error}
        </p>
        {(showLdap || showLocal) && (
          <button type="submit" className="primary block" disabled={busy}>
            {signUp ? t('signUp') : t('signIn')}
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
    </main>
  );
}
