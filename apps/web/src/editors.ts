import type { NodeDto } from './api';

/**
 * Which online editor (if any) can open a file. This is the ONE place that decides, so adding
 * another provider later (e.g. OnlyOffice for docx/xlsx/pptx, see docs/ONLYOFFICE.md) means
 * returning a new kind here and handling it where the editor is opened — nothing else changes.
 */
export type EditorKind = 'text' | 'office';

/** Optional capabilities the server advertises (GET /api/me). `office` is present when OnlyOffice is configured. */
export interface Features {
  office?: { edit: string[]; view: string[] };
  /** The AI agent is installed: people manage their agent access at /agent. */
  agent?: boolean;
  /** Cloud sync (Google Drive / OneDrive) is installed. */
  sync?: boolean;
  /** Administrator: connection settings for the chat apps and AI at /agent/admin. */
  agentAdmin?: boolean;
  /** Licence page is available (Admin > Advanced > License). */
  license?: boolean;
  /** Single sign-on is licensed: its settings page is shown. */
  sso?: boolean;
  /** Files can be mounted over WebDAV: people make WebDAV passwords in account security. */
  webdav?: boolean;
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico']);
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
};
/** Previews are decoded in the browser, so cap the size. SVG is deliberately not here (it stays a text file). */
export const MAX_IMAGE_PREVIEW_BYTES = 50 * 1024 * 1024;

function extOf(name: string): string {
  return name.includes('.') ? name.split('.').pop()!.toLowerCase() : name.toLowerCase();
}

/** The image type to show a file as, or null when it is not a previewable raster image. Decided by extension only. */
export function imageTypeFor(n: Pick<NodeDto, 'type' | 'name' | 'size'>): string | null {
  if (n.type !== 'file' || (n.size ?? 0) > MAX_IMAGE_PREVIEW_BYTES) return null;
  const ext = extOf(n.name);
  return IMAGE_EXT.has(ext) ? IMAGE_MIME[ext]! : null;
}

/** Larger files are not loaded into a textarea (the browser would struggle, and it is rarely intended). */
export const MAX_TEXT_EDIT_BYTES = 1024 * 1024;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'tex', 'rst', 'svg', 'gitignore', 'dockerfile',
]);
const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|toml|x-sh|javascript|x-httpd-php)$|image\/svg\+xml$)/;

export function editorFor(n: Pick<NodeDto, 'type' | 'name' | 'mime' | 'size'>, features: Features = {}): EditorKind | null {
  if (n.type !== 'file') return null;
  const ext = n.name.includes('.') ? n.name.split('.').pop()!.toLowerCase() : n.name.toLowerCase();
  // Office documents are binary: the size limit of the textarea does not apply (the server enforces its own).
  if (features.office && (features.office.edit.includes(ext) || features.office.view.includes(ext))) return 'office';
  if ((n.size ?? 0) > MAX_TEXT_EDIT_BYTES) return null;
  if (TEXT_EXT.has(ext) || (n.mime && TEXT_MIME.test(n.mime))) return 'text';
  return null;
}

/** Strict UTF-8 decode; null if the bytes are not valid text (so we never corrupt a binary file by saving it back). */
export function decodeText(bytes: ArrayBuffer): string | null {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return s.includes('\u0000') ? null : s;
  } catch {
    return null;
  }
}
