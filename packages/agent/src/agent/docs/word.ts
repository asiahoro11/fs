import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx';
import { parseMarkdown, type Run } from './markdown';

const runs = (rs: Run[], extra: { bold?: boolean } = {}) => rs.map((r) => new TextRun({ text: r.text, bold: r.bold || extra.bold, italics: r.italic }));
const HEAD = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3] as const;

/** A .docx from Markdown. Calibri for Latin text and Microsoft JhengHei for Chinese: Word substitutes on machines without them. */
export async function markdownToDocx(markdown: string, title: string): Promise<Buffer> {
  const children: Array<Paragraph | Table> = [];
  for (const b of parseMarkdown(markdown)) {
    if (b.t === 'h') children.push(new Paragraph({ heading: HEAD[b.level - 1]!, spacing: { before: 240, after: 120 }, children: runs(b.runs) }));
    else if (b.t === 'p') children.push(new Paragraph({ spacing: { after: 120 }, children: runs(b.runs) }));
    else if (b.t === 'li') {
      children.push(
        b.ordered
          ? new Paragraph({ indent: { left: 540, hanging: 360 }, spacing: { after: 60 }, children: [new TextRun(`${b.n}.\t`), ...runs(b.runs)], tabStops: [{ type: 'left', position: 540 }] })
          : new Paragraph({ bullet: { level: 0 }, spacing: { after: 60 }, children: runs(b.runs) }),
      );
    } else {
      const cols = Math.max(...b.rows.map((r) => r.length));
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: b.rows.map(
            (row, i) =>
              new TableRow({
                tableHeader: i === 0,
                children: Array.from({ length: cols }, (_, c) => new TableCell({ children: [new Paragraph({ children: runs(row[c] ?? [{ text: '' }], { bold: i === 0 }) })] })),
              }),
          ),
        }),
        new Paragraph({ children: [] }),
      );
    }
  }
  const doc = new Document({
    title,
    creator: 'File assistant',
    styles: { default: { document: { run: { font: { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'Microsoft JhengHei' }, size: 22 } } } },
    sections: [{ properties: {}, children: children.length ? children : [new Paragraph({ alignment: AlignmentType.LEFT, children: [] })] }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}
