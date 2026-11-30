import { useCallback, useEffect, useState } from 'react';
import { api, type RecoveryEntry } from './api';
import { formatDate, formatSize } from './format';
import { useT } from './i18n';
import { ConfirmDialog, useToast } from './ui';

const REASONS = ['quota_exceeded', 'forbidden', 'not_found', 'name_conflict', 'too_large'] as const;

/** Office edits the server is holding because they could not be saved as a version yet. */
export function RecoveryView({ onChanged }: { onChanged: () => void }) {
  const { t, err } = useT();
  const toast = useToast();
  const [entries, setEntries] = useState<RecoveryEntry[] | null>(null);
  const [discard, setDiscard] = useState<RecoveryEntry | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setEntries((await api.recovery()).entries);
    } catch (e) {
      toast(err(e), 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    document.title = `${t('recovery')} · ${t('appName')}`;
  }, [t]);

  const reasonText = (code: string) =>
    (REASONS as readonly string[]).includes(code) ? t(`recoveryReason_${code as (typeof REASONS)[number]}`) : t('recoveryReason_other');

  return (
    <div className="pane">
      <div className="toolbar">
        <h1>{t('recovery')}</h1>
      </div>
      <p className="muted pad groups-intro">{t('recoveryIntro')}</p>
      {!entries ? (
        <p className="muted pad">{t('loading')}</p>
      ) : entries.length === 0 ? (
        <p className="empty">{t('recoveryEmpty')}</p>
      ) : (
        <div className="table-scroll">
          <table className="files">
            <thead>
              <tr>
                <th scope="col">{t('colName')}</th>
                <th scope="col">{t('recoveryWhy')}</th>
                <th scope="col" className="col-size">
                  {t('colSize')}
                </th>
                <th scope="col" className="col-mod">
                  {t('recoverySaved')}
                </th>
                <th scope="col">
                  <span className="sr-only">{t('adminActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <th scope="row">{e.name}</th>
                  <td>{reasonText(e.reason)}</td>
                  <td className="col-size">{formatSize(e.size)}</td>
                  <td className="col-mod">{formatDate(e.createdAt)}</td>
                  <td className="row-actions always">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy === e.id}
                      onClick={async () => {
                        setBusy(e.id);
                        try {
                          await api.recoveryRetry(e.id);
                          toast(t('recoverySavedOk'));
                          await load();
                          onChanged();
                        } catch (ex) {
                          toast(err(ex), 'error');
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      {t('recoveryRetry')}
                    </button>
                    <button type="button" onClick={() => api.recoveryDownload(e.id, e.name).catch((ex) => toast(err(ex), 'error'))}>
                      {t('download')}
                    </button>
                    <button type="button" className="danger-text" onClick={() => setDiscard(e)}>
                      {t('recoveryDiscard')}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {discard && (
        <ConfirmDialog
          title={t('recoveryDiscardTitle', { name: discard.name })}
          message={t('recoveryDiscardBody')}
          confirmLabel={t('recoveryDiscard')}
          danger
          onClose={() => setDiscard(null)}
          onConfirm={async () => {
            try {
              await api.recoveryDiscard(discard.id);
              await load();
              onChanged();
            } catch (e) {
              toast(err(e), 'error');
            }
          }}
        />
      )}
    </div>
  );
}
