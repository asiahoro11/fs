import { useEffect, useRef, useState } from 'react';
import { useT } from './i18n';
import { Icon, LangSwitch } from './ui';
import type { User } from './api';

/** Account block at the bottom of the menu: who is signed in, and a small menu with language, security and sign out. */
export function UserMenu({ user, twoFactor, onSecurity, onLogout }: { user: User; twoFactor: boolean; onSecurity: () => void; onLogout: () => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const initial = [...(user.name || user.email)][0]?.toUpperCase() ?? '?';
  return (
    <div className="user-menu" ref={box}>
      <button type="button" className="me" aria-haspopup="menu" aria-expanded={open} aria-label={t('accountMenu')} onClick={() => setOpen(!open)}>
        <span className="avatar" aria-hidden="true">
          {initial}
        </span>
        <span className="who">
          <strong>{user.name}</strong>
          <small>{user.email}</small>
        </span>
        <Icon name="more" />
      </button>
      {open && (
        <div className="menu-pop" role="menu">
          <LangSwitch />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSecurity();
            }}
          >
            <Icon name="shield" /> <span>{t('twoFactorMenu')}</span>
            <small className={twoFactor ? 'tag ok' : 'tag'}>{twoFactor ? t('twoFactorOn') : t('twoFactorOff')}</small>
          </button>
          <button type="button" role="menuitem" onClick={onLogout}>
            <Icon name="logout" /> <span>{t('signOut')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
