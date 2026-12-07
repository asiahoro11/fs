import { Readable } from 'node:stream';
import { MAX_STREAMED, pieces } from './chunks';
import type { CloudProvider, RemoteItem } from './provider';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
/** Full Drive access: syncing a folder that already exists needs more than the per-file `drive.file` scope. */
export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/drive';
const FOLDER = 'application/vnd.google-apps.folder';
const FIELDS = 'id,name,mimeType,md5Checksum';
/** A file is held in memory while it is uploaded; refuse anything larger than this rather than exhaust the server. */
const MAX_UPLOAD = 512 * 1024 * 1024;
const MULTIPART_LIMIT = 5 * 1024 * 1024;
/** A multiple of 256 KiB, as Drive requires. */
const CHUNK = 16 * 1024 * 1024;

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}
export interface GoogleCredentials {
  refreshToken: string;
}
type Fetch = typeof fetch;

export class GoogleApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The address to send the person to, to let this app use their Drive. `offline` + `consent` make Google return a refresh token. */
export function googleAuthUrl(c: GoogleClient, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
  });
  return `${GOOGLE_AUTH_URL}?${q}`;
}

async function tokenRequest(c: GoogleClient, params: Record<string, string>, f: Fetch): Promise<Record<string, unknown>> {
  const res = await f(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...params }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new GoogleApiError(res.status, `Google sign-in failed: ${String(json.error_description ?? json.error ?? res.status)}`);
  return json;
}

/** Trade the one-time code from the redirect for a long-lived refresh token. */
export async function exchangeGoogleCode(c: GoogleClient, redirectUri: string, code: string, f: Fetch = fetch): Promise<GoogleCredentials> {
  const t = await tokenRequest(c, { grant_type: 'authorization_code', code, redirect_uri: redirectUri }, f);
  if (typeof t.refresh_token !== 'string') throw new GoogleApiError(400, 'Google did not return a refresh token; remove the app under your Google account permissions and connect again');
  return { refreshToken: t.refresh_token };
}

const q = (s: string) => `'${s.replace(/[\\']/g, '\\$&')}'`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readAll(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    n += (c as Buffer).length;
    if (n > MAX_UPLOAD) throw new GoogleApiError(413, 'File is too large to sync to Google Drive');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Google Drive as a sync target. Native Google documents (Docs, Sheets, Slides…) have no bytes to sync and are left out. */
export class GoogleDriveProvider implements CloudProvider {
  private access?: { token: string; expires: number };
  constructor(
    private readonly client: GoogleClient,
    private readonly creds: GoogleCredentials,
    private readonly f: Fetch = fetch,
    private readonly retryDelayMs = 500,
  ) {}

  private async token(force = false): Promise<string> {
    if (!force && this.access && this.access.expires > Date.now() + 30_000) return this.access.token;
    const t = await tokenRequest(this.client, { grant_type: 'refresh_token', refresh_token: this.creds.refreshToken }, this.f);
    this.access = { token: String(t.access_token), expires: Date.now() + Number(t.expires_in ?? 3600) * 1000 };
    return this.access.token;
  }

  /** One API call: refreshes an expired token once, and retries rate limits / server errors a few times. */
  private async call(url: string, init: RequestInit & { body?: BodyInit | null } = {}, accept: number[] = []): Promise<Response> {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const res = await this.f(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await this.token()}` } });
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await this.token(true);
        continue;
      }
      if ((res.status === 429 || res.status >= 500 || (res.status === 403 && /rateLimit|userRateLimit/i.test(await res.clone().text()))) && attempt < 4) {
        await sleep(this.retryDelayMs * 2 ** attempt);
        continue;
      }
      if (!res.ok && !accept.includes(res.status)) throw new GoogleApiError(res.status, `Google Drive ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return res;
    }
  }

  private static item(f: { id: string; name: string; mimeType: string; md5Checksum?: string }): RemoteItem {
    return { id: f.id, name: f.name, type: f.mimeType === FOLDER ? 'folder' : 'file', rev: f.mimeType === FOLDER ? null : (f.md5Checksum ?? null) };
  }

  async list(folderId: string): Promise<RemoteItem[]> {
    const out: RemoteItem[] = [];
    let page: string | undefined;
    do {
      const params = new URLSearchParams({
        q: `${q(folderId)} in parents and trashed = false`,
        fields: `nextPageToken,files(${FIELDS})`,
        pageSize: '1000',
        spaces: 'drive',
      });
      if (page) params.set('pageToken', page);
      const j = (await (await this.call(`${API}/files?${params}`)).json()) as { nextPageToken?: string; files: Array<{ id: string; name: string; mimeType: string; md5Checksum?: string }> };
      for (const f of j.files) {
        // Google-native documents and shortcuts have no content of their own; files with no checksum cannot be compared.
        if (f.mimeType !== FOLDER && (f.mimeType.startsWith('application/vnd.google-apps.') || !f.md5Checksum)) continue;
        out.push(GoogleDriveProvider.item(f));
      }
      page = j.nextPageToken;
    } while (page);
    return out;
  }

  async download(id: string): Promise<Readable> {
    const res = await this.call(`${API}/files/${encodeURIComponent(id)}?alt=media`);
    return Readable.fromWeb(res.body as never);
  }

  async upload(parentId: string, name: string, body: Readable, mime: string, existingId?: string, size?: number): Promise<RemoteItem> {
    if (size !== undefined && size > MULTIPART_LIMIT) return this.uploadStreamed(parentId, name, body, mime, existingId, size);
    const data = await readAll(body);
    const meta = existingId ? { name } : { name, parents: [parentId] };
    const base = existingId ? `${UPLOAD}/files/${encodeURIComponent(existingId)}` : `${UPLOAD}/files`;
    const method = existingId ? 'PATCH' : 'POST';
    let res: Response;
    if (data.length <= MULTIPART_LIMIT) {
      const boundary = `fs-${Math.random().toString(36).slice(2)}`;
      const payload = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\ncontent-type: ${mime}\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      res = await this.call(`${base}?uploadType=multipart&fields=${FIELDS}`, { method, headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body: new Uint8Array(payload) });
    } else {
      const start = await this.call(`${base}?uploadType=resumable&fields=${FIELDS}`, {
        method,
        headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mime, 'x-upload-content-length': String(data.length) },
        body: JSON.stringify(meta),
      });
      const loc = start.headers.get('location');
      if (!loc) throw new GoogleApiError(502, 'Google Drive gave no upload address');
      res = await this.call(loc, { method: 'PUT', headers: { 'content-type': mime }, body: new Uint8Array(data) });
    }
    return GoogleDriveProvider.item((await res.json()) as { id: string; name: string; mimeType: string; md5Checksum?: string });
  }

  /** A big file: one resumable session, sent in 16 MB pieces read straight from the stream. */
  private async uploadStreamed(parentId: string, name: string, body: Readable, mime: string, existingId: string | undefined, size: number): Promise<RemoteItem> {
    if (size > MAX_STREAMED) throw new GoogleApiError(413, 'File is too large to sync to Google Drive');
    const meta = existingId ? { name } : { name, parents: [parentId] };
    const base = existingId ? `${UPLOAD}/files/${encodeURIComponent(existingId)}` : `${UPLOAD}/files`;
    const start = await this.call(`${base}?uploadType=resumable&fields=${FIELDS}`, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': mime, 'x-upload-content-length': String(size) },
      body: JSON.stringify(meta),
    });
    const loc = start.headers.get('location');
    if (!loc) throw new GoogleApiError(502, 'Google Drive gave no upload address');
    let last: Response | undefined;
    for await (const { at, data } of pieces(body, size, CHUNK)) {
      last = await this.call(loc, { method: 'PUT', headers: { 'content-range': `bytes ${at}-${at + data.length - 1}/${size}` }, body: new Uint8Array(data) }, [308]);
    }
    if (!last || last.status === 308) throw new GoogleApiError(502, 'Google Drive did not finish the upload');
    return GoogleDriveProvider.item((await last.json()) as { id: string; name: string; mimeType: string; md5Checksum?: string });
  }

  async mkdir(parentId: string, name: string): Promise<RemoteItem> {
    const res = await this.call(`${API}/files?fields=${FIELDS}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
    });
    return GoogleDriveProvider.item((await res.json()) as { id: string; name: string; mimeType: string });
  }

  async trash(id: string): Promise<void> {
    await this.call(`${API}/files/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trashed: true }) });
  }
}
