import { useEffect, useState } from 'react';
import { api, type MyAi } from './api';
import { useT } from './i18n';
import { useToast } from './ui';

const SERVICES: Array<{ id: MyAi['provider']; label: string; model: string }> = [
  { id: 'anthropic', label: 'Anthropic (Claude)', model: 'claude-opus-5-5' },
  { id: 'openai', label: 'OpenAI', model: '' },
  { id: 'gemini', label: 'Google Gemini', model: '' },
  { id: 'openrouter', label: 'OpenRouter', model: 'anthropic/claude-sonnet-5-5' },
];

/** The person's own AI account for their chats. Without one, the server's AI answers. The key is never shown again after saving. */
export function MyAiCard() {
  const { t, err } = useT();
  const toast = useToast();
  const [mine, setMine] = useState<MyAi | null | undefined>(undefined);
  const [provider, setProvider] = useState<MyAi['provider']>('anthropic');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const [reauth, setReauth] = useState({ password: true, code: false });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [test, setTest] = useState<{ ok: boolean; error?: string } | null>(null);

  useEffect(() => {
    void api
      .myAi()
      .then((r) => {
        setMine(r.ai);
        setReauth(r.reauth);
        if (r.ai) setProvider(r.ai.provider);
      })
      .catch((e) => toast(err(e), 'error'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (mine === undefined) return null;
  const info = SERVICES.find((s) => s.id === provider)!;
  const sameService = mine?.provider === provider;
  const needKey = !sameService;
  const proof = { ...(reauth.password ? { password } : {}), ...(reauth.code ? { code: code.trim() } : {}) };
  const proven = (!reauth.password || !!password) && (!reauth.code || !!code.trim());
  const dirty = !mine || provider !== mine.provider || !!(apiKey.trim() || model.trim() || effort.trim());

  return (
    <form
      className="card mail-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setTest(null);
        try {
          const body: { provider: string; apiKey?: string; model?: string; effort?: string; password?: string; code?: string } = { provider, ...proof };
          if (apiKey.trim()) body.apiKey = apiKey.trim();
          if (model.trim()) body.model = model.trim();
          if (effort.trim() && provider === 'anthropic') body.effort = effort.trim();
          setMine((await api.saveMyAi(body)).ai);
          setApiKey('');
          setModel('');
          setEffort('');
          setPassword('');
          setCode('');
          toast(t('myAiSaved'));
        } catch (ex) {
          toast(err(ex), 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{t('myAiTitle')}</h2>
      <div className="chips">
        <span className={`chip${mine ? ' ok' : ''}`}>{mine ? t('myAiUsingOwn') : t('myAiUsingServer')}</span>
        {mine && (
          <span className="chip">
            {SERVICES.find((s) => s.id === mine.provider)?.label} · {mine.model}
          </span>
        )}
      </div>
      <p className="muted small">{t('myAiHelp')}</p>
      <label className="field">
        <span>{t('agsProvider')}</span>
        <select value={provider} onChange={(e) => (setProvider(e.target.value as MyAi['provider']), setTest(null))}>
          {SERVICES.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>{t('agsApiKeyGeneric')}</span>
        <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" autoCapitalize="off" spellCheck={false} maxLength={500} placeholder={sameService ? '••••••••' : ''} required={needKey} />
        <small className="muted">{t('myAiKeyHint')}</small>
      </label>
      <label className="field">
        <span>{provider === 'anthropic' ? t('agsModel') : t('agsModelRequired')}</span>
        <input value={model} onChange={(e) => setModel(e.target.value)} autoCapitalize="off" spellCheck={false} maxLength={100} placeholder={sameService ? mine!.model : info.model} required={provider !== 'anthropic' && !sameService} />
      </label>
      {provider === 'anthropic' && (
        <label className="field">
          <span>{t('agsEffort')}</span>
          <input value={effort} onChange={(e) => setEffort(e.target.value)} autoCapitalize="off" spellCheck={false} maxLength={10} placeholder={sameService ? mine!.effort : 'medium'} />
        </label>
      )}
      {(reauth.password || reauth.code) && (
        <>
          <p className="muted small">{t('myAiConfirm')}</p>
          {reauth.password && (
            <label className="field">
              <span>{t('myAiPassword')}</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={200} />
            </label>
          )}
          {reauth.code && (
            <label className="field">
              <span>{t('twoFactorCodeOrRecovery')}</span>
              <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" autoCapitalize="off" spellCheck={false} maxLength={32} />
            </label>
          )}
        </>
      )}
      {test && <p className={test.ok ? 'muted' : 'form-error'} role="status">{test.ok ? t('myAiTestOk') : test.error}</p>}
      <div className="actions">
        {mine && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  setTest(await api.testMyAi());
                } catch (ex) {
                  toast(err(ex), 'error');
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t('myAiTest')}
            </button>
            <button
              type="button"
              className="danger-text"
              disabled={busy || !proven}
              onClick={async () => {
                try {
                  await api.deleteMyAi(proof);
                  setPassword('');
                  setCode('');
                  setMine(null);
                  setTest(null);
                  toast(t('myAiRemoved'));
                } catch (ex) {
                  toast(err(ex), 'error');
                }
              }}
            >
              {t('myAiRemove')}
            </button>
          </>
        )}
        <button type="submit" className="primary" disabled={busy || !dirty || !proven}>
          {t('save')}
        </button>
      </div>
    </form>
  );
}
