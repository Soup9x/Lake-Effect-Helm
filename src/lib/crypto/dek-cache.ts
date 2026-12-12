/**
 * In-process cache of unwrapped Data Encryption Keys.
 *
 * Without it, every credential reveal costs a KMS round trip: slow, and
 * expensive at MSP volumes where a technician opening a client page may touch
 * a dozen secrets. With it, a DEK is unwrapped once and reused for a bounded
 * window.
 *
 * The window is the whole design question. A longer TTL means fewer KMS calls
 * and a longer period during which a heap dump yields usable key material. Five
 * minutes is the default: long enough that a page load is one unwrap, short
 * enough that a revoked KMS grant takes effect while the incident is still open.
 *
 * ON ZEROING, HONESTLY: `#zero()` overwrites the buffer on eviction, and that is
 * worth doing, but it is best-effort and not a guarantee. V8 may have copied the
 * bytes during GC, the OS may have paged them out, and nothing here survives a
 * core dump taken mid-request. Treat the cache as reducing exposure time, not as
 * making key material unrecoverable.
 */
import type { EncryptionContext, KekProvider } from './kek';
import { envInt } from '../env';

/** Callers get their own bytes, so evicting the cached ones cannot reach them. */
const copyOf = (dek: Buffer): Buffer => Buffer.from(dek);

interface CacheEntry {
  dek: Buffer;
  expiresAt: number;
  /** In-flight unwraps share one promise so N concurrent reveals make one KMS call. */
  pending?: Promise<Buffer>;
}

export interface DekCacheOptions {
  ttlMs?: number;
  /** Bounded so a tenant enumeration cannot grow the cache without limit. */
  maxEntries?: number;
  now?: () => number;
}

export interface DekRequest {
  /** tenant_data_key.id — the cache key, since it identifies one exact DEK. */
  dataKeyId: string;
  wrappedDek: Buffer;
  kekId: string;
  context: EncryptionContext;
}

export class DekCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #provider: KekProvider;
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;

  #hits = 0;
  #misses = 0;

  constructor(provider: KekProvider, options: DekCacheOptions = {}) {
    this.#provider = provider;
    this.#ttlMs =
      options.ttlMs ??
      envInt('HELM_DEK_CACHE_TTL_SECONDS', process.env.HELM_DEK_CACHE_TTL_SECONDS, 300, {
        min: 1,
        max: 3600,
      }) * 1000;
    this.#maxEntries = options.maxEntries ?? 256;
    this.#now = options.now ?? Date.now;
  }

  get stats(): { hits: number; misses: number; size: number } {
    return { hits: this.#hits, misses: this.#misses, size: this.#entries.size };
  }

  /**
   * Returns the unwrapped DEK, unwrapping via the KEK provider on a miss.
   *
   * The returned Buffer is a PRIVATE COPY, never the cached one. It used to be
   * the cached Buffer itself, and eviction zeroes that in place — so a request
   * that fetched the DEK, then awaited a row lock in begin_secret_write(), could
   * have it zeroed underneath it by another request evicting the expired entry,
   * and sealField() then encrypted under 32 zero bytes: a secret unreadable to
   * Helm and recoverable by anyone holding a database dump.
   *
   * Callers must still not hold the copy past the operation that needed it —
   * keeping it in a long-lived structure defeats the TTL entirely.
   */
  async get(request: DekRequest): Promise<Buffer> {
    const now = this.#now();
    const existing = this.#entries.get(request.dataKeyId);

    if (existing) {
      if (existing.pending) {
        // Another caller is already unwrapping this exact key. Join them rather
        // than firing a second KMS call for the same answer.
        this.#hits += 1;
        return existing.pending.then(copyOf);
      }
      if (existing.expiresAt > now) {
        this.#hits += 1;
        return copyOf(existing.dek);
      }
      this.#evict(request.dataKeyId);
    }

    this.#misses += 1;

    // The placeholder this unwrap owns. When it lands, it is cached only if
    // this placeholder is still the entry: an invalidate() or clear() while
    // the KMS call was in flight removed it, and caching the result anyway
    // would quietly undo the invalidation for another whole TTL (a suspended
    // tenant's key back in memory, say). For the same reason a failure clears
    // only its own placeholder, never a newer entry that replaced it.
    const entry: CacheEntry = { dek: Buffer.alloc(0), expiresAt: now + this.#ttlMs };

    const pending = this.#provider
      .unwrapDek(request.wrappedDek, request.kekId, request.context)
      .then((dek) => {
        if (this.#entries.get(request.dataKeyId) === entry) {
          this.#store(request.dataKeyId, dek);
        } else {
          // Not cached, so nothing else will wipe it. Every caller that joined
          // this unwrap has its own copy by the time macrotasks run again.
          setImmediate(() => this.#zero(dek));
        }
        return dek;
      })
      .catch((err: unknown) => {
        // Never cache a failure: a transient KMS outage must not poison the
        // entry for the rest of the TTL.
        if (this.#entries.get(request.dataKeyId) === entry) {
          this.#entries.delete(request.dataKeyId);
        }
        throw err;
      });

    entry.pending = pending;
    this.#entries.set(request.dataKeyId, entry);

    return pending.then(copyOf);
  }

  /**
   * Drop a single key. Call this when a DEK is retired or a tenant is
   * suspended — the TTL alone would leave it usable for minutes afterwards.
   * An unwrap of that key already in flight still answers its callers, but its
   * result is not cached.
   */
  invalidate(dataKeyId: string): void {
    this.#evict(dataKeyId);
  }

  /** Drop everything. Call on KEK rotation, and on shutdown. */
  clear(): void {
    for (const id of [...this.#entries.keys()]) this.#evict(id);
  }

  #store(dataKeyId: string, dek: Buffer): void {
    if (this.#entries.size >= this.#maxEntries) {
      // Map preserves insertion order, so the first key is the oldest.
      const oldest = this.#entries.keys().next();
      if (!oldest.done) this.#evict(oldest.value);
    }
    this.#entries.set(dataKeyId, { dek, expiresAt: this.#now() + this.#ttlMs });
  }

  #evict(dataKeyId: string): void {
    const entry = this.#entries.get(dataKeyId);
    if (entry) this.#zero(entry.dek);
    this.#entries.delete(dataKeyId);
  }

  /** Best-effort overwrite. See the file header for what this does and does not achieve. */
  #zero(buffer: Buffer): void {
    if (buffer.length > 0) buffer.fill(0);
  }
}
