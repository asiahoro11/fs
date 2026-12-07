import { existsSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import { AppError } from '@fs/core';
import { parseMarkdown, type Run } from './markdown';

/** Where a font that has Chinese characters may be, besides the configured path (Linux first, then macOS). */
const FONT_CANDIDATES = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansTC[wght].ttf',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
];
export function findPdfFont(configured?: string, fallbacks: string[] = FONT_CANDIDATES): string | undefined {
  return [configured, ...fallbacks].find((p) => !!p && existsSync(p));
}

/**
 * A PDF from Markdown (A4). Chinese needs a font that has it: without one, plain Latin text still works (built-in Helvetica),
 * and anything else is refused with a message the person can act on, never printed as empty boxes.
 */
export async function markdownToPdf(markdown: string, title: string, fontPath?: string, fallbacks?: string[]): Promise<Buffer> {
  const font = findPdfFont(fontPath, fallbacks);
  if (!font && /[^\u0000-ÿ‐-•…€]/.test(markdown + title)) {
    throw new AppError(501, 'pdf_font_missing', 'A PDF with Chinese or other non-Latin text needs a font on the server (the administrator must install one, e.g. Noto Sans CJK, or set FS_PDF_FONT). A Word file can still be made.');
  }
  const doc = new PDFDocument({ size: 'A4', margins: { top: 56, bottom: 56, left: 56, right: 56 }, info: { Title: title, Creator: 'File assistant' }, bufferPages: false });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  if (font) doc.registerFont('body', font);
  const face = font ? 'body' : 'Helvetica';
  const width = doc.page.width - 112;

  /** Bold is drawn as fill plus a hairline stroke, so one font file is enough. */
  const write = (rs: Run[], size: number, opts: { indent?: number; bold?: boolean; gap?: number; width?: number; x?: number; y?: number } = {}) => {
    doc.font(face).fontSize(size);
    rs.forEach((r, i) => {
      const bold = r.bold || opts.bold;
      doc.lineWidth(0.35).fillColor('#111').strokeColor('#111');
      const o: PDFKit.Mixins.TextOptions = { continued: i < rs.length - 1, lineGap: 3, width: opts.width ?? width - (opts.indent ?? 0), fill: true, stroke: !!bold };
      if (i === 0 && opts.x !== undefined) doc.text(r.text || ' ', opts.x, opts.y, o);
      else if (i === 0 && opts.indent) doc.text(r.text || ' ', 56 + opts.indent, undefined, o);
      else doc.text(r.text || (rs.length === 1 ? ' ' : ''), o);
    });
    if (opts.gap) doc.moveDown(opts.gap / size);
    doc.x = 56;
  };
  const plain = (rs: Run[]) => rs.map((r) => r.text).join('');

  doc.font(face);
  for (const b of parseMarkdown(markdown)) {
    if (doc.y > doc.page.height - 100 && b.t === 'h') doc.addPage();
    if (b.t === 'h') write(b.runs, [20, 16, 13][b.level - 1]!, { bold: true, gap: 6 });
    else if (b.t === 'p') write(b.runs, 11, { gap: 6 });
    else if (b.t === 'li') {
      const mark = b.ordered ? `${b.n}.` : '•';
      const y = doc.y;
      doc.font(face).fontSize(11).fillColor('#111').text(mark, 56 + 4, y, { width: 18, lineBreak: false });
      write(b.runs, 11, { x: 56 + 24, y, width: width - 24, gap: 3 });
    } else {
      const cols = Math.max(...b.rows.map((r) => r.length));
      const cw = width / cols;
      for (const [ri, row] of b.rows.entries()) {
        doc.font(face).fontSize(10);
        const h = Math.max(...Array.from({ length: cols }, (_, c) => doc.heightOfString(plain(row[c] ?? []) || ' ', { width: cw - 8 }))) + 8;
        if (doc.y + h > doc.page.height - 56) doc.addPage();
        const y = doc.y;
        for (let c = 0; c < cols; c++) {
          doc.lineWidth(0.5).strokeColor('#999');
          if (ri === 0) doc.rect(56 + c * cw, y, cw, h).fillAndStroke('#eeeeee', '#999');
          else doc.rect(56 + c * cw, y, cw, h).stroke();
          doc.fillColor('#111').font(face).fontSize(10).text(plain(row[c] ?? []), 56 + c * cw + 4, y + 4, { width: cw - 8, ...(ri === 0 ? { fill: true, stroke: true, lineWidth: 0.3 } : {}) });
        }
        doc.x = 56;
        doc.y = y + h;
      }
      doc.moveDown(0.6);
    }
  }
  doc.end();
  return done;
}
