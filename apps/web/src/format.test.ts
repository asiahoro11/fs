import { beforeEach, describe, expect, it } from 'vitest';
import { fileKind, formatRecent } from './format';

beforeEach(() => {
  // the tests run without a browser page; formatRecent only reads the language
  (globalThis as { document?: unknown }).document = { documentElement: { lang: 'en' } };
});

describe('fileKind', () => {
  it('sorts names by extension, any case', () => {
    expect(fileKind('Budget.XLSX')).toBe('sheet');
    expect(fileKind('a.docx')).toBe('doc');
    expect(fileKind('deck.pptx')).toBe('slide');
    expect(fileKind('p.JPG')).toBe('image');
    expect(fileKind('notes.txt')).toBe('text');
    expect(fileKind('archive.zip')).toBe('file');
    expect(fileKind('Makefile')).toBe('file');
  });
});

describe('formatRecent', () => {
  const now = new Date(2026, 11, 18, 15, 0).getTime();
  it('says today with the time, and yesterday without it', () => {
    expect(formatRecent(new Date(2026, 11, 18, 9, 5).getTime(), now)).toMatch(/^today .*9:05/i);
    expect(formatRecent(new Date(2026, 11, 17, 23, 59).getTime(), now)).toBe('yesterday');
  });
  it('shows month and day in the same year, and the year otherwise', () => {
    expect(formatRecent(new Date(2026, 5, 3).getTime(), now)).not.toMatch(/2026/);
    expect(formatRecent(new Date(2025, 5, 3).getTime(), now)).toMatch(/2025/);
  });
});
