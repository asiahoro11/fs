/** Where "Check for updates" looks until an administrator changes it (Admin > Updates). The community edition points at the public releases. */
export const DEFAULT_UPDATE_URL = 'https://github.com/asiahoro11/fs/releases/latest/download/latest.json';

/**
 * Publishers whose signature an update package must carry (Ed25519 public keys, base64 of the 32 raw bytes).
 * An administrator who points the check at their own server adds that server's key in the same page.
 */
export const BUILT_IN_UPDATE_KEYS: readonly string[] = ['/xvfOqTx4ftpVUTWdfQJWR5tACk2s1gJ2wuEXKWCKwI='];
