import { describe, expect, it } from 'vitest';
import { decodeText, editorFor, imageTypeFor, MAX_TEXT_EDIT_BYTES } from './editors';

const f = (name: string, mime: string | null = null, size = 10) => ({ type: 'file' as const, name, mime, size });

describe('editorFor', () => {
  it('opens text-like files by extension or mime', () => {
    expect(editorFor(f('a.md'))).toBe('text');
    expect(editorFor(f('A.JSON'))).toBe('text');
    expect(editorFor(f('Dockerfile'))).toBe('text');
    expect(editorFor(f('weird', 'text/plain'))).toBe('text');
    expect(editorFor(f('x', 'application/json'))).toBe('text');
  });
  it('refuses binaries, folders and oversized files', () => {
    expect(editorFor(f('a.png', 'image/png'))).toBeNull();
    expect(editorFor(f('a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))).toBeNull();
    expect(editorFor({ type: 'folder', name: 'a.txt', mime: null, size: null })).toBeNull();
    expect(editorFor(f('big.txt', 'text/plain', MAX_TEXT_EDIT_BYTES + 1))).toBeNull();
  });
});

describe('editorFor with the office editor enabled', () => {
  const features = { office: { edit: ['docx', 'xlsx', 'pptx', 'odt'], view: ['doc', 'pdf'] } };
  it('routes office formats to the office editor, only when the server offers it', () => {
    expect(editorFor(f('a.docx', null, 50_000_000), features)).toBe('office'); // textarea size limit does not apply
    expect(editorFor(f('Old.DOC'), features)).toBe('office');
    expect(editorFor(f('a.pdf'), features)).toBe('office');
    expect(editorFor(f('a.docx'))).toBeNull(); // OnlyOffice not configured
    expect(editorFor(f('a.docx'), {})).toBeNull();
  });
  it('keeps text files on the built-in editor and still ignores unrelated binaries', () => {
    expect(editorFor(f('notes.md'), features)).toBe('text');
    expect(editorFor(f('a.png', 'image/png'), features)).toBeNull();
    expect(editorFor({ type: 'folder', name: 'x.docx', mime: null, size: null }, features)).toBeNull();
  });
});

describe('decodeText', () => {
  const buf = (b: number[]) => new Uint8Array(b).buffer;
  it('decodes UTF-8 including CJK', () => {
    expect(decodeText(new TextEncoder().encode('你好 ✓').buffer as ArrayBuffer)).toBe('你好 ✓');
  });
  it('rejects invalid UTF-8 and NUL bytes (binary)', () => {
    expect(decodeText(buf([0xff, 0xfe, 0x00]))).toBeNull();
    expect(decodeText(buf([0x61, 0x00, 0x62]))).toBeNull();
  });
});

describe('imageTypeFor', () => {
  it('previews raster images by extension, not svg or oversized files', () => {
    expect(imageTypeFor(f('a.PNG'))).toBe('image/png');
    expect(imageTypeFor(f('b.jpeg'))).toBe('image/jpeg');
    expect(imageTypeFor(f('c.svg'))).toBeNull();
    expect(imageTypeFor(f('d.txt'))).toBeNull();
    expect(imageTypeFor(f('e.png', null, 60 * 1024 * 1024))).toBeNull();
    expect(imageTypeFor({ type: 'folder', name: 'x.png', size: null } as never)).toBeNull();
  });
});
