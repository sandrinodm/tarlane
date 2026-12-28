/**
 * Most entries a layer-owned cache keeps. Keys come from deployment configuration and provider
 * metadata, but the bound still caps memory if a provider ever publishes many key set addresses.
 */
const MAX_CACHE_ENTRIES = 64;

/**
 * Returns a copy of a cache with the entry stored, first dropping expired entries and then the
 * oldest ones so the cache never holds more than {@link MAX_CACHE_ENTRIES} entries.
 */
export function withBoundedEntry<T extends { expiresAtMs: number }>(
  cache: ReadonlyMap<string, T>,
  key: string,
  value: T,
  nowMs: number,
): ReadonlyMap<string, T> {
  const next = new Map(cache);
  next.delete(key);
  if (next.size >= MAX_CACHE_ENTRIES) {
    for (const [existingKey, entry] of next) {
      if (entry.expiresAtMs <= nowMs) {
        next.delete(existingKey);
      }
    }
  }

  for (const existingKey of next.keys()) {
    if (next.size < MAX_CACHE_ENTRIES) {
      break;
    }

    next.delete(existingKey);
  }

  next.set(key, value);
  return next;
}
