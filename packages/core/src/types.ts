export interface UserRow {
  id: string;
  email: string;
  /** Optional sign-in ID; null until one is chosen. Never contains '@'. */
  username: string | null;
  name: string;
  password_hash: string;
  is_admin: number;
  created_at: number;
  disabled_at: number | null;
  /** AES-GCM encrypted base32 secret; set while enrolling, `totp_enabled` says whether it is in force. */
  totp_secret: string | null;
  totp_enabled: number;
  /** Last accepted 30 s time step, so a code cannot be replayed. */
  totp_last_step: number | null;
  status: 'pending' | 'approved' | 'active';
  /** 1 = the temporary password set by an administrator must be replaced at the next (first) sign-in. */
  must_change_password: number;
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
  username: string | null;
  name: string;
  isAdmin: boolean;
  rootId: string;
  /** Two-step (TOTP) sign-in is on for this account. */
  twoFactor: boolean;
}
