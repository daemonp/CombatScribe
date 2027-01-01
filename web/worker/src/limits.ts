// Shared upload and metadata limits. The browser bundle receives the same
// values through placeholders in home.ts, so changing them here changes the
// Worker, the browser cutter and the tests together. Keep the raw and gzip
// caps in sync with the helper (helper/src/context.blood, helper/src/main.blood).
export const MIB = 1024 * 1024;
export const MAX_RAW_MIB = 32;
export const MAX_GZIP_MIB = 8;
export const MAX_RAW_BYTES = MAX_RAW_MIB * MIB; // raw pull text cap
export const MAX_GZIP_BYTES = MAX_GZIP_MIB * MIB; // gzipped pull cap
export const MAX_COMPRESSED_BYTES = MAX_GZIP_BYTES; // gzipped upload cap
export const MAX_DECOMPRESSED_BYTES = MAX_RAW_BYTES; // decompressed log cap
export const MAX_COMPRESSED_MIB = MAX_GZIP_MIB;
export const MAX_DECOMPRESSED_MIB = MAX_RAW_MIB;
export const MAX_PULL_NUMBER = 999;

// Abuse limits for uploads.
export const RATE_CREATE_LIMIT = 10; // per 60 s per hashed client address
export const RATE_CREATE_PERIOD = 60;
export const RATE_UPLOAD_LIMIT = 120; // per 60 s per hashed client address
export const RATE_UPLOAD_PERIOD = 60;
export const MAX_ANON_SESSIONS_PER_DAY = 100;
export const MAX_ANON_TOTAL_BYTES = 2 * 1024 * MIB; // 2 GiB all time
export const MAX_ANON_DAILY_BYTES = 512 * MIB; // 512 MiB per UTC day
export const ANON_USAGE_SHARDS = 64; // fixed shard counter set in R2

// R2 custom metadata is capped at 8,192 bytes per object by Cloudflare.
export const MAX_METADATA_FIELD_BYTES = 512;
export const MAX_METADATA_TOTAL_BYTES = 8000; // leave headroom below 8,192

export const SESSION_PAGE_SIZE = 20;
export const PARSER_CACHE_LIMIT_BYTES = 64 * 1024 * 1024;
export const MAX_SESSION_GAP_MS = 4 * 60 * 60 * 1000; // 4 hours, same idea as helper raid reuse

// Loot documents (one R2 object per report).
export const MAX_LOOT_BYTES = 256 * 1024;
export const MAX_LOOT_ITEMS = 200;
