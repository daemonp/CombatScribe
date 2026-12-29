// Short shared server-side cache for JSON GET endpoints. Two layers cover both
// deployment styles:
// - Cloudflare Cache API (caches.default) works on custom domains and routes,
//   and is a no-op on *.workers.dev and previews.
// - Workers Cache (enabled in wrangler.example.jsonc) caches cacheable response
//   headers at the edge on any hostname, including *.workers.dev, and exposes
//   ctx.cache.purge() for invalidation.
// Every cache operation fails open to the origin computation.
export const SHARED_CACHE_TTL_SECONDS = 15;
export const SHARED_CACHE_ORIGIN = "https://cache.combatscribe.internal";
export const SHARED_CACHE_CONTROL = "public, max-age=0, s-maxage=15";

export interface SharedCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  delete(request: Request): Promise<boolean>;
}

export interface SharedCachePurger {
  purge(options: { tags?: string[]; pathPrefixes?: string[] }): Promise<unknown>;
}

export function sharedCacheKey(pathWithSearch: string): Request {
  return new Request(SHARED_CACHE_ORIGIN + pathWithSearch, { method: "GET" });
}

export function defaultSharedCache(): SharedCache | null {
  try {
    const store = (globalThis as unknown as { caches?: { default?: SharedCache } }).caches;
    return store && store.default ? store.default : null;
  } catch {
    return null;
  }
}

export function cacheTagsForPath(pathname: string): string[] {
  if (pathname === "/api/sessions") return ["sessions"];
  const m = /^\/api\/raids\/([0-9a-f]{32})$/.exec(pathname);
  if (m) return ["sessions", `raid-${m[1]}`];
  return [];
}

export function bypassSharedCache(request: Request): boolean {
  // Explicit ?fresh= bypass only. Browser fetch(..., {cache:"no-store"}) sends
  // Cache-Control: no-cache, which must not disable the shared cache; client
  // scripts use plain fetch and the response max-age=0 keeps browsers fresh.
  return new URL(request.url).searchParams.has("fresh");
}

export function canonicalCacheKey(pathname: string, search: string): Request {
  const params = new URLSearchParams(search);
  params.delete("fresh");
  const qs = params.toString();
  return sharedCacheKey(pathname + (qs ? "?" + qs : ""));
}

export async function withSharedCache(
  request: Request,
  cache: SharedCache | null | undefined,
  compute: () => Promise<Response>,
  ttlSeconds = SHARED_CACHE_TTL_SECONDS,
  allowBypass = true,
): Promise<Response> {
  if (!cache) return compute();
  if (allowBypass && bypassSharedCache(request)) return compute();
  const url = new URL(request.url);
  const key = canonicalCacheKey(url.pathname, url.search);
  const cacheControl = `public, max-age=0, s-maxage=${ttlSeconds}`;
  const tags = cacheTagsForPath(url.pathname);
  let hit: Response | undefined;
  try {
    hit = await cache.match(key);
  } catch {
    hit = undefined;
  }
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set("X-Cache", "HIT");
    headers.set("Cache-Control", cacheControl);
    if (tags.length > 0) headers.set("Cache-Tag", tags.join(","));
    return new Response(hit.body, { status: hit.status, headers });
  }
  const response = await compute();
  if (response.status !== 200) return response;
  let body: ArrayBuffer;
  try {
    body = await response.clone().arrayBuffer();
  } catch {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", cacheControl);
  if (tags.length > 0) headers.set("Cache-Tag", tags.join(","));
  headers.set("X-Cache", "MISS");
  const out = new Response(body, { status: 200, headers });
  try {
    await cache.put(key, out.clone());
  } catch {
    // fail open: still return the fresh response
  }
  return out;
}

export async function invalidateSharedCache(
  cache: SharedCache | null | undefined,
  raidId: string,
  purger?: SharedCachePurger | null,
): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  if (cache) {
    const keys = [sharedCacheKey("/api/sessions"), sharedCacheKey(`/api/raids/${raidId}`)];
    for (const key of keys) tasks.push(cache.delete(key).catch(() => false));
  }
  if (purger) {
    try {
      tasks.push(
        Promise.resolve(purger.purge({ tags: ["sessions", `raid-${raidId}`] })).catch(() => undefined),
      );
    } catch {
      // fail open: cancellation is best effort
    }
  }
  await Promise.all(tasks);
}
