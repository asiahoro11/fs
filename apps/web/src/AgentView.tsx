import { useCallback, useEffect, useState } from 'react';
import { api, type AgentAudit, type AgentChat, type AgentGrant, type AgentLevel, type AgentPending, type AgentStatus, type McpKey, type NodeDto } from './api';
import { formatDate } from './format';
import { useT } from './i18n';
import { navigate } from './router';
import { useToast } from './ui';

const LEVELS: AgentLevel[] = ['read', 'write', 'delete'];
const TTLS = [1, 7, 30, 90, 180];
const CHANNELS: Record<string, string> = { telegram: 'Telegram', discord: 'Discord', line: 'LINE' };
const ACTION_KEYS: Record<string, string> = {
  list: 'agAct_list', search: 'agAct_search', read: 'agAct_read', mkdir: 'agAct_mkdir', write: 'agAct_write', move: 'agAct_move',
  'trash.request': 'agAct_trashRequest', 'trash.confirm': 'agAct_trashConfirm', 'trash.cancel': 'agAct_trashCancel',
  'mcp.token.create': 'agAct_keyCreate', 'mcp.token.revoke': 'agAct_keyRevoke', 'grant.create': 'agAct_grantCreate', 'grant.revoke': 'agAct_grantRevoke',
  'chat.pair': 'agAct_pair', 'chat.unpair': 'agAct_unpair', 'admin.channel.save': 'agAct_chanSave', 'admin.channel.clear': 'agAct_chanClear',
};
const REFUSALS = ['out_of_scope', 'level_too_low', 'grant_invalid', 'not_text', 'no_pending', 'cannot_trash_grant_root'];

type Pairing = { grantId: string; label: string; code: string; expiresAt: number };
type KeyBox = { grant: AgentGrant; keys: McpKey[]; fresh: string | null };

/** Two taps: the first only arms a destructive button (it disarms itself after a few seconds). */
function useArmed() {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(null), 4000);
    return () => clearTimeout(id);
  }, [armed]);
  return { armed, arm: setArmed };
}

/** What the person manages for the AI assistant: grants (one folder + a level + an expiry), chats, keys for outside AIs, and deletions waiting on them. */
export function AgentView() {
  const { t, err } = useT();
  const toast = useToast();
  const { armed, arm } = useArmed();
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [grants, setGrants] = useState<AgentGrant[] | null>(null);
  const [chats, setChats] = useState<AgentChat[]>([]);
  const [audit, setAudit] = useState<AgentAudit[]>([]);
  const [pending, setPending] = useState<AgentPending[]>([]);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [keyBox, setKeyBox] = useState<KeyBox | null>(null);
  useEffect(() => {
    document.title = `${t('agTitle')} · ${t('appName')}`;
  }, [t]);

  const fail = useCallback((e: unknown) => toast(err(e), 'error'), []); // eslint-disable-line react-hooks/exhaustive-deps
  const loadGrants = useCallback(() => api.agentGrants().then((r) => setGrants(r.grants)).catch(fail), [fail]);
  const loadChats = useCallback(() => api.agentChats().then((r) => setChats(r.chats)).catch(fail), [fail]);
  const loadAudit = useCallback(() => api.agentAudit().then((r) => setAudit(r.entries)).catch(fail), [fail]);
  const loadPending = useCallback(() => api.agentPending().then((r) => setPending(r.pending)).catch(() => undefined), []);

  useEffect(() => {
    void api.agentStatus().then(setStatus).catch(fail);
    void loadGrants();
    void loadChats();
    void loadAudit();
    void loadPending();
  }, [fail, loadGrants, loadChats, loadAudit, loadPending]);
  // A deletion an outside AI asked for should not wait long to be seen; new chats and log lines show up too.
  useEffect(() => {
    const quick = setInterval(() => !document.hidden && void loadPending(), 8000);
    const slow = setInterval(() => !document.hidden && (void loadChats(), void loadAudit()), 30000);
    return () => (clearInterval(quick), clearInterval(slow));
  }, [loadPending, loadChats, loadAudit]);

  const live = (g: AgentGrant) => !g.revokedAt && g.expiresAt > Date.now();
  const stateOf = (g: AgentGrant) => (g.revokedAt ? { text: t('agRevoked'), cls: 'bad' } : g.expiresAt <= Date.now() ? { text: t('agExpired'), cls: 'warn' } : { text: t('agLive'), cls: 'ok' });
  const anyBot = !!status && (status.telegram || status.discord || status.line);
  const grantLabel = (id: string | null) => grants?.find((g) => g.id === id)?.label ?? '';

  const revoke = async (g: AgentGrant) => {
    if (armed !== g.id) return arm(g.id);
    arm(null);
    try {
      await api.agentRevokeGrant(g.id);
      if (pairing?.grantId === g.id) setPairing(null);
      if (keyBox?.grant.id === g.id) setKeyBox(null);
      await Promise.all([loadGrants(), loadChats(), loadAudit()]);
      toast(t('agRevokedToast', { name: g.label }));
    } catch (e) {
      fail(e);
    }
  };
  const decide = (p: AgentPending, what: 'confirm' | 'cancel') =>
    api
      .agentDecide(p.id, what)
      .then(() => {
        toast(t(what === 'confirm' ? 'agTrashed' : 'agCancelled'));
        return Promise.all([loadPending(), loadAudit()]);
      })
      .catch(fail);

  return (
    <div className="agent">
      <h1>{t('agTitle')}</h1>

      <section className="card">
        <h2>{t('agBots')}</h2>
        {status && (
          <div className="chips">
            {(['telegram', 'discord', 'line'] as const).map((c) => (
              <span key={c} className={`chip${status[c] ? ' ok' : ''}`}>{CHANNELS[c]}：{status[c] ? t('agOn') : t('agNotSet')}</span>
            ))}
            {anyBot && <span className={`chip${status.voice ? ' ok' : ''}`}>{t('agVoice')}：{status.voice ? t('agOn') : t('agOff')}</span>}
            {status.model && <span className="chip">{t('agModel')}：{status.model}{status.effort ? `（${status.effort}）` : ''}</span>}
          </div>
        )}
        {status && !anyBot && (
          <p className="muted small">
            {t('agNoBot')} <a href="/agent/admin" onClick={(e) => (e.preventDefault(), navigate('/agent/admin'))}>{t('agSettings')}</a> {t('agNoBot2')}
          </p>
        )}
      </section>

      {pending.length > 0 && (
        <section className="card" aria-live="polite">
          <h2>{t('agPending')}</h2>
          <p className="muted small">{t('agPendingHelp')}</p>
          <ul className="agent-list">
            {pending.map((p) => (
              <li key={p.id}>
                <span><strong>{p.grantLabel}</strong>：{p.summary}</span>
                <span className="actions">
                  <button type="button" className="danger" onClick={() => void decide(p, 'confirm')}>{t('agConfirm')}</button>
                  <button type="button" onClick={() => void decide(p, 'cancel')}>{t('cancel')}</button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="card">
        <h2>{t('agGrants')}</h2>
        <p className="muted small">{t('agGrantsHelp')}</p>
        {grants === null ? (
          <p className="muted">{t('loading')}</p>
        ) : grants.length === 0 ? (
          <p className="empty">{t('agNoGrants')}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>{t('agName')}</th><th>{t('agLevel')}</th><th>{t('agFolder')}</th><th>{t('agState')}</th><th /></tr>
              </thead>
              <tbody>
                {grants.map((g) => {
                  const st = stateOf(g);
                  return (
                    <tr key={g.id} className={live(g) ? undefined : 'dim'}>
                      <td>{g.label}</td>
                      <td><span className="chip">{t(`agLevel_${g.level}` as 'agLevel_read')}</span></td>
                      <td className="mono">{g.folderPath ?? t('agFolderGone')}</td>
                      <td>
                        <span className={`chip ${st.cls}`}>{st.text}</span>
                        {!g.revokedAt && <div className="muted small">{t('agUntil', { when: formatDate(g.expiresAt) })}</div>}
                      </td>
                      <td className="actions">
                        {live(g) && (
                          <>
                            <button type="button" onClick={() => api.agentPairing(g.id).then((r) => setPairing({ grantId: g.id, label: g.label, ...r })).catch(fail)}>{t('agPairCode')}</button>
                            <button type="button" onClick={() => api.agentKeys(g.id).then((r) => setKeyBox({ grant: g, keys: r.tokens, fresh: null })).catch(fail)}>{t('agOutsideAi')}</button>
                            <button type="button" className={`danger${armed === g.id ? ' armed' : ''}`} onClick={() => void revoke(g)}>{armed === g.id ? t('agSure') : t('agRevoke')}</button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {pairing && <PairBox p={pairing} onClose={() => setPairing(null)} />}
        {keyBox && <KeyPanel box={keyBox} armed={armed} arm={arm} onChange={setKeyBox} onLog={() => void loadAudit()} onClose={() => setKeyBox(null)} />}
      </section>

      <CreateGrant onCreated={() => Promise.all([loadGrants(), loadAudit()])} />

      <section className="card">
        <h2>{t('agChats')}</h2>
        <p className="muted small">{t('agChatsHelp')}</p>
        {chats.length === 0 ? (
          <p className="empty">{t('agNoChats')}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>{t('agChannel')}</th><th>{t('agChat')}</th><th>{t('agName')}</th><th>{t('agLinkedAt')}</th><th /></tr>
              </thead>
              <tbody>
                {chats.map((c) => {
                  const k = `${c.channel}/${c.chatId}`;
                  return (
                    <tr key={k}>
                      <td>{CHANNELS[c.channel] ?? c.channel}</td>
                      <td className="mono">{c.chatId}</td>
                      <td>{c.label}</td>
                      <td>{formatDate(c.createdAt)}</td>
                      <td className="actions">
                        <button
                          type="button"
                          className={`danger${armed === k ? ' armed' : ''}`}
                          onClick={() => {
                            if (armed !== k) return arm(k);
                            arm(null);
                            api.agentUnlink(c.channel, c.chatId).then(() => (toast(t('agUnlinked')), Promise.all([loadChats(), loadAudit()]))).catch(fail);
                          }}
                        >
                          {armed === k ? t('agSure') : t('agUnlink')}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="agent-head">
          <h2>{t('agAudit')}</h2>
          <button type="button" onClick={() => void loadAudit().then(() => toast(t('agRefreshed')))}>{t('agRefresh')}</button>
        </div>
        <p className="muted small">{t('agAuditHelp')}</p>
        {audit.length === 0 ? (
          <p className="empty">{t('agNoAudit')}</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>{t('agTime')}</th><th>{t('agName')}</th><th>{t('agAction')}</th><th>{t('agDetail')}</th><th>{t('agResult')}</th></tr>
              </thead>
              <tbody>
                {audit.map((e) => {
                  const refusal = e.outcome.replace(/^refused: /, '');
                  const ak = ACTION_KEYS[e.action];
                  return (
                    <tr key={e.id}>
                      <td>{formatDate(e.at)}</td>
                      <td>{grantLabel(e.grantId)}</td>
                      <td>{ak ? t(ak as 'agAct_list') : e.action}</td>
                      <td className="mono">{e.detail ?? ''}</td>
                      <td>
                        {e.outcome === 'ok' ? (
                          <span className="chip ok">{t('agOk')}</span>
                        ) : (
                          <span className="chip bad">{t('agRefused')}：{REFUSALS.includes(refusal) ? t(`agRefusal_${refusal}` as 'agRefusal_out_of_scope') : refusal}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function PairBox({ p, onClose }: { p: Pairing; onClose: () => void }) {
  const { t } = useT();
  const toast = useToast();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Math.round((p.expiresAt - now) / 1000));
  return (
    <div className="agent-box">
      <div>{t('agPairFor', { name: p.label })}</div>
      <div className="agent-code">{p.code}</div>
      <p>{left > 0 ? t('agPairLeft', { m: Math.floor(left / 60), s: left % 60 }) : t('agPairExpired')}</p>
      <p>{t('agPairHow', { code: p.code })}</p>
      <div className="actions left">
        <button type="button" onClick={() => void navigator.clipboard?.writeText(`/pair ${p.code}`).then(() => toast(t('copied')))}>{t('agCopyCmd')}</button>
        <button type="button" onClick={onClose}>{t('close')}</button>
      </div>
    </div>
  );
}

function KeyPanel(props: { box: KeyBox; armed: string | null; arm: (id: string | null) => void; onChange: (b: KeyBox) => void; onLog: () => void; onClose: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const { box, armed, arm } = props;
  const [name, setName] = useState('');
  const url = `${location.origin}/agent/mcp`;
  const key = box.fresh;
  const snippets: Array<[string, string]> = key
    ? [
        ['Claude Code', `claude mcp add --transport http fs ${url} --header "Authorization: Bearer ${key}"`],
        [t('agSnipJson'), JSON.stringify({ mcpServers: { fs: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2)],
        [t('agSnipLocal'), `npx mcp-remote ${url} --header "Authorization:Bearer ${key}"`],
      ]
    : [];
  const copy = (text: string) => void navigator.clipboard?.writeText(text).then(() => toast(t('copied')));
  const reload = () => api.agentKeys(box.grant.id).then((r) => r.tokens);
  return (
    <div className="agent-box">
      <div>{t('agKeysFor', { name: box.grant.label })}</div>
      <p>{t('agKeysHelp')}</p>
      <div className="mono">{url}</div>
      {key && (
        <div>
          <p>{t('agKeyOnce')}</p>
          <div className="agent-code key">{key}</div>
          <button type="button" onClick={() => copy(key)}>{t('agCopyKey')}</button>
          {snippets.map(([title, text]) => (
            <div key={title}>
              <p>{title}：</p>
              <pre className="mono">{text}</pre>
              <button type="button" onClick={() => copy(text)}>{t('copy')}</button>
            </div>
          ))}
        </div>
      )}
      <p>{t('agKeys')}：</p>
      {box.keys.length === 0 ? (
        <p className="muted">{t('agNoKeys')}</p>
      ) : (
        <ul className="agent-list">
          {box.keys.map((k) => (
            <li key={k.id}>
              <span>
                {k.label} · {t('agCreated', { when: formatDate(k.createdAt) })} · {k.lastUsedAt ? t('agLastUsed', { when: formatDate(k.lastUsedAt) }) : t('agNeverUsed')}
                {k.revokedAt ? ` · ${t('agRevoked')}` : ''}
              </span>
              {!k.revokedAt && (
                <button
                  type="button"
                  className={`danger${armed === k.id ? ' armed' : ''}`}
                  onClick={async () => {
                    if (armed !== k.id) return arm(k.id);
                    arm(null);
                    try {
                      await api.agentRevokeKey(k.id);
                      props.onChange({ ...box, fresh: null, keys: await reload() });
                      props.onLog();
                      toast(t('agKeyRevoked'));
                    } catch (e) {
                      toast(err(e), 'error');
                    }
                  }}
                >
                  {armed === k.id ? t('agSure') : t('agRevoke')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return toast(t('agKeyNeedName'), 'error');
          try {
            const r = await api.agentCreateKey(box.grant.id, name.trim());
            setName('');
            props.onChange({ ...box, fresh: r.token, keys: await reload() });
            props.onLog();
          } catch (ex) {
            toast(err(ex), 'error');
          }
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder={t('agKeyPlaceholder')} aria-label={t('agKeyPlaceholder')} />
        <button type="submit">{t('agCreateKey')}</button>
      </form>
      <div className="actions left">
        <button type="button" onClick={props.onClose}>{t('close')}</button>
      </div>
    </div>
  );
}

function CreateGrant({ onCreated }: { onCreated: () => Promise<unknown> }) {
  const { t, err } = useT();
  const toast = useToast();
  const [label, setLabel] = useState('');
  const [level, setLevel] = useState<AgentLevel>('read');
  const [ttl, setTtl] = useState(30);
  const [folder, setFolder] = useState<{ id: string; path: string } | null>(null);
  const [picker, setPicker] = useState<{ stack: Array<{ id: string; name: string }>; items: NodeDto[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const open = async (stack: Array<{ id: string; name: string }>) => {
    try {
      const r = await api.children(stack[stack.length - 1]!.id);
      setPicker({ stack, items: r.children.filter((n) => n.type === 'folder') });
    } catch (e) {
      toast(err(e), 'error');
    }
  };
  const pathOf = (stack: Array<{ name: string }>) => '/' + stack.slice(1).map((c) => c.name).join('/');

  return (
    <section className="card">
      <h2>{t('agCreate')}</h2>
      <form
        className="agent-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!label.trim()) return toast(t('agNeedName'), 'error');
          if (!folder) return toast(t('agNeedFolder'), 'error');
          setBusy(true);
          try {
            await api.agentCreateGrant({ label: label.trim(), level, nodeId: folder.id, ttlDays: ttl });
            setLabel('');
            setFolder(null);
            await onCreated();
            toast(t('agCreated2'));
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span>{t('agName')}</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder={t('agNamePlaceholder')} />
        </label>
        <fieldset className="field">
          <legend>{t('agLevelTitle')}</legend>
          {LEVELS.map((l) => (
            <label key={l} className={`agent-level${level === l ? ' selected' : ''}`}>
              <input type="radio" name="level" checked={level === l} onChange={() => setLevel(l)} />
              <span>
                <strong>{t(`agLevel_${l}` as 'agLevel_read')}</strong>
                <small>{t(`agLevelHelp_${l}` as 'agLevelHelp_read')}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="field">
          <span>{t('agFolder')}</span>
          <div>
            {folder ? <span className="mono">{folder.path}</span> : <span className="muted">{t('agNotChosen')}</span>}{' '}
            <button type="button" onClick={() => void api.me().then((r) => open([{ id: r.user.rootId, name: t('myFiles') }])).catch((e) => toast(err(e), 'error'))}>
              {folder ? t('agChange') : t('agChoose')}
            </button>
          </div>
          {picker && (
            <div className="agent-box light">
              <div className="crumbs">
                {picker.stack.map((c, i) => (
                  <span key={c.id}>
                    {i > 0 && ' › '}
                    <button type="button" onClick={() => void open(picker.stack.slice(0, i + 1))}>{c.name}</button>
                  </span>
                ))}
              </div>
              {picker.items.length === 0 ? (
                <p className="empty">{t('agNoSubfolders')}</p>
              ) : (
                <ul className="agent-list">
                  {picker.items.map((n) => (
                    <li key={n.id}>
                      <button type="button" onClick={() => void open([...picker.stack, { id: n.id, name: n.name }])}>📁 {n.name}</button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="actions left">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    setFolder({ id: picker.stack[picker.stack.length - 1]!.id, path: pathOf(picker.stack) });
                    setPicker(null);
                  }}
                >
                  {t('agPick', { name: picker.stack[picker.stack.length - 1]!.name })}
                </button>
                <button type="button" onClick={() => setPicker(null)}>{t('cancel')}</button>
              </div>
            </div>
          )}
        </div>
        <label className="field">
          <span>{t('agTtl')}</span>
          <select value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>
            {TTLS.map((d) => (
              <option key={d} value={d}>{d === 180 ? t('agDaysMax', { n: d }) : t('agDays', { n: d })}</option>
            ))}
          </select>
        </label>
        <div className="actions left">
          <button type="submit" className="primary" disabled={busy}>{t('agCreate')}</button>
        </div>
      </form>
    </section>
  );
}
