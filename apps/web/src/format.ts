export function formatSize(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatDate(ms: number, withTime = true): string {
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    dateStyle: 'medium',
    ...(withTime ? { timeStyle: 'short' } : {}),
  }).format(new Date(ms));
}

/** Short form for lists: "today 12:37", "yesterday", "Dec 15", and the full date from another year. The full text belongs in a tooltip. */
export function formatRecent(ms: number, now = Date.now()): string {
  const lang = document.documentElement.lang || undefined;
  const d = new Date(ms);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date(now)) - midnight(d)) / 86400000);
  const time = new Intl.DateTimeFormat(lang, { timeStyle: 'short' }).format(d);
  if (days === 0 || days === 1) {
    const word = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-days, 'day');
    return days === 0 ? `${word} ${time}` : word;
  }
  if (d.getFullYear() === new Date(now).getFullYear()) return new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric' }).format(d);
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(d);
}

/** What kind of file a name looks like, to colour its icon. */
export type FileKind = 'doc' | 'sheet' | 'slide' | 'image' | 'text' | 'file';
export function fileKind(name: string): FileKind {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return 'doc';
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext)) return 'sheet';
  if (['ppt', 'pptx', 'odp'].includes(ext)) return 'slide';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic'].includes(ext)) return 'image';
  if (['txt', 'md', 'log', 'json', 'xml', 'yml', 'yaml'].includes(ext)) return 'text';
  return 'file';
}
