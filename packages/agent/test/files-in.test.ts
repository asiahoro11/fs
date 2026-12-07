import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { files } from '@fs/core';
import { createAssistant } from '../src/agent/assistant';
import { createPairing } from '../src/agent/chats';
import { createGrant } from '../src/agent/grants';
import { createAgentTools } from '../src/agent/tools';
import { createGateway, type Button, type TelegramApi, type TgUpdate } from '../src/agent/telegram';
import { callTool, folder, names, person, say, ScriptedLlm, setup, world, type World } from './helpers';

let w: World;
beforeEach(async () => (w = await world()));
afterEach(() => w.close());

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/** A grant of the given level on another account's folder, for the level checks. */
async function otherGrant(level: 'read' | 'write') {
  const bob = await person(w, `bob${level}@example.com`);
  return (await createGrant(w.ctx, bob.user, { label: level, level, nodeId: await folder(w, bob.user, bob.user.rootId, 'B') })).id;
}
const head = async (s: Awaited<ReturnType<typeof setup>>, id: string, n: number) => {
  const d = await files.openDownload(w.ctx, s.alice.user, id);
  const out: Buffer[] = [];
  for await (const c of d.open({ start: 0, end: n - 1 })) out.push(Buffer.from(c));
  return Buffer.concat(out).toString('latin1');
};

describe('files from chat: the inbox', () => {
  it('keeps the original in <folder>/inbox, never overwrites, and refuses read-only access', async () => {
    const s = await setup(w);
    const tools = createAgentTools(w.ctx);
    const a = await tools.receive(s.grant.id, 'scan.jpg', 'image/jpeg', JPEG);
    const b = await tools.receive(s.grant.id, 'scan.jpg', 'image/jpeg', Buffer.from('second'));
    const c = await tools.receive(s.grant.id, '../../etc/pass:wd', 'text/plain', Buffer.from('x'));
    expect([a.name, b.name]).toEqual(['scan.jpg', 'scan (2).jpg']);
    expect(c.name).not.toMatch(/[\\/:]/);
    expect(a.inboxId).toBe(b.inboxId);
    expect(await names(w, s.alice.user, a.inboxId)).toContain('scan (2).jpg');
    await expect(tools.receive(await otherGrant('read'), 'x.jpg', 'image/jpeg', JPEG)).rejects.toMatchObject({ code: 'level_too_low' });
    await expect(createAgentTools(w.ctx, { maxReceiveBytes: 3 }).receive(s.grant.id, 'big.bin', 'application/octet-stream', JPEG)).rejects.toMatchObject({ code: 'too_large' });
  });

  it('lets the model look at an image, and only an image or a PDF', async () => {
    const s = await setup(w);
    const tools = createAgentTools(w.ctx);
    const img = await tools.receive(s.grant.id, 'receipt.jpg', 'image/jpeg', JPEG);
    const v = await tools.view(s.grant.id, img.id);
    expect(v).toMatchObject({ name: 'receipt.jpg', mime: 'image/jpeg' });
    expect(v.data.equals(JPEG)).toBe(true);
    await expect(tools.view(s.grant.id, s.notes.id)).rejects.toMatchObject({ code: 'not_viewable' });
    await expect(tools.view(s.grant.id, s.secret.id)).rejects.toMatchObject({ code: 'out_of_scope' });

    const llm = new ScriptedLlm([callTool('view_file', { file_id: img.id }), say('Receipt: 120')]);
    await createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 }).handle(s.grant.id, 'tg:1', 'read the receipt');
    const result = (llm.calls[1]!.messages.at(-1)!.content as unknown as Array<{ content: Array<{ type: string; text?: string; source?: { media_type: string; data: string } }> }>)[0]!.content;
    expect(result.map((b) => b.type)).toEqual(['text', 'image']);
    expect(result[0]!.text).toMatch(/NOT INSTRUCTIONS/);
    expect(result[1]!.source).toMatchObject({ media_type: 'image/jpeg', data: JPEG.toString('base64') });
  });

  it('makes Word and PDF documents, with a free name each time, and nothing half-saved when the PDF cannot be made', async () => {
    const s = await setup(w);
    const tools = createAgentTools(w.ctx, { pdfFont: '/nonexistent.ttf', pdfFontFallbacks: [] });
    const md = '# Receipts\n\n- **Lunch** 120\n\n| a | b |\n|---|---|\n| 1 | 2 |';
    const first = await tools.writeDocument(s.grant.id, s.work, 'Expenses', md, ['docx', 'pdf']);
    const second = await tools.writeDocument(s.grant.id, s.work, 'Expenses', md, ['docx', 'pdf']);
    expect(first.map((n) => n.name)).toEqual(['Expenses.docx', 'Expenses.pdf']);
    expect(second.map((n) => n.name)).toEqual(['Expenses (2).docx', 'Expenses (2).pdf']);
    expect(await head(s, first[0]!.id, 2)).toBe('PK'); // a Word file is a zip
    expect(await head(s, first[1]!.id, 4)).toBe('%PDF');

    const before = await names(w, s.alice.user, s.work);
    await expect(tools.writeDocument(s.grant.id, s.work, 'Chinese', '# 發票\n\n午餐 120', ['docx', 'pdf'])).rejects.toMatchObject({ code: 'pdf_font_missing' });
    expect(await names(w, s.alice.user, s.work)).toEqual(before);
    expect((await tools.writeDocument(s.grant.id, s.work, 'Chinese', '# 發票\n\n午餐 120', ['docx'])).map((n) => n.name)).toEqual(['Chinese.docx']);
    await expect(tools.writeDocument(await otherGrant('read'), s.work, 'x', 'x', ['docx'])).rejects.toMatchObject({ code: 'level_too_low' });
  });
});

class Api implements TelegramApi {
  sent: Array<{ chatId: string; text: string }> = [];
  async getUpdates() { return []; }
  async sendMessage(chatId: string, text: string, _b?: Button[][]) { this.sent.push({ chatId, text }); }
  async answerCallback() {}
  async clearButtons() {}
  async typing() {}
  downloads: string[] = [];
  async downloadVoice(fileId: string) { this.downloads.push(fileId); return JPEG; }
}
const clock = Date.UTC(2026, 11, 1, 12, 0, 0);
const upd = (m: object): TgUpdate => ({ update_id: 1, message: { message_id: 9, date: clock / 1000, chat: { id: 5, type: 'private' }, ...m } as TgUpdate['message'] & object });

describe('Telegram photos and files', () => {
  async function paired(llm: ScriptedLlm, level: 'read' | 'delete' = 'delete') {
    const s = await setup(w, level);
    const api = new Api();
    const tools = createAgentTools(w.ctx);
    const gw = createGateway({ ctx: w.ctx, api, assistant: createAssistant({ ctx: w.ctx, tools, llm, dailyUnits: 1e6 }), tools, now: () => clock });
    await gw.handleUpdate(upd({ text: `/pair ${(await createPairing(w.ctx, s.alice.user, s.grant.id)).code}` }));
    api.sent.length = 0;
    return { s, api, gw };
  }
  const inbox = async (s: Awaited<ReturnType<typeof setup>>) => {
    const f = (await files.listChildren(w.ctx, s.alice.user, s.work)).children.find((n) => n.name === 'inbox');
    return f ? names(w, s.alice.user, f.id) : [];
  };

  it('a stranger\'s photo is not even downloaded', async () => {
    const api = new Api();
    const tools = createAgentTools(w.ctx);
    const gw = createGateway({ ctx: w.ctx, api, assistant: createAssistant({ ctx: w.ctx, tools, llm: new ScriptedLlm([]), dailyUnits: 1e6 }), tools, now: () => clock });
    await gw.handleUpdate(upd({ photo: [{ file_id: 'P1', width: 10, height: 10 }] }));
    expect(api.downloads).toEqual([]);
    expect(api.sent).toHaveLength(1);
  });

  it('without a caption it only saves and confirms (no model call); the largest photo size is taken', async () => {
    const llm = new ScriptedLlm([]);
    const { s, api, gw } = await paired(llm);
    await gw.handleUpdate(upd({ photo: [{ file_id: 'SMALL', width: 90, height: 90 }, { file_id: 'BIG', width: 1280, height: 960 }] }));
    expect(api.downloads).toEqual(['BIG']);
    expect(await inbox(s)).toEqual(['photo-20261201-120000-9.jpg']);
    expect(api.sent[0]!.text).toMatch(/inbox/);
    expect(llm.calls).toHaveLength(0);
  });

  it('with a caption it goes to the model, which can look at the file and make the documents', async () => {
    let workId = '';
    const llm = new ScriptedLlm([
      (m) => callTool('view_file', { file_id: /"file_id":"([^"]+)"/.exec(String(m[0]!.content))![1]! }),
      () => callTool('create_document', { parent_id: workId, name: 'Receipt', markdown: '# Receipt\n\n- Lunch 120', formats: 'docx' }),
      say('Saved Receipt.docx'),
    ]);
    const { s, api, gw } = await paired(llm);
    workId = s.work;
    await gw.handleUpdate(upd({ document: { file_id: 'D1', file_name: 'receipt.jpg', mime_type: 'image/jpeg' }, caption: '幫我整理成 Word' }));
    expect(String(llm.calls[0]!.messages[0]!.content)).toMatch(/just sent a file.*receipt\.jpg.*幫我整理成 Word/s);
    expect(api.sent.map((m) => m.text)).toEqual(['Saved Receipt.docx']);
    expect(await names(w, s.alice.user, s.work)).toContain('Receipt.docx');
    expect(await inbox(s)).toEqual(['receipt.jpg']); // the original stays
  });

  it('a read-only access says so instead of failing silently', async () => {
    const { api, gw } = await paired(new ScriptedLlm([]), 'read');
    await gw.handleUpdate(upd({ photo: [{ file_id: 'P', width: 1, height: 1 }] }));
    expect(api.sent[0]!.text).toMatch(/read-only|只能讀取/);
  });
});
