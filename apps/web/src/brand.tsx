import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, type Branding } from './api';
import { useT } from './i18n';

const NONE: Branding = { name: null, footer: null, light: false, dark: false, rev: 0 };
const Ctx = createContext<{ brand: Branding; reload: (b?: Branding) => void }>({ brand: NONE, reload: () => {} });

/** Name and logo an administrator set. Loaded once; a failed load just keeps the built-in look. */
export function BrandProvider({ children }: { children: ReactNode }) {
  const [brand, setBrand] = useState<Branding>(NONE);
  const reload = (b?: Branding) => {
    if (b) setBrand(b);
    else void api.branding().then(setBrand).catch(() => {});
  };
  useEffect(() => reload(), []);
  // The browser tab shows the same picture.
  useEffect(() => {
    if (!brand.light) return;
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link) link.href = `/api/branding/logo/light?v=${brand.rev}`;
  }, [brand.light, brand.rev]);
  return <Ctx.Provider value={{ brand, reload }}>{children}</Ctx.Provider>;
}

export const useBrand = () => useContext(Ctx);

/** The name to show: the administrator's, else the built-in one. */
export function useBrandName(): string {
  const { t } = useT();
  return useContext(Ctx).brand.name ?? t('appName');
}

/** An uploaded logo with no name typed in stands alone: pictures of a wordmark already say the name. */
export function useShowName(): boolean {
  const { brand } = useBrand();
  return !!brand.name || (!brand.light && !brand.dark);
}

/** Built-in logo, used until an administrator uploads one. */
export function DefaultLogo({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false" className="logo-default">
      <defs>
        <linearGradient id="fs-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#60a5fa" />
          <stop offset="1" stopColor="#1d4ed8" />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="12" fill="url(#fs-logo-g)" />
      <path d="M10 16a3 3 0 0 1 3-3h7l3 4h12a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H13a3 3 0 0 1-3-3z" fill="#fff" />
    </svg>
  );
}

/** The logo at `size` px: the uploaded picture (dark one in dark mode when there is one), else the built-in mark. */
export function Logo({ size }: { size: number }) {
  const { brand } = useBrand();
  if (!brand.light && !brand.dark) return <DefaultLogo size={size} />;
  const src = (v: 'light' | 'dark') => `/api/branding/logo/${v}?v=${brand.rev}`;
  return (
    <picture className="logo-img" style={{ height: size }}>
      {brand.dark && brand.light && <source media="(prefers-color-scheme: dark)" srcSet={src('dark')} />}
      <img src={src(brand.light ? 'light' : 'dark')} alt="" height={size} style={{ height: size, width: 'auto', maxWidth: size * 4 }} />
    </picture>
  );
}

/** Top of every sign-in card: the logo, the name and, on the main form, a line saying what to do. */
export function AuthHero({ sub }: { sub?: string }) {
  const name = useBrandName();
  const showName = useShowName();
  return (
    <div className="auth-hero">
      <Logo size={56} />
      {showName ? <div className="auth-hero-name">{name}</div> : <span className="sr-only">{name}</span>}
      {sub && <p className="muted">{sub}</p>}
    </div>
  );
}

/** Line under the sign-in card, when an administrator wrote one. */
export function AuthFooter() {
  const { brand } = useBrand();
  return brand.footer ? <small className="auth-footer muted">{brand.footer}</small> : null;
}
