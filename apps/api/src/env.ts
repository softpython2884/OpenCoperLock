/**
 * Centralised, validated configuration. Every environment variable the API reads
 * passes through this schema once at boot, so the rest of the code can rely on a
 * fully-typed, present config and we fail fast on misconfiguration.
 */
import { z } from 'zod';
import { loadMasterKey } from '@opencoperlock/shared';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().positive().default(4000),
  // Address the API binds to. Set to 127.0.0.1 when an nginx reverse proxy is in front,
  // so the API can't be reached directly (which would allow X-Forwarded-For spoofing).
  API_HOST: z.string().default('0.0.0.0'),
  APP_URL: z.string().url().default('http://localhost:3000'),

  // Reverse-proxy trust. Controls how req.ip is derived from X-Forwarded-For, which feeds
  // rate limiting, session IP tracking and audit logs. Values:
  //   "false" (default) — no proxy; use the socket address.
  //   "true"            — trust the whole X-Forwarded-For chain (only if the API is not
  //                       directly reachable).
  //   a number          — trust that many proxy hops (e.g. "1" for a single nginx).
  //   IPs/subnets       — comma-separated trusted proxy addresses (e.g. "127.0.0.1,::1").
  TRUST_PROXY: z.string().default('false'),

  DATABASE_URL: z.string().min(1),

  MASTER_KEY: z.string().min(1),
  SESSION_SECRET: z.string().min(16),

  STORAGE_DRIVER: z.enum(['local']).default('local'),
  STORAGE_PATH: z.string().default('/data/storage'),
  QUARANTINE_PATH: z.string().default('/data/quarantine'),
  // Where generated image thumbnails are cached (encrypted like their source). Defaults to a
  // `thumbs` folder next to STORAGE_PATH. Safe to wipe: thumbnails are rebuilt on demand.
  THUMB_CACHE_PATH: z.string().optional(),

  DEFAULT_USER_QUOTA_BYTES: z.coerce.number().int().nonnegative().default(10_737_418_240),
  REMOTE_UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(2_147_483_648),

  // Maintenance / retention
  AUDIT_RETENTION_DAYS: z.coerce.number().int().positive().default(90),
  JOB_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // How long items stay in the Trash before being purged automatically.
  TRASH_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  ORPHAN_GRACE_HOURS: z.coerce.number().int().positive().default(24),
  MAINTENANCE_INTERVAL_HOURS: z.coerce.number().int().positive().default(24),

  // IP rate limiting. Disabled in tests so a shared client IP doesn't trip limits.
  RATE_LIMIT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  CLAMAV_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  CLAMAV_HOST: z.string().default('clamav'),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),

  VIRUSTOTAL_API_KEY: z.string().optional().default(''),

  // ── Version tracking & self-update ──────────────────────────────────────────
  // The GitHub repo to check for new versions, and the branch we track.
  GITHUB_REPO: z.string().default('softpython2884/OpenCoperLock'),
  UPDATE_BRANCH: z.string().default('main'),
  // Optional token to raise GitHub's unauthenticated rate limit (read-only is enough).
  GITHUB_TOKEN: z.string().optional().default(''),
  // Gate the one-click admin self-update. Disable on hosts where updates are managed
  // externally (e.g. CI/CD) so the button can't trigger an in-place rebuild.
  SELF_UPDATE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Display name advertised for the WebDAV root (DAV:displayname). Clients that honour it
  // (Finder, Cyberduck, GNOME…) label the mount with this. Keep it short — some clients (and
  // rename fields) truncate long names. NOTE: Windows Explorer ignores this and labels the
  // mapped drive from the URL's last path segment instead.
  WEBDAV_NAME: z.string().default('OpenCoper'),
});

export type Env = z.infer<typeof envSchema> & { masterKey: Buffer };

let cached: Env | null = null;

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  // Validate and decode the master key once so failures surface at boot, not first upload.
  const masterKey = loadMasterKey(parsed.data.MASTER_KEY);
  cached = { ...parsed.data, masterKey };
  return cached;
}
