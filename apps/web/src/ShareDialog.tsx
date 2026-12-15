import { useCallback, useEffect, useState } from 'react';
import { api, type GrantDto, type GroupDto, type GroupGrantDto, type NodeDto, type ShareDto } from './api';
import { navigate } from './router';
import { formatDate } from './format';
import { useT } from './i18n';
import { Icon, IconButton, Modal, useToast } from './ui';

export function ShareDialog({ node, onClose }: { node: NodeDto; onClose: () => void }) {
  const { t } = useT();
  const [tab, setTab] = useState<'people' | 'link'>('people');
  return (
    <Modal title={t('shareTitle', { name: node.name })} onClose={onClose} wide>
      <div role="tablist" className="tabs">
        {(['people', 'link'] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className={tab === k ? 'active' : undefined}
            onClick={() => setTab(k)}
          >
            {k === 'people' ? t('sharePeople') : t('shareLink')}
          </button>
        ))}
      </div>
      {tab === 'people' ? <People node={node} /> : <Links node={node} />}
    </Modal>
  );
}

function People({ node }: { node: NodeDto }) {
  const { t, err } = useT();
  const toast = useToast();
  const [grants, setGrants] = useState<GrantDto[] | null>(null);
  const [groupGrants, setGroupGrants] = useState<GroupGrantDto[]>([]);
  const [myGroups, setMyGroups] = useState<GroupDto[]>([]);
  const [groupId, setGroupId] = useState('');
  const [groupRole, setGroupRole] = useState<'viewer' | 'editor'>('viewer');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'viewer' | 'editor'>('viewer');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.grants(node.id);
      setGrants(r.grants);
      setGroupGrants(r.groupGrants);
      setMyGroups((await api.groups()).groups);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const roleLabel = (r: 'viewer' | 'editor') => (r === 'viewer' ? t('roleViewer') : t('roleEditor'));

  return (
    <div role="tabpanel">
      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await api.grant(node.id, email, role);
            setEmail('');
            await load();
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="email"
          autoComplete="off"
          placeholder={t('email')}
          aria-label={t('email')}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoFocus
          data-autofocus
        />
        <select aria-label={t('addPerson')} value={role} onChange={(e) => setRole(e.target.value as 'viewer' | 'editor')}>
          <option value="viewer">{roleLabel('viewer')}</option>
          <option value="editor">{roleLabel('editor')}</option>
        </select>
        <button type="submit" className="primary" disabled={busy}>
          {t('addPerson')}
        </button>
      </form>
      {node.type === 'folder' && <p className="muted small">{t('inheritedNote')}</p>}

      {grants && grants.length === 0 && <p className="muted">{t('noPeople')}</p>}
      <ul className="people">
        {grants?.map((g) => (
          <li key={g.userId}>
            <div className="who">
              <strong>{g.name}</strong>
              <small>{g.email}</small>
            </div>
            <select
              aria-label={`${g.name}: ${t('roleViewer')} / ${t('roleEditor')}`}
              value={g.role}
              onChange={async (e) => {
                try {
                  await api.grant(node.id, g.email, e.target.value as 'viewer' | 'editor');
                  await load();
                } catch (ex) {
                  toast(err(ex), 'error');
                }
              }}
            >
              <option value="viewer">{roleLabel('viewer')}</option>
              <option value="editor">{roleLabel('editor')}</option>
            </select>
            <IconButton
              icon="x"
              label={`${t('remove')} ${g.name}`}
              onClick={async () => {
                try {
                  await api.revokeGrant(node.id, g.userId);
                  await load();
                } catch (ex) {
                  toast(err(ex), 'error');
                }
              }}
            />
          </li>
        ))}
      </ul>

      <h3 className="share-subhead">{t('shareGroups')}</h3>
      {(() => {
        const addable = myGroups.filter((g) => !groupGrants.some((x) => x.groupId === g.id));
        return addable.length === 0 ? (
          <p className="muted small">
            {t('noGroupsToAdd')}{' '}
            <a
              href="/groups"
              onClick={(e) => {
                e.preventDefault();
                navigate('/groups');
              }}
            >
              {t('manageGroups')}
            </a>
          </p>
        ) : (
          <form
            className="inline-form"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.grantGroup(node.id, groupId, groupRole);
                setGroupId('');
                await load();
              } catch (ex) {
                toast(err(ex), 'error');
              }
            }}
          >
            <select aria-label={t('chooseGroup')} value={groupId} onChange={(e) => setGroupId(e.target.value)} required>
              <option value="">{t('chooseGroup')}</option>
              {addable.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({t('members', { n: g.memberCount })})
                </option>
              ))}
            </select>
            <select aria-label={t('addGroup')} value={groupRole} onChange={(e) => setGroupRole(e.target.value as 'viewer' | 'editor')}>
              <option value="viewer">{roleLabel('viewer')}</option>
              <option value="editor">{roleLabel('editor')}</option>
            </select>
            <button type="submit" className="primary" disabled={!groupId}>
              {t('addGroup')}
            </button>
          </form>
        );
      })()}
      <p className="muted small">{t('groupTrustNote')}</p>
      {groupGrants.length === 0 && <p className="muted">{t('noGroupGrants')}</p>}
      <ul className="people">
        {groupGrants.map((g) => (
          <li key={g.groupId}>
            <div className="who">
              <strong>{g.name}</strong>
              <small>{t('members', { n: g.memberCount })}</small>
            </div>
            <select
              aria-label={`${g.name}: ${t('roleViewer')} / ${t('roleEditor')}`}
              value={g.role}
              onChange={async (e) => {
                try {
                  await api.grantGroup(node.id, g.groupId, e.target.value as 'viewer' | 'editor');
                  await load();
                } catch (ex) {
                  toast(err(ex), 'error');
                }
              }}
            >
              <option value="viewer">{roleLabel('viewer')}</option>
              <option value="editor">{roleLabel('editor')}</option>
            </select>
            <IconButton
              icon="x"
              label={`${t('remove')} ${g.name}`}
              onClick={async () => {
                try {
                  await api.revokeGroup(node.id, g.groupId);
                  await load();
                } catch (ex) {
                  toast(err(ex), 'error');
                }
              }}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

const DAY = 24 * 3600 * 1000;

function Links({ node }: { node: NodeDto }) {
  const { t, err } = useT();
  const toast = useToast();
  const [shares, setShares] = useState<ShareDto[] | null>(null);
  const [password, setPassword] = useState('');
  const [expiry, setExpiry] = useState('0');
  const [fresh, setFresh] = useState<{ url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setShares((await api.shares(node.id)).shares);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard may be unavailable (insecure context); the URL is selectable in the field */
    }
  };

  return (
    <div role="tabpanel">
      {node.type === 'folder' && <p className="muted small">{t('sharedFolderNote')}</p>}
      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const days = Number(expiry);
            const r = await api.createShare(node.id, {
              ...(password ? { password } : {}),
              ...(days ? { expiresAt: Date.now() + days * DAY } : {}),
            });
            setFresh({ url: `${location.origin}/s/${r.token}` });
            setPassword('');
            await load();
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="password"
          autoComplete="new-password"
          placeholder={t('linkPassword')}
          aria-label={t('linkPassword')}
          value={password}
          minLength={4}
          onChange={(e) => setPassword(e.target.value)}
        />
        <select aria-label={t('linkExpiry')} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
          <option value="0">{t('linkExpiry')}: {t('expiryNever')}</option>
          <option value="1">{t('linkExpiry')}: {t('expiry1d')}</option>
          <option value="7">{t('linkExpiry')}: {t('expiry7d')}</option>
          <option value="30">{t('linkExpiry')}: {t('expiry30d')}</option>
        </select>
        <button type="submit" className="primary" disabled={busy}>
          {t('createLink')}
        </button>
      </form>

      {fresh && (
        <div className="fresh-link">
          <label>
            <span>{t('newLink')}</span>
            <div className="copy-row">
              <input readOnly value={fresh.url} onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={() => copy(fresh.url)}>
                <Icon name={copied ? 'check' : 'copy'} /> {copied ? t('copied') : t('copy')}
              </button>
            </div>
          </label>
        </div>
      )}

      {shares && shares.length === 0 && <p className="muted">{t('noLinks')}</p>}
      <ul className="people">
        {shares?.map((s) => (
          <li key={s.id} className={s.revoked ? 'revoked' : undefined}>
            <div className="who">
              <strong>{t('linkCreated', { date: formatDate(s.createdAt) })}</strong>
              <small>
                {[
                  s.hasPassword ? t('linkPasswordProtected') : null,
                  s.expiresAt ? t('linkExpires', { date: formatDate(s.expiresAt) }) : null,
                  s.revoked ? t('linkRevoked') : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || '—'}
              </small>
            </div>
            {!s.revoked && (
              <button
                type="button"
                onClick={async () => {
                  try {
                    await api.revokeShare(s.id);
                    await load();
                  } catch (ex) {
                    toast(err(ex), 'error');
                  }
                }}
              >
                {t('revoke')}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
