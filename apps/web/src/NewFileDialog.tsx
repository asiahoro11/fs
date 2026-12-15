import { useState } from 'react';
import { api, type BlankKind, type NodeDto } from './api';
import { editorFor } from './editors';
import { useFeatures } from './features';
import { useT, type Key } from './i18n';
import { navigate } from './router';
import { Modal } from './ui';

const KINDS: { kind: BlankKind; label: Key; untitled: Key }[] = [
  { kind: 'docx', label: 'newFileWord', untitled: 'untitledDoc' },
  { kind: 'xlsx', label: 'newFileExcel', untitled: 'untitledSheet' },
  { kind: 'pptx', label: 'newFilePowerPoint', untitled: 'untitledSlides' },
  { kind: 'txt', label: 'newFileText', untitled: 'untitledText' },
];

/** "New file": an empty Word, Excel or PowerPoint document or text file, opened in the editor when there is one for it. */
export function NewFileDialog({ parentId, onClose, onCreated }: { parentId: string; onClose: () => void; onCreated: (n: NodeDto) => void }) {
  const { t, err } = useT();
  const features = useFeatures();
  const [kind, setKind] = useState<BlankKind>('docx');
  const [name, setName] = useState(t('untitledDoc'));
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pick = (k: (typeof KINDS)[number]) => {
    setKind(k.kind);
    if (!touched) setName(t(k.untitled)); // keep a name the person typed
  };
  return (
    <Modal title={t('newFile')} onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const { node } = await api.createBlankFile(parentId, name.trim(), kind);
            onClose();
            if (editorFor(node, features)) navigate(`/edit/${node.id}`);
            else onCreated(node);
          } catch (ex) {
            setError(err(ex));
            setBusy(false);
          }
        }}
      >
        <fieldset className="newfile-kinds">
          <legend>{t('newFileKind')}</legend>
          {KINDS.map((k) => (
            <label key={k.kind} className={kind === k.kind ? 'on' : ''}>
              <input type="radio" name="kind" checked={kind === k.kind} onChange={() => pick(k)} />
              <span className={`newfile-badge ${k.kind}`} aria-hidden="true">
                {k.kind === 'txt' ? 'TXT' : k.kind.slice(0, 1).toUpperCase()}
              </span>
              <span>{t(k.label)}</span>
            </label>
          ))}
        </fieldset>
        <label className="field">
          <span>{t('name')}</span>
          <span className="newfile-name">
            <input
              autoFocus
              data-autofocus
              value={name}
              onChange={(e) => (setName(e.target.value), setTouched(true))}
              onFocus={(e) => e.currentTarget.select()}
              maxLength={250}
              required
            />
            <span className="muted">.{kind}</span>
          </span>
        </label>
        <p className="form-error" role="alert">
          {error}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            {t('cancel')}
          </button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            {t('create')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
