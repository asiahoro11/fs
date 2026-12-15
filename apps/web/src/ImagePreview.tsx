import { useEffect, useState } from 'react';
import { imageTypeFor } from './editors';
import { useT } from './i18n';
import { Modal } from './ui';
import type { NodeDto } from './api';

/** Lightbox for a raster image. `load` fetches the bytes (authenticated, or through a public link). */
export function ImagePreview({ node, load, onClose }: { node: NodeDto; load: () => Promise<Blob>; onClose: () => void }) {
  const { t, err } = useT();
  const [src, setSrc] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    load()
      .then((b) => {
        if (cancelled) return;
        // Re-type the blob from the extension: the server sends downloads as attachments with a generic type.
        url = URL.createObjectURL(new Blob([b], { type: imageTypeFor(node) ?? 'application/octet-stream' }));
        setSrc(url);
      })
      .catch((e) => !cancelled && setProblem(err(e)));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id]);
  return (
    <Modal title={node.name} onClose={onClose} wide="xl">
      {problem ? (
        <p className="form-error" role="alert">{problem}</p>
      ) : !src ? (
        <p className="muted">{t('loading')}</p>
      ) : (
        <div className="image-preview">
          <img src={src} alt={node.name} onError={() => setProblem(t('previewFailed'))} />
        </div>
      )}
    </Modal>
  );
}
