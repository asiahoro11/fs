import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type NodeDto } from './api';
import { decodeText, editorFor } from './editors';
import { useT } from './i18n';
import { navigate, setNavigationGuard } from './router';
import { ConfirmDialog, Icon, useToast } from './ui';

interface Loaded {
  node: NodeDto;
  text: string; // last saved / loaded content
  version: number; // version the text corresponds to
}

/** Online text editor. Saving appends a version; a stale base version is refused (409), never overwritten. */
export function TextEditorView({ id }: { id: string }) {
  const { t, err } = useT();
  const toast = useToast();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string>('');
  const [conflict, setConflict] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const pendingTo = useRef<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    setProblem(null);
    try {
      const { node } = await api.node(id);
      if (!editorFor(node)) return setProblem(t('editorTooLarge'));
      const content = decodeText(await api.readBytes(id));
      if (content === null) return setProblem(t('editorNotText'));
      setLoaded({ node, text: content, version: node.version ?? 1 });
      setText(content);
      setConflict(false);
      setStatus('');
    } catch (e) {
      setProblem(err(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => void load(), [load]);

  const readOnly = loaded ? !(loaded.node.role === 'editor' || loaded.node.role === 'owner') : true;
  const dirty = !!loaded && text !== loaded.text;

  useEffect(() => {
    document.title = loaded ? `${loaded.node.name} · ${t('appName')}` : t('appName');
  }, [loaded, t]);

  // Browser-level guard for reload / closing the tab while there are unsaved edits.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  // Block in-app navigation (sidebar, breadcrumbs…) while there are unsaved edits; ask first.
  useEffect(() => {
    if (!dirty) return;
    setNavigationGuard((to) => {
      pendingTo.current = to;
      setLeaving(true);
      return true;
    });
    return () => setNavigationGuard(null);
  }, [dirty]);

  const save = useCallback(
    async (baseVersion?: number) => {
      if (!loaded || readOnly || saving) return;
      if (text === loaded.text && baseVersion === undefined) return setStatus(t('editorUnchanged'));
      setSaving(true);
      setStatus(t('editorSaving'));
      try {
        const r = await api.saveContent(id, baseVersion ?? loaded.version, text);
        const v = r.node.version ?? loaded.version;
        setLoaded({ node: r.node, text, version: v });
        setConflict(false);
        setStatus(t('editorSaved', { n: v }));
      } catch (e) {
        if (e instanceof ApiError && e.code === 'version_conflict') {
          setConflict(true);
          setStatus('');
        } else {
          setStatus('');
          toast(err(e), 'error');
        }
      } finally {
        setSaving(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loaded, text, readOnly, saving, id],
  );

  // Ctrl/Cmd+S
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [save]);

  const back = (force = false) => navigate(pendingTo.current ?? (loaded?.node.parentId ? `/f/${loaded.node.parentId}` : '/'), force);

  const overwrite = async () => {
    // Their version stays in history; we simply save on top of whatever is newest now.
    try {
      const { node } = await api.node(id);
      await save(node.version ?? undefined);
    } catch (e) {
      toast(err(e), 'error');
    }
  };

  if (problem) {
    return (
      <div className="pane">
        <div className="toolbar">
          <button type="button" onClick={() => navigate('/')}>
            <Icon name="restore" /> {t('editorBack')}
          </button>
        </div>
        <p className="empty">{problem}</p>
      </div>
    );
  }
  if (!loaded) return <p className="muted pad">{t('loading')}</p>;

  return (
    <div className="pane editor-pane">
      <div className="toolbar">
        <div className="editor-title">
          <button type="button" onClick={() => {
              pendingTo.current = null;
              if (dirty) setLeaving(true);
              else back();
            }}>
            <Icon name="restore" /> {t('editorBack')}
          </button>
          <h1 title={loaded.node.name}>{loaded.node.name}</h1>
          {dirty && <span className="badge soft">{t('editorUnsaved')}</span>}
        </div>
        <div className="toolbar-actions">
          <span className="muted editor-status" role="status" aria-live="polite">
            {readOnly ? '' : status}
          </span>
          {!readOnly && (
            <button type="button" className="primary" disabled={saving || !dirty} onClick={() => void save()}>
              <Icon name="check" /> {t('editorSave')}
            </button>
          )}
        </div>
      </div>

      {readOnly && <p className="notice">{t('editorReadOnly')}</p>}
      {conflict && (
        <div className="notice conflict" role="alert">
          <strong>{t('conflictTitle')}</strong>
          <p>{t('conflictBody')}</p>
          <div className="actions">
            <button type="button" onClick={() => void load()}>
              {t('conflictReload')}
            </button>
            <button type="button" className="danger" onClick={() => void overwrite()}>
              {t('conflictOverwrite')}
            </button>
          </div>
        </div>
      )}

      <textarea
        ref={area}
        className="editor-area"
        aria-label={loaded.node.name}
        value={text}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        onChange={(e) => setText(e.target.value)}
      />

      {leaving && (
        <ConfirmDialog
          title={t('editorDiscardTitle')}
          message={t('editorDiscardBody')}
          confirmLabel={t('editorDiscard')}
          danger
          onClose={() => setLeaving(false)}
          onConfirm={() => back(true)}
        />
      )}
    </div>
  );
}
