/**
 * Image thumbnails for the grid views.
 *
 * Before: every tile downloaded the FULL image (a multi-MB photo for a 64 px tile) with no caching,
 * and in media-heavy folders those downloads hogged the browser's ~6 connections so even the next
 * folder listing had to wait. Now a tile gets a ~10-30 KB WebP, generated once and cached on disk.
 *
 * Privacy: thumbnails of SERVER-encrypted images are stored ENCRYPTED with that file's own key
 * (AES-256-GCM, fresh IV), so the cache never holds a readable preview of a private photo; once the
 * file is deleted its key is gone and the cached thumbnail is unreadable (and later swept).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import { unwrapKey } from '@opencoperlock/shared';
import { prisma } from '../db.js';
import type { AppContext } from '../context.js';
import { decryptServerFile } from './download.js';
import { fileEtag, type StreamableFile } from './stream.js';

/** 320 px = grid tile; 1600 px = on-screen preview in the viewer (instead of a multi-MB original). */
export const THUMB_SIZES = [320, 1600] as const;
export type ThumbSize = (typeof THUMB_SIZES)[number];
export const THUMB_PX: ThumbSize = 320;
const QUALITY: Record<ThumbSize, number> = { 320: 72, 1600: 80 };
/** Don't decode absurdly large sources just for a tile (falls back to the icon). */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const THUMB_MIME = /^image\/(jpeg|pjpeg|png|webp|gif|avif|tiff|heic|heif)$/i;
const THUMB_EXT = /\.(jpe?g|png|webp|gif|avif|tiff?|heic|heif)$/i;

// One libvips thread per image, and our own small job pool: a burst of tiles can't saturate the CPU.
sharp.concurrency(1);
sharp.cache(false);
const MAX_JOBS = Math.min(4, Math.max(2, cpus().length));
let running = 0;
const waiting: (() => void)[] = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_JOBS) await new Promise<void>((r) => waiting.push(r));
  running += 1;
  try {
    return await fn();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}
/** Concurrent requests for the same tile share one generation. */
const inflight = new Map<string, Promise<Buffer | null>>();

export type ThumbSource = StreamableFile & { id: string };

export function isThumbable(name: string, mime: string): boolean {
  return THUMB_MIME.test(mime) || THUMB_EXT.test(name);
}

export function thumbCacheDir(ctx: AppContext): string {
  return resolve(ctx.env.THUMB_CACHE_PATH ?? join(dirname(resolve(ctx.env.STORAGE_PATH)), 'thumbs'));
}

export function parseThumbSize(v: unknown): ThumbSize {
  return Number(v) === 1600 ? 1600 : 320;
}

/** Cache file for one (file, content version, size). The version part changes with the bytes. */
function cachePath(ctx: AppContext, file: ThumbSource, px: ThumbSize): string | null {
  if (!/^[a-z0-9]+$/i.test(file.id)) return null; // ids are cuids; refuse anything path-like
  const ver = fileEtag(file).replace(/"/g, '');
  return join(thumbCacheDir(ctx), file.id.slice(0, 2), `${file.id}-${ver}-${px}`);
}

function encryptWith(dek: Buffer, data: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', dek, iv);
  const ct = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}
function decryptWith(dek: Buffer, blob: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', dek, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

async function readSource(ctx: AppContext, file: ThumbSource): Promise<Buffer> {
  const stream =
    file.encMode === 'PUBLIC' ? ctx.storage.createReadStream(file.storageKey) : decryptServerFile(ctx, file);
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += (chunk as Buffer).length;
    if (total > MAX_SOURCE_BYTES) {
      stream.destroy();
      throw new Error('source too large');
    }
    parts.push(chunk as Buffer);
  }
  return Buffer.concat(parts);
}

async function render(source: Buffer, px: ThumbSize): Promise<Buffer> {
  return sharp(source, { failOn: 'none', limitInputPixels: 120_000_000, animated: false })
    .rotate() // honour EXIF orientation (phone photos)
    .resize(px, px, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: QUALITY[px], effort: 4 })
    .toBuffer();
}

/**
 * Return the WebP thumbnail for an image file, generating and caching it on first request.
 * `null` = not an image we can thumbnail (unsupported format, too big, corrupt): show the icon.
 */
export async function getThumbnail(
  ctx: AppContext,
  file: ThumbSource,
  px: ThumbSize = THUMB_PX,
): Promise<Buffer | null> {
  if (file.encMode === 'ZK' || !isThumbable(file.name, file.mimeType)) return null;
  if (Number(file.sizeBytes) > MAX_SOURCE_BYTES || Number(file.sizeBytes) === 0) return null;
  const path = cachePath(ctx, file, px);
  if (!path) return null;
  const isPlain = file.encMode === 'PUBLIC';
  const dek = isPlain ? null : file.wrappedKey ? unwrapKey(file.wrappedKey, ctx.env.masterKey) : null;
  if (!isPlain && !dek) return null;

  // 1) Cache hit (or a remembered failure).
  try {
    const blob = await readFile(path);
    if (blob.length === 0) return null; // failure marker: this source can't be thumbnailed
    return dek ? decryptWith(dek, blob) : blob;
  } catch {
    /* miss */
  }

  // 2) Generate once, even if many tiles ask at the same time.
  const pending = inflight.get(path);
  if (pending) return pending;
  const job = withSlot(async () => {
    let out: Buffer | null = null;
    try {
      out = await render(await readSource(ctx, file), px);
    } catch {
      out = null;
    }
    try {
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, out ? (dek ? encryptWith(dek, out) : out) : Buffer.alloc(0), { mode: 0o600 });
      await rename(tmp, path);
    } catch {
      /* cache dir not writable: still serve the freshly made thumbnail */
    }
    return out;
  }).finally(() => inflight.delete(path));
  inflight.set(path, job);
  return job;
}

/**
 * Remove cached thumbnails whose file is gone or whose content changed (new version). Run by the
 * periodic maintenance pass. Returns how many cache entries were deleted.
 */
export async function sweepThumbnails(ctx: AppContext): Promise<number> {
  const root = thumbCacheDir(ctx);
  let shards: string[];
  try {
    shards = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const shard of shards) {
    let names: string[];
    try {
      names = await readdir(join(root, shard));
    } catch {
      continue;
    }
    const entries = names
      .map((n) => ({ n, m: /^([a-z0-9]+)-(.+)-(\d+)$/i.exec(n) }))
      .filter((e) => e.m || e.n.endsWith('.tmp'));
    const ids = [...new Set(entries.filter((e) => e.m).map((e) => e.m![1]!))];
    const rows = ids.length
      ? await prisma.fileObject.findMany({
          where: { id: { in: ids }, deletedAt: null },
          select: { id: true, storageKey: true, sizeBytes: true },
        })
      : [];
    const current = new Map(rows.map((r) => [r.id, fileEtag(r).replace(/"/g, '')]));
    for (const e of entries) {
      const stale =
        !e.m || current.get(e.m[1]!) !== e.m[2] || !THUMB_SIZES.includes(Number(e.m[3]) as ThumbSize);
      if (!stale) continue;
      await rm(join(root, shard, e.n), { force: true }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

/** Reply with a file's thumbnail: long-lived immutable cache (URLs carry a version), 304 on
 *  revalidation, 415 when there is none (the client then shows the file-type icon). */
export async function sendThumbnail(
  ctx: AppContext,
  req: import('fastify').FastifyRequest,
  reply: import('fastify').FastifyReply,
  file: ThumbSource,
  px: ThumbSize = THUMB_PX,
) {
  const etag = `"t${px}-${fileEtag(file).replace(/"/g, '')}"`;
  const cache = 'private, max-age=31536000, immutable';
  reply.header('Cross-Origin-Resource-Policy', 'same-site'); // see sendStoredFile
  if (req.headers['if-none-match'] === etag) {
    return reply.code(304).header('ETag', etag).header('Cache-Control', cache).send();
  }
  const buf = await getThumbnail(ctx, file, px);
  if (!buf) {
    return reply.code(415).header('Cache-Control', 'private, max-age=600').send({ error: 'No thumbnail' });
  }
  return reply
    .header('Content-Type', 'image/webp')
    .header('Cache-Control', cache)
    .header('ETag', etag)
    .header('Content-Length', buf.length)
    .send(buf);
}
