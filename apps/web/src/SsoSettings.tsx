import { useCallback, useEffect, useState } from 'react';
import { api, type LdapForm, type OidcForm, type SsoKind, type SsoMethod, type SsoOverview } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

/**
 * Admin > Advanced > Sign-in: a short list of the ways people can sign in; click one to open its settings page. Settings saved here take
 * effect at once and win over the server's environment variables. Secrets are write-only: a blank secret field keeps the saved one.
 */
export function SsoSettings() {
  const { t, err } = useT();
  const toast = useToast();
  const [data, setData] = useState<SsoOverview | null>(null);
  const [open, setOpen] = useState<SsoKind | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await api.adminSso());
    } catch (e) {
      toast(err(e), 'error');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [load]);
  if (!data) return <p className="muted pad">{t('loading')}</p>;

  if (open) {
    return open === 'oidc' ? (
      <OidcPage data={data} onBack={() => setOpen(null)} onChanged={setData} />
    ) : (
      <LdapPage data={data} onBack={() => setOpen(null)} onChanged={setData} />
    );
  }
  const state = (m: SsoMethod) => (m.form ? (m.source === 'env' ? t('ssoFromEnv') : t('advEnabled')) : t('advNotConfigured'));
  return (
    <div className="admin-mail">
      <section className="mail-card">
        <h2>{t('advSignInTitle')}</h2>
        <p className="muted small">{t('ssoIntro')}</p>
        <ul className="sso-list">
          <li>
            <div className="sso-row static">
              <span className="sso-icon" aria-hidden>🔑</span>
              <span className="sso-main">
                <strong>{t('advLocal')}</strong>
                <small className="muted">{t('ssoLocalHelp')}</small>
              </span>
              <span className={`badge ${data.localLogin ? 'ok' : ''}`}>{data.localLogin ? t('advEnabled') : t('ssoLocalOff')}</span>
            </div>
          </li>
          <li>
            <button type="button" className="sso-row" onClick={() => setOpen('oidc')}>
              <span className="sso-icon" aria-hidden>🌐</span>
              <span className="sso-main">
                <strong>{t('ssoOidcTitle')}</strong>
                <small className="muted">{data.oidc.form ? data.oidc.form.label : t('ssoOidcHelp')}</small>
              </span>
              <span className={`badge ${data.oidc.form ? 'ok' : ''}`}>{state(data.oidc)}</span>
              <span className="sso-go" aria-hidden>›</span>
            </button>
          </li>
          <li>
            <button type="button" className="sso-row" onClick={() => setOpen('ldap')}>
              <span className="sso-icon" aria-hidden>🏢</span>
              <span className="sso-main">
                <strong>{t('advLdap')}</strong>
                <small className="muted">{data.ldap.form ? data.ldap.form.label : t('ssoLdapHelp')}</small>
              </span>
              <span className={`badge ${data.ldap.form ? 'ok' : ''}`}>{state(data.ldap)}</span>
              <span className="sso-go" aria-hidden>›</span>
            </button>
          </li>
        </ul>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ shared bits

function Check(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="field check-field">
      <span>
        <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} /> {props.label}
      </span>
      {props.hint && <small className="muted">{props.hint}</small>}
    </label>
  );
}

function Text(props: { label: string; value: string; onChange: (v: string) => void; hint?: string; placeholder?: string; secret?: boolean; required?: boolean; mono?: boolean; area?: boolean }) {
  const common = {
    value: props.value,
    onChange: (e: { target: { value: string } }) => props.onChange(e.target.value),
    placeholder: props.placeholder,
    required: props.required,
    autoCapitalize: 'off',
    spellCheck: false,
    className: props.mono ? 'mono' : undefined,
  } as const;
  return (
    <label className="field">
      <span>{props.label}</span>
      {props.area ? <textarea rows={4} {...common} /> : <input type={props.secret ? 'password' : 'text'} autoComplete={props.secret ? 'new-password' : 'off'} maxLength={props.area ? 8000 : 400} {...common} />}
      {props.hint && <small className="muted">{props.hint}</small>}
    </label>
  );
}

/** The frame of a settings page: back link, title, where the settings come from, and test / save / remove. */
function Page(props: {
  title: string;
  source: SsoMethod['source'];
  onBack: () => void;
  onSave: () => Promise<void>;
  onTest: () => Promise<void>;
  onRemove: () => Promise<void>;
  children: React.ReactNode;
}) {
  const { t, err } = useT();
  const toast = useToast();
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [confirm, setConfirm] = useState(false);
  const run = (what: 'save' | 'test', fn: () => Promise<void>) => async () => {
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="admin-mail">
      <form
        className="mail-card mail-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run('save', props.onSave)();
        }}
      >
        <button type="button" className="link-back" onClick={props.onBack}>
          ‹ {t('advSignInTitle')}
        </button>
        <h2>{props.title}</h2>
        {props.source === 'env' && <p className="muted small" role="note">{t('ssoEnvNote')}</p>}
        {props.children}
        <div className="actions left">
          <button type="submit" className="primary" disabled={busy !== null}>
            {t('agsSave')}
          </button>
          <button type="button" disabled={busy !== null} onClick={run('test', props.onTest)}>
            {busy === 'test' ? t('ssoTesting') : t('ssoTest')}
          </button>
          {props.source === 'ui' && (
            <button type="button" className="danger-text" onClick={() => setConfirm(true)}>
              {t('agsRemove')}
            </button>
          )}
        </div>
      </form>
      {confirm && (
        <ConfirmDialog
          title={t('agsRemove')}
          message={t('ssoRemoveConfirm', { name: props.title })}
          confirmLabel={t('agsRemove')}
          danger
          onClose={() => setConfirm(false)}
          onConfirm={props.onRemove}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ OpenID Connect

const OIDC_PRESETS: Array<{ id: string; label: string; issuer: string; name: string; hint?: 'ssoPresetMicrosoft' | 'ssoPresetGoogle' }> = [
  { id: 'google', label: 'Google', issuer: 'https://accounts.google.com', name: 'Google', hint: 'ssoPresetGoogle' },
  { id: 'microsoft', label: 'Microsoft Entra ID (Azure AD)', issuer: 'https://login.microsoftonline.com/TENANT-ID/v2.0', name: 'Microsoft', hint: 'ssoPresetMicrosoft' },
  { id: 'keycloak', label: 'Keycloak', issuer: 'https://KEYCLOAK-HOST/realms/REALM', name: 'Single sign-on' },
  { id: 'custom', label: '', issuer: '', name: '' },
];

const emptyOidc: OidcForm = { label: '', issuer: '', clientId: '', clientSecret: '', allowedDomains: '', requireVerifiedEmail: true, autoProvision: true, linkByEmail: false, adminClaim: '', adminValue: '' };

function OidcPage(props: { data: SsoOverview; onBack: () => void; onChanged: (d: SsoOverview) => void }) {
  const { t } = useT();
  const toast = useToast();
  const m = props.data.oidc;
  const [f, setF] = useState<OidcForm>({ ...emptyOidc, ...(m.form as OidcForm | null) });
  const [preset, setPreset] = useState('');
  const set = (patch: Partial<OidcForm>) => setF((x) => ({ ...x, ...patch }));
  const p = OIDC_PRESETS.find((x) => x.id === preset);
  const noUrl = !props.data.redirectUri;
  return (
    <Page
      title={t('ssoOidcTitle')}
      source={m.source}
      onBack={props.onBack}
      onSave={async () => {
        props.onChanged(await api.adminSsoSave('oidc', f));
        set({ clientSecret: '' });
        toast(t('agsSaved'));
      }}
      onTest={async () => {
        await api.adminSsoTest('oidc', f);
        toast(t('ssoTestOk'));
      }}
      onRemove={async () => {
        const d = await api.adminSsoClear('oidc');
        props.onChanged(d);
        props.onBack();
      }}
    >
      {noUrl ? (
        <p role="alert" className="form-error">{t('ssoNeedPublicUrl')}</p>
      ) : (
        <div className="field">
          <span>{t('ssoRedirectUri')}</span>
          <div className="copy-row">
            <code className="mono">{props.data.redirectUri}</code>
            <button type="button" onClick={() => void navigator.clipboard?.writeText(props.data.redirectUri!).then(() => toast(t('ssoCopied')))}>
              {t('ssoCopy')}
            </button>
          </div>
          <small className="muted">{t('ssoRedirectHint')}</small>
        </div>
      )}
      <label className="field">
        <span>{t('ssoPreset')}</span>
        <select
          value={preset}
          onChange={(e) => {
            const x = OIDC_PRESETS.find((o) => o.id === e.target.value);
            setPreset(e.target.value);
            if (x && x.id !== 'custom') set({ issuer: x.issuer, label: f.label || x.name });
          }}
        >
          <option value="">{t('ssoPresetPick')}</option>
          {OIDC_PRESETS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label || t('ssoPresetCustom')}
            </option>
          ))}
        </select>
        {p?.hint && <small className="muted">{t(p.hint)}</small>}
      </label>
      <Text label={t('ssoButtonLabel')} value={f.label} onChange={(v) => set({ label: v })} placeholder="Google" hint={t('ssoButtonLabelHint')} required />
      <Text label={t('ssoIssuer')} value={f.issuer} onChange={(v) => set({ issuer: v })} placeholder="https://accounts.google.com" hint={t('ssoIssuerHint')} required mono />
      <Text label="Client ID" value={f.clientId} onChange={(v) => set({ clientId: v })} required mono />
      <Text label="Client secret" value={f.clientSecret ?? ''} onChange={(v) => set({ clientSecret: v })} secret placeholder={m.hasSecret ? '••••••••' : ''} hint={m.hasSecret ? t('ssoSecretKept') : t('agsStoredHint')} />
      <Text label={t('ssoAllowedDomains')} value={f.allowedDomains} onChange={(v) => set({ allowedDomains: v })} placeholder="example.com, corp.example" hint={t('ssoAllowedDomainsHint')} />
      <Check checked={f.autoProvision} onChange={(v) => set({ autoProvision: v })} label={t('ssoAutoProvision')} hint={t('ssoAutoProvisionHint')} />
      <Check checked={f.requireVerifiedEmail} onChange={(v) => set({ requireVerifiedEmail: v })} label={t('ssoRequireVerified')} hint={t('ssoRequireVerifiedHint')} />
      <Check checked={f.linkByEmail} onChange={(v) => set({ linkByEmail: v })} label={t('ssoLinkByEmail')} hint={t('ssoLinkByEmailHint')} />
      <details className="adv">
        <summary>{t('ssoAdvanced')}</summary>
        <Text label={t('ssoAdminClaim')} value={f.adminClaim} onChange={(v) => set({ adminClaim: v })} placeholder="groups" hint={t('ssoAdminClaimHint')} />
        <Text label={t('ssoAdminValue')} value={f.adminValue} onChange={(v) => set({ adminValue: v })} placeholder="fs-admins" />
      </details>
    </Page>
  );
}

// ------------------------------------------------------------------------------------------------ LDAP / Active Directory

const emptyLdap: LdapForm = {
  label: '', preset: 'ad', url: '', startTls: false, allowInsecure: false, baseDn: '', bindDn: '', bindPassword: '', userFilter: '', requiredGroupDn: '', adminGroupDn: '', caPem: '', rejectUnauthorized: true, autoProvision: true, linkByEmail: false,
};

function LdapPage(props: { data: SsoOverview; onBack: () => void; onChanged: (d: SsoOverview) => void }) {
  const { t } = useT();
  const toast = useToast();
  const m = props.data.ldap;
  const [f, setF] = useState<LdapForm>({ ...emptyLdap, ...(m.form as LdapForm | null) });
  const set = (patch: Partial<LdapForm>) => setF((x) => ({ ...x, ...patch }));
  const plain = /^ldap:\/\//i.test(f.url.trim());
  return (
    <Page
      title={t('advLdap')}
      source={m.source}
      onBack={props.onBack}
      onSave={async () => {
        props.onChanged(await api.adminSsoSave('ldap', f));
        set({ bindPassword: '' });
        toast(t('agsSaved'));
      }}
      onTest={async () => {
        await api.adminSsoTest('ldap', f);
        toast(t('ssoTestOkLdap'));
      }}
      onRemove={async () => {
        props.onChanged(await api.adminSsoClear('ldap'));
        props.onBack();
      }}
    >
      <p className="muted small">{t('ssoLdapIntro')}</p>
      <label className="field">
        <span>{t('ssoLdapType')}</span>
        <select value={f.preset} onChange={(e) => set({ preset: e.target.value as LdapForm['preset'] })}>
          <option value="ad">Active Directory</option>
          <option value="openldap">OpenLDAP / FreeIPA / 389-ds</option>
          <option value="custom">{t('ssoPresetCustom')}</option>
        </select>
        <small className="muted">{t(f.preset === 'ad' ? 'ssoLdapAd' : f.preset === 'openldap' ? 'ssoLdapOpen' : 'ssoLdapCustom')}</small>
      </label>
      <Text label={t('ssoButtonLabel')} value={f.label} onChange={(v) => set({ label: v })} placeholder={f.preset === 'ad' ? 'Windows account' : 'Directory account'} hint={t('ssoButtonLabelHint')} />
      <Text label={t('ssoLdapUrl')} value={f.url} onChange={(v) => set({ url: v })} placeholder="ldaps://dc1.corp.example.com:636" hint={t('ssoLdapUrlHint')} required mono />
      {plain && (
        <>
          <Check checked={f.startTls} onChange={(v) => set({ startTls: v })} label="STARTTLS" hint={t('ssoStartTlsHint')} />
          {!f.startTls && <Check checked={f.allowInsecure} onChange={(v) => set({ allowInsecure: v })} label={t('ssoAllowInsecure')} hint={t('ssoAllowInsecureHint')} />}
        </>
      )}
      <Text label="Base DN" value={f.baseDn} onChange={(v) => set({ baseDn: v })} placeholder="DC=corp,DC=example,DC=com" hint={t('ssoBaseDnHint')} required mono />
      <Text label={t('ssoBindDn')} value={f.bindDn} onChange={(v) => set({ bindDn: v })} placeholder="CN=svc-fs,OU=Service Accounts,DC=corp,DC=example,DC=com" hint={t('ssoBindDnHint')} mono />
      <Text label={t('ssoBindPassword')} value={f.bindPassword ?? ''} onChange={(v) => set({ bindPassword: v })} secret placeholder={m.hasSecret ? '••••••••' : ''} hint={m.hasSecret ? t('ssoSecretKept') : t('agsStoredHint')} />
      <Text label={t('ssoRequiredGroup')} value={f.requiredGroupDn} onChange={(v) => set({ requiredGroupDn: v })} placeholder="CN=FS Users,OU=Groups,DC=corp,DC=example,DC=com" hint={t('ssoRequiredGroupHint')} mono />
      <Text label={t('ssoAdminGroup')} value={f.adminGroupDn} onChange={(v) => set({ adminGroupDn: v })} placeholder="CN=FS Admins,OU=Groups,DC=corp,DC=example,DC=com" hint={t('ssoAdminGroupHint')} mono />
      <Check checked={f.autoProvision} onChange={(v) => set({ autoProvision: v })} label={t('ssoAutoProvision')} hint={t('ssoAutoProvisionHint')} />
      <Check checked={f.linkByEmail} onChange={(v) => set({ linkByEmail: v })} label={t('ssoLinkByEmail')} hint={t('ssoLinkByEmailHint')} />
      <details className="adv">
        <summary>{t('ssoAdvanced')}</summary>
        <Text label={t('ssoUserFilter')} value={f.userFilter} onChange={(v) => set({ userFilter: v })} placeholder="(&(objectClass=inetOrgPerson)(uid={{username}}))" hint={t('ssoUserFilterHint')} mono />
        <Text label={t('ssoCaPem')} value={f.caPem} onChange={(v) => set({ caPem: v })} area mono placeholder="-----BEGIN CERTIFICATE-----" hint={t('ssoCaPemHint')} />
        <Check checked={f.rejectUnauthorized} onChange={(v) => set({ rejectUnauthorized: v })} label={t('ssoVerifyCert')} hint={t('ssoVerifyCertHint')} />
      </details>
    </Page>
  );
}
