import { useRef, useState } from 'react';
import { api } from './api';
import { Logo, useBrand } from './brand';
import { useT } from './i18n';
import { useToast } from './ui';

/** Admin → Appearance: logo for light and dark mode, system name and the sign-in page footer. */
export function AppearanceTab() {
  const { t, err } = useT();
  const toast = useToast();
  const { brand, reload } = useBrand();
  const [name, setName] = useState(brand.name ?? '');
  const [footer, setFooter] = useState(brand.footer ?? '');
  const [busy, setBusy] = useState(false);
  const lightInput = useRef<HTMLInputElement>(null);
  const darkInput = useRef<HTMLInputElement>(null);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
    }
    setBusy(false);
  };
  const upload = (variant: 'light' | 'dark', file: File | undefined) =>
    file &&
    guard(async () => {
      reload(await api.adminUploadLogo(variant, file));
      toast(t('brandLogoSaved'));
    });
  const remove = (variant: 'light' | 'dark') =>
    guard(async () => {
      reload(await api.adminRemoveLogo(variant));
      toast(t('brandLogoRemoved'));
    });

  const slot = (variant: 'light' | 'dark', input: React.RefObject<HTMLInputElement | null>) => {
    const has = brand[variant];
    return (
      <div className="brand-slot">
        <strong>{variant === 'light' ? t('brandLight') : t('brandDark')}</strong>
        <div className={`brand-preview ${variant}`}>
          {has ? (
            <img src={`/api/branding/logo/${variant}?v=${brand.rev}`} alt="" />
          ) : variant === 'light' ? (
            <>
              <Logo size={56} />
              <small>{t('brandBuiltIn')}</small>
            </>
          ) : (
            <small>{t('brandDarkNone')}</small>
          )}
        </div>
        <div className="row-gap">
          <button type="button" disabled={busy} onClick={() => input.current?.click()}>
            {t('brandUpload')}
          </button>
          {has && (
            <button type="button" className="link" disabled={busy} onClick={() => void remove(variant)}>
              {t('brandRemove')}
            </button>
          )}
        </div>
        <input
          ref={input}
          type="file"
          hidden
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          onChange={(e) => {
            void upload(variant, e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </div>
    );
  };

  return (
    <section className="admin-section appearance">
      <p className="muted">{t('brandIntro')}</p>
      <div className="brand-slots">
        {slot('light', lightInput)}
        {slot('dark', darkInput)}
      </div>
      <form
        className="brand-text"
        onSubmit={(e) => {
          e.preventDefault();
          void guard(async () => {
            reload(await api.adminSaveBranding({ name: name.trim() || null, footer: footer.trim() || null }));
            toast(t('brandSaved'));
          });
        }}
      >
        <label className="field">
          <span>{t('brandName')}</span>
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder={t('appName')} />
          <small className="muted">{t('brandNameHint')}</small>
        </label>
        <label className="field">
          <span>{t('brandFooter')}</span>
          <input value={footer} maxLength={120} onChange={(e) => setFooter(e.target.value)} />
          <small className="muted">{t('brandFooterHint')}</small>
        </label>
        <button type="submit" className="primary" disabled={busy}>
          {t('save')}
        </button>
      </form>
    </section>
  );
}
