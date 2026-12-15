export interface Dropped {
  files: Array<{ file: File; dir: string[] }>;
  /** Every directory encountered (including empty ones), as path segments. */
  dirs: string[][];
}

const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

const readBatch = (reader: FileSystemDirectoryReader) =>
  new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject));

async function walk(dir: FileSystemDirectoryEntry, path: string[], out: Dropped): Promise<void> {
  out.dirs.push(path);
  const reader = dir.createReader();
  // readEntries returns results in batches (~100); keep reading until it yields an empty batch.
  for (let batch = await readBatch(reader); batch.length; batch = await readBatch(reader)) {
    for (const child of batch) {
      if (JUNK.has(child.name)) continue;
      if (child.isDirectory) await walk(child as FileSystemDirectoryEntry, [...path, child.name], out);
      else out.files.push({ file: await fileOf(child as FileSystemFileEntry), dir: path });
    }
  }
}

/**
 * Collect files and folders from a drop event. The DataTransfer is only valid synchronously
 * during the event, so entries/files are grabbed first and walked afterwards.
 */
export function collectDropped(dt: DataTransfer): Promise<Dropped> {
  const items = [...dt.items]
    .filter((i) => i.kind === 'file')
    .map((i) => ({ entry: i.webkitGetAsEntry?.() ?? null, file: i.getAsFile() }));
  return (async () => {
    const out: Dropped = { files: [], dirs: [] };
    for (const { entry, file } of items) {
      if (entry?.isDirectory) await walk(entry as FileSystemDirectoryEntry, [entry.name], out);
      else if (file && !JUNK.has(file.name)) out.files.push({ file, dir: [] });
    }
    return out;
  })();
}

/** Files from <input type=file webkitdirectory>: the folder structure is in webkitRelativePath. */
export function fromFolderInput(list: FileList | null): Dropped {
  const out: Dropped = { files: [], dirs: [] };
  for (const file of list ?? []) {
    if (JUNK.has(file.name)) continue;
    out.files.push({ file, dir: file.webkitRelativePath.split('/').slice(0, -1) });
  }
  return out;
}
