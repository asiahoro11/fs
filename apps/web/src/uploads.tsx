import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { api, RESUMABLE_THRESHOLD, uploadFile, uploadResumable, type UploadPhase } from './api';
import { formatSize } from './format';
import { PauseControl } from './pause';
import { useT } from './i18n';
import { Icon, useToast } from './ui';

interface Item {
  id: number;
  label: string;
  size: number;
  loaded: number;
  status: 'queued' | 'uploading' | 'done' | 'error';
  phase?: UploadPhase;
  note?: string;
  controller: AbortController;
  /** Only resumable (large) uploads can be paused. */
  pause?: PauseControl;
}

export interface UploadEntry {
  file: File;
  /** Folder path relative to the target folder (empty = directly inside it). */
  dir: string[];
}

const CONCURRENCY = 3;
type Enqueue = (entries: UploadEntry[], dirs: string[][], folderId: string, onSettled: () => void) => void;
const Ctx = createContext<Enqueue>(() => {});
export const useUploads = () => useContext(Ctx);

export function UploadProvider({ children }: { children: ReactNode }) {
  const { t, err } = useT();
  const toast = useToast();
  const [items, setItems] = useState<Item[]>([]);
  const nextId = useRef(1);
  const queue = useRef<Array<() => Promise<void>>>([]);
  const running = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const settleFns = useRef(new Set<() => void>());

  const patch = useCallback(
    (id: number, p: Partial<Item>) => setItems((l) => l.map((i) => (i.id === id ? { ...i, ...p } : i))),
    [],
  );

  // A folder upload can finish thousands of files: refresh the listing once per burst, not per file.
  const settled = useCallback((fn: () => void) => {
    settleFns.current.add(fn);
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      const fns = [...settleFns.current];
      settleFns.current.clear();
      fns.forEach((f) => f());
    }, 400);
  }, []);

  const pump = useCallback(() => {
    while (running.current < CONCURRENCY && queue.current.length) {
      const job = queue.current.shift()!;
      running.current++;
      void job().finally(() => {
        running.current--;
        pump();
      });
    }
  }, []);

  const enqueue: Enqueue = (entries, dirs, folderId, onSettled) => {
    // Resolve "a/b/c" under the target folder once per batch, no matter how many files share it.
    const folderIds = new Map<string, Promise<string>>();
    const folderFor = (dir: string[]): Promise<string> => {
      if (dir.length === 0) return Promise.resolve(folderId);
      const key = dir.join('/');
      let p = folderIds.get(key);
      if (!p) {
        p = api.ensureFolder(folderId, dir).then((r) => r.node.id);
        folderIds.set(key, p);
      }
      return p;
    };

    if (dirs.length) {
      // Create folders (including empty ones) first, sequentially so parents exist before children.
      queue.current.push(async () => {
        for (const d of dirs) {
          try {
            await folderFor(d);
          } catch (e) {
            toast(`${d.join('/')}: ${err(e)}`, 'error');
          }
        }
        settled(onSettled);
      });
    }

    for (const { file, dir } of entries) {
      const id = nextId.current++;
      const controller = new AbortController();
      const label = [...dir, file.name].join('/');
      const pause = file.size > RESUMABLE_THRESHOLD ? new PauseControl() : undefined;
      setItems((l) => [...l, { id, label, size: file.size, loaded: 0, status: 'queued', controller, pause }]);
      queue.current.push(async () => {
        if (controller.signal.aborted) return patch(id, { status: 'error', note: t('cancel') });
        patch(id, { status: 'uploading', phase: 'uploading' });
        // A paused upload gives its concurrency slot back so the rest of the queue keeps moving.
        let slotReleased = false;
        const onPhase = (phase: UploadPhase) => {
          patch(id, { phase });
          if (phase === 'paused' && !slotReleased) {
            slotReleased = true;
            running.current--;
            pump();
          } else if (phase !== 'paused' && slotReleased) {
            slotReleased = false;
            running.current++;
          }
        };
        try {
          const target = await folderFor(dir);
          const onProgress = (loaded: number) => patch(id, { loaded });
          const r =
            file.size > RESUMABLE_THRESHOLD
              ? await uploadResumable(target, file, {
                  signal: controller.signal,
                  onProgress,
                  onPhase,
                  pause,
                })
              : await uploadFile(target, file, onProgress, controller.signal);
          patch(id, {
            status: 'done',
            loaded: file.size,
            phase: undefined,
            note: r.unchanged
              ? t('uploadUnchanged')
              : r.node.version && r.node.version > 1
                ? t('uploadNewVersion', { n: r.node.version })
                : t('uploadDone'),
          });
        } catch (e) {
          patch(id, { status: 'error', phase: undefined, note: err(e) });
        } finally {
          if (slotReleased) running.current++; // the pump wrapper decrements once when this job ends
        }
        settled(onSettled);
      });
    }
    pump();
  };

  const active = items.some((i) => i.status === 'queued' || i.status === 'uploading');
  const phaseText = (i: Item) =>
    i.phase === 'processing'
      ? t('uploadProcessing')
      : i.phase === 'paused'
        ? t('uploadPaused', { done: formatSize(i.loaded), total: formatSize(i.size) })
        : i.phase === 'retrying'
        ? t('uploadRetrying')
        : i.phase === 'resumed'
          ? t('uploadResumed')
          : `${formatSize(i.loaded)} / ${formatSize(i.size)}`;

  return (
    <Ctx.Provider value={enqueue}>
      {children}
      {items.length > 0 && (
        <section className="upload-panel" aria-label={t('uploads')}>
          <header>
            <strong>{t('uploads')}</strong>
            {!active && (
              <button type="button" className="link" onClick={() => setItems([])}>
                {t('dismiss')}
              </button>
            )}
          </header>
          <ul>
            {items.map((i) => (
              <li key={i.id} className={i.status}>
                <div className="row">
                  <span className="name" title={i.label}>
                    {i.label}
                  </span>
                  {i.status === 'uploading' && i.pause && i.phase !== 'processing' && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={i.phase === 'paused' ? t('resumeUpload') : t('pauseUpload')}
                      title={i.phase === 'paused' ? t('resumeUpload') : t('pauseUpload')}
                      onClick={() => {
                        if (i.pause!.paused) {
                          i.pause!.resume();
                        } else {
                          i.pause!.pause();
                          patch(i.id, { phase: 'paused' }); // immediate feedback; the upload loop confirms it
                        }
                      }}
                    >
                      <Icon name={i.phase === 'paused' ? 'play' : 'pause'} size={14} />
                    </button>
                  )}
                  {(i.status === 'queued' || i.status === 'uploading') && (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={t('cancelUpload')}
                      title={t('cancelUpload')}
                      onClick={() => i.controller.abort()}
                    >
                      <Icon name="x" size={14} />
                    </button>
                  )}
                  {i.status === 'done' && <Icon name="check" size={16} />}
                </div>
                {i.status === 'uploading' || i.status === 'queued' ? (
                  <>
                    {/* no value = indeterminate while the server is hashing / storing the file */}
                    <progress
                      max={i.size || 1}
                      {...(i.phase === 'processing' ? {} : { value: i.loaded })}
                      aria-label={i.label}
                    />
                    {i.status === 'uploading' && <small className={i.phase === 'retrying' ? 'warn' : ''}>{phaseText(i)}</small>}
                  </>
                ) : (
                  <small className={i.status === 'error' ? 'err' : ''}>
                    {i.note} · {formatSize(i.size)}
                  </small>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </Ctx.Provider>
  );
}
