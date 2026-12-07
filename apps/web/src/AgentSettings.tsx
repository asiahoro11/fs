import { useCallback, useEffect, useState } from 'react';
import { api, type AgentAdminSettings, type AgentChannelName, type AgentStatus, type AiProvider } from './api';
import { useT } from './i18n';
import { navigate } from './router';
import { ConfirmDialog, useToast } from './ui';

interface FieldDef {
  id: string;
  key: string;
  label: string;
  hint?: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
}

/**
 * Admin > Advanced > AI assistant: the chat-app tokens and the Claude key. Nothing stored is ever sent back (the server only says
 * "set / not set" and where from), so every field starts empty on purpose, and a save replaces the whole group.
 */
export function AgentSettings() {
  const { t, err } = useT();
  const toast = useToast();
  const [data, setData] = useState<AgentAdminSettings | null>(null);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const load = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([api.agentAdminSettings(), api.agentStatus()]);
      setData(d);
      setStatus(s);
    } catch (e) {
      toast(err(e), 'error');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!data) return <p className="muted pad">{t('loading')}</p>;

  const card = (name: AgentChannelName, title: string, help: string, fields: FieldDef[]) => (
    <ChannelCard key={name} name={name} title={title} help={help} fields={fields} data={data} status={status} onSaved={(d, bot) => (setData(d), void api.agentStatus().then(setStatus), toast(t('agsSaved') + (bot ? t('agsConnectedTo', { bot }) : '')))} onCleared={(d) => (setData(d), void api.agentStatus().then(setStatus), toast(t('agsRemoved')))} />
  );

  return (
    <div className="admin-mail">
      {data.agentError && (
        <section className="mail-card">
          <p role="alert" className="form-error">{t('agsNotStarted', { why: data.agentError })}</p>
        </section>
      )}
      <section className="mail-card">
        <h2>{t('agsHow')}</h2>
        <p className="muted small">
          {t('agsHowBody1')}{' '}
          <a href="/agent" onClick={(e) => (e.preventDefault(), navigate('/agent'))}>{t('agentNav')}</a>
          {t('agsHowBody2')}
        </p>
      </section>
      {card('telegram', 'Telegram', t('agsTelegramHelp'), [{ id: 'tg', key: 'token', label: 'Bot token', hint: t('agsVerifyHint', { name: 'Telegram' }), required: true, secret: true }])}
      {card('discord', 'Discord', t('agsDiscordHelp'), [{ id: 'dc', key: 'token', label: 'Bot token', hint: t('agsVerifyHint', { name: 'Discord' }), required: true, secret: true }])}
      {card('line', 'LINE', t('agsLineHelp'), [
        { id: 'ls', key: 'channelSecret', label: 'Channel secret', required: true, secret: true },
        { id: 'la', key: 'accessToken', label: t('agsLineToken'), hint: t('agsVerifyHint', { name: 'LINE' }), required: true, secret: true },
      ])}
      <AiCard
        data={data}
        onSaved={(d) => (setData(d), void api.agentStatus().then(setStatus), toast(t('agsSaved')))}
        onCleared={(d) => (setData(d), void api.agentStatus().then(setStatus), toast(t('agsRemoved')))}
      />
    </div>
  );
}

const PROVIDERS: Array<{ id: AiProvider; label: string; model: string }> = [
  { id: 'anthropic', label: 'Anthropic (Claude)', model: 'claude-opus-5-5' },
  { id: 'openai', label: 'OpenAI', model: '' },
  { id: 'gemini', label: 'Google Gemini', model: '' },
  { id: 'openrouter', label: 'OpenRouter', model: 'anthropic/claude-sonnet-5-5' },
  { id: 'custom', label: '', model: 'llama3.1:8b' },
];

/** Which AI answers: Claude, or any service with an OpenAI-compatible API. Blank fields keep what is saved; the key is never shown again. */
function AiCard(props: { data: AgentAdminSettings; onSaved: (d: AgentAdminSettings) => void; onCleared: (d: AgentAdminSettings) => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const s = props.data.channels.ai;
  const cur = props.data.ai;
  const [provider, setProvider] = useState<AiProvider>(cur.provider);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const info = PROVIDERS.find((p) => p.id === provider)!;
  const claude = provider === 'anthropic';
  const sameAsSaved = provider === cur.provider;
  const source = s.source === 'file' ? t('agsFromFile') : s.source === 'env' ? t('agsFromEnv') : '';
  const dirty = provider !== cur.provider || !!(baseUrl.trim() || apiKey.trim() || model.trim() || effort.trim());

  return (
    <>
      <form
        className="mail-card mail-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const body: Record<string, string> = { provider };
          if (baseUrl.trim()) body.baseUrl = baseUrl.trim();
          if (apiKey.trim()) body.apiKey = apiKey.trim();
          if (model.trim()) body.model = model.trim();
          if (effort.trim() && claude) body.effort = effort.trim();
          setBusy(true);
          try {
            const r = await api.agentAdminSave('ai', body);
            setBaseUrl('');
            setApiKey('');
            setModel('');
            setEffort('');
            props.onSaved(r);
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>{t('agsAi')}</h2>
        <div className="chips">
          <span className={`chip ${s.configured ? 'ok' : 'warn'}`}>{s.configured ? t('agsConfigured') + (source ? `（${source}）` : '') : t('agsNotConfigured')}</span>
          {s.configured && <span className="chip">{PROVIDERS.find((p) => p.id === cur.provider)?.label || t('agsCustomAi')}{cur.model ? ` · ${cur.model}` : ''}</span>}
        </div>
        <p className="muted small">{t('agsAiHelp')}</p>
        <label className="field">
          <span>{t('agsProvider')}</span>
          <select value={provider} onChange={(e) => setProvider(e.target.value as AiProvider)}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label || t('agsCustomAi')}
              </option>
            ))}
          </select>
          <small className="muted">{t(claude ? 'agsProviderClaude' : provider === 'custom' ? 'agsProviderCustom' : 'agsProviderCompat')}</small>
        </label>
        {provider === 'custom' && (
          <label className="field">
            <span>{t('agsBaseUrl')}</span>
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={sameAsSaved && cur.baseUrl ? cur.baseUrl : 'http://localhost:11434/v1'} autoCapitalize="off" spellCheck={false} maxLength={300} />
            <small className="muted">{t('agsBaseUrlHint')}</small>
          </label>
        )}
        <label className="field">
          <span>{claude ? t('agsApiKey') : provider === 'custom' ? t('agsApiKeyOptional') : t('agsApiKeyGeneric')}</span>
          <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" autoCapitalize="off" spellCheck={false} maxLength={300} placeholder={sameAsSaved && cur.hasKey ? '••••••••' : ''} />
          <small className="muted">{t('agsStoredHint')}</small>
        </label>
        <label className="field">
          <span>{claude ? t('agsModel') : t('agsModelRequired')}</span>
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder={(sameAsSaved && cur.model) || info.model || props.data.defaults.model} autoCapitalize="off" spellCheck={false} maxLength={100} />
          <small className="muted">{claude ? t('agsModelHint', { model: props.data.defaults.model }) : t('agsModelOtherHint')}</small>
        </label>
        {claude && (
          <label className="field">
            <span>{t('agsEffort')}</span>
            <input value={effort} onChange={(e) => setEffort(e.target.value)} placeholder={(sameAsSaved && cur.effort) || props.data.defaults.effort} autoCapitalize="off" spellCheck={false} maxLength={10} />
            <small className="muted">{t('agsEffortHint', { effort: props.data.defaults.effort })}</small>
          </label>
        )}
        {!claude && <p className="muted small">{t('agsOtherLimits')}</p>}
        <div className="actions left">
          <button type="submit" className="primary" disabled={busy || !dirty}>
            {t('agsSave')}
          </button>
          {s.source === 'file' && (
            <button type="button" className="danger-text" onClick={() => setConfirm(true)}>
              {t('agsRemove')}
            </button>
          )}
        </div>
      </form>
      {confirm && (
        <ConfirmDialog
          title={t('agsRemove')}
          message={t('agsRemoveConfirm', { name: t('agsAi') })}
          confirmLabel={t('agsRemove')}
          danger
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            try {
              props.onCleared(await api.agentAdminClear('ai'));
              setProvider('anthropic');
            } catch (ex) {
              toast(err(ex), 'error');
            }
          }}
        />
      )}
    </>
  );
}

function ChannelCard(props: {
  name: AgentChannelName;
  title: string;
  help: string;
  fields: FieldDef[];
  data: AgentAdminSettings;
  status: AgentStatus | null;
  onSaved: (d: AgentAdminSettings, bot?: string) => void;
  onCleared: (d: AgentAdminSettings) => void;
}) {
  const { t, err } = useT();
  const toast = useToast();
  const { name, fields } = props;
  const s = props.data.channels[name];
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const running = props.status && name !== 'ai' ? props.status[name] : null;
  const source = s.source === 'file' ? t('agsFromFile') : s.source === 'env' ? t('agsFromEnv') : '';

  return (
    <>
      <form
        className="mail-card mail-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const body: Record<string, string> = {};
          for (const f of fields) if (values[f.key]?.trim()) body[f.key] = values[f.key]!.trim();
          setBusy(true);
          try {
            const r = await api.agentAdminSave(name, body);
            setValues({});
            props.onSaved(r, r.bot);
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h2>{props.title}</h2>
        <div className="chips">
          <span className={`chip ${s.configured ? 'ok' : 'warn'}`}>{s.configured ? t('agsConfigured') + (source ? `（${source}）` : '') : t('agsNotConfigured')}</span>
          {running !== null && <span className={`chip${running ? ' ok' : ''}`}>{running ? t('agsRunning') : t('agsNotRunning')}</span>}
        </div>
        <p className="muted small">{props.help}</p>
        {fields.map((f) => (
          <label key={f.id} className="field">
            <span>{f.label}</span>
            <input
              type={f.secret ? 'password' : 'text'}
              value={values[f.key] ?? ''}
              onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
              autoComplete={f.secret ? 'new-password' : 'off'}
              autoCapitalize="off"
              spellCheck={false}
              maxLength={300}
              required={f.required}
              placeholder={f.placeholder}
            />
            {f.hint && <small className="muted">{f.hint}</small>}
          </label>
        ))}
        <div className="actions left">
          <button type="submit" className="primary" disabled={busy || fields.every((f) => !values[f.key]?.trim())}>
            {t('agsSave')}
          </button>
          {s.source === 'file' && (
            <button type="button" className="danger-text" onClick={() => setConfirm(true)}>
              {t('agsRemove')}
            </button>
          )}
        </div>
      </form>
      {confirm && (
        <ConfirmDialog
          title={t('agsRemove')}
          message={t('agsRemoveConfirm', { name: props.title })}
          confirmLabel={t('agsRemove')}
          danger
          onClose={() => setConfirm(false)}
          onConfirm={async () => {
            try {
              props.onCleared(await api.agentAdminClear(name));
            } catch (ex) {
              toast(err(ex), 'error');
            }
          }}
        />
      )}
    </>
  );
}
