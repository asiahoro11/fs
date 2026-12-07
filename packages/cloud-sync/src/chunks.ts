import type { Readable } from 'node:stream';

/** Biggest file sent piece by piece (the pieces are what sit in memory, not the file). */
export const MAX_STREAMED = 20 * 1024 * 1024 * 1024;

/** Cut a stream into pieces of exactly `chunk` bytes (the last one may be shorter). Throws if the stream does not hold `size` bytes. */
export async function* pieces(body: Readable, size: number, chunk: number): AsyncGenerator<{ at: number; data: Buffer }> {
  let at = 0;
  let held: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    let b = c as Buffer;
    while (n + b.length >= chunk) {
      const take = chunk - n;
      yield { at, data: Buffer.concat([...held, b.subarray(0, take)]) };
      at += chunk;
      held = [];
      n = 0;
      b = b.subarray(take);
    }
    if (b.length) {
      held.push(b);
      n += b.length;
    }
  }
  if (n) {
    yield { at, data: Buffer.concat(held) };
    at += n;
  }
  if (at !== size) throw new Error(`the file changed while it was being sent (${at} of ${size} bytes)`);
}
