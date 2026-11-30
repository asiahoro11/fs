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
