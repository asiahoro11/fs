import { useEffect, useState } from 'react';
import { api, type NodeDto } from './api';
import { TextEditorView } from './TextEditor';
import { editorFor } from './editors';
import { useFeatures } from './features';
import { useT } from './i18n';
import { navigate } from './router';
import { Icon } from './ui';
import { OfficeEditor } from './OfficeEditor';

/** /edit/:id — picks the right editor for the file: built-in text editor, or the office editor. */
export function EditorView({ id }: { id: string }) {
  const { t, err } = useT();
  const features = useFeatures();
  const [node, setNode] = useState<NodeDto | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    api
      .node(id)
      .then((r) => setNode(r.node))
      .catch((e) => setProblem(err(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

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
  if (!node) return <p className="muted pad">{t('loading')}</p>;
  // `features` may still be empty on a direct page load for a moment: until /api/me answers, wait for it.
  const kind = editorFor(node, features);
  if (kind === 'office') return <OfficeEditor node={node} />;
  return <TextEditorView id={id} />;
}
