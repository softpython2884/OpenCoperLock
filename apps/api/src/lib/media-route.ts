/**
 * Route options for endpoints that serve file bytes (downloads, streaming, thumbnails).
 *
 * - A playing/seeking video issues many small Range requests and a folder of photos loads dozens of
 *   tiles at once, so these get a roomier rate limit than the API default.
 * - They are never gzip/brotli-compressed: media is already compressed, and on-the-fly compression
 *   would drop Content-Length and break byte ranges.
 */
export const MEDIA_ROUTE = {
  compress: false,
  config: { rateLimit: { max: 5000, timeWindow: '1 minute' } },
} as const;
