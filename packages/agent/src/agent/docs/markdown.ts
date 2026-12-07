/** The small Markdown the assistant writes documents in: headings, paragraphs, lists, tables, **bold**, *italic*. Nothing else is interpreted. */
export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
}
export type Block =
  | { t: 'h'; level: 1 | 2 | 3; runs: Run[] }
  | { t: 'p'; runs: Run[] }
  | { t: 'li'; ordered: boolean; n: number; runs: Run[] }
  | { t: 'table'; rows: Run[][][] };

export function inline(s: string): Run[] {
  const out: Run[] = [];
  const re = /\*\*(.+?)\*\*|__(.+?)__|\*(.+?)\*|`(.+?)`/g;
  let last = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    if (m[1] ?? m[2]) out.push({ text: (m[1] ?? m[2])!, bold: true });
    else if (m[3]) out.push({ text: m[3], italic: true });
    else out.push({ text: m[4]! });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last) });
  return out.length ? out : [{ text: '' }];
}

export function parseMarkdown(src: string): Block[] {
  const blocks: Block[] = [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let table: string[][] | null = null;
  const flush = () => {
    if (table) blocks.push({ t: 'table', rows: table.map((r) => r.map(inline)) });
    table = null;
  };
  let listN = 0;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // the |---|---| line
      (table ??= []).push(cells);
      continue;
    }
    flush();
    if (!line.trim() || /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line) || /^\s*```/.test(line)) {
      listN = 0;
      continue;
    }
    let m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      blocks.push({ t: 'h', level: Math.min(m[1]!.length, 3) as 1 | 2 | 3, runs: inline(m[2]!) });
      listN = 0;
      continue;
    }
    if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
      blocks.push({ t: 'li', ordered: false, n: 0, runs: inline(m[1]!) });
      continue;
    }
    if ((m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) {
      blocks.push({ t: 'li', ordered: true, n: ++listN, runs: inline(m[2]!) });
      continue;
    }
    listN = 0;
    blocks.push({ t: 'p', runs: inline(line.trim()) });
  }
  flush();
  return blocks;
}
