import { useState } from 'react';
import { api, type NodeDto } from './api';
import { useT } from './i18n';
import { useToast } from './ui';

export interface PickedFolder {
  id: string;
  path: string;
}

/** Pick any of the person's own folders (any depth): shows the choice and a small browser to change it. */
export function FolderPicker({ value, onChange }: { value: PickedFolder | null; onChange: (f: PickedFolder) => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const [view, setView] = useState<{ stack: Array<{ id: string; name: string }>; items: NodeDto[] } | null>(null);

  const open = async (stack: Array<{ id: string; name: string }>) => {
    try {
      const r = await api.children(stack[stack.length - 1]!.id);
      setView({ stack, items: r.children.filter((n) => n.type === 'folder') });
    } catch (e) {
      toast(err(e), 'error');
    }
  };
  const pathOf = (stack: Array<{ name: string }>) => '/' + stack.slice(1).map((c) => c.name).join('/');

  return (
    <div className="fpick">
      <div>
        {value ? <span className="mono">{value.path}</span> : <span className="muted">{t('agNotChosen')}</span>}{' '}
        <button type="button" onClick={() => void api.me().then((r) => open([{ id: r.user.rootId, name: t('myFiles') }])).catch((e) => toast(err(e), 'error'))}>
          {value ? t('agChange') : t('agChoose')}
        </button>
      </div>
      {view && (
        <div className="fpick-box">
          <div className="crumbs">
            {view.stack.map((c, i) => (
              <span key={c.id}>
                {i > 0 && ' › '}
                <button type="button" onClick={() => void open(view.stack.slice(0, i + 1))}>{c.name}</button>
              </span>
            ))}
          </div>
          {view.items.length === 0 ? (
            <p className="muted small">{t('agNoSubfolders')}</p>
          ) : (
            <ul className="fpick-list">
              {view.items.map((n) => (
                <li key={n.id}>
                  <button type="button" onClick={() => void open([...view.stack, { id: n.id, name: n.name }])}>📁 {n.name}</button>
                </li>
              ))}
            </ul>
          )}
          <div className="actions left">
            <button
              type="button"
              className="primary"
              onClick={() => {
                onChange({ id: view.stack[view.stack.length - 1]!.id, path: pathOf(view.stack) });
                setView(null);
              }}
            >
              {t('agPick', { name: view.stack[view.stack.length - 1]!.name })}
            </button>
            <button type="button" onClick={() => setView(null)}>{t('cancel')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
