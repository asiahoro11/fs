import { describe, expect, it } from 'vitest';
import { agentConfigFromEnv } from '../src/agent/config';
import { openAiCompatibleStt } from '../src/agent/stt';
import { telegramBotApi } from '../src/agent/telegram';

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

describe('speech-to-text client', () => {
  it('posts the audio as multipart to /audio/transcriptions with the key, model and language hint', async () => {
    let url = '';
    let init: RequestInit = {};
    const stt = openAiCompatibleStt({
      apiKey: 'sk-stt-secret',
      baseUrl: 'https://stt.example.com/v1/',
      model: 'whisper-large-v3-turbo',
      language: 'zh',
      fetch: (async (u: string, i: RequestInit) => {
        url = u;
        init = i;
        return json({ text: '  你好 hello  ' });
      }) as unknown as typeof fetch,
    });
    expect(await stt.transcribe(Buffer.from('audio-bytes'), { filename: 'voice.ogg', mime: 'audio/ogg' })).toBe('你好 hello');
    expect(url).toBe('https://stt.example.com/v1/audio/transcriptions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-stt-secret');
    const form = init.body as FormData;
    expect(form.get('model')).toBe('whisper-large-v3-turbo');
    expect(form.get('language')).toBe('zh');
    expect(form.get('response_format')).toBe('json');
    const file = form.get('file') as File;
    expect(file.name).toBe('voice.ogg');
    expect(file.type).toBe('audio/ogg');
    expect(file.size).toBe(11);
  });

  it('defaults to OpenAI and leaves the language to the service', async () => {
    let url = '';
    let form: FormData | undefined;
    const stt = openAiCompatibleStt({ apiKey: 'k', fetch: (async (u: string, i: RequestInit) => ((url = u), (form = i.body as FormData), json({ text: 'x' }))) as unknown as typeof fetch });
    await stt.transcribe(Buffer.from('a'), { filename: 'v.ogg', mime: 'audio/ogg' });
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(form!.get('model')).toBe('gpt-4o-mini-transcribe');
    expect(form!.has('language')).toBe(false);
  });

  it('fails with the status only: no key, no response body', async () => {
    const bad = openAiCompatibleStt({ apiKey: 'sk-stt-secret', fetch: (() => json({ error: { message: 'Incorrect API key sk-stt-secret; you said: private words' } }, 401)) as unknown as typeof fetch });
    const err = (await bad.transcribe(Buffer.from('a'), { filename: 'v.ogg', mime: 'audio/ogg' }).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('speech-to-text: HTTP 401');
    const down = openAiCompatibleStt({ apiKey: 'sk-stt-secret', fetch: (() => Promise.reject(new TypeError('connect ECONNREFUSED with sk-stt-secret'))) as unknown as typeof fetch });
    expect(((await down.transcribe(Buffer.from('a'), { filename: 'v', mime: 'audio/ogg' }).catch((e: Error) => e)) as Error).message).toBe('speech-to-text: network error');
    const odd = openAiCompatibleStt({ apiKey: 'k', fetch: (() => json({ nope: 1 })) as unknown as typeof fetch });
    await expect(odd.transcribe(Buffer.from('a'), { filename: 'v', mime: 'audio/ogg' })).rejects.toThrow('unexpected response');
  });
});

describe('downloading a voice message from Telegram', () => {
  const TOKEN = '123:SECRET';
  const bytes = (n: number) => new Response(new Uint8Array(n).fill(7));

  it('asks for the file path, then downloads it from the file endpoint', async () => {
    const urls: string[] = [];
    const t = telegramBotApi(TOKEN, (async (u: string) => {
      urls.push(u);
      return u.endsWith('/getFile') ? json({ ok: true, result: { file_path: 'voice/file_1.oga', file_size: 20 } }) : bytes(20);
    }) as unknown as typeof fetch);
    const audio = await t.downloadVoice('FILE1', 1000);
    expect(audio.length).toBe(20);
    expect(urls).toEqual([`https://api.telegram.org/bot${TOKEN}/getFile`, `https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`]);
  });

  it('refuses a file over the limit, whether Telegram says so up front or the body turns out bigger', async () => {
    const declared = telegramBotApi(TOKEN, (async () => json({ ok: true, result: { file_path: 'p', file_size: 5000 } })) as unknown as typeof fetch);
    await expect(declared.downloadVoice('F', 1000)).rejects.toThrow('too large');
    const lying = telegramBotApi(TOKEN, (async (u: string) => (u.endsWith('/getFile') ? json({ ok: true, result: { file_path: 'p', file_size: 10 } }) : bytes(5000))) as unknown as typeof fetch);
    await expect(lying.downloadVoice('F', 1000)).rejects.toThrow('too large');
  });

  it('errors never contain the bot token', async () => {
    const t = telegramBotApi(TOKEN, (async (u: string) => {
      if (u.endsWith('/getFile')) return json({ ok: true, result: { file_path: 'p' } });
      throw new TypeError(`fetch failed ${u}`);
    }) as unknown as typeof fetch);
    const err = (await t.downloadVoice('F', 1000).catch((e: Error) => e)) as Error;
    expect(err.message).toBe('telegram download: network error');
    const http = telegramBotApi(TOKEN, (async (u: string) => (u.endsWith('/getFile') ? json({ ok: true, result: { file_path: 'p' } }) : new Response('no', { status: 404 }))) as unknown as typeof fetch);
    expect(((await http.downloadVoice('F', 1000).catch((e: Error) => e)) as Error).message).toBe('telegram download: HTTP 404');
  });
});

describe('voice settings', () => {
  it('voice is off without a key and configurable with one', () => {
    expect(agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN: 't' })!.stt).toBeUndefined();
    const cfg = agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN: 't', FS_AGENT_STT_API_KEY: 'k', FS_AGENT_STT_URL: 'https://api.groq.com/openai/v1', FS_AGENT_STT_MODEL: 'whisper-large-v3-turbo', FS_AGENT_STT_LANGUAGE: 'zh', FS_AGENT_VOICE_MAX_SECONDS: '90' })!;
    expect(cfg.stt).toEqual({ apiKey: 'k', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', language: 'zh', maxSeconds: 90 });
    expect(() => agentConfigFromEnv({ FS_AGENT_TELEGRAM_TOKEN: 't', FS_AGENT_VOICE_MAX_SECONDS: '0' })).toThrow(/VOICE_MAX_SECONDS/);
  });
});
