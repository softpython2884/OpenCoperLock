import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { createFileCipher, generateDataKey, wrapKey } from '@opencoperlock/shared';
import { decryptServerRange, parseRange } from '../src/services/stream.js';
import { decryptServerFile } from '../src/services/download.js';
import type { AppContext } from '../src/context.js';

/** Encrypt `plain` exactly like ingest does (one AES-256-GCM stream) and expose it through a fake
 *  in-memory storage driver with byte-range reads. */
function fixture(plain: Buffer) {
  const masterKey = randomBytes(32);
  const dek = generateDataKey();
  const { iv, cipher } = createFileCipher(dek);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const file = {
    name: 'v.mp4',
    mimeType: 'video/mp4',
    sizeBytes: plain.length,
    storageKey: 'aa/bb/test',
    encMode: 'SERVER',
    wrappedKey: wrapKey(dek, masterKey),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
  };
  const ctx = {
    env: { masterKey },
    storage: {
      createReadStream: (_k: string, r?: { start?: number; end?: number }) =>
        Readable.from([ct.subarray(r?.start ?? 0, r?.end === undefined ? ct.length : r.end + 1)]),
    },
  } as unknown as AppContext;
  return { ctx, file };
}

async function collect(s: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of s) parts.push(Buffer.from(c as Buffer));
  return Buffer.concat(parts);
}

describe('byte-range decryption of SERVER (AES-256-GCM) files', () => {
  const plain = randomBytes(100_003); // not a multiple of 16 on purpose
  const { ctx, file } = fixture(plain);

  it('a full read still decrypts and verifies through GCM', async () => {
    expect((await collect(decryptServerFile(ctx, file))).equals(plain)).toBe(true);
  });

  it.each([
    [0, 0],
    [0, 15],
    [0, 16],
    [1, 1],
    [15, 17],
    [16, 31],
    [17, 4096],
    [50_000, 50_000],
    [99_990, 100_002],
    [0, 100_002],
  ])('bytes %i-%i match the plaintext exactly', async (start, end) => {
    const got = await collect(decryptServerRange(ctx, file, start, end));
    expect(got.equals(plain.subarray(start, end + 1))).toBe(true);
  });

  it('random ranges all match', async () => {
    for (let i = 0; i < 40; i += 1) {
      const a = Math.floor(Math.random() * plain.length);
      const b = Math.min(plain.length - 1, a + Math.floor(Math.random() * 20_000));
      const got = await collect(decryptServerRange(ctx, file, a, b));
      expect(got.equals(plain.subarray(a, b + 1))).toBe(true);
    }
  });
});

describe('Range header parsing', () => {
  it('handles the usual forms', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull(); // multi-range -> whole file
    expect(parseRange('items=0-1', 100)).toBeNull();
    expect(parseRange('bytes=5-2', 100)).toBeNull();
  });
});
