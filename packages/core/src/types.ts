export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  is_admin: number;
  created_at: number;
  disabled_at: number | null;
}

export interface NodeRow {
  id: string;
  parent_id: string | null;
  name: string;
  type: 'file' | 'folder';
  owner_id: string;
  current_version_id: string | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface VersionRow {
  id: string;
  node_id: string;
  version_no: number;
  blob_hash: string;
  size: number;
  mime: string;
  created_by: string;
  created_at: number;
  comment: string | null;
  restored_from: number | null;
}

/** The authenticated user as seen by services and HTTP handlers. */
export interface User {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  rootId: string;
}
