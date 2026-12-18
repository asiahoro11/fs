import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type AdminGroup, type AdminOverview, type AdminUser, type AuditEntry, type User } from './api';
import { formatDate, formatSize } from './format';
import { useT } from './i18n';
import { fromBytes, toBytes, type QuotaUnit } from './quotaUnits';
import { HostTab } from './HostTab';
import { AdvancedTab } from './AdvancedTab';
import { ConfirmDialog, Icon, Modal, useToast } from './ui';

type Tab = 'system' | 'users' | 'groups' | 'audit' | 'advanced';

/** Back office for administrators: users, storage quotas, roles, account status, audit trail, maintenance. */
export function AdminView({ me }: { me: User }) {
  const { t } = useT();
  const [tab, setTab] = useState<Tab>('system');
  useEffect(() => {
    document.title = `${t('admin')} · ${t('appName')}`;
  }, [t]);
  return (
    <div className="pane">
      <div className="toolbar">
        <h1>{t('admin')}</h1>
      </div>
      <div role="tablist" className="tabs admin-tabs">
        {(['system', 'users', 'groups', 'audit', 'advanced'] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? 'active' : undefined} onClick={() => setTab(k)}>
            {t(k === 'users' ? 'adminUsers' : k === 'groups' ? 'adminGroups' : k === 'audit' ? 'adminAudit' : k === 'system' ? 'adminSystem' : 'adminAdvanced')}
          </button>
        ))}
      </div>
      {tab === 'users' && <UsersTab me={me} />}
      {tab === 'groups' && <GroupsTab />}
      {tab === 'audit' && <AuditTab />}
      {tab === 'system' && <SystemTab />}
      {tab === 'advanced' && <AdvancedTab />}
    </div>
  );
}

// ------------------------------------------------------------------ users

type Dialog =
  | { kind: 'quota'; user: AdminUser }
  | { kind: 'loginId'; user: AdminUser }
  | { kind: 'create' }
  | { kind: 'password'; user: AdminUser }
  | { kind: 'disable'; user: AdminUser }
  | { kind: 'sessions'; user: AdminUser }
  | { kind: 'reset2fa'; user: AdminUser }
  | { kind: 'reject'; user: AdminUser }
  | { kind: 'delete'; user: AdminUser }
  | null;

function UsersTab({ me }: { me: User }) {
  const { t, err } = useT();
  const toast = useToast();
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);

  const load = useCallback(async () => {
    try {
      const [u, o] = await Promise.all([api.adminUsers(), api.adminOverview()]);
      setUsers(u.users);
      setOverview(o);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => void load(), [load]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (users ?? []).filter((u) => !q || u.email.toLowerCase().includes(q) || (u.username ?? '').includes(q) || u.name.toLowerCase().includes(q));
  }, [users, filter]);

  const update = async (u: AdminUser, changes: Parameters<typeof api.adminUpdateUser>[1]) => {
    try {
      await api.adminUpdateUser(u.id, changes);
      await load();
    } catch (e) {
      toast(err(e), 'error');
      await load(); // put the controls back to what the server really has
    }
  };

  const approve = async (u: AdminUser) => {
    try {
      await api.adminApproveUser(u.id);
      toast(t('adminApproved', { name: u.name }));
    } catch (e) {
      toast(err(e), 'error');
    }
    await load();
  };

  if (!users || !overview) return <p className="muted pad">{t('loading')}</p>;
  const defaultQuotaText = overview.defaultQuotaBytes > 0 ? formatSize(overview.defaultQuotaBytes) : t('quotaUnlimited');

  return (
    <>
      <div className="admin-bar">
        <input
          type="search"
          className="admin-search"
          placeholder={t('adminSearch')}
          aria-label={t('adminSearch')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <span className="muted">
          {t('adminSummary', { users: overview.users, admins: overview.admins, disabled: overview.disabled, stored: formatSize(overview.storedBytes) })}
          {overview.pending > 0 && <strong> · {t('adminPendingCount', { n: overview.pending })}</strong>}
        </span>
        <button type="button" className="primary" onClick={() => setDialog({ kind: 'create' })}>
          <Icon name="plus" /> {t('adminAddUser')}
        </button>
      </div>

      <div className="table-scroll">
        <table className="files admin-table">
          <thead>
            <tr>
              <th scope="col">{t('adminUser')}</th>
              <th scope="col">{t('adminStorage')}</th>
              <th scope="col">{t('adminRole')}</th>
              <th scope="col" className="col-mod">
                {t('adminLastLogin')}
              </th>
              <th scope="col">
                <span className="sr-only">{t('adminActions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => {
              const self = u.id === me.id;
              const pct = u.quota > 0 ? Math.min(100, Math.round((u.used / u.quota) * 100)) : 0;
              const managed = u.sources.some((s) => s !== 'local');
              return (
                <tr key={u.id} className={u.disabled ? 'is-disabled' : undefined}>
                  <th scope="row">
                    <div className="who">
                      <strong>{u.name}</strong>
                      <small>{u.username ? `${u.username} · ${u.email}` : u.email}</small>
                    </div>
                    <div className="badges">
                      {u.disabled && <span className="badge danger">{t('adminDisabled')}</span>}
                      {u.status === 'pending' && <span className="badge danger">{t('adminPending')}</span>}
                      {u.status === 'approved' && <span className="badge soft">{t('adminAwaitingTotp')}</span>}
                      {self && <span className="badge soft">{t('adminYou')}</span>}
                      {u.twoFactor && <span className="badge soft">{t('adminTwoFactor')}</span>}
                      {u.sources.map((s) => (
                        <span key={s} className="badge soft">
                          {s === 'local' ? t('adminLocal') : s.toUpperCase()}
                        </span>
                      ))}
                    </div>
                  </th>
                  <td>
                    <div className="usage">
                      {u.quota > 0 && <progress value={pct} max={100} className={pct >= 90 ? 'full' : undefined} aria-label={`${u.name}: ${formatSize(u.used)}`} />}
                      <small>
                        {formatSize(u.used)} / {u.quota > 0 ? formatSize(u.quota) : t('quotaUnlimited')}
                        <span className="muted"> · {u.quotaSource === 'user' ? t('quotaSourceUser') : u.quotaSource === 'group' ? t('quotaSourceGroup', { name: u.quotaGroup ?? '' }) : t('quotaDefaultTag')}</span>
                      </small>
                    </div>
                  </td>
                  <td>
                    <select
                      aria-label={`${u.name}: ${t('adminRole')}`}
                      value={u.isAdmin ? 'admin' : 'user'}
                      disabled={self}
                      title={self ? t('adminSelfNote') : managed ? t('adminManagedNote') : undefined}
                      onChange={(e) => void update(u, { isAdmin: e.target.value === 'admin' })}
                    >
                      <option value="user">{t('roleUser')}</option>
                      <option value="admin">{t('roleAdmin')}</option>
                    </select>
                  </td>
                  <td className="col-mod">{u.lastLoginAt ? formatDate(u.lastLoginAt) : '—'}</td>
                  <td className="row-actions always">
                    {u.status === 'pending' && (
                      <>
                        <button type="button" className="primary" onClick={() => void approve(u)}>
                          {t('adminApprove')}
                        </button>
                        <button type="button" className="danger-text" onClick={() => setDialog({ kind: 'reject', user: u })}>
                          {t('adminReject')}
                        </button>
                      </>
                    )}
                    <button type="button" onClick={() => setDialog({ kind: 'loginId', user: u })}>
                      {t('adminSetLoginId')}
                    </button>
                    <button type="button" onClick={() => setDialog({ kind: 'quota', user: u })}>
                      {t('adminSetQuota')}
                    </button>
                    {u.disabled ? (
                      <button type="button" onClick={() => void update(u, { disabled: false })}>
                        {t('adminEnable')}
                      </button>
                    ) : (
                      <button type="button" className="danger-text" disabled={self} title={self ? t('adminSelfNote') : undefined} onClick={() => setDialog({ kind: 'disable', user: u })}>
                        {t('adminDisable')}
                      </button>
                    )}
                    <button type="button" onClick={() => setDialog({ kind: 'sessions', user: u })}>
                      {t('adminSignOutEverywhere')}
                    </button>
                    {u.twoFactor && (
                      <button type="button" onClick={() => setDialog({ kind: 'reset2fa', user: u })}>
                        {t('adminResetTwoFactor')}
                      </button>
                    )}
                    <button type="button" className="danger-text" disabled={self} title={self ? t('adminSelfNote') : undefined} onClick={() => setDialog({ kind: 'delete', user: u })}>
                      {t('adminDelete')}
                    </button>
                    {u.sources.includes('local') && (
                      <button type="button" onClick={() => setDialog({ kind: 'password', user: u })}>
                        {t('adminResetPassword')}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 && <p className="empty">{t('adminNoUsers')}</p>}
      </div>
      <p className="muted small pad">{t('adminDefaultQuotaNote', { size: defaultQuotaText })}</p>

      {dialog?.kind === 'quota' && (
        <QuotaDialog
          user={dialog.user}
          defaultText={`${dialog.user.inheritedQuota > 0 ? formatSize(dialog.user.inheritedQuota) : t('quotaUnlimited')}${dialog.user.inheritedSource === 'group' ? ` · ${t('quotaSourceGroup', { name: dialog.user.inheritedGroup ?? '' })}` : ''}`}
          onClose={() => setDialog(null)}
          onSave={async (quotaBytes) => {
            await api.adminUpdateUser(dialog.user.id, { quotaBytes });
            await load();
          }}
        />
      )}
      {dialog?.kind === 'create' && (
        <CreateDialog
          onClose={() => setDialog(null)}
          onCreate={async (u) => {
            await api.adminCreateUser(u);
            await load();
          }}
        />
      )}
      {dialog?.kind === 'loginId' && (
        <LoginIdDialog
          user={dialog.user}
          onClose={() => setDialog(null)}
          onSave={async (v) => {
            await api.adminUpdateUser(dialog.user.id, { username: v });
            toast(t('loginIdSaved'));
            await load();
          }}
        />
      )}
      {dialog?.kind === 'password' && (
        <PasswordDialog user={dialog.user} onClose={() => setDialog(null)} onSave={(p) => api.adminResetPassword(dialog.user.id, p)} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteUserDialog
          user={dialog.user}
          onClose={() => setDialog(null)}
          onDelete={async () => {
            const r = await api.adminDeleteUser(dialog.user.id, dialog.user.email);
            toast(t('adminDeleted', { files: r.files, groups: r.groups }));
            await load();
          }}
        />
      )}
      {dialog?.kind === 'reject' && (
        <ConfirmDialog
          title={t('adminRejectTitle', { name: dialog.user.name })}
          message={t('adminRejectBody', { email: dialog.user.email })}
          confirmLabel={t('adminReject')}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api.adminRejectUser(dialog.user.id);
            await load();
          }}
        />
      )}
      {dialog?.kind === 'reset2fa' && (
        <ConfirmDialog
          title={t('adminResetTwoFactorTitle', { name: dialog.user.name })}
          message={t('adminResetTwoFactorBody')}
          confirmLabel={t('adminResetTwoFactor')}
          danger
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await api.adminResetTwoFactor(dialog.user.id);
            await load();
          }}
        />
      )}
      {dialog?.kind === 'disable' && (
        <ConfirmDialog
          title={t('adminDisableTitle', { name: dialog.user.name })}
          message={t('adminDisableBody')}
          confirmLabel={t('adminDisable')}
          danger
          onClose={() => setDialog(null)}
          onConfirm={() => update(dialog.user, { disabled: true })}
        />
      )}
      {dialog?.kind === 'sessions' && (
        <ConfirmDialog
          title={t('adminSignOutTitle', { name: dialog.user.name })}
          message={t('adminSignOutBody')}
          confirmLabel={t('adminSignOutEverywhere')}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              const r = await api.adminRevokeSessions(dialog.user.id);
              toast(t('adminSignedOut', { n: r.revoked }));
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
    </>
  );
}

function QuotaDialog({
  user,
  defaultText,
  onClose,
  onSave,
}: {
  user: AdminUser;
  defaultText: string;
  onClose: () => void;
  onSave: (quotaBytes: number | null) => Promise<void>;
}) {
  const { t, err } = useT();
  const initial = user.customQuota ? (user.quota > 0 ? 'custom' : 'unlimited') : 'default';
  const start = user.quota > 0 ? fromBytes(user.quota) : { value: '10', unit: 'GB' as QuotaUnit };
  const [mode, setMode] = useState<'default' | 'unlimited' | 'custom'>(initial);
  const [value, setValue] = useState(start.value);
  const [unit, setUnit] = useState<QuotaUnit>(start.unit);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const bytes = mode === 'custom' ? toBytes(value, unit) : null;
  const invalid = mode === 'custom' && bytes === null;
  const belowUsage = mode === 'custom' && bytes !== null && bytes < user.used;

  return (
    <Modal title={t('adminQuotaTitle', { name: user.name })} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onSave(mode === 'default' ? null : mode === 'unlimited' ? 0 : bytes);
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <p className="muted">{t('adminQuotaUsed', { used: formatSize(user.used) })}</p>
        <fieldset className="radio-group">
          <label>
            <input type="radio" name="quota-mode" checked={mode === 'default'} onChange={() => setMode('default')} /> {t('quotaUseDefault', { size: defaultText })}
          </label>
          <label>
            <input type="radio" name="quota-mode" checked={mode === 'unlimited'} onChange={() => setMode('unlimited')} /> {t('quotaUnlimited')}
          </label>
          <label>
            <input type="radio" name="quota-mode" checked={mode === 'custom'} onChange={() => setMode('custom')} /> {t('quotaCustom')}
          </label>
        </fieldset>
        {mode === 'custom' && (
          <div className="inline-form">
            <input
              inputMode="decimal"
              aria-label={t('adminQuotaAmount')}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              data-autofocus
              autoFocus
            />
            <select aria-label={t('adminQuotaUnit')} value={unit} onChange={(e) => setUnit(e.target.value as QuotaUnit)}>
              <option>MB</option>
              <option>GB</option>
              <option>TB</option>
            </select>
          </div>
        )}
        {belowUsage && <p className="notice">{t('adminQuotaBelowUsage')}</p>}
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || invalid}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CreateDialog({
  onClose,
  onCreate,
}: {
  onClose: () => void;
  onCreate: (u: { email: string; username?: string; name: string; password: string; isAdmin: boolean; quotaBytes?: number; requireSetup: boolean }) => Promise<void>;
}) {
  const { t, err } = useT();
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [isAdmin, setIsAdmin] = useState(false);
  const [requireSetup, setRequireSetup] = useState(true);
  const [quota, setQuota] = useState('');
  const [unit, setUnit] = useState<QuotaUnit>('GB');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const quotaBytes = quota.trim() ? toBytes(quota, unit) : undefined;
  const quotaBad = quota.trim() !== '' && quotaBytes === null;

  return (
    <Modal title={t('adminAddUser')} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onCreate({ email, ...(username.trim() ? { username: username.trim() } : {}), name, password, isAdmin, requireSetup, ...(quotaBytes ? { quotaBytes } : {}) });
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span>{t('name')}</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} data-autofocus autoFocus />
        </label>
        <label className="field">
          <span>{t('email')}</span>
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="off" />
        </label>
        <label className="field">
          <span>{t('loginIdOptional')}</span>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} />
          <small className="muted">{t('loginIdHint')}</small>
        </label>
        <label className="field">
          <span>{t('adminTempPassword')}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete="new-password" />
          <small className="muted">{t('passwordHint')}</small>
        </label>
        <div className="field">
          <span>{t('adminStorage')}</span>
          <div className="inline-form">
            <input inputMode="decimal" aria-label={t('adminQuotaAmount')} placeholder={t('quotaDefaultPlaceholder')} value={quota} onChange={(e) => setQuota(e.target.value)} />
            <select aria-label={t('adminQuotaUnit')} value={unit} onChange={(e) => setUnit(e.target.value as QuotaUnit)}>
              <option>MB</option>
              <option>GB</option>
              <option>TB</option>
            </select>
          </div>
        </div>
        <label className="check">
          <input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} /> {t('adminMakeAdmin')}
        </label>
        <label className="check">
          <input type="checkbox" checked={requireSetup} onChange={(e) => setRequireSetup(e.target.checked)} /> {t('adminRequireSetup')}
        </label>
        <small className="muted">{t('adminRequireSetupNote')}</small>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || quotaBad}>
            {t('create')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Permanent deletion: the person typing must repeat the account's email, so it cannot happen by a stray click. */
function DeleteUserDialog({ user, onClose, onDelete }: { user: AdminUser; onClose: () => void; onDelete: () => Promise<void> }) {
  const { t, err } = useT();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const matches = typed.trim().toLowerCase() === user.email.toLowerCase();
  return (
    <Modal title={t('adminDeleteTitle', { name: user.name })} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onDelete();
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <p>{t('adminDeleteBody')}</p>
        <label className="field">
          <span>{t('adminDeleteConfirmLabel', { email: user.email })}</span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} data-autofocus autoFocus />
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="danger" disabled={busy || !matches}>
            {t('adminDelete')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function LoginIdDialog({ user, onClose, onSave }: { user: AdminUser; onClose: () => void; onSave: (v: string | null) => Promise<void> }) {
  const { t, err } = useT();
  const [value, setValue] = useState(user.username ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={t('adminLoginIdTitle', { name: user.name })} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onSave(value.trim() || null);
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span>{t('loginIdOptional')}</span>
          <input value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={32} data-autofocus autoFocus />
          <small className="muted">{t('loginIdHint')} {t('adminLoginIdClear')}</small>
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || value.trim().toLowerCase() === (user.username ?? '')}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordDialog({ user, onClose, onSave }: { user: AdminUser; onClose: () => void; onSave: (p: string) => Promise<void> }) {
  const { t, err } = useT();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={t('adminResetTitle', { name: user.name })} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onSave(password);
            toast(t('adminPasswordReset'));
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <p className="muted">{t('adminResetBody')}</p>
        <label className="field">
          <span>{t('adminTempPassword')}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete="new-password" data-autofocus autoFocus />
          <small className="muted">{t('passwordHint')}</small>
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || password.length < 8}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ groups (storage tiers)

function GroupsTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [groups, setGroups] = useState<AdminGroup[] | null>(null);
  const [edit, setEdit] = useState<AdminGroup | null>(null);
  const load = useCallback(async () => {
    try {
      setGroups((await api.adminGroups()).groups);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => void load(), [load]);
  if (!groups) return <p className="muted pad">{t('loading')}</p>;
  return (
    <>
      <p className="muted pad groups-intro">{t('adminGroupsIntro')}</p>
      {groups.length === 0 ? (
        <p className="empty">{t('adminNoGroups')}</p>
      ) : (
        <div className="table-scroll">
          <table className="files">
            <thead>
              <tr>
                <th scope="col">{t('groupName')}</th>
                <th scope="col">{t('groupManager')}</th>
                <th scope="col">{t('groupMembers')}</th>
                <th scope="col">{t('adminTier')}</th>
                <th scope="col">
                  <span className="sr-only">{t('adminActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.id}>
                  <th scope="row">{g.name}</th>
                  <td>{g.manager}</td>
                  <td>
                    {t('members', { n: g.members })}
                    {g.subgroups > 0 && <span className="muted"> · {t('nestedGroupsCount', { n: g.subgroups })}</span>}
                  </td>
                  <td>{g.quotaBytes === null ? <span className="muted">{t('adminNoTier')}</span> : g.quotaBytes === 0 ? t('quotaUnlimited') : formatSize(g.quotaBytes)}</td>
                  <td className="row-actions always">
                    <button type="button" onClick={() => setEdit(g)}>
                      {t('adminSetTier')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <TierDialog
          group={edit}
          onClose={() => setEdit(null)}
          onSave={async (q) => {
            await api.adminSetGroupQuota(edit.id, q);
            await load();
          }}
        />
      )}
    </>
  );
}

function TierDialog({ group, onClose, onSave }: { group: AdminGroup; onClose: () => void; onSave: (q: number | null) => Promise<void> }) {
  const { t, err } = useT();
  const initial = group.quotaBytes === null ? 'none' : group.quotaBytes === 0 ? 'unlimited' : 'custom';
  const start = group.quotaBytes ? fromBytes(group.quotaBytes) : { value: '10', unit: 'GB' as QuotaUnit };
  const [mode, setMode] = useState<'none' | 'unlimited' | 'custom'>(initial);
  const [value, setValue] = useState(start.value);
  const [unit, setUnit] = useState<QuotaUnit>(start.unit);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const bytes = mode === 'custom' ? toBytes(value, unit) : null;
  return (
    <Modal title={t('adminTierTitle', { name: group.name })} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await onSave(mode === 'none' ? null : mode === 'unlimited' ? 0 : bytes);
            onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <p className="muted">{t('adminTierBody', { n: group.members })}</p>
        <fieldset className="radio-group">
          <label>
            <input type="radio" name="tier-mode" checked={mode === 'none'} onChange={() => setMode('none')} /> {t('adminNoTierOption')}
          </label>
          <label>
            <input type="radio" name="tier-mode" checked={mode === 'unlimited'} onChange={() => setMode('unlimited')} /> {t('quotaUnlimited')}
          </label>
          <label>
            <input type="radio" name="tier-mode" checked={mode === 'custom'} onChange={() => setMode('custom')} /> {t('quotaCustom')}
          </label>
        </fieldset>
        {mode === 'custom' && (
          <div className="inline-form">
            <input inputMode="decimal" aria-label={t('adminQuotaAmount')} value={value} onChange={(e) => setValue(e.target.value)} data-autofocus autoFocus />
            <select aria-label={t('adminQuotaUnit')} value={unit} onChange={(e) => setUnit(e.target.value as QuotaUnit)}>
              <option>MB</option>
              <option>GB</option>
              <option>TB</option>
            </select>
          </div>
        )}
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || (mode === 'custom' && bytes === null)}>
            {t('save')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ audit

const ACTION_KEYS = {
  'user.create': 'auditUserCreate',
  'user.update': 'auditUserUpdate',
  'user.approved': 'auditUserApproved',
  'user.rejected': 'auditUserRejected',
  'user.disabled': 'auditUserDisabled',
  'user.enabled': 'auditUserEnabled',
  'user.reset_password': 'auditResetPassword',
  'user.reset_2fa': 'auditReset2fa',
  'user.password_reset_self': 'auditPasswordResetSelf',
  'user.deleted': 'auditUserDeleted',
  'user.sessions_revoked': 'auditSessionsRevoked',
  'role.admin_granted': 'auditAdminGranted',
  'role.admin_revoked': 'auditAdminRevoked',
  'quota.set': 'auditQuotaSet',
  'group.quota_set': 'auditGroupQuotaSet',
  'mail.settings_update': 'auditMailUpdate',
  'mail.settings_reset': 'auditMailReset',
  'maintenance.gc': 'auditGc',
  'maintenance.prune_versions': 'auditPrune',
} as const;

function describeDetail(e: AuditEntry): string {
  const d = e.detail;
  if (!d) return '';
  if (e.action === 'group.quota_set') {
    const f = (v: unknown) => (v === null ? '—' : v === 0 ? '∞' : formatSize(Number(v)));
    return `${String(d.group)}: ${f(d.from)} → ${f(d.to)}`;
  }
  if (e.action === 'quota.set') {
    const f = (v: unknown) => (v === null ? '(default)' : v === 0 ? '∞' : formatSize(Number(v)));
    return `${f(d.from)} → ${f(d.to)}`;
  }
  return Object.entries(d)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(', ');
}

function AuditTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  useEffect(() => {
    api
      .adminAudit()
      .then((r) => setEntries(r.entries))
      .catch((e) => toast(err(e), 'error'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!entries) return <p className="muted pad">{t('loading')}</p>;
  if (entries.length === 0) return <p className="empty">{t('auditEmpty')}</p>;
  return (
    <div className="table-scroll">
      <table className="files">
        <thead>
          <tr>
            <th scope="col">{t('auditWhen')}</th>
            <th scope="col">{t('auditActor')}</th>
            <th scope="col">{t('auditAction')}</th>
            <th scope="col">{t('auditTarget')}</th>
            <th scope="col">{t('auditDetail')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td className="col-mod">{formatDate(e.at)}</td>
              <td>{e.actor}</td>
              <td className="nowrap">{ACTION_KEYS[e.action as keyof typeof ACTION_KEYS] ? t(ACTION_KEYS[e.action as keyof typeof ACTION_KEYS]) : e.action}</td>
              <td>{e.target ?? '—'}</td>
              <td className="muted small">{describeDetail(e)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ------------------------------------------------------------------ system: live status + overview

/** One admin tab with two sub-tabs: the live system status, and the totals / settings / maintenance overview. */
function SystemTab() {
  const { t } = useT();
  const [sub, setSub] = useState<'host' | 'overview'>('host');
  return (
    <>
      <div role="tablist" className="tabs sub-tabs">
        {(['host', 'overview'] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={sub === k} className={sub === k ? 'active' : undefined} onClick={() => setSub(k)}>
            {t(k === 'host' ? 'adminHost' : 'adminOverview')}
          </button>
        ))}
      </div>
      {sub === 'host' ? <HostTab /> : <OverviewTab />}
    </>
  );
}

// ------------------------------------------------------------------ overview + maintenance

function OverviewTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [o, setO] = useState<AdminOverview | null>(null);
  const [busy, setBusy] = useState<'gc' | 'prune' | null>(null);
  const load = useCallback(() => api.adminOverview().then(setO).catch((e) => toast(err(e), 'error')), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!o) return <p className="muted pad">{t('loading')}</p>;

  const card = (label: string, value: string) => (
    <div className="stat">
      <small>{label}</small>
      <strong>{value}</strong>
    </div>
  );
  const run = async (kind: 'gc' | 'prune') => {
    setBusy(kind);
    try {
      if (kind === 'gc') toast(t('adminGcDone', { n: (await api.adminGc()).removed }));
      else {
        const r = await api.adminPrune();
        toast(t('adminPruneDone', { versions: r.versions, blobs: r.blobs }));
      }
      await load();
    } catch (e) {
      toast(err(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="admin-overview">
      <div className="stats">
        {card(t('adminUsers'), String(o.users))}
        {card(t('adminAdmins'), String(o.admins))}
        {card(t('adminDisabled'), String(o.disabled))}
        {card(t('adminStored'), formatSize(o.storedBytes))}
        {card(t('adminBlobs'), String(o.blobs))}
        {card(t('adminOrphaned'), String(o.orphanedBlobs))}
      </div>

      <h2 className="share-subhead">{t('adminSettings')}</h2>
      <dl className="kv">
        <dt>{t('adminDefaultQuota')}</dt>
        <dd>{o.defaultQuotaBytes > 0 ? formatSize(o.defaultQuotaBytes) : t('quotaUnlimited')}</dd>
        <dt>{t('adminLocalLogin')}</dt>
        <dd>{o.localLogin ? t('adminOn') : t('adminOff')}</dd>
        <dt>{t('adminProviders')}</dt>
        <dd>{o.providers.length ? o.providers.map((p) => `${p.label} (${p.type.toUpperCase()})`).join(', ') : '—'}</dd>
        <dt>{t('adminRetention')}</dt>
        <dd>
          {o.versionKeepLast || o.versionKeepDays
            ? [o.versionKeepLast ? t('adminKeepLast', { n: o.versionKeepLast }) : '', o.versionKeepDays ? t('adminKeepDays', { n: o.versionKeepDays }) : ''].filter(Boolean).join(' · ')
            : t('adminKeepAll')}
        </dd>
      </dl>
      <p className="muted small">{t('adminSettingsNote')}</p>

      <h2 className="share-subhead">{t('adminMaintenance')}</h2>
      <div className="actions left">
        <button type="button" disabled={busy !== null} onClick={() => void run('gc')}>
          {t('adminRunGc')}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void run('prune')}>
          {t('adminRunPrune')}
        </button>
      </div>
      <p className="muted small">{t('adminMaintenanceNote')}</p>
    </div>
  );
}
