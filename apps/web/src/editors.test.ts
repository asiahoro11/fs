import { describe, expect, it } from 'vitest';
import { decodeText, editorFor, MAX_TEXT_EDIT_BYTES } from './editors';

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
