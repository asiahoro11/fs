/** Speech to text. The gateway only needs this much, so a provider (or a local whisper server) can be swapped in config. */
export interface Transcriber {
  transcribe(audio: Buffer, opts: { filename: string; mime: string }): Promise<string>;
}

export interface SttOptions {
  apiKey: string;
  /** Base URL of an OpenAI-compatible API (OpenAI, Groq, a self-hosted whisper server...). No trailing slash needed. */
  baseUrl?: string;
  model?: string;
  /** ISO-639-1 hint such as "zh" or "en". Empty: the service detects the language, which also copes with mixed speech. */
  language?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export const DEFAULT_STT_URL = 'https://api.openai.com/v1';
export const DEFAULT_STT_MODEL = 'gpt-4o-mini-transcribe';

/**
 * `POST {baseUrl}/audio/transcriptions` (multipart: file, model, response_format, language). The audio is sent from memory and is
 * never written to disk or logged. Errors carry the HTTP status only: not the key, not the response body (which may echo input).
 */
export function openAiCompatibleStt(opts: SttOptions): Transcriber {
  const url = `${(opts.baseUrl ?? DEFAULT_STT_URL).replace(/\/+$/, '')}/audio/transcriptions`;
  const doFetch = opts.fetch ?? fetch;
  return {
    async transcribe(audio, { filename, mime }) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio)], { type: mime }), filename);
      form.append('model', opts.model ?? DEFAULT_STT_MODEL);
      form.append('response_format', 'json');
      if (opts.language) form.append('language', opts.language);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${opts.apiKey}` },
          body: form,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        });
      } catch (err) {
        throw new Error(`speech-to-text: ${(err as Error).name === 'TimeoutError' ? 'timed out' : 'network error'}`);
      }
      if (!res.ok) throw new Error(`speech-to-text: HTTP ${res.status}`);
      const json = (await res.json().catch(() => null)) as { text?: unknown } | null;
      if (typeof json?.text !== 'string') throw new Error('speech-to-text: unexpected response');
      return json.text.trim();
    },
  };
}
