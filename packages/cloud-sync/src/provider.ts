import type { Readable } from 'node:stream';

export interface RemoteItem {
  id: string;
  name: string;
  type: 'file' | 'folder';
  /** Changes whenever the content changes (a checksum or version tag). null for folders. */
  rev: string | null;
}

/** What the sync engine needs from a cloud drive. Google Drive and Microsoft Graph each implement it. */
export interface CloudProvider {
  /** Direct children of a folder, not trashed. Items the provider cannot hold as plain files (e.g. Google Docs) are left out. */
  list(folderId: string): Promise<RemoteItem[]>;
  download(id: string): Promise<Readable>;
  /** Create a file, or replace the content of `existingId`. */
  upload(parentId: string, name: string, body: Readable, mime: string, existingId?: string): Promise<RemoteItem>;
  mkdir(parentId: string, name: string): Promise<RemoteItem>;
  /** To the provider's own trash, so it can be undone there. */
  trash(id: string): Promise<void>;
}
