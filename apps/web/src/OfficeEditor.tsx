import { useEffect, useRef, useState } from 'react';
import { api, type NodeDto } from './api';
import { useT } from './i18n';
import { navigate } from './router';
import { Icon } from './ui';

interface DocEditor {
  destroyEditor(): void;
}
declare global {
  interface Window {
    DocsAPI?: { DocEditor: new (elementId: string, config: Record<string, unknown>) => DocEditor };
  }
}

/** Load the active Office engine's api.js. Re-loads when switching between OnlyOffice and OfficeEditor so window.DocsAPI updates. */
let loadedBase: string | null = null;
let pendingLoad: { base: string; promise: Promise<void> } | null = null;
let activeScriptEl: HTMLScriptElement | null = null;
function loadApi(base: string, cacheBust?: string): Promise<void> {
  if (loadedBase === base && window.DocsAPI) return Promise.resolve();
  if (pendingLoad?.base === base) return pendingLoad.promise;
  const promise = new Promise<void>((resolve, reject) => {
    activeScriptEl?.remove();
    const s = document.createElement('script');
    s.src = `${base}/web-apps/apps/api/documents/api.js${cacheBust ? `?v=${encodeURIComponent(cacheBust)}` : ''}`;
    s.async = true;
    s.onload = () => {
      if (window.DocsAPI) {
        loadedBase = base;
        resolve();
      } else {
        reject(new Error('DocsAPI missing'));
      }
    };
    s.onerror = () => reject(new Error('script failed to load'));
    activeScriptEl = s;
    document.head.append(s);
  }).finally(() => {
    if (pendingLoad?.base === base) pendingLoad = null;
  });
  pendingLoad = { base, promise };
  return promise;
}

/** Word / Excel / PowerPoint editing through OnlyOffice Docs. The server signs the configuration. */
export function OfficeEditor({
  node,
  fetchConfig,
  onBack,
  viewOnly = false,
}: {
  node: NodeDto;
  /** Where the signed configuration comes from. Defaults to the signed-in endpoint; public links pass their own. */
  fetchConfig?: (mode: 'edit' | 'view', lang: string) => ReturnType<typeof api.officeConfig>;
  onBack?: () => void;
  /** Public links: no edit/view toggle, nothing can be changed. */
  viewOnly?: boolean;
}) {
  const { t, err, lang } = useT();
  const [problem, setProblem] = useState<string | null>(null);
  const [canEdit, setCanEdit] = useState<boolean | null>(null);
  const [mode, setMode] = useState<'edit' | 'view'>(viewOnly ? 'view' : 'edit');
  const editor = useRef<DocEditor | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProblem(null);
    (async () => {
      try {
        const r = await (fetchConfig ?? ((m, l) => api.officeConfig(node.id, m, l)))(mode, lang);
        if (cancelled) return;
        setCanEdit(r.canEdit);
        try {
          await loadApi(r.documentServerUrl, r.engine === 'officeeditor' ? '2' : undefined);
        } catch {
          return setProblem(t('officeUnreachable'));
        }
        if (cancelled) return;
        editor.current = new window.DocsAPI!.DocEditor('office-host', {
          ...r.config,
          events: {
            onError: (e: { data?: string | { errorDescription?: string } }) => {
              const detail = typeof e?.data === 'string' ? e.data : e?.data?.errorDescription;
              setProblem(`${t('officeError')}${detail ? `: ${detail}` : ''}`);
            },
          },
        });
      } catch (e) {
        if (!cancelled) setProblem(err(e));
      }
    })();
    return () => {
      cancelled = true;
      editor.current?.destroyEditor();
      editor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, mode, lang]);

  const back = onBack ?? (() => navigate(node.parentId ? `/f/${node.parentId}` : '/'));

  return (
    <div className="pane editor-pane">
      <div className="toolbar">
        <div className="editor-title">
          <button type="button" onClick={back}>
            <Icon name="restore" /> {t('editorBack')}
          </button>
          <h1 title={node.name}>{node.name}</h1>
        </div>
        <div className="toolbar-actions">
          {canEdit !== null && (
            <span className="muted editor-status">{canEdit ? t('officeAutosave') : t('officeViewOnly')}</span>
          )}
          {viewOnly || (canEdit === false && mode === 'edit') ? null : (
            <button type="button" onClick={() => setMode(mode === 'edit' ? 'view' : 'edit')} hidden={canEdit === false}>
              {mode === 'edit' ? t('view') : t('edit')}
            </button>
          )}
        </div>
      </div>
      {problem && (
        <p className="notice" role="alert">
          {problem}
        </p>
      )}
      <div className="office-frame">
        <div id="office-host" />
      </div>
    </div>
  );
}
