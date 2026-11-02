/**
 * Small helpers for fast media URLs: inline streaming, versioned (immutable-cacheable) thumbnails,
 * and the on-screen image preview used by the viewer.
 */
import { previewKind } from '@/lib/fileType';

export function withQuery(url: string, query: string): string {
  return url + (url.includes('?') ? '&' : '?') + query;
}

interface FileLike {
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string | null;
  createdAt?: string;
}

/** Changes whenever the file's bytes change, so a thumbnail URL can be cached "forever". */
export function fileRev(f: FileLike): string {
  return encodeURIComponent((f.sha256 ?? `${f.createdAt ?? ''}${f.sizeBytes ?? ''}`).slice(0, 16));
}

/** Raster images the server can thumbnail. SVG is drawn by the browser itself; GIF keeps its
 *  animation only as the original. */
export function isRasterImage(f: FileLike): boolean {
  if (previewKind(f.name, f.mimeType) !== 'image') return false;
  return !/\.(svg|gif)$/i.test(f.name) && !/svg|gif/i.test(f.mimeType ?? '');
}

/** `base` is the file's /thumb endpoint (without query). */
export function thumbUrl(base: string, f: FileLike, size: 320 | 1600 = 320): string {
  return `${base}?${size === 1600 ? 's=1600&' : ''}v=${fileRev(f)}`;
}

/** The viewer shows a ~1600 px preview instead of a big original (a "Original" button swaps). */
export function viewerPreviewUrl(base: string, f: FileLike): string | undefined {
  return isRasterImage(f) && (f.sizeBytes ?? 0) > 800_000 ? thumbUrl(base, f, 1600) : undefined;
}
