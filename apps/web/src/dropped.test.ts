import { describe, expect, it } from 'vitest';
import { collectDropped } from './dropped';

// Minimal fakes of the (non-constructible) FileSystem Entries API.
const fileEntry = (name: string, content = 'x') =>
  ({
    isFile: true,
    isDirectory: false,
    name,
    file: (ok: (f: File) => void) => ok(new File([content], name)),
  }) as unknown as FileSystemEntry;

/** `batch` mimics browsers returning directory contents in chunks (Chrome: 100 at a time). */
const dirEntry = (name: string, children: FileSystemEntry[], batch = 2) =>
  ({
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let i = 0;
      return {
        readEntries: (ok: (e: FileSystemEntry[]) => void) => {
          const out = children.slice(i, i + batch);
          i += batch;
          ok(out);
        },
      };
    },
  }) as unknown as FileSystemEntry;

const dropOf = (...entries: Array<FileSystemEntry | File>) =>
  ({
    items: entries.map((e) => ({
      kind: 'file',
      webkitGetAsEntry: () => (e instanceof File ? null : e),
      getAsFile: () => (e instanceof File ? e : null),
    })),
  }) as unknown as DataTransfer;

describe('collectDropped', () => {
  it('reads every batch of a directory, not just the first', async () => {
    const kids = ['1', '2', '3', '4', '5'].map((n) => fileEntry(`f${n}.txt`));
    const r = await collectDropped(dropOf(dirEntry('docs', kids, 2)));
    expect(r.files.map((f) => f.file.name).sort()).toEqual(['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt']);
    expect(r.files.every((f) => f.dir.join('/') === 'docs')).toBe(true);
  });

  it('keeps nested structure and records empty directories', async () => {
    const tree = dirEntry('proj', [
      fileEntry('a.txt'),
      dirEntry('src', [fileEntry('b.txt'), dirEntry('deep', [fileEntry('c.txt')])]),
      dirEntry('empty', []),
    ]);
    const r = await collectDropped(dropOf(tree));
    expect(r.files.map((f) => [...f.dir, f.file.name].join('/')).sort()).toEqual([
      'proj/a.txt',
      'proj/src/b.txt',
      'proj/src/deep/c.txt',
    ]);
    expect(r.dirs.map((d) => d.join('/')).sort()).toEqual(['proj', 'proj/empty', 'proj/src', 'proj/src/deep']);
  });

  it('skips OS junk files and accepts plain files mixed with folders', async () => {
    const plain = new File(['p'], 'plain.txt');
    const r = await collectDropped(dropOf(plain, new File(['j'], '.DS_Store'), dirEntry('d', [fileEntry('Thumbs.db'), fileEntry('ok.txt')])));
    expect(r.files.map((f) => [...f.dir, f.file.name].join('/')).sort()).toEqual(['d/ok.txt', 'plain.txt']);
  });

  it('does not touch the DataTransfer after the first tick (it is invalidated once the event ends)', async () => {
    const dt = dropOf(dirEntry('d', [fileEntry('a.txt')]));
    const promise = collectDropped(dt);
    (dt as unknown as { items: unknown[] }).items = []; // browsers empty it when the event handler returns
    const r = await promise;
    expect(r.files).toHaveLength(1);
  });
});
