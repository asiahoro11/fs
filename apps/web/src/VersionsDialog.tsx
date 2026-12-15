import { useCallback, useEffect, useState } from 'react';
import { api, downloadNode, type NodeDto, type VersionDto } from './api';
import { formatDate, formatSize } from './format';
import { useT } from './i18n';
import { ConfirmDialog, IconButton, Modal, useToast } from './ui';

export function VersionsDialog({ node, onClose, onChanged }: { node: NodeDto; onClose: () => void; onChanged: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const [versions, setVersions] = useState<VersionDto[] | null>(null);
  const [confirm, setConfirm] = useState<VersionDto | null>(null);
  const canWrite = node.role === 'editor' || node.role === 'owner';

  const load = useCallback(async () => {
    try {
      setVersions((await api.versions(node.id)).versions);
    } catch (e) {
      toast(err(e), 'error');
      onClose();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <Modal title={t('versionsOf', { name: node.name })} onClose={onClose} wide>
        {!versions ? (
          <p className="muted">{t('loading')}</p>
        ) : (
          <ol className="versions">
            {versions.map((v) => (
              <li key={v.version} className={v.current ? 'current' : undefined}>
                <div className="v-main">
                  <span className="v-no">v{v.version}</span>
                  {v.current && <span className="badge">{t('current')}</span>}
                  {v.restoredFrom !== null && <span className="badge soft">{t('restoredFromV', { n: v.restoredFrom })}</span>}
                </div>
                <div className="v-meta">
                  {formatDate(v.createdAt)} · {formatSize(v.size)} · {t('by', { name: v.createdByName })}
                  {v.comment && v.restoredFrom === null ? ` · ${v.comment}` : ''}
                </div>
                <div className="v-actions">
                  <IconButton
                    icon="download"
                    label={`${t('download')} v${v.version}`}
                    onClick={() => downloadNode(node.id, v.version).catch((e) => toast(err(e), 'error'))}
                  />
                  {canWrite && !v.current && (
                    <button type="button" onClick={() => setConfirm(v)}>
                      {t('restoreThisVersion')}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </Modal>
      {confirm && (
        <ConfirmDialog
          title={t('restoreConfirmTitle', { n: confirm.version })}
          message={t('restoreConfirmBody', { n: confirm.version })}
          confirmLabel={t('restoreThisVersion')}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            try {
              await api.rollback(node.id, confirm.version);
              toast(t('versionRestored', { n: confirm.version }));
              onChanged();
              await load();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
    </>
  );
}
