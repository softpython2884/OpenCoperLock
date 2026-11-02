/**
 * HTTP file delivery with byte-range support, for every place the app serves file bytes (Drive,
 * Shared Spaces, share links, the REST API, WebDAV).
 *
 * Why it matters: without `Range` a browser cannot start a video before the whole file has arrived
 * (and cannot seek at all), so a large video meant minutes of waiting. With it, playback starts after
 * the first few hundred KB and any position can be jumped to.
 *
 * SERVER-mode files are AES-256-GCM encrypted as ONE stream (12-byte IV). GCM is CTR mode under the
 * hood: plaintext block i (16 bytes) is XORed with AES(IV || uint32BE(2 + i)). So any byte range can
 * be decrypted on its own by starting AES-256-CTR at that block's counter - no re-encryption, no
 * migration. Trade-off (standard for streamed AEAD): a *partial* read cannot check the GCM auth tag,
 * which covers the whole file. A full read (no Range) still goes through GCM and IS verified.
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { PassThrough, Transform, pipeline, type Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { unwrapKey } from '@opencoperlock/shared';
import type { AppContext } from '../context.js';
import { decryptServerFile } from './download.js';

/** The subset of a FileObject (or FileVersion) needed to serve its bytes. */
export interface StreamableFile {
  name: string;
  mimeType: string;
  sizeBytes: bigint | number;
  storageKey: string;
  encMode?: string | null;
  wrappedKey: string | null;
  iv: string | null;
  authTag: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

const BLOCK = 16;

/**
 * Parse a single-range `Range: bytes=...` header against a resource of `size` bytes.
 * Returns the range, `'unsatisfiable'` (-> 416), or `null` (absent / malformed / multi-range ->
 * serve the whole file, as RFC 9110 allows).
 */
export function parseRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    // Suffix range: the last N bytes.
    const n = Number(b);
    if (!Number.isFinite(n) || n <= 0) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start >= size) return 'unsatisfiable';
    if (end < start) return null;
  }
  return { start, end };
}

/** True when this request starts from the first byte (or isn't ranged): used to count/audit a
 *  "download" once instead of on every seek of a video. */
export function startsAtBeginning(req: FastifyRequest): boolean {
  const h = req.headers.range;
  if (!h) return true;
  const m = /^bytes=(\d*)-/.exec(String(h).trim());
  if (!m) return true; // malformed -> we'll serve the whole file
  if (m[1] === '') return false; // suffix range ("the last N bytes")
  return Number(m[1]) === 0;
}

/** Drop the first `n` bytes of a stream (aligning a block-decrypted range to its exact start). */
function skipBytes(n: number): Transform {
  let left = n;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (left > 0) {
        if (chunk.length <= left) {
          left -= chunk.length;
          return cb();
        }
        chunk = chunk.subarray(left);
        left = 0;
      }
      cb(null, chunk);
    },
  });
}

/** Chain streams so an error anywhere tears the whole chain down (plain .pipe() would hang). */
function chain(...streams: NodeJS.ReadWriteStream[] | Readable[]): Readable {
  const out = new PassThrough();
  const all = [...(streams as NodeJS.ReadWriteStream[]), out];
  pipeline(all, () => {
    /* errors already destroy `out`, which aborts the HTTP response */
  });
  return out;
}

/** Decrypt bytes [start, end] (inclusive) of a SERVER-mode (AES-256-GCM) file without reading the
 *  rest of it. See the file header for why this is valid. */
export function decryptServerRange(ctx: AppContext, file: StreamableFile, start: number, end: number): Readable {
  if (!file.wrappedKey || !file.iv) throw new Error('Missing crypto material for SERVER-mode file');
  const iv = Buffer.from(file.iv, 'base64');
  if (iv.length !== 12) throw new Error('Range decryption needs a 96-bit GCM IV');
  const blockIndex = Math.floor(start / BLOCK);
  const counter = Buffer.alloc(16);
  iv.copy(counter, 0);
  counter.writeUInt32BE((2 + blockIndex) >>> 0, 12);
  const dek = unwrapKey(file.wrappedKey, ctx.env.masterKey);
  const decipher = createDecipheriv('aes-256-ctr', dek, counter);
  const alignedStart = blockIndex * BLOCK;
  const src = ctx.storage.createReadStream(file.storageKey, { start: alignedStart, end });
  return chain(src, decipher, skipBytes(start - alignedStart));
}

/** Can this file be range-decrypted? (GCM's 32-bit block counter must not wrap: < ~64 GiB.) */
function rangeable(file: StreamableFile, size: number): boolean {
  if (file.encMode === 'PUBLIC') return true;
  return !!file.wrappedKey && !!file.iv && size / BLOCK + 2 < 0xffffffff;
}

/** Strong validator for caching: changes whenever the stored bytes change (new storage key). */
export function fileEtag(file: { storageKey: string; sizeBytes: bigint | number }): string {
  const h = createHash('sha256').update(`${file.storageKey}:${file.sizeBytes}`).digest('base64url');
  return `"${h.slice(0, 22)}"`;
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  // ASCII fallback + RFC 5987 UTF-8 name, so accents and spaces survive in every browser.
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export interface SendFileOptions {
  disposition?: 'inline' | 'attachment';
  /** Cache-Control value. Default: revalidate every time (cheap 304 via ETag). */
  cacheControl?: string;
  /** Ignore Range and always send the whole file (e.g. a capped download link). */
  noRanges?: boolean;
}

/**
 * Send a stored file with ETag/304, Range/206 and HEAD support. Plaintext (PUBLIC) blobs are read
 * directly; SERVER blobs are decrypted (verified GCM for full reads, CTR for ranges).
 */
export function sendStoredFile(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  file: StreamableFile,
  opts: SendFileOptions = {},
): FastifyReply {
  const size = Number(file.sizeBytes);
  const etag = fileEtag(file);
  const modified = file.updatedAt ?? file.createdAt;

  reply
    .header('Accept-Ranges', 'bytes')
    // Helmet's default (same-origin) would block <video>/<img> when the web app and the API live on
    // different origins of the same site (api.example.com, or :3000/:4000 in dev). same-site still
    // stops OTHER websites from embedding a user's private files.
    .header('Cross-Origin-Resource-Policy', 'same-site')
    .header('ETag', etag)
    .header('Cache-Control', opts.cacheControl ?? 'private, no-cache')
    .header('Content-Type', file.mimeType || 'application/octet-stream')
    .header('Content-Disposition', contentDisposition(opts.disposition ?? 'attachment', file.name));
  if (modified) reply.header('Last-Modified', modified.toUTCString());

  // Conditional GET: the browser already has these exact bytes.
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) {
    return reply.code(304).send();
  }

  let range = opts.noRanges || !rangeable(file, size) ? null : parseRange(req.headers.range, size);
  // If-Range: only honour the range if the client's copy is still current.
  const ifRange = req.headers['if-range'];
  if (range && ifRange && ifRange !== etag) range = null;

  if (range === 'unsatisfiable') {
    return reply.code(416).header('Content-Range', `bytes */${size}`).send();
  }

  const isHead = req.method === 'HEAD';
  if (range) {
    const { start, end } = range;
    reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${size}`)
      .header('Content-Length', end - start + 1);
    if (isHead) return reply.send();
    const body =
      file.encMode === 'PUBLIC'
        ? ctx.storage.createReadStream(file.storageKey, { start, end })
        : decryptServerRange(ctx, file, start, end);
    return reply.send(body);
  }

  reply.code(200).header('Content-Length', size);
  if (isHead) return reply.send();
  const body =
    file.encMode === 'PUBLIC'
      ? ctx.storage.createReadStream(file.storageKey)
      : decryptServerFile(ctx, file);
  return reply.send(body);
}
