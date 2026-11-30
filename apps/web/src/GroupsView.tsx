import { useCallback, useEffect, useState } from 'react';
import { api, type GroupDetailDto, type GroupDto, type User } from './api';
import { useT } from './i18n';
import { ConfirmDialog, Icon, IconButton, NameDialog, useToast } from './ui';

export function GroupsView({ user }: { user: User }) {
  const { t, err } = useT();
  const toast = useToast();
  const [groups, setGroups] = useState<GroupDto[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      setGroups((await api.groups()).groups);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    document.title = `${t('groups')} · ${t('appName')}`;
  }, [t]);

  return (
    <div className="pane">
      <div className="toolbar">
        <h1>{t('groups')}</h1>
        <div className="toolbar-actions">
          <button type="button" className="primary" onClick={() => setCreating(true)}>
            <Icon name="plus" /> {t('newGroup')}
          </button>
        </div>
      </div>
      <p className="muted pad groups-intro">{t('groupsIntro')}</p>

      {!groups ? (
        <p className="muted pad">{t('loading')}</p>
      ) : groups.length === 0 ? (
        <p className="empty">{t('noGroups')}</p>
      ) : (
        <ul className="group-list">
          {groups.map((g) => (
            <li key={g.id}>
              <button
                type="button"
                className="group-head"
                aria-expanded={openId === g.id}
                onClick={() => setOpenId(openId === g.id ? null : g.id)}
              >
                <Icon name="group" />
                <span className="node-name">{g.name}</span>
                {g.isOwner && <span className="badge soft">{t('groupManager')}</span>}
                <span className="muted">{t('members', { n: g.memberCount })}{g.subgroupCount > 0 ? ` · ${t('nestedGroupsCount', { n: g.subgroupCount })}` : ''}</span>
              </button>
              {openId === g.id && <GroupDetail id={g.id} user={user} others={groups.filter((x) => x.id !== g.id)} onChanged={load} onGone={() => (setOpenId(null), void load())} />}
            </li>
          ))}
        </ul>
      )}

      {creating && (
        <NameDialog
          title={t('newGroup')}
          label={t('groupName')}
          submitLabel={t('create')}
          onClose={() => setCreating(false)}
          onSubmit={async (name) => {
            const { group } = await api.createGroup(name);
            await load();
            setOpenId(group.id);
          }}
        />
      )}
    </div>
  );
}

function GroupDetail({
  id,
  user,
  others,
  onChanged,
  onGone,
}: {
  id: string;
  user: User;
  /** The other groups this person can see: the candidates for nesting. */
  others: GroupDto[];
  onChanged: () => void;
  onGone: () => void;
}) {
  const { t, err } = useT();
  const toast = useToast();
  const [g, setG] = useState<GroupDetailDto | null>(null);
  const [email, setEmail] = useState('');
  const [sub, setSub] = useState('');
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'rename' | 'delete' | 'leave' | null>(null);

  const load = useCallback(async () => {
    try {
      setG((await api.group(id)).group);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => void load(), [load]);
  if (!g) return <p className="muted pad">{t('loading')}</p>;

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await load();
      onChanged();
    } catch (e) {
      toast(err(e), 'error');
    }
  };

  return (
    <div className="group-detail">
      {g.isOwner && (
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await act(async () => {
              await api.addMember(g.id, email);
              setEmail('');
            });
            setBusy(false);
          }}
        >
          <input
            type="email"
            autoComplete="off"
            placeholder={t('memberEmail')}
            aria-label={t('memberEmail')}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <button type="submit" className="primary" disabled={busy}>
            {t('addMember')}
          </button>
        </form>
      )}
      <ul className="people">
        {g.members.map((m) => (
          <li key={m.userId}>
            <div className="who">
              <strong>{m.name}</strong>
              <small>{m.email}</small>
            </div>
            {m.userId === g.ownerId && <span className="badge soft">{t('groupManager')}</span>}
            {m.userId !== g.ownerId && (g.isOwner || m.userId === user.id) && (
              <IconButton
                icon="x"
                label={`${m.userId === user.id ? t('leaveGroup') : t('remove')}: ${m.name}`}
                onClick={() => (m.userId === user.id ? setDialog('leave') : void act(() => api.removeMember(g.id, m.userId)))}
              />
            )}
          </li>
        ))}
      </ul>
      <h3 className="share-subhead">{t('nestedGroups')}</h3>
      <p className="muted small">{t('nestedGroupsNote')}</p>
      {g.subgroups.length === 0 && <p className="muted small">{t('noNestedGroups')}</p>}
      <ul className="people">
        {g.subgroups.map((c) => (
          <li key={c.id}>
            <div className="who">
              <strong>{c.name}</strong>
              <small>{t('members', { n: c.memberCount })}</small>
            </div>
            {g.isOwner && <IconButton icon="x" label={`${t('remove')}: ${c.name}`} onClick={() => void act(() => api.removeSubgroup(g.id, c.id))} />}
          </li>
        ))}
      </ul>
      {g.isOwner && (
        <form
          className="inline-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await act(async () => {
              await api.addSubgroup(g.id, sub);
              setSub('');
            });
            setBusy(false);
          }}
        >
          <select aria-label={t('addNestedGroup')} value={sub} onChange={(e) => setSub(e.target.value)} required>
            <option value="">{t('chooseGroup')}</option>
            {others.filter((o) => !g.subgroups.some((c) => c.id === o.id)).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({t('members', { n: o.memberCount })})
              </option>
            ))}
          </select>
          <button type="submit" className="primary" disabled={busy || !sub}>
            {t('addNestedGroup')}
          </button>
        </form>
      )}
      {g.isOwner && (
        <div className="actions">
          <button type="button" onClick={() => setDialog('rename')}>
            <Icon name="edit" /> {t('rename')}
          </button>
          <button type="button" className="danger" onClick={() => setDialog('delete')}>
            <Icon name="trash" /> {t('deleteGroup')}
          </button>
        </div>
      )}

      {dialog === 'rename' && (
        <NameDialog
          title={t('rename')}
          label={t('groupName')}
          initial={g.name}
          submitLabel={t('save')}
          onClose={() => setDialog(null)}
          onSubmit={async (name) => {
            await api.renameGroup(g.id, name);
            await load();
            onChanged();
          }}
        />
      )}
      {dialog === 'delete' && (
        <ConfirmDialog
          title={t('deleteGroupTitle')}
          message={t('deleteGroupBody', { name: g.name })}
          confirmLabel={t('deleteGroup')}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              await api.deleteGroup(g.id);
              onGone();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
      {dialog === 'leave' && (
        <ConfirmDialog
          title={t('leaveGroupTitle')}
          message={t('leaveGroupBody', { name: g.name })}
          confirmLabel={t('leaveGroup')}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              await api.removeMember(g.id, user.id);
              onGone();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
    </div>
  );
}
