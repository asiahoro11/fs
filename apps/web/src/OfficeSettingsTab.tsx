import { useCallback, useEffect, useState } from 'react';
import { api, type OfficeAdminStatus } from './api';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

/**
 * Admin Office editor settings: choose between OnlyOffice Document Server and built-in OfficeEditor,
 * inspect/override their URLs and optional JWT secrets, and test connectivity.
 */
export function OfficeSettingsTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [st, setSt] = useState<OfficeAdminStatus | null>(null);
  const [engine, setEngine] = useState<'onlyoffice' | 'officeeditor'>('onlyoffice');
  const [ooUrl, setOoUrl] = useState('');
  const [ooInternal, setOoInternal] = useState('');
  const [ooFs, setOoFs] = useState('');
  const [ooSecret, setOoSecret] = useState('');
  const [oeMode, setOeMode] = useState<'proxy' | 'external'>('proxy');
  const [oeUrl, setOeUrl] = useState('');
  const [oeInternal, setOeInternal] = useState('');
  const [oeFs, setOeFs] = useState('');
  const [oeSecret, setOeSecret] = useState('');
  const [busy, setBusy] = useState<'save' | 'test-oo' | 'test-oe' | 'reset' | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const syncFromDto = useCallback((d: OfficeAdminStatus) => {
    setSt(d);
    setEngine(d.engine);
    setOoUrl(d.onlyoffice.url);
    setOoInternal(d.onlyoffice.internalUrl);
    setOoFs(d.onlyoffice.fsUrl);
    setOoSecret('');
    setOeMode(d.officeeditor.mode);
    setOeUrl(d.officeeditor.url);
    setOeInternal(d.officeeditor.internalUrl);
    setOeFs(d.officeeditor.fsUrl);
    setOeSecret('');
  }, []);

  useEffect(() => {
    api.adminOffice().then(syncFromDto).catch((e) => toast(err(e), 'error')); // eslint-disable-line react-hooks/exhaustive-deps
  }, [syncFromDto]);

  if (!st) return <p className="muted pad">{t('loading')}</p>;

  const activeConfigured = st.engine === 'officeeditor' ? st.officeeditor.configured : st.onlyoffice.configured;
  const activeUrl = st.engine === 'officeeditor' ? st.officeeditor.effectiveUrl : st.onlyoffice.url;

  const runTest = async (targetEngine: 'onlyoffice' | 'officeeditor') => {
    setBusy(targetEngine === 'officeeditor' ? 'test-oe' : 'test-oo');
    try {
      const r = await api.adminTestOffice(targetEngine);
      toast(`${targetEngine === 'officeeditor' ? 'OfficeEditor' : 'OnlyOffice'}: ${t('officeTestOk')} (${r.detail})`);
    } catch (e) {
      toast(err(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="admin-mail">
      <section className={`mail-card mail-hero ${activeConfigured ? 'on' : ''}`} aria-live="polite">
        <span className="mail-dot" aria-hidden="true" />
        <div>
          <strong>
            {t('officeActiveLabel')}: {st.engine === 'officeeditor' ? 'OfficeEditor' : 'OnlyOffice Document Server'}
          </strong>
          <p className="muted">{activeUrl || t('officeNotConfigured')}</p>
          <p className="muted small">
            {t(st.source === 'ui' ? 'officeSourceUi' : 'officeSourceEnv')} · {t('officeSwitchHint')}
          </p>
        </div>
      </section>

      <form
        className="mail-card mail-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy('save');
          try {
            const next = await api.adminSaveOffice({
              engine,
              onlyofficeUrl: ooUrl.trim(),
              onlyofficeInternalUrl: ooInternal.trim(),
              onlyofficeFsUrl: ooFs.trim(),
              ...(ooSecret.trim() ? { onlyofficeJwtSecret: ooSecret.trim() } : {}),
              officeeditorMode: oeMode,
              officeeditorUrl: oeUrl.trim(),
              officeeditorInternalUrl: oeInternal.trim(),
              officeeditorFsUrl: oeFs.trim(),
              ...(oeSecret.trim() ? { officeeditorJwtSecret: oeSecret.trim() } : {}),
            });
            syncFromDto(next);
            toast(t('officeSettingsSaved'));
          } catch (ex) {
            toast(err(ex), 'error');
          } finally {
            setBusy(null);
          }
        }}
      >
        <h2>{t('adminOffice')}</h2>
        <p className="muted small">{t('officeSettingsNote')}</p>

        <fieldset>
          <legend>{t('officeEngineLabel')}</legend>
          <div className="mail-presets" role="radiogroup" aria-label={t('officeEngineLabel')}>
            <button type="button" aria-pressed={engine === 'onlyoffice'} onClick={() => setEngine('onlyoffice')}>
              OnlyOffice Document Server
            </button>
            <button type="button" aria-pressed={engine === 'officeeditor'} onClick={() => setEngine('officeeditor')}>
              OfficeEditor ({t('officeBuiltInName')})
            </button>
          </div>
          <p className="muted small">
            {engine === 'officeeditor' ? t('officeDescOfficeEditor') : t('officeDescOnlyOffice')}
          </p>
        </fieldset>

        <fieldset>
          <legend>OnlyOffice Document Server</legend>
          <label className="field">
            <span>{t('officePublicUrl')}</span>
            <input
              value={ooUrl}
              onChange={(e) => setOoUrl(e.target.value)}
              placeholder="https://office.example.com"
              spellCheck={false}
              autoComplete="off"
            />
          </label>
          <div className="mail-row even">
            <label className="field">
              <span>{t('officeInternalUrl')}</span>
              <input
                value={ooInternal}
                onChange={(e) => setOoInternal(e.target.value)}
                placeholder={ooUrl || 'https://office.example.com'}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <label className="field">
              <span>{t('officeFsUrl')}</span>
              <input
                value={ooFs}
                onChange={(e) => setOoFs(e.target.value)}
                placeholder="https://fs.example.com"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          </div>
          <label className="field">
            <span>JWT Secret ({t('officeOptionalKeep')})</span>
            <input
              type="password"
              value={ooSecret}
              onChange={(e) => setOoSecret(e.target.value)}
              placeholder={st.onlyoffice.hasCustomSecret ? '•••••••• (custom saved)' : '•••••••• (from server env / file)'}
              autoComplete="new-password"
            />
          </label>
          <div style={{ marginTop: '0.5rem' }}>
            <button type="button" disabled={busy !== null || !st.onlyoffice.configured} onClick={() => void runTest('onlyoffice')}>
              {busy === 'test-oo' ? t('loading') : t('officeTestOnlyOffice')}
            </button>
          </div>
        </fieldset>

        <fieldset>
          <legend>OfficeEditor</legend>
          <div className="mail-presets" role="radiogroup" aria-label={t('officeEditorModeLabel')}>
            <button type="button" aria-pressed={oeMode === 'proxy'} onClick={() => setOeMode('proxy')}>
              {t('officeModeProxy')} ({st.officeeditor.proxyPath})
            </button>
            <button type="button" aria-pressed={oeMode === 'external'} onClick={() => setOeMode('external')}>
              {t('officeModeExternal')}
            </button>
          </div>
          {oeMode === 'external' ? (
            <label className="field">
              <span>{t('officePublicUrl')}</span>
              <input
                value={oeUrl}
                onChange={(e) => setOeUrl(e.target.value)}
                placeholder="https://officeeditor.example.com"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          ) : (
            <p className="muted small">
              {t('officeProxyUrlPreview')}: <code>{st.officeeditor.effectiveUrl}</code>
            </p>
          )}
          <div className="mail-row even">
            <label className="field">
              <span>{t('officeInternalUrl')}</span>
              <input
                value={oeInternal}
                onChange={(e) => setOeInternal(e.target.value)}
                placeholder="http://127.0.0.1:8080"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <label className="field">
              <span>{t('officeFsUrl')}</span>
              <input
                value={oeFs}
                onChange={(e) => setOeFs(e.target.value)}
                placeholder="http://127.0.0.1:3000"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          </div>
          <label className="field">
            <span>JWT Secret ({t('officeOptionalKeep')})</span>
            <input
              type="password"
              value={oeSecret}
              onChange={(e) => setOeSecret(e.target.value)}
              placeholder={st.officeeditor.hasCustomSecret ? '•••••••• (custom saved)' : '•••••••• (shared with OnlyOffice secret)'}
              autoComplete="new-password"
            />
          </label>
          <div style={{ marginTop: '0.5rem' }}>
            <button type="button" disabled={busy !== null} onClick={() => void runTest('officeeditor')}>
              {busy === 'test-oe' ? t('loading') : t('officeTestOfficeEditor')}
            </button>
          </div>
        </fieldset>

        <div className="actions left">
          <button type="submit" className="primary" disabled={busy !== null}>
            {busy === 'save' ? t('loading') : t('save')}
          </button>
          {st.hasSaved && (
            <button type="button" className="danger-text" disabled={busy !== null} onClick={() => setConfirmReset(true)}>
              {t('officeResetDefaults')}
            </button>
          )}
        </div>
      </form>

      {confirmReset && (
        <ConfirmDialog
          title={t('officeResetTitle')}
          message={t('officeResetBody')}
          confirmLabel={t('officeResetDefaults')}
          danger
          onClose={() => setConfirmReset(false)}
          onConfirm={async () => {
            setConfirmReset(false);
            setBusy('reset');
            try {
              syncFromDto(await api.adminResetOffice());
              toast(t('officeResetDone'));
            } catch (e) {
              toast(err(e), 'error');
            } finally {
              setBusy(null);
            }
          }}
        />
      )}
    </div>
  );
}
