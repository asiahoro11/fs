import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { setLang, useT, type Lang } from './i18n';

// ------------------------------------------------------------------ icons

const PATHS = {
  folder: 'M3 6h6l2 2h10v11H3z',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  download: 'M12 3v12m0 0l-4-4m4 4l4-4M4 17v3h16v-3',
  upload: 'M12 15V3m0 0L8 7m4-4l4 4M4 17v3h16v-3',
  history: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2',
  share: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  edit: 'M4 20h4L19 9l-4-4L4 16v4z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  restore: 'M4 9h10a5 5 0 010 10H8M4 9l4-4M4 9l4 4',
  plus: 'M12 5v14M5 12h14',
  newFile: 'M6 3h8l4 4v14H6zM14 3v4h4M12 11v6M9 14h6',
  x: 'M6 6l12 12M18 6L6 18',
  copy: 'M9 9h11v11H9zM5 15V4h11',
  logout: 'M10 4H4v16h6M16 8l4 4-4 4M20 12H9',
  users: 'M9 11a3 3 0 100-6 3 3 0 000 6zM3 20v-1a5 5 0 0110 0v1M16 5a3 3 0 010 6M21 20v-1a5 5 0 00-4-4.9',
  check: 'M5 12l5 5 9-10',
  pause: 'M8 5v14M16 5v14',
  alert: 'M12 4l9 16H3zM12 10v4M12 17v.5',
  settings: 'M12 9a3 3 0 100 6 3 3 0 000-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1',
  group: 'M12 4a3 3 0 100 6 3 3 0 000-6zM5 20v-1a7 7 0 0114 0v1',
  code: 'M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14',
  play: 'M7 5l12 7-12 7z',
  sync: 'M4 12a8 8 0 0113-6l3 3M20 4v5h-5M20 12a8 8 0 01-13 6l-3-3M4 20v-5h5',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6zM9 12l2 2 4-4',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5z',
  eyeOff: 'M3 3l18 18M10.6 6.2A9.6 9.6 0 0112 6c6 0 10 6 10 6a17 17 0 01-3.2 3.8M6.5 7.6C3.9 9.3 2 12 2 12s4 6 10 6c1.3 0 2.5-.3 3.6-.7M9.9 9.9a2.5 2.5 0 003.2 3.2',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9.5a.5.5 0 100-1 .5.5 0 000 1',
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

export function IconButton(props: {
  icon: IconName;
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-btn${props.danger ? ' danger' : ''}`}
      aria-label={props.label}
      title={props.label}
      onClick={props.onClick}
      disabled={props.disabled}
    >
      <Icon name={props.icon} />
    </button>
  );
}

// ------------------------------------------------------------------ modal (native <dialog>)

export function Modal({
  title,
  onClose,
  children,
  wide,
  persistent,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean | 'xl';
  /** Cannot be dismissed with Esc / outside click / the X: only by something inside it (e.g. one-time secrets). */
  persistent?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { t } = useT();

  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal(); // modal: inert page, focus containment, Esc / back gesture, focus return
    // showModal() focuses the first focusable element (the close button) and React's autoFocus ran
    // before the dialog was open, so move focus to the field/button that asked for it.
    d.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    return () => {
      if (d.open) d.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={wide === 'xl' ? 'wide xl' : wide ? 'wide' : undefined}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={persistent ? (e) => e.preventDefault() : undefined}
      // `closedby` is not in React's DOM typings yet; unsupported browsers still close on Esc.
      {...({ closedby: persistent ? 'none' : 'any' } as object)}
    >
      <header className="dialog-head">
        <h1 id={titleId}>{title}</h1>
        {!persistent && (
          <button type="button" className="icon-btn" aria-label={t('close')} onClick={() => ref.current?.requestClose()}>
            <Icon name="x" />
          </button>
        )}
      </header>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}

export function ConfirmDialog(props: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={props.title} onClose={props.onClose}>
      <p>{props.message}</p>
      <form
        className="actions"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await props.onConfirm();
          } finally {
            props.onClose();
          }
        }}
      >
        {/* the safe action gets initial focus in a destructive confirmation */}
        <button type="button" autoFocus data-autofocus onClick={props.onClose}>
          {t('cancel')}
        </button>
        <button type="submit" className={props.danger ? 'danger' : 'primary'} disabled={busy}>
          {props.confirmLabel}
        </button>
      </form>
    </Modal>
  );
}

export function NameDialog(props: {
  title: string;
  label: string;
  initial?: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t, err } = useT();
  const [name, setName] = useState(props.initial ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={props.title} onClose={props.onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await props.onSubmit(name.trim());
            props.onClose();
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <label className="field">
          <span>{props.label}</span>
          <input
            autoFocus
            data-autofocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => props.initial && e.currentTarget.setSelectionRange(0, props.initial.replace(/\.[^.]+$/, '').length)}
            maxLength={255}
            required
          />
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={props.onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            {props.submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ toasts

interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'error';
}
const ToastCtx = createContext<(text: string, kind?: 'info' | 'error') => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(1);
  const push = (text: string, kind: 'info' | 'error' = 'info') => {
    const id = nextId.current++;
    setToasts((l) => [...l, { id, text, kind }]);
    setTimeout(() => setToasts((l) => l.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 3500);
  };
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((x) => (
          <div key={x.id} className={`toast ${x.kind}`}>
            {x.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function LangSwitch() {
  const { t, lang } = useT();
  return (
    <label className="lang-switch">
      <span className="sr-only">{t('language')}</span>
      <select value={lang} onChange={(e) => setLang(e.target.value as Lang)} aria-label={t('language')}>
        <option value="en">English</option>
        <option value="zh-TW">繁體中文</option>
      </select>
    </label>
  );
}
