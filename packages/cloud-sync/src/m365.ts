import { Readable } from 'node:stream';
import { MAX_STREAMED, pieces } from './chunks';
import type { CloudProvider, RemoteItem } from './provider';

const GRAPH = 'https://graph.microsoft.com/v1.0';
/** Files.ReadWrite.All: syncing a folder that already exists, including ones shared with the person, needs more than app-folder access. */
export const M365_SCOPE = 'Files.ReadWrite.All offline_access';
/** Held in memory while uploading: refuse anything larger rather than exhaust the server. */
const MAX_UPLOAD = 512 * 1024 * 1024;
/** Simple upload is limited to 4 MB by Graph. */
const SIMPLE_LIMIT = 4 * 1024 * 1024;
/** Upload-session chunks must be a multiple of 320 KiB. */
const CHUNK = 32 * 320 * 1024; // 10 MiB, a multiple of 320 KiB as Graph requires
const SELECT = 'id,name,folder,file,package,remoteItem,deleted';

export interface M365Client {
  clientId: string;
  clientSecret: string;
  /** common (work, school and personal), organizations, consumers, or a tenant ID / domain. */
  tenant?: string;
}
export interface M365Credentials {
  refreshToken: string;
}
type Fetch = typeof fetch;

export class M365ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const base = (c: M365Client) => `https://login.microsoftonline.com/${encodeURIComponent(c.tenant || 'common')}/oauth2/v2.0`;

export function m365AuthUrl(c: M365Client, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    response_mode: 'query',
    scope: M365_SCOPE,
    prompt: 'select_account',
    state,
  });
  return `${base(c)}/authorize?${q}`;
}

async function tokenRequest(c: M365Client, params: Record<string, string>, f: Fetch): Promise<Record<string, unknown>> {
  const res = await f(`${base(c)}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, scope: M365_SCOPE, ...params }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new M365ApiError(res.status, `Microsoft sign-in failed: ${String(json.error_description ?? json.error ?? res.status).split('\r\n')[0]}`);
  return json;
}

export async function exchangeM365Code(c: M365Client, redirectUri: string, code: string, f: Fetch = fetch): Promise<M365Credentials> {
  const t = await tokenRequest(c, { grant_type: 'authorization_code', code, redirect_uri: redirectUri }, f);
  if (typeof t.refresh_token !== 'string') throw new M365ApiError(400, 'Microsoft did not return a refresh token (is offline_access allowed for the app?)');
  return { refreshToken: t.refresh_token };
}

interface GraphItem {
  id: string;
  name: string;
  folder?: unknown;
  file?: { hashes?: { quickXorHash?: string; sha1Hash?: string; sha256Hash?: string } };
  package?: unknown;
  remoteItem?: unknown;
  deleted?: unknown;
  cTag?: string;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const seg = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** OneDrive / SharePoint through Microsoft Graph. OneNote notebooks and shortcuts to other drives are left out. */
export class M365Provider implements CloudProvider {
  private access?: { token: string; expires: number };
  constructor(
    private readonly client: M365Client,
    private creds: M365Credentials,
    private readonly f: Fetch = fetch,
    /** Microsoft issues a new refresh token on each refresh; the caller must keep it or the connection ends. */
    private readonly onCredentials?: (c: M365Credentials) => Promise<void> | void,
    private readonly retryDelayMs = 500,
  ) {}

  private async token(force = false): Promise<string> {
    if (!force && this.access && this.access.expires > Date.now() + 60_000) return this.access.token;
    const t = await tokenRequest(this.client, { grant_type: 'refresh_token', refresh_token: this.creds.refreshToken }, this.f);
    this.access = { token: String(t.access_token), expires: Date.now() + Number(t.expires_in ?? 3600) * 1000 };
    if (typeof t.refresh_token === 'string' && t.refresh_token !== this.creds.refreshToken) {
      this.creds = { refreshToken: t.refresh_token };
      await this.onCredentials?.(this.creds);
    }
    return this.access.token;
  }

  private async call(url: string, init: RequestInit & { auth?: boolean } = {}): Promise<Response> {
    const { auth = true, ...rest } = init;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const headers = { ...(rest.headers as Record<string, string>), ...(auth ? { authorization: `Bearer ${await this.token()}` } : {}) };
      const res = await this.f(url, { ...rest, headers });
      if (res.status === 401 && auth && !refreshed) {
        refreshed = true;
        await this.token(true);
        continue;
      }
      if ((res.status === 429 || res.status === 503 || res.status === 504 || res.status === 502) && attempt < 5) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : this.retryDelayMs * 2 ** attempt);
        continue;
      }
      if (!res.ok && res.status !== 202) throw new M365ApiError(res.status, `OneDrive ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return res;
    }
  }

  private static item(i: GraphItem): RemoteItem {
    if (i.folder) return { id: i.id, name: i.name, type: 'folder', rev: null };
    const h = i.file?.hashes;
    return { id: i.id, name: i.name, type: 'file', rev: h?.quickXorHash ?? h?.sha1Hash ?? h?.sha256Hash ?? i.cTag ?? null };
  }

  /** Turn a path like "Documents/Work" (from the OneDrive root) into a folder ID. */
  async resolveFolder(path: string): Promise<string> {
    const p = path.split('/').filter(Boolean).map(seg).join('/');
    if (!p) return 'root';
    const j = (await (await this.call(`${GRAPH}/me/drive/root:/${p}?$select=id,folder`)).json()) as GraphItem;
    if (!j.folder) throw new M365ApiError(400, 'That path is not a folder');
    return j.id;
  }

  async list(folderId: string): Promise<RemoteItem[]> {
    const out: RemoteItem[] = [];
    let url: string | undefined = `${GRAPH}/me/drive/items/${seg(folderId)}/children?$select=${SELECT},cTag&$top=200`;
    while (url) {
      const j = (await (await this.call(url)).json()) as { value: GraphItem[]; '@odata.nextLink'?: string };
      for (const i of j.value) {
        if (i.deleted || i.package || i.remoteItem) continue;
        const r = M365Provider.item(i);
        if (r.type === 'file' && !r.rev) continue;
        out.push(r);
      }
      url = j['@odata.nextLink'];
    }
    return out;
  }

  async download(id: string): Promise<Readable> {
    const res = await this.call(`${GRAPH}/me/drive/items/${seg(id)}/content`); // redirects to a pre-signed URL; fetch drops the token on the way
    return Readable.fromWeb(res.body as never);
  }

  async upload(parentId: string, name: string, body: Readable, mime: string, existingId?: string, knownSize?: number): Promise<RemoteItem> {
    const streamed = knownSize !== undefined && knownSize > SIMPLE_LIMIT;
    if (streamed && knownSize > MAX_STREAMED) throw new M365ApiError(413, 'File is too large to sync to OneDrive');
    let data = Buffer.alloc(0);
    let size = knownSize ?? 0;
    if (!streamed) {
      const chunks: Buffer[] = [];
      size = 0;
      for await (const c of body) {
        size += (c as Buffer).length;
        if (size > MAX_UPLOAD) throw new M365ApiError(413, 'File is too large to sync to OneDrive');
        chunks.push(c as Buffer);
      }
      data = Buffer.concat(chunks);
    }
    const target = existingId ? `items/${seg(existingId)}` : `items/${seg(parentId)}:/${seg(name)}:`;
    let item: GraphItem;
    if (size <= SIMPLE_LIMIT) {
      const res = await this.call(`${GRAPH}/me/drive/${target}/content${existingId ? '' : '?@microsoft.graph.conflictBehavior=replace'}`, {
        method: 'PUT',
        headers: { 'content-type': mime || 'application/octet-stream' },
        body: new Uint8Array(data),
      });
      item = (await res.json()) as GraphItem;
    } else {
      const sess = (await (
        await this.call(`${GRAPH}/me/drive/${target}/createUploadSession`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace', name } }),
        })
      ).json()) as { uploadUrl: string };
      let last: Response | undefined;
      const parts = streamed ? pieces(body, size, CHUNK) : (function* () { for (let at = 0; at < size; at += CHUNK) yield { at, data: data.subarray(at, Math.min(at + CHUNK, size)) }; })();
      for await (const { at, data: part } of parts) {
        last = await this.call(sess.uploadUrl, {
          auth: false, // the session URL carries its own authorisation
          method: 'PUT',
          headers: { 'content-length': String(part.length), 'content-range': `bytes ${at}-${at + part.length - 1}/${size}` },
          body: new Uint8Array(part),
        });
      }
      item = (await last!.json()) as GraphItem;
    }
    // The upload response may not carry hashes yet; ask again so the stored rev matches what a later listing reports.
    const full = (await (await this.call(`${GRAPH}/me/drive/items/${seg(item.id)}?$select=${SELECT},cTag`)).json()) as GraphItem;
    return M365Provider.item(full);
  }

  async mkdir(parentId: string, name: string): Promise<RemoteItem> {
    const res = await this.call(`${GRAPH}/me/drive/items/${seg(parentId)}/children`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
    });
    return M365Provider.item((await res.json()) as GraphItem);
  }

  async trash(id: string): Promise<void> {
    await this.call(`${GRAPH}/me/drive/items/${seg(id)}`, { method: 'DELETE' }); // to the recycle bin
  }
}
