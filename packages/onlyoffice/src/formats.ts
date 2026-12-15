export type OfficeKind = 'word' | 'cell' | 'slide' | 'pdf';

/**
 * What the integration opens. `edit` = may be edited in place (formats Document Server saves back
 * natively); the others open read-only, because saving them would need a conversion that changes the
 * file's format. Plain text / CSV are deliberately absent: the built-in editor handles those.
 */
const FORMATS: Record<string, { kind: OfficeKind; edit: boolean }> = {
  docx: { kind: 'word', edit: true },
  odt: { kind: 'word', edit: true },
  doc: { kind: 'word', edit: false },
  rtf: { kind: 'word', edit: false },
  xlsx: { kind: 'cell', edit: true },
  ods: { kind: 'cell', edit: true },
  xls: { kind: 'cell', edit: false },
  pptx: { kind: 'slide', edit: true },
  odp: { kind: 'slide', edit: true },
  ppt: { kind: 'slide', edit: false },
  pdf: { kind: 'pdf', edit: false },
};

export const extensionOf = (name: string): string => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

export function officeFormat(name: string): { ext: string; kind: OfficeKind; edit: boolean } | null {
  const ext = extensionOf(name);
  const f = FORMATS[ext];
  return f ? { ext, ...f } : null;
}

export const OFFICE_EDIT_EXTENSIONS = Object.keys(FORMATS).filter((e) => FORMATS[e]!.edit);
export const OFFICE_VIEW_EXTENSIONS = Object.keys(FORMATS).filter((e) => !FORMATS[e]!.edit);
