import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createContext, defaultConfig, mailsettings, type Ctx, type User } from '@fs/core';
import { createMailer, readSmtpFile, smtpSenderFromEnv } from './mail';

describe('private SMTP settings file', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fs-smtp-'));
    file = join(dir, '.fs-smtp');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (mode: number) => {
    writeFileSync(file, '# mail\nFS_SMTP_HOST=smtp.example.com\nexport FS_SMTP_PORT=465\nFS_SMTP_USER="me@example.com"\nFS_SMTP_PASSWORD=s3cret\nFS_MAIL_FROM=fs <admin@example.com>\nOTHER=ignored\n');
    chmodSync(file, mode);
  };

  it('is read when only its owner can access it; other keys and comments are ignored', () => {
    write(0o600);
    expect(readSmtpFile(file)).toEqual({
      FS_SMTP_HOST: 'smtp.example.com',
      FS_SMTP_PORT: '465',
      FS_SMTP_USER: 'me@example.com',
      FS_SMTP_PASSWORD: 's3cret',
      FS_MAIL_FROM: 'fs <admin@example.com>',
    });
    expect(readSmtpFile(join(dir, 'missing'))).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')('is refused when group or others can read or write it', () => {
    for (const mode of [0o640, 0o644, 0o604, 0o660, 0o666]) {
      write(mode);
      expect(() => readSmtpFile(file)).toThrow(/chmod 600/);
    }
  });

  it('is used when present, and a file others can read is rejected even if the environment is complete', () => {
    write(0o600);
    expect(smtpSenderFromEnv({ FS_SMTP_FILE: file })).toBeTypeOf('function');
    write(0o644);
    expect(() => smtpSenderFromEnv({ FS_SMTP_FILE: file, FS_SMTP_HOST: 'h', FS_SMTP_USER: 'u', FS_SMTP_PASSWORD: 'p', FS_MAIL_FROM: 'f@x.com' })).toThrow();
  });

  it('falls back to the environment when there is no file, and to "no mail" when nothing is set', () => {
    const none = { FS_SMTP_FILE: join(dir, 'missing') };
    expect(smtpSenderFromEnv(none)).toBeUndefined();
    expect(smtpSenderFromEnv({ ...none, FS_SMTP_HOST: 'h', FS_SMTP_USER: 'u', FS_SMTP_PASSWORD: 'p', FS_MAIL_FROM: 'f@x.com' })).toBeTypeOf('function');
    expect(() => smtpSenderFromEnv({ ...none, FS_SMTP_HOST: 'h' })).toThrow(/incomplete/);
  });
});

describe('createMailer: saved in the UI > private file > environment', () => {
  let dir: string;
  let ctx: Ctx;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'fs-mailer-'));
    ctx = await createContext(defaultConfig({ dataDir: dir }));
  });
  afterEach(async () => {
    await ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const env = (file: string) => ({ FS_SMTP_FILE: file, FS_SMTP_HOST: 'env.example.com', FS_SMTP_USER: 'u', FS_SMTP_PASSWORD: 'p', FS_MAIL_FROM: 'f@x.com' });
  const saved = { host: 'ui.example.com', port: 587, user: 'u', password: 'secret', from: 'f@x.com' };

  it('uses the environment, then the file, then what was saved in the UI; removing it falls back again', async () => {
    const file = join(dir, '.fs-smtp');
    const mailer = createMailer(ctx, env(file));
    expect(await mailer.reload()).toEqual({ source: 'env' });
    expect(ctx.mail).toBeTypeOf('function');

    writeFileSync(file, 'FS_SMTP_HOST=file.example.com\nFS_SMTP_USER=u\nFS_SMTP_PASSWORD=p\nFS_MAIL_FROM=f@x.com\n');
    chmodSync(file, 0o600);
    expect(await mailer.reload()).toEqual({ source: 'file' });

    ctx.mailControl = mailer;
    const admin = { id: 'a', email: 'a@x.com', name: 'a', isAdmin: true } as User;
    await mailsettings.saveMailSettings(ctx, admin, saved);
    expect(mailer.status()).toEqual({ source: 'ui' }); // save reloaded it without a restart
    await mailsettings.resetMailSettings(ctx, admin);
    expect(mailer.status()).toEqual({ source: 'file' });
  });

  it('is off when nothing is configured, and reports (without mail) a file others can read', async () => {
    const file = join(dir, '.fs-smtp');
    const mailer = createMailer(ctx, { FS_SMTP_FILE: file });
    expect(await mailer.reload()).toEqual({ source: 'none' });
    expect(ctx.mail).toBeUndefined();
    writeFileSync(file, 'FS_SMTP_HOST=h\n');
    chmodSync(file, 0o644);
    const st = await mailer.reload();
    expect(st.source).toBe('none');
    expect(st.error).toMatch(/chmod 600/);
    expect(ctx.mail).toBeUndefined();
  });
});
