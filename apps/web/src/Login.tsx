import { useState } from 'react';
import { api, setToken, type User } from './api';
import { useT } from './i18n';
import { LangSwitch } from './ui';

export function Login({ onLogin }: { onLogin: (u: User) => void }) {
  const { t, err } = useT();
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <main className="auth">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            if (mode === 'up') await api.register(email, name, password);
            const r = await api.login(email, password);
            setToken(r.token);
            onLogin(r.user);
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <h1>{mode === 'in' ? t('signIn') : t('signUp')}</h1>
        {mode === 'up' && (
          <label className="field">
            <span>{t('name')}</span>
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required maxLength={100} />
          </label>
        )}
        <label className="field">
          <span>{t('email')}</span>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
        </label>
        <label className="field">
          <span>{t('password')}</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === 'in' ? 'current-password' : 'new-password'}
            minLength={mode === 'up' ? 8 : undefined}
            required
          />
          {mode === 'up' && <small className="muted">{t('passwordHint')}</small>}
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <button type="submit" className="primary block" disabled={busy}>
          {mode === 'in' ? t('signIn') : t('signUp')}
        </button>
        <button type="button" className="link" onClick={() => (setMode(mode === 'in' ? 'up' : 'in'), setError(''))}>
          {mode === 'in' ? t('noAccount') : t('haveAccount')}
        </button>
      </form>
      <LangSwitch />
    </main>
  );
}
