import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, downloadBatch, downloadNode, downloadZip, fetchNodeBlob, type Crumb, type NodeDto, type User } from './api';
import { fileKind, formatDate, formatRecent, formatSize } from './format';
import { useT } from './i18n';
import { hrefFor, navigate } from './router';
import { collectDropped, fromFolderInput } from './dropped';
import { useUploads, type UploadEntry } from './uploads';
import { ConfirmDialog, Icon, IconButton, Modal, NameDialog, useToast } from './ui';
import { editorFor, imageTypeFor } from './editors';
import { ImagePreview } from './ImagePreview';
import { NewFileDialog } from './NewFileDialog';
import { useFeatures } from './features';
import { ShareDialog } from './ShareDialog';
import { VersionsDialog } from './VersionsDialog';

// ------------------------------------------------------------------ shared table

/** Marks an in-app drag of nodes (as opposed to files dragged in from the OS). */
const NODE_DRAG = 'application/x-fs-nodes';
const isNodeDrag = (e: React.DragEvent) => e.dataTransfer.types.includes(NODE_DRAG);

export function NodeTable({
  items,
  onOpen,
  actions,
  empty,
  selection,
  drag,
}: {
  items: NodeDto[];
  onOpen: (n: NodeDto) => void;
  actions: (n: NodeDto) => ReactNode;
  empty: string;
  /** Optional multi-select. Only items passing `selectable` get a checkbox. */
  selection?: {
    selected: ReadonlySet<string>;
    selectable: (n: NodeDto) => boolean;
    toggle: (id: string) => void;
    setAll: (on: boolean) => void;
  };
  /** Optional drag-and-drop move. Dragging a selected row drags the whole selection. */
  drag?: {
    start: (n: NodeDto) => void;
    end: () => void;
    canDrop: (target: NodeDto) => boolean;
    drop: (target: NodeDto) => void;
  };
}) {
  const { t } = useT();
  const [overId, setOverId] = useState<string | null>(null);
  if (items.length === 0)
    return (
      <div className="empty">
        <Icon name="folder" size={44} />
        <p>{empty}</p>
      </div>
    );
  const pickable = selection ? items.filter(selection.selectable) : [];
  const allOn = pickable.length > 0 && pickable.every((n) => selection!.selected.has(n.id));
  const someOn = !allOn && pickable.some((n) => selection!.selected.has(n.id));
  return (
    <table className="files">
      <thead>
        <tr>
          {selection && (
            <th scope="col" className="col-check">
              <input
                type="checkbox"
                aria-label={t('selectAll')}
                checked={allOn}
                ref={(el) => {
                  if (el) el.indeterminate = someOn;
                }}
                disabled={pickable.length === 0}
                onChange={(e) => selection.setAll(e.target.checked)}
              />
            </th>
          )}
          <th scope="col">{t('colName')}</th>
          <th scope="col" className="col-mod">
            {t('colModified')}
          </th>
          <th scope="col" className="col-size">
            {t('colSize')}
          </th>
          <th scope="col">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {items.map((n) => (
          <tr
            key={n.id}
            className={[selection?.selected.has(n.id) ? 'selected' : '', overId === n.id ? 'drop-target' : ''].filter(Boolean).join(' ') || undefined}
            draggable={!!drag && (n.role === 'editor' || n.role === 'owner')}
            onDragStart={(e) => {
              if (!drag) return;
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData(NODE_DRAG, n.id);
              drag.start(n);
            }}
            onDragEnd={() => {
              setOverId(null);
              drag?.end();
            }}
            onDragOver={(e) => {
              if (!drag || n.type !== 'folder' || !isNodeDrag(e) || !drag.canDrop(n)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (overId !== n.id) setOverId(n.id);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOverId((o) => (o === n.id ? null : o));
            }}
            onDrop={(e) => {
              if (!drag || n.type !== 'folder' || !isNodeDrag(e) || !drag.canDrop(n)) return;
              e.preventDefault();
              setOverId(null);
              drag.drop(n);
            }}
          >
            {selection && (
              <td className="col-check">
                {selection.selectable(n) && (
                  <input
                    type="checkbox"
                    aria-label={t('selectItem', { name: n.name })}
                    checked={selection.selected.has(n.id)}
                    onChange={() => selection.toggle(n.id)}
                  />
                )}
              </td>
            )}
            <th scope="row">
              <button type="button" className="name-btn" onClick={() => onOpen(n)}>
                <span className={`node-icon ${n.type}${n.type === 'file' ? ` kind-${fileKind(n.name)}` : ''}`}>
                  <Icon name={n.type === 'folder' ? 'folder' : fileKind(n.name) === 'image' ? 'image' : 'file'} />
                </span>
                <span className="node-name">{n.name}</span>
                {n.type === 'file' && (n.version ?? 1) > 1 && <span className="badge soft">v{n.version}</span>}
                {n.role === 'viewer' && <span className="badge soft">{t('readOnly')}</span>}
              </button>
            </th>
            <td className="col-mod" title={formatDate(n.updatedAt)}>
              {formatRecent(n.updatedAt)}
            </td>
            <td className="col-size">{n.type === 'file' ? formatSize(n.size) : '—'}</td>
            <td className="row-actions">{actions(n)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Opens the online editor (read-only for viewers). */
function EditButton({ n, onPreview }: { n: NodeDto; onPreview?: (n: NodeDto) => void }) {
  const { t } = useT();
  const features = useFeatures();
  if (imageTypeFor(n) && onPreview) return <IconButton icon="image" label={`${t('preview')}: ${n.name}`} onClick={() => onPreview(n)} />;
  if (!editorFor(n, features)) return null;
  const canWrite = n.role === 'editor' || n.role === 'owner';
  return <IconButton icon="code" label={`${canWrite ? t('edit') : t('view')}: ${n.name}`} onClick={() => navigate(`/edit/${n.id}`)} />;
}

function useLoader<T>(fn: () => Promise<T>, deps: unknown[]) {
  const { err } = useT();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let cancelled = false;
    fnRef
      .current()
      .then((d) => !cancelled && (setData(d), setError(null)))
      .catch((e) => !cancelled && setError(err(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((x) => x + 1), []);
  const reset = useCallback(() => (setData(null), setError(null)), []);
  return { data, error, reload, reset };
}

function NotFound() {
  const { t } = useT();
  return (
    <div className="empty">
      <p>{t('notFound')}</p>
      <a
        href="/"
        onClick={(e) => {
          e.preventDefault();
          navigate('/');
        }}
      >
        {t('goHome')}
      </a>
    </div>
  );
}

type Dialog =
  | { kind: 'folder' }
  | { kind: 'newfile' }
  | { kind: 'rename'; node: NodeDto }
  | { kind: 'trash'; node: NodeDto }
  | { kind: 'versions'; node: NodeDto }
  | { kind: 'preview'; node: NodeDto }
  | { kind: 'share'; node: NodeDto }
  | { kind: 'purge'; node: NodeDto }
  | null;

/** What opening a file does: preview an image, edit/view it online when an editor exists, else show its versions. */
function useOpenFile(setDialog: (d: Dialog) => void) {
  const features = useFeatures();
  return (n: NodeDto) => {
    if (imageTypeFor(n)) return setDialog({ kind: 'preview', node: n });
    if (editorFor(n, features)) return navigate(`/edit/${n.id}`);
    setDialog({ kind: 'versions', node: n });
  };
}

// ------------------------------------------------------------------ my files / any folder

export function FolderView({ user, folderId }: { user: User; folderId: string | null }) {
  const { t, err } = useT();
  const toast = useToast();
  const enqueue = useUploads();
  const id = folderId ?? user.rootId;
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const openFile = useOpenFile(setDialog);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<'move' | 'trash' | null>(null);

  const { data, error, reload, reset } = useLoader(
    async () => {
      const [list, path] = await Promise.all([api.children(id), api.path(id)]);
      return { ...list, path: path.path };
    },
    [id],
  );
  useEffect(reset, [id, reset]);
  useEffect(() => setSelected(new Set()), [id]);
  // Drop selections whose item vanished after a reload (moved/deleted elsewhere).
  useEffect(() => {
    if (!data) return;
    const ids = new Set(data.children.map((c) => c.id));
    setSelected((s) => (s.size && [...s].some((x) => !ids.has(x)) ? new Set([...s].filter((x) => ids.has(x))) : s));
  }, [data]);

  const folder = data?.node;
  const canWrite = folder?.role === 'editor' || folder?.role === 'owner';
  const crumbs: Crumb[] = data?.path ?? [];
  const selectedNodes = (data?.children ?? []).filter((n) => selected.has(n.id));
  const selectable = () => true;
  const canEditSelected = selectedNodes.every((n) => n.role === 'editor' || n.role === 'owner');

  // ---- drag & drop move
  const dragIds = useRef<string[]>([]);
  const [overCrumb, setOverCrumb] = useState<string | null>(null);
  const moveInto = async (targetId: string) => {
    const nodes = (data?.children ?? []).filter((n) => dragIds.current.includes(n.id) && n.id !== targetId);
    dragIds.current = [];
    if (nodes.length === 0 || targetId === id) return;
    const r = await runBulk(nodes, (n) => api.move(n.id, targetId));
    if (r.ok) toast(t('moved', { n: r.ok }));
    if (r.fail) toast(t('movedPartial', { ok: r.ok, fail: r.fail, first: err(r.firstError) }), 'error');
    setSelected(new Set());
    reload();
  };

  const doUpload = (entries: UploadEntry[], dirs: string[][] = []) => {
    if (!canWrite || (entries.length === 0 && dirs.length === 0)) return;
    enqueue(entries, dirs, id, reload);
  };

  useEffect(() => {
    document.title = folder ? `${folder.parentId === null ? t('myFiles') : folder.name} · ${t('appName')}` : t('appName');
  }, [folder, t]);

  if (error) return <NotFound />;

  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  return (
    <div
      className="pane"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        dragDepth.current++;
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        if (--dragDepth.current <= 0) {
          dragDepth.current = 0;
          setDragging(false);
        }
      }}
      onDragOver={(e) => hasFiles(e) && e.preventDefault()}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        // Folders arrive as FileSystem entries; they must be grabbed synchronously during the event.
        collectDropped(e.dataTransfer)
          .then((d) => doUpload(d.files, d.dirs))
          .catch((ex) => toast(err(ex), 'error'));
      }}
    >
      <div className="toolbar">
        <nav aria-label="Breadcrumb" className="crumbs">
          <ol>
            {crumbs.map((c, i) => {
              const last = i === crumbs.length - 1;
              const label = c.name === '' ? t('myFiles') : c.name;
              return (
                <li key={c.id}>
                  {last ? (
                    <h1 aria-current="page">{label}</h1>
                  ) : (
                    <a
                      className={overCrumb === c.id ? 'drop-target' : undefined}
                      onDragOver={(e) => {
                        if (!isNodeDrag(e) || dragIds.current.length === 0) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                        setOverCrumb(c.id);
                      }}
                      onDragLeave={() => setOverCrumb((o) => (o === c.id ? null : o))}
                      onDrop={(e) => {
                        if (!isNodeDrag(e)) return;
                        e.preventDefault();
                        setOverCrumb(null);
                        void moveInto(c.id);
                      }}
                      href={hrefFor({ page: 'folder', id: c.name === '' && c.id === user.rootId ? null : c.id })}
                      onClick={(e) => {
                        e.preventDefault();
                        navigate(c.id === user.rootId ? '/' : `/f/${c.id}`);
                      }}
                    >
                      {label}
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>
        {canWrite && (
          <div className="toolbar-actions">
            <button type="button" onClick={() => setDialog({ kind: 'newfile' })}>
              <Icon name="newFile" /> {t('newFile')}
            </button>
            <button type="button" onClick={() => setDialog({ kind: 'folder' })}>
              <Icon name="plus" /> {t('newFolder')}
            </button>
            <button type="button" onClick={() => folderInput.current?.click()}>
              <Icon name="folder" /> {t('uploadFolder')}
            </button>
            <button type="button" className="primary" onClick={() => fileInput.current?.click()}>
              <Icon name="upload" /> {t('upload')}
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                doUpload([...(e.target.files ?? [])].map((file) => ({ file, dir: [] })));
                e.target.value = '';
              }}
            />
            <input
              ref={folderInput}
              type="file"
              hidden
              {...({ webkitdirectory: '', multiple: true } as object)}
              onChange={(e) => {
                const d = fromFolderInput(e.target.files);
                doUpload(d.files, d.dirs);
                e.target.value = '';
              }}
            />
          </div>
        )}
      </div>

      {selectedNodes.length > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label={t('selectedCount', { n: selectedNodes.length })}>
          <strong>{t('selectedCount', { n: selectedNodes.length })}</strong>
          <BulkDownloadButtons nodes={selectedNodes} />
          {canEditSelected && (
            <>
              <button type="button" onClick={() => setBulk('move')}>
                <Icon name="folder" /> {t('move')}
              </button>
              <button type="button" className="danger" onClick={() => setBulk('trash')}>
                <Icon name="trash" /> {t('delete')}
              </button>
            </>
          )}
          <button type="button" onClick={() => setSelected(new Set())}>
            {t('clearSelection')}
          </button>
        </div>
      )}

      {!data ? (
        <p className="muted pad">{t('loading')}</p>
      ) : (
        <NodeTable
          items={data.children}
          empty={t('emptyFolder')}
          drag={{
            start: (n) => {
              dragIds.current = selected.has(n.id) ? [...selected] : [n.id];
            },
            end: () => {
              dragIds.current = [];
              setOverCrumb(null);
            },
            // not onto itself, nor onto a folder that is part of the dragged set; read-only folders refuse
            canDrop: (target) => (target.role === 'editor' || target.role === 'owner') && !dragIds.current.includes(target.id),
            drop: (target) => void moveInto(target.id),
          }}
          selection={{
            selected,
            selectable,
            toggle: (nid) =>
              setSelected((s) => {
                const next = new Set(s);
                next.has(nid) ? next.delete(nid) : next.add(nid);
                return next;
              }),
            setAll: (on) => setSelected(on ? new Set(data.children.filter(selectable).map((n) => n.id)) : new Set()),
          }}
          onOpen={(n) =>
            n.type === 'folder' ? navigate(`/f/${n.id}`) : openFile(n)
          }
          actions={(n) => (
            <>
              {n.type === 'file' ? (
                <>
                  <EditButton n={n} onPreview={(x) => setDialog({ kind: 'preview', node: x })} />
                  <IconButton icon="download" label={`${t('download')}: ${n.name}`} onClick={() => downloadNode(n.id).catch((e) => toast(err(e), 'error'))} />
                  <IconButton icon="history" label={`${t('versions')}: ${n.name}`} onClick={() => setDialog({ kind: 'versions', node: n })} />
                </>
              ) : (
                <IconButton icon="download" label={`${t('downloadZip')}: ${n.name}`} onClick={() => downloadZip([n]).catch((e) => toast(err(e), 'error'))} />
              )}
              {n.role === 'owner' && <IconButton icon="share" label={`${t('share')}: ${n.name}`} onClick={() => setDialog({ kind: 'share', node: n })} />}
              {(n.role === 'editor' || n.role === 'owner') && (
                <>
                  <IconButton icon="edit" label={`${t('rename')}: ${n.name}`} onClick={() => setDialog({ kind: 'rename', node: n })} />
                  <IconButton icon="trash" danger label={`${t('delete')}: ${n.name}`} onClick={() => setDialog({ kind: 'trash', node: n })} />
                </>
              )}
            </>
          )}
        />
      )}

      {dragging && canWrite && (
        <div className="drop-overlay" aria-hidden="true">
          <Icon name="upload" size={40} />
          <p>{t('dropToUpload')}</p>
        </div>
      )}

      <Dialogs dialog={dialog} close={() => setDialog(null)} reload={reload} parentId={id} />

      {bulk === 'trash' && (
        <ConfirmDialog
          title={t('bulkTrashTitle', { n: selectedNodes.length })}
          message={t('bulkTrashBody')}
          confirmLabel={t('delete')}
          danger
          onClose={() => setBulk(null)}
          onConfirm={async () => {
            const r = await runBulk(selectedNodes, (n) => api.moveToTrash(n.id));
            if (r.ok) toast(t('trashedMany', { n: r.ok }));
            if (r.fail) toast(t('movedPartial', { ok: r.ok, fail: r.fail, first: err(r.firstError) }), 'error');
            setSelected(new Set());
            reload();
          }}
        />
      )}
      {bulk === 'move' && (
        <MoveDialog
          nodes={selectedNodes}
          rootId={user.rootId}
          currentId={id}
          onClose={() => setBulk(null)}
          onDone={(r) => {
            if (r.ok) toast(t('moved', { n: r.ok }));
            if (r.fail) toast(t('movedPartial', { ok: r.ok, fail: r.fail, first: err(r.firstError) }), 'error');
            setSelected(new Set());
            reload();
          }}
        />
      )}
    </div>
  );
}

interface BulkResult {
  ok: number;
  fail: number;
  firstError?: unknown;
}

/** Run `op` for every node sequentially; one failure does not stop the rest. */
async function runBulk(nodes: NodeDto[], op: (n: NodeDto) => Promise<unknown>): Promise<BulkResult> {
  const r: BulkResult = { ok: 0, fail: 0 };
  for (const n of nodes) {
    try {
      await op(n);
      r.ok++;
    } catch (e) {
      r.fail++;
      r.firstError ??= e;
    }
  }
  return r;
}

function MoveDialog({
  nodes,
  rootId,
  currentId,
  onClose,
  onDone,
}: {
  nodes: NodeDto[];
  rootId: string;
  currentId: string;
  onClose: () => void;
  onDone: (r: BulkResult) => void;
}) {
  const { t, err } = useT();
  const [cur, setCur] = useState(rootId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { data } = useLoader(async () => {
    const [list, path] = await Promise.all([api.children(cur), api.path(cur)]);
    return { folders: list.children.filter((c) => c.type === 'folder'), path: path.path };
  }, [cur]);
  const moving = new Set(nodes.map((n) => n.id));
  const parent = data && data.path.length > 1 ? data.path[data.path.length - 2] : null;
  const label = (c: Crumb) => (c.name === '' ? t('myFiles') : c.name);
  return (
    <Modal title={t('moveTitle', { n: nodes.length })} onClose={onClose}>
      <p className="move-path muted">{data ? data.path.map(label).join(' / ') : t('loading')}</p>
      <ul className="move-list">
        {parent && (
          <li>
            <button type="button" className="name-btn" onClick={() => setCur(parent.id)}>
              <span className="node-icon folder">
                <Icon name="restore" />
              </span>
              <span className="node-name">{t('moveUp')}</span>
            </button>
          </li>
        )}
        {data?.folders.map((f) => (
          <li key={f.id}>
            <button type="button" className="name-btn" disabled={moving.has(f.id)} onClick={() => setCur(f.id)}>
              <span className="node-icon folder">
                <Icon name="folder" />
              </span>
              <span className="node-name">{f.name}</span>
            </button>
          </li>
        ))}
        {data && data.folders.length === 0 && !parent && <li className="muted pad">{t('noSubfolders')}</li>}
      </ul>
      <p className="form-error" role="alert">
        {error}
      </p>
      <div className="actions">
        <button type="button" onClick={onClose}>
          {t('cancel')}
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !data || cur === currentId}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await runBulk(nodes, (n) => api.move(n.id, cur));
              onDone(r);
              onClose();
            } catch (e) {
              setError(err(e));
              setBusy(false);
            }
          }}
        >
          {t('moveHere')}
        </button>
      </div>
    </Modal>
  );
}

function Dialogs({
  dialog,
  close,
  reload,
  parentId,
}: {
  dialog: Dialog;
  close: () => void;
  reload: () => void;
  parentId?: string;
}) {
  const { t, err } = useT();
  const toast = useToast();
  if (!dialog) return null;
  switch (dialog.kind) {
    case 'folder':
      return (
        <NameDialog
          title={t('newFolder')}
          label={t('folderName')}
          submitLabel={t('create')}
          onClose={close}
          onSubmit={async (name) => {
            await api.createFolder(parentId!, name);
            reload();
          }}
        />
      );
    case 'newfile':
      return (
        <NewFileDialog
          parentId={parentId!}
          onClose={close}
          onCreated={(n) => {
            toast(t('newFileCreated', { name: n.name }));
            reload();
          }}
        />
      );
    case 'preview':
      return <ImagePreview node={dialog.node} load={() => fetchNodeBlob(dialog.node.id)} onClose={close} />;
    case 'rename':
      return (
        <NameDialog
          title={t('rename')}
          label={t('name')}
          initial={dialog.node.name}
          submitLabel={t('save')}
          onClose={close}
          onSubmit={async (name) => {
            await api.rename(dialog.node.id, name);
            reload();
          }}
        />
      );
    case 'trash':
      return (
        <ConfirmDialog
          title={t('trashConfirmTitle')}
          message={t('trashConfirmBody', { name: dialog.node.name })}
          confirmLabel={t('delete')}
          danger
          onClose={close}
          onConfirm={async () => {
            try {
              await api.moveToTrash(dialog.node.id);
              toast(t('movedToTrash'));
              reload();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      );
    case 'purge':
      return (
        <ConfirmDialog
          title={t('purgeConfirmTitle')}
          message={t('purgeConfirmBody', { name: dialog.node.name })}
          confirmLabel={t('deleteForever')}
          danger
          onClose={close}
          onConfirm={async () => {
            try {
              await api.purge(dialog.node.id);
              toast(t('deletedForever'));
              reload();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      );
    case 'versions':
      return <VersionsDialog node={dialog.node} onClose={close} onChanged={reload} />;
    case 'share':
      return <ShareDialog node={dialog.node} onClose={close} />;
  }
}

// ------------------------------------------------------------------ shared with me

function BulkDownloadButtons({ nodes }: { nodes: NodeDto[] }) {
  const { t, err } = useT();
  const toast = useToast();
  const [busy, setBusy] = useState<'batch' | 'zip' | null>(null);
  const hasFolder = nodes.some((n) => n.type === 'folder');
  const onlyFile = nodes.length === 1 && !hasFolder ? nodes[0] : null;

  const run = async (mode: 'batch' | 'zip', fn: () => Promise<void>) => {
    setBusy(mode);
    try {
      await fn();
    } catch (e) {
      toast(err(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  if (onlyFile) {
    return (
      <button type="button" disabled={busy !== null} onClick={() => void run('batch', () => downloadNode(onlyFile.id))}>
        <Icon name="download" /> {busy === 'batch' ? t('downloadingBatch') : t('downloadSelected')}
      </button>
    );
  }

  return (
    <>
      {!hasFolder && (
        <button type="button" disabled={busy !== null} onClick={() => void run('batch', () => downloadBatch(nodes))}>
          <Icon name="download" /> {busy === 'batch' ? t('downloadingBatch') : t('downloadBatch')}
        </button>
      )}
      <button type="button" disabled={busy !== null} onClick={() => void run('zip', () => downloadZip(nodes))}>
        <Icon name="download" /> {busy === 'zip' ? t('zipping') : t('downloadZip')}
      </button>
    </>
  );
}

export function SharedView() {
  const { t, err } = useT();
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const openFile = useOpenFile(setDialog);
  const { data, error, reload } = useLoader(() => api.sharedWithMe(), []);
  useEffect(() => {
    document.title = `${t('sharedWithMe')} · ${t('appName')}`;
  }, [t]);
  useEffect(() => {
    if (!data) return;
    const ids = new Set(data.items.map((c) => c.id));
    setSelected((s) => (s.size && [...s].some((x) => !ids.has(x)) ? new Set([...s].filter((x) => ids.has(x))) : s));
  }, [data]);
  if (error) return <NotFound />;
  const selectedNodes = (data?.items ?? []).filter((n) => selected.has(n.id));
  return (
    <div className="pane">
      <div className="toolbar">
        <h1>{t('sharedWithMe')}</h1>
      </div>
      {selectedNodes.length > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label={t('selectedCount', { n: selectedNodes.length })}>
          <strong>{t('selectedCount', { n: selectedNodes.length })}</strong>
          <BulkDownloadButtons nodes={selectedNodes} />
          <button type="button" onClick={() => setSelected(new Set())}>
            {t('clearSelection')}
          </button>
        </div>
      )}
      {!data ? (
        <p className="muted pad">{t('loading')}</p>
      ) : (
        <NodeTable
          items={data.items}
          empty={t('emptyShared')}
          selection={{
            selected,
            selectable: () => true,
            toggle: (nid) =>
              setSelected((s) => {
                const next = new Set(s);
                next.has(nid) ? next.delete(nid) : next.add(nid);
                return next;
              }),
            setAll: (on) => setSelected(on ? new Set(data.items.map((n) => n.id)) : new Set()),
          }}
          onOpen={(n) => (n.type === 'folder' ? navigate(`/f/${n.id}`) : openFile(n))}
          actions={(n) =>
            n.type === 'file' ? (
              <>
                <EditButton n={n} onPreview={(x) => setDialog({ kind: 'preview', node: x })} />
                <IconButton icon="download" label={`${t('download')}: ${n.name}`} onClick={() => downloadNode(n.id).catch((e) => toast(err(e), 'error'))} />
                <IconButton icon="history" label={`${t('versions')}: ${n.name}`} onClick={() => setDialog({ kind: 'versions', node: n })} />
              </>
            ) : (
              <IconButton icon="download" label={`${t('downloadZip')}: ${n.name}`} onClick={() => downloadZip([n]).catch((e) => toast(err(e), 'error'))} />
            )
          }
        />
      )}
      <Dialogs dialog={dialog} close={() => setDialog(null)} reload={reload} />
    </div>
  );
}

// ------------------------------------------------------------------ trash

export function TrashView() {
  const { t, err } = useT();
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<'selected' | 'all' | null>(null);
  const { data, error, reload } = useLoader(() => api.trash(), []);
  useEffect(() => {
    document.title = `${t('trash')} · ${t('appName')}`;
  }, [t]);
  // Keep only ids still in the trash (after a reload).
  useEffect(() => {
    if (data) setSelected((s) => (s.size && [...s].some((x) => !data.items.some((n) => n.id === x)) ? new Set([...s].filter((x) => data.items.some((n) => n.id === x))) : s));
  }, [data]);
  if (error) return <NotFound />;
  const picked = (data?.items ?? []).filter((n) => selected.has(n.id));
  return (
    <div className="pane">
      <div className="toolbar">
        <h1>{t('trash')}</h1>
        {data && data.items.length > 0 && (
          <button type="button" className="danger" onClick={() => setConfirm('all')}>
            <Icon name="trash" /> {t('emptyTrashAction')}
          </button>
        )}
      </div>
      {picked.length > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label={t('selectedCount', { n: picked.length })}>
          <strong>{t('selectedCount', { n: picked.length })}</strong>
          <button
            type="button"
            onClick={async () => {
              const r = await runBulk(picked, (n) => api.restore(n.id));
              if (r.ok) toast(t('restoredMany', { n: r.ok }));
              if (r.fail) toast(err(r.firstError), 'error');
              setSelected(new Set());
              reload();
            }}
          >
            <Icon name="restore" /> {t('restore')}
          </button>
          <button type="button" className="danger" onClick={() => setConfirm('selected')}>
            <Icon name="trash" /> {t('deleteForever')}
          </button>
          <button type="button" onClick={() => setSelected(new Set())}>
            {t('clearSelection')}
          </button>
        </div>
      )}
      {!data ? (
        <p className="muted pad">{t('loading')}</p>
      ) : (
        <NodeTable
          items={data.items}
          empty={t('emptyTrash')}
          onOpen={() => {}}
          selection={{
            selected,
            selectable: () => true,
            toggle: (id) =>
              setSelected((s) => {
                const next = new Set(s);
                if (!next.delete(id)) next.add(id);
                return next;
              }),
            setAll: (on) => setSelected(on ? new Set(data.items.map((n) => n.id)) : new Set()),
          }}
          actions={(n) => (
            <>
              <IconButton
                icon="restore"
                label={`${t('restore')}: ${n.name}`}
                onClick={async () => {
                  try {
                    await api.restore(n.id);
                    toast(t('restored'));
                    reload();
                  } catch (e) {
                    toast(err(e), 'error');
                  }
                }}
              />
              <IconButton icon="trash" danger label={`${t('deleteForever')}: ${n.name}`} onClick={() => setDialog({ kind: 'purge', node: n })} />
            </>
          )}
        />
      )}
      <Dialogs dialog={dialog} close={() => setDialog(null)} reload={reload} />
      {confirm && data && (
        <ConfirmDialog
          title={t(confirm === 'all' ? 'emptyTrashTitle' : 'purgeManyTitle', { n: confirm === 'all' ? data.items.length : picked.length })}
          message={t(confirm === 'all' ? 'emptyTrashBody' : 'purgeManyBody', { n: confirm === 'all' ? data.items.length : picked.length })}
          confirmLabel={t('deleteForever')}
          danger
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              const r = await api.purgeTrash(confirm === 'all' ? { all: true } : { ids: picked.map((n) => n.id) });
              toast(t('purgedMany', { n: r.purged }));
              setSelected(new Set());
              reload();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
    </div>
  );
}
