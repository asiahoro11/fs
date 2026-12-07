import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '@fs/core';
import { createPairing, claimPairing } from '../src/agent/chats';
import { revokeGrant } from '../src/agent/grants';
import { chatsOf, notifyAdminsInChat } from '../src/agent/notices';
import { setup, world, type World } from './helpers';

let w: World;
beforeEach(async () => (w = await world()));
afterEach(() => w.close());

const pair = async (s: Awaited<ReturnType<typeof setup>>, channel: string, chatId: string) =>
  claimPairing(w.ctx, channel, chatId, (await createPairing(w.ctx, s.alice.user, s.grant.id)).code);

describe('chats of a person', () => {
  it('lists paired chats, and drops them once the grant is revoked', async () => {
    const s = await setup(w);
    await pair(s, 'discord', 'u1');
    expect(await chatsOf(w.ctx, s.alice.user.id)).toEqual([{ channel: 'discord', chatId: 'u1' }]);
    await revokeGrant(w.ctx, s.alice.user, s.grant.id);
    expect(await chatsOf(w.ctx, s.alice.user.id)).toEqual([]);
  });
});

describe('sign-up notices in chat', () => {
  const register = async (email: string) => {
    await w.app.request('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: email.split('@')[0], password: 'password123' }) });
    const { one } = await import('@fs/core');
    return (await one<{ id: string }>(w.ctx.db, 'SELECT id FROM users WHERE email = ?', email))!.id;
  };

  it('the first request goes out at once, later ones within the window are one summary; only pending sign-ups count', async () => {
    const s = await setup(w); // alice is the administrator
    (w.ctx.config as { registrationApproval: boolean }).registrationApproval = true; // new sign-ups wait for approval
    const sent: Array<{ to: string; text: string }> = [];
    notifyAdminsInChat(w.ctx, async (to, text) => void sent.push({ to, text }), { windowMs: 3000 });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await register('bob@example.com');
    await wait(30);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: s.alice.user.id });
    expect(sent[0]!.text).toContain('bob@example.com');
    await register('carol@example.com');
    await register('dave@example.com');
    await wait(30);
    expect(sent).toHaveLength(1); // held
    await wait(3200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toMatch(/2 筆/);
    await run(w.ctx.db, "UPDATE users SET status = 'active' WHERE email = 'bob@example.com'"); // an active account is never "waiting"
  });
});
