import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Small private settings files (`KEY=value` lines, owner-only, like core's ~/.fs-smtp). The admin page writes them; the page itself
 * can never read a value back, so a secret typed once is not shown again.
 */

/** Only the owner may read it. Returns undefined when the file does not exist; throws when others could read it. */
export function readPrivateFile(path: string, keys: readonly string[]): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined;
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  if (process.platform !== 'win32') {
    if ((st.mode & 0o077) !== 0) throw new Error(`${path} can be read by other users (mode ${(st.mode & 0o777).toString(8)}); run: chmod 600 ${path}`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${path} is not owned by the user running the server`);
  }
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!keys.includes(key)) continue;
    out[key] = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** A value that fits on one line and cannot smuggle in another setting. */
export const isLineSafe = (v: string): boolean => !/[\u0000-\u001f\u007f]/.test(v);

/** Write the whole file: temp file created 0600, then renamed over the old one (nobody ever sees a half-written or world-readable file). */
export function writePrivateFile(path: string, entries: Record<string, string>, header: string): void {
  for (const [k, v] of Object.entries(entries)) if (!isLineSafe(v)) throw new Error(`${k}: control characters are not allowed`);
  // Always quoted: the reader strips one pair of outer quotes, so a value that itself starts or ends with a quote survives.
  const body = `${header.split('\n').map((l) => `# ${l}`).join('\n')}\n${Object.entries(entries).map(([k, v]) => `${k}="${v}"`).join('\n')}\n`;
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw err;
  }
}

export function removePrivateFile(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}

/**
 * Change some keys and keep the rest: `null` removes a key. Empty result removes the file. Other keys are carried over without the
 * caller (or the browser) ever seeing them.
 */
export function patchPrivateFile(path: string, keys: readonly string[], changes: Record<string, string | null>, header: string): void {
  const next = { ...(readPrivateFile(path, keys) ?? {}) };
  for (const [k, v] of Object.entries(changes)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  if (Object.keys(next).length === 0) removePrivateFile(path);
  else writePrivateFile(path, next, header);
}
