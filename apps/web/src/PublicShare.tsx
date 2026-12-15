import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, downloadPublic, fetchPublicBlob, type NodeDto } from './api';
import { editorFor, imageTypeFor, type Features } from './editors';
import { ImagePreview } from './ImagePreview';
import { OfficeEditor } from './OfficeEditor';
import { formatDate, formatSize } from './format';
import { useT } from './i18n';
import { Icon, IconButton, LangSwitch, useToast } from './ui';

type State = { s: 'loading' } | { s: 'password'; wrong: boolean } | { s: 'missing' } | { s: 'ready'; root: NodeDto };

/** Public, no-login page for /s/:token links. */
export function PublicShare({ token }: { token: string }) {
  const { t, err, lang } = useT();
  const toast = useToast();
  const [state, setState] = useState<State>({ s: 'loading' });
  const [features, setFeatures] = useState<Features>({});
  const [viewing, setViewing] = useState<NodeDto | null>(null);
  const [previewing, setPreviewing] = useState<NodeDto | null>(null);
  useEffect(() => {
    api
      .authProviders()
      .then((p) => setFeatures(p.features ?? {}))
      .catch(() => {});
  }, []);
  const [pw, setPw] = useState<string | undefined>();
  const [pwInput, setPwInput] = useState('');
  // stack of folders we've drilled into; first entry is the shared root
  const [stack, setStack] = useState<NodeDto[]>([]);
  const [items, setItems] = useState<NodeDto[]>([]);

  const open = useCallback(
    async (password?: string) => {
      try {
        const r = await api.publicInfo(token, password);
        setPw(password);
        setStack([r.node]);
        setItems(r.children ?? []);
        setState({ s: 'ready', root: r.node });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) setState({ s: 'password', wrong: e.code === 'wrong_password' });
        else setState({ s: 'missing' });
      }
    },
    [token],
  );
  useEffect(() => {
    void open();
  }, [open]);

  useEffect(() => {
    document.title = `${t('publicTitle')} · ${t('appName')}`;
  }, [t]);

  const drill = async (folder: NodeDto) => {
    try {
      setItems((await api.publicChildren(token, folder.id, pw)).children);
      setStack((s) => [...s, folder]);
    } catch (e) {
      toast(err(e), 'error');
    }
  };
  const up = async (index: number) => {
    const target = stack[index]!;
    try {
      setItems(index === 0 && state.s === 'ready' ? ((await api.publicInfo(token, pw)).children ?? []) : (await api.publicChildren(token, target.id, pw)).children);
      setStack((s) => s.slice(0, index + 1));
    } catch (e) {
      toast(err(e), 'error');
    }
  };
  const download = (n: NodeDto) => downloadPublic(token, n, pw).catch((e) => toast(err(e), 'error'));
  const canView = (n: NodeDto) => editorFor(n, features) === 'office';
  const imageDialog = previewing && (
    <ImagePreview node={previewing} load={() => fetchPublicBlob(token, previewing.id, pw)} onClose={() => setPreviewing(null)} />
  );

  // View an Office document in the browser (read-only; the server signs a view-only configuration).
  if (viewing) {
    return (
      <OfficeEditor
        node={viewing}
        viewOnly
        onBack={() => setViewing(null)}
        fetchConfig={(_mode, l) => api.publicOfficeConfig(token, viewing.id, pw, l || lang)}
      />
    );
  }

  return (
    <main className="auth wide">
      <section className="card">
        <h1>{t('publicTitle')}</h1>
        {state.s === 'loading' && <p className="muted">{t('loading')}</p>}
        {state.s === 'missing' && <p>{t('linkNotFound')}</p>}
        {state.s === 'password' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void open(pwInput);
            }}
          >
            <p>{t('passwordRequired')}</p>
            <label className="field">
              <span>{t('password')}</span>
              <input type="password" value={pwInput} onChange={(e) => setPwInput(e.target.value)} autoFocus required />
            </label>
            <p className="form-error" role="alert">
              {state.wrong ? err({ code: 'wrong_password' }) : ''}
            </p>
            <button type="submit" className="primary block">
              {t('unlock')}
            </button>
          </form>
        )}
        {state.s === 'ready' && state.root.type === 'file' && (
          <div className="public-file">
            <Icon name="file" size={36} />
            <div>
              <strong>{state.root.name}</strong>
              <div className="muted small">
                {formatSize(state.root.size)} · {formatDate(state.root.updatedAt)}
              </div>
            </div>
            {imageTypeFor(state.root) && (
              <button type="button" onClick={() => setPreviewing(state.root)}>
                <Icon name="image" /> {t('preview')}
              </button>
            )}
            {canView(state.root) && (
              <button type="button" onClick={() => setViewing(state.root)}>
                <Icon name="code" /> {t('view')}
              </button>
            )}
            <button type="button" className="primary" onClick={() => download(state.root)}>
              <Icon name="download" /> {t('download')}
            </button>
          </div>
        )}
        {state.s === 'ready' && state.root.type === 'folder' && (
          <>
            <nav aria-label="Breadcrumb" className="crumbs">
              <ol>
                {stack.map((f, i) => (
                  <li key={f.id}>
                    {i === stack.length - 1 ? (
                      <strong aria-current="page">{f.name}</strong>
                    ) : (
                      <button type="button" className="link" onClick={() => up(i)}>
                        {f.name}
                      </button>
                    )}
                  </li>
                ))}
              </ol>
            </nav>
            {items.length === 0 ? (
              <p className="empty">{t('emptyPublic')}</p>
            ) : (
              <ul className="public-list">
                {items.map((n) => (
                  <li key={n.id}>
                    <button
                      type="button"
                      className="name-btn"
                      onClick={() => (n.type === 'folder' ? drill(n) : imageTypeFor(n) ? setPreviewing(n) : download(n))}
                    >
                      <span className={`node-icon ${n.type}`}>
                        <Icon name={n.type === 'folder' ? 'folder' : 'file'} />
                      </span>
                      <span className="node-name">{n.name}</span>
                    </button>
                    <span className="muted small">{n.type === 'file' ? formatSize(n.size) : ''}</span>
                    {n.type === 'file' && imageTypeFor(n) && <IconButton icon="image" label={`${t('preview')}: ${n.name}`} onClick={() => setPreviewing(n)} />}
                    {n.type === 'file' && canView(n) && <IconButton icon="code" label={`${t('view')}: ${n.name}`} onClick={() => setViewing(n)} />}
                    {n.type === 'file' && <IconButton icon="download" label={`${t('download')}: ${n.name}`} onClick={() => download(n)} />}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
      {imageDialog}
      <LangSwitch />
    </main>
  );
}
