/**
 * Shared low-level helpers used by every provider:
 *   - `pMap`   — bounded-concurrency map (ulimit safety on macOS)
 *   - `listJsonlFiles` — recursive walker that yields *.jsonl paths, packed ones too
 *   - `loadCache` / `saveCache` — disk-cache I/O with versioned envelope
 *   - `loadShardedCache` / `saveShardedCache` — the same, split into shard files
 *   - `JsonlLines` — line reader that tracks where a tail read resumes
 *
 * Providers also share an "incremental scan" workflow: for each file,
 * decide whether it's unchanged (reuse), appended (parse tail), or
 * invalidated (full re-parse). That decision is identical across
 * providers and is captured in `decideFileState`.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readdir, readFile, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream';
// A named import of createZstdDecompress fails to load on Node versions that lack it.
import * as zlib from 'node:zlib';
import type { CacheFile, FileCacheRecord } from './types.ts';

/**
 * Map-with-concurrency-limit. Avoids opening 5000 file descriptors at once,
 * which on Linux is fine but on macOS hits ulimit at 256.
 */
export async function pMap<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * A log can be packed in place: `x.jsonl` becomes `x.jsonl.zst` (Codex reads
 * such rollouts itself) or `x.jsonl.gz`, with the same mtime. Its cache record
 * and its displayed path stay those of the plain file.
 */
const PACKED_SUFFIXES = ['.zst', '.gz'] as const;

function packedSuffix(path: string): string | undefined {
  return PACKED_SUFFIXES.find((suffix) => path.endsWith(`.jsonl${suffix}`));
}

/** Path the log has, or had, when it is not packed. */
export function plainLogPath(file: string): string {
  const suffix = packedSuffix(file);
  return suffix === undefined ? file : file.slice(0, -suffix.length);
}

/** Every name a log can have, the one that counts first. */
function logNames(plain: string): string[] {
  return [plain, ...PACKED_SUFFIXES.map((suffix) => plain + suffix)];
}

/** The file that holds the log with this plain path now, packed or not. */
export function logFileOnDisk(plainPath: string): string | undefined {
  return logNames(plainPath).find((file) => existsSync(file));
}

/**
 * Recursively collect every `*.jsonl` file under `root`, and the packed file
 * of each log that has no plain one. Errors on unreadable
 * directories are swallowed — a deleted/permission-denied subdir shouldn't
 * fail the whole scan.
 */
export async function listJsonlFiles(root: string): Promise<string[]> {
  const out: string[] = [];

  async function walk(dir: string): Promise<void> {
    let entries: { name: string; isDirectory: boolean; isFile: boolean }[];
    try {
      const raw = await readdir(dir, { withFileTypes: true });
      entries = raw.map((d) => ({
        name: d.name,
        isDirectory: d.isDirectory(),
        isFile: d.isFile(),
      }));
    } catch {
      return;
    }
    const subdirs: string[] = [];
    const names = new Set(entries.filter((e) => e.isFile).map((e) => e.name));
    for (const e of entries) {
      if (e.isDirectory) {
        subdirs.push(join(dir, e.name));
        continue;
      }
      const plain = plainLogPath(e.name);
      if (!e.isFile || !plain.endsWith('.jsonl')) continue;
      // The same choice as in logFileOnDisk.
      if (logNames(plain).find((name) => names.has(name)) === e.name) out.push(join(dir, e.name));
    }
    await Promise.all(subdirs.map(walk));
  }

  await walk(root);
  return out;
}

/**
 * Memoized cache layer. Both `loadCache` and `saveCache` keep an
 * in-process mirror keyed by `cachePath`, so repeated scans inside the
 * same process don't pay the disk round-trip + JSON.parse / stringify
 * cost on a 30MB+ file. The on-disk copy is still the source of truth
 * across process restarts; the in-memory copy is what subsequent
 * `loadCache` calls return until the process exits.
 */
const inMemoryCache = new Map<string, CacheFile<unknown>>();

export async function loadCache<T>(
  cachePath: string,
  expectedVersion: number,
): Promise<CacheFile<T>> {
  const cached = inMemoryCache.get(cachePath);
  if (cached && cached.version === expectedVersion) {
    return cached as CacheFile<T>;
  }
  await removeStaleTempFiles(cachePath);
  try {
    const raw = await readFile(cachePath, 'utf-8').catch(() => null);
    if (raw == null) {
      const empty: CacheFile<T> = { version: expectedVersion, files: {} };
      inMemoryCache.set(cachePath, empty);
      return empty;
    }
    const data = JSON.parse(raw) as CacheFile<T>;
    if (data?.version !== expectedVersion) {
      const empty: CacheFile<T> = { version: expectedVersion, files: {} };
      inMemoryCache.set(cachePath, empty);
      return empty;
    }
    inMemoryCache.set(cachePath, data);
    return data;
  } catch {
    const empty: CacheFile<T> = { version: expectedVersion, files: {} };
    inMemoryCache.set(cachePath, empty);
    return empty;
  }
}

/**
 * Track the latest in-flight write per cachePath so concurrent saves
 * serialize cleanly instead of racing each other (two writers
 * stringifying and overlapping their writes corrupt the file).
 */
const pendingWrites = new Map<string, Promise<void>>();

/**
 * Update both layers of the cache. The in-memory copy is set
 * synchronously so the very next `loadCache` reflects the change; the
 * disk write is chained onto any in-flight write for the same path so
 * we never overlap two writers on the same file. The returned promise
 * resolves only once *this* save has hit disk — but callers who care
 * about response latency more than write durability can run it in the
 * background via `void saveCache(...)` and rely on the in-memory
 * mirror until next time. It never rejects: a failed write is logged and
 * leaves the previous cache file in place.
 */
export async function saveCache<T>(cachePath: string, cache: CacheFile<T>): Promise<void> {
  inMemoryCache.set(cachePath, cache as CacheFile<unknown>);
  const prev = pendingWrites.get(cachePath) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      await mkdir(dirname(cachePath), { recursive: true });
      await writeFileAtomic(cachePath, JSON.stringify(cache));
    });
  pendingWrites.set(cachePath, next);
  // Clean up the map once this write is done so the Map doesn't pin
  // outdated promises forever.
  next.finally(() => {
    if (pendingWrites.get(cachePath) === next) pendingWrites.delete(cachePath);
  }).catch(() => undefined);
  try {
    await next;
  } catch (err) {
    console.warn(`tokens-gone: could not write cache ${cachePath}:`, err);
  }
}

/**
 * Await every in-flight background `saveCache` write. Callers that fire
 * writes via `void saveCache(...)` (to avoid blocking response latency)
 * use this to drain them before tearing down — e.g. tests removing their
 * temp dir, or a graceful shutdown — so a write doesn't land after the
 * directory is gone (ENOENT) and surface as an unhandled rejection.
 */
export async function flushCacheWrites(): Promise<void> {
  await Promise.allSettled([...pendingWrites.values()]);
}

export type FileInfo = {
  /** Plain path of the log; its cache record is stored under it. */
  path: string;
  /** The file to read: `path` itself, or its packed copy. */
  file: string;
  packed: boolean;
  /** Size of `file`. */
  size: number;
  mtimeMs: number;
};

/** Null when the file is gone. */
export async function statLog(file: string): Promise<FileInfo | null> {
  try {
    const s = await stat(file);
    const path = plainLogPath(file);
    return { path, file, packed: path !== file, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

/** Size for the cache record: always that of the plain file, so unpacking a log leaves its record valid. */
export function recordSize(info: FileInfo, parsed: { offset: number }): number {
  return info.packed ? parsed.offset : info.size;
}

const NO_ZSTD = 'reading .zst needs Node 22.15 or newer';
const warnedPacked = new Set<string>();

function warnUnreadable(file: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const key = message === NO_ZSTD ? message : file;
  if (warnedPacked.has(key)) return;
  warnedPacked.add(key);
  console.warn(`tokens-gone: could not read packed log ${file}: ${message}`);
}

/** What `read` gives, or undefined when its file is gone. */
export async function ifPresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Parse a whole log and tell which file was read: one packed since it was
 * listed is read from its packed copy. Undefined when the log is gone, or
 * packed and unreadable (corrupt, or zstd on an older Node); that is reported
 * once and does not fail the scan.
 */
export async function parseWhole<T>(
  listed: FileInfo,
  parse: (file: string) => Promise<T>,
): Promise<{ info: FileInfo; parsed: T } | undefined> {
  let info = listed;
  try {
    let parsed = await ifPresent(() => parse(info.file));
    if (parsed === undefined) {
      const file = logFileOnDisk(listed.path);
      const now = file === undefined ? null : await statLog(file);
      if (!now) return undefined;
      info = now;
      parsed = await ifPresent(() => parse(now.file));
    }
    return parsed === undefined ? undefined : { info, parsed };
  } catch (err) {
    if (!info.packed) throw err;
    warnUnreadable(info.file, err);
    return undefined;
  }
}

/**
 * True when a packed log holds less than its record was made from: an old copy
 * left beside a log that went on and was deleted, or a cut file. The record is
 * then the better source.
 */
export function holdsLess<T>(info: FileInfo, parsed: { offset: number }, record: FileCacheRecord<T> | undefined): boolean {
  return info.packed && record !== undefined && parsed.offset < (record.offset ?? record.size);
}

export type FileState<T> =
  /** Cached file is byte-identical — return its entries verbatim. */
  | { kind: 'unchanged'; cached: FileCacheRecord<T> }
  /** File grew — parse the tail starting at `fromOffset`. */
  | { kind: 'appended'; cached: FileCacheRecord<T>; fromOffset: number }
  /** Cold or invalidated — full re-parse. */
  | { kind: 'cold' };

/**
 * Decide how to handle a file given its cache record and current stat.
 *
 * "Appended" requires the file to have grown AND mtime to not have moved
 * backwards — a backwards mtime usually means the file was rewritten and
 * we should re-parse from scratch to be safe. The tail starts at the
 * record's `offset` (end of the last complete line), not at its size.
 *
 * Packing keeps the mtime and changes the size, so a packed log is compared by
 * mtime alone. It never grows: any other mtime means a full re-parse.
 */
export function decideFileState<T>(
  info: FileInfo,
  cached: FileCacheRecord<T> | undefined,
): FileState<T> {
  if (!cached || cached.outdated) return { kind: 'cold' };
  if (cached.mtimeMs === info.mtimeMs && (info.packed || cached.size === info.size)) {
    return { kind: 'unchanged', cached };
  }
  if (info.packed) return { kind: 'cold' };
  const fromOffset = cached.offset ?? cached.size;
  if (info.size > cached.size && info.size >= fromOffset && cached.mtimeMs <= info.mtimeMs) {
    return { kind: 'appended', cached, fromOffset };
  }
  return { kind: 'cold' };
}

const READ_CHUNK_BYTES = 1024 * 1024;

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Each chunk is valid only until the next one is read. */
async function* plainChunks(path: string, start: number, chunkBytes: number): AsyncGenerator<Buffer> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    let pos = start;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) return;
      pos += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

async function* unpackedChunks(path: string): AsyncGenerator<Buffer> {
  const gzip = path.endsWith('.gz');
  if (!gzip && typeof zlib.createZstdDecompress !== 'function') {
    throw new Error(NO_ZSTD);
  }
  const { size } = await stat(path);
  let start = 0;
  while (start < size) {
    const unpack = gzip ? zlib.createGunzip() : zlib.createZstdDecompress();
    // An error of either stream destroys `unpack`, which makes the loop below throw it.
    pipeline(createReadStream(path, { start }), unpack, () => undefined);
    try {
      for await (const chunk of unpack) yield chunk;
    } finally {
      unpack.destroy();
    }
    // Some Node versions end the zstd stream after the first of several frames, without an error.
    if (gzip || !(unpack.bytesWritten > 0)) return;
    start += unpack.bytesWritten;
  }
}

/**
 * Line reader for append-only JSONL logs that tracks where to resume. A packed
 * log is read whole, with offsets of its plain content.
 *
 * `endOffset` is the byte offset just past the last complete line yielded.
 * A final line without a trailing newline is yielded only when it is valid
 * JSON; otherwise it is a write in progress, so it is not yielded and
 * `endOffset` stays at its start, letting the next tail read pick it up whole.
 */
export class JsonlLines implements AsyncIterable<string> {
  endOffset: number;

  constructor(
    private readonly path: string,
    private readonly start: number,
    /** Read about this many bytes at most; the line cut by the limit is not yielded. */
    private readonly limit = Infinity,
  ) {
    this.endOffset = start;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    const packed = packedSuffix(this.path) !== undefined;
    // Bytes of the current line that started in an earlier chunk.
    let carry: Buffer[] = [];
    let pos = packed ? 0 : this.start;
    const chunkBytes = Math.min(READ_CHUNK_BYTES, this.limit);
    for await (const chunk of packed ? unpackedChunks(this.path) : plainChunks(this.path, pos, chunkBytes)) {
      const chunkStart = pos;
      pos += chunk.length;
      let lineStart = 0;
      let nl: number;
      while ((nl = chunk.indexOf(0x0a, lineStart)) !== -1) {
        let line: Buffer = chunk.subarray(lineStart, nl);
        if (carry.length > 0) {
          carry.push(line);
          line = Buffer.concat(carry);
          carry = [];
        }
        lineStart = nl + 1;
        this.endOffset = chunkStart + lineStart;
        const end = line.length > 0 && line[line.length - 1] === 0x0d ? line.length - 1 : line.length;
        yield line.toString('utf-8', 0, end);
      }
      // The next read overwrites the chunk, so the partial tail must be copied.
      if (lineStart < chunk.length) carry.push(Buffer.from(chunk.subarray(lineStart)));
      if (pos - (packed ? 0 : this.start) >= this.limit) break;
    }
    if (carry.length > 0) {
      const last = Buffer.concat(carry).toString('utf-8');
      if (isJson(last)) {
        this.endOffset = pos;
        yield last;
      }
    }
  }
}

/** Best effort: some platforms (Windows) can't open a directory for syncing. */
async function syncDir(dir: string): Promise<void> {
  const fh = await open(dir, 'r').catch(() => undefined);
  if (!fh) return;
  try {
    await fh.sync();
  } catch {
    // Not supported here; the renames are as durable as the platform allows.
  } finally {
    await fh.close();
  }
}

function shardFileName(key: string): string {
  return `${createHash('sha1').update(key).digest('hex')}.json`;
}

type ShardFile<T> = {
  version: number;
  key: string;
  files: Record<string, FileCacheRecord<T>>;
};

/**
 * Cache split into shards, one JSON file per shard key, so a scan rewrites
 * only the shards whose records changed. Records are looked up by path; the
 * caller decides which shard a record belongs to.
 */
export class ShardedCache<T> {
  private readonly shards = new Map<string, Map<string, FileCacheRecord<T>>>();
  private readonly shardOfPath = new Map<string, string>();
  /** Shard keys with changes not yet written. */
  readonly dirty = new Set<string>();
  /** Shard files that could not be read; never overwritten, they may hold the only copy of deleted logs. */
  readonly unreadable = new Set<string>();
  /** Single-file cache this one was migrated from; removed after the first full save. */
  legacyPath: string | undefined;

  get(path: string): FileCacheRecord<T> | undefined {
    const key = this.shardOfPath.get(path);
    return key === undefined ? undefined : this.shards.get(key)?.get(path);
  }

  set(key: string, record: FileCacheRecord<T>): void {
    const previousKey = this.shardOfPath.get(record.path);
    if (previousKey !== undefined && previousKey !== key) {
      this.shards.get(previousKey)?.delete(record.path);
      this.dirty.add(previousKey);
    }
    let shard = this.shards.get(key);
    if (!shard) {
      shard = new Map();
      this.shards.set(key, shard);
    }
    shard.set(record.path, record);
    this.shardOfPath.set(record.path, key);
    this.dirty.add(key);
  }

  *records(): IterableIterator<FileCacheRecord<T>> {
    for (const shard of this.shards.values()) yield* shard.values();
  }

  /** Serialized shard, or undefined when nothing is left in it. */
  serialize(key: string, version: number): string | undefined {
    const shard = this.shards.get(key);
    if (!shard || shard.size === 0) return undefined;
    const file: ShardFile<T> = { version, key, files: Object.fromEntries(shard) };
    return JSON.stringify(file);
  }
}

const shardedCaches = new Map<string, Promise<ShardedCache<unknown>>>();

const TMP_SUFFIX = '.tmp';

/**
 * Load every shard under `dir`, memoized per process like `loadCache`.
 * Records of `upgradableVersion` are loaded as `outdated`, so existing logs are
 * parsed again while records of deleted logs survive. Shards of any other
 * version are skipped and an unparsable shard is renamed to `*.corrupt`, so
 * their files get re-parsed without overwriting what was there. A shard that
 * cannot be read stays untouched and is not saved by this process. When
 * `legacyPath` (the old single-file cache) still exists, its records are
 * migrated first and shards override them: the legacy file is only deleted
 * once every shard has been written.
 */
export function loadShardedCache<T>(
  dir: string,
  version: number,
  upgradableVersion: number,
  legacyPath: string,
  keyOf: (path: string) => string,
): Promise<ShardedCache<T>> {
  let memo = shardedCaches.get(dir);
  if (!memo) {
    memo = readShardedCache<T>(dir, version, upgradableVersion, legacyPath, keyOf);
    shardedCaches.set(dir, memo);
  }
  return memo as Promise<ShardedCache<T>>;
}

async function readShardedCache<T>(
  dir: string,
  version: number,
  upgradableVersion: number,
  legacyPath: string,
  keyOf: (path: string) => string,
): Promise<ShardedCache<T>> {
  const cache = new ShardedCache<T>();
  const legacy = await readLegacyCache<T>(legacyPath, version, upgradableVersion);
  if (legacy) {
    for (const record of Object.values(legacy.files)) cache.set(keyOf(record.path), record);
    cache.legacyPath = legacyPath;
  }

  const names = await readdir(dir).catch(() => [] as string[]);
  // Left behind by a process that died mid-write.
  await Promise.all(
    names.filter((name) => name.endsWith(TMP_SUFFIX)).map((name) => unlink(join(dir, name)).catch(() => undefined)),
  );
  const shards = await pMap(
    names.filter((name) => name.endsWith('.json')),
    16,
    async (name) => {
      try {
        return await readShard<T>(join(dir, name), version, upgradableVersion);
      } catch (err) {
        if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) cache.unreadable.add(name);
        return undefined;
      }
    },
  );
  for (const shard of shards) {
    if (!shard) continue;
    for (const record of Object.values(shard.files)) cache.set(shard.key, record);
  }
  // Shards just read match the disk; only a migration or an upgrade leaves work to write.
  if (!legacy) {
    cache.dirty.clear();
    for (const shard of shards) if (shard && shard.version !== version) cache.dirty.add(shard.key);
  }
  return cache;
}

/** The file when its version is usable, with the records of an upgradable one marked `outdated`. */
function currentRecords<T, F extends CacheFile<T>>(
  file: F,
  version: number,
  upgradableVersion: number,
): F | undefined {
  if (file.version === version) return file;
  if (file.version !== upgradableVersion) return undefined;
  for (const record of Object.values(file.files)) record.outdated = true;
  return file;
}

async function readLegacyCache<T>(
  path: string,
  version: number,
  upgradableVersion: number,
): Promise<CacheFile<T> | undefined> {
  const raw = await readFile(path, 'utf-8').catch(() => null);
  if (raw == null) return undefined;
  try {
    const data = JSON.parse(raw) as CacheFile<T>;
    return data?.files ? currentRecords(data, version, upgradableVersion) : undefined;
  } catch {
    return undefined;
  }
}

async function readShard<T>(
  path: string,
  version: number,
  upgradableVersion: number,
): Promise<ShardFile<T> | undefined> {
  const raw = await readFile(path, 'utf-8');
  let data: ShardFile<T>;
  try {
    data = JSON.parse(raw) as ShardFile<T>;
  } catch {
    await rename(path, `${path}.corrupt`).catch(() => undefined);
    return undefined;
  }
  if (typeof data?.key !== 'string' || !data.files) return undefined;
  return currentRecords(data, version, upgradableVersion);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/** Older than any real write takes; a live writer's pid may have been reused. */
const STALE_TEMP_MS = 60 * 60_000;

/**
 * Remove temp files that a killed `writeFileAtomic` left next to `path`.
 * Recent temp files of a live process (another dashboard or a `report` run
 * sharing the cache) are kept: deleting one would fail that process's rename.
 */
async function removeStaleTempFiles(path: string): Promise<void> {
  const dir = dirname(path);
  const prefix = `${basename(path)}.`;
  const names = await readdir(dir).catch((): string[] => []);
  await Promise.all(
    names.map(async (name) => {
      if (!name.startsWith(prefix) || !name.endsWith(TMP_SUFFIX)) return;
      const pid = Number(name.slice(prefix.length, -TMP_SUFFIX.length));
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
      const file = join(dir, name);
      if (isProcessAlive(pid)) {
        const info = await stat(file).catch(() => undefined);
        if (!info || Date.now() - info.mtimeMs < STALE_TEMP_MS) return;
      }
      await unlink(file).catch(() => undefined);
    }),
  );
}

/** Write via a synced temp file and rename, so a crash leaves the old or the new content. */
async function writeFileAtomic(path: string, body: string): Promise<void> {
  const tmp = `${path}.${process.pid}${TMP_SUFFIX}`;
  try {
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(body);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * Write the dirty shards of `cache` in the background, serialized per `dir`
 * like `saveCache`. Each shard is written to a temp file and renamed so a
 * crash never leaves a truncated shard. Shards that fail stay dirty.
 */
export function saveShardedCache<T>(dir: string, version: number, cache: ShardedCache<T>): Promise<void> {
  const prev = pendingWrites.get(dir) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    // Let the scan's caller respond before serializing blocks the event loop.
    .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
    .then(async () => {
      const keys = [...cache.dirty];
      if (keys.length === 0) return;
      cache.dirty.clear();
      let failed = false;
      try {
        await mkdir(dir, { recursive: true });
      } catch {
        for (const key of keys) cache.dirty.add(key);
        return;
      }
      for (const key of keys) {
        const name = shardFileName(key);
        if (cache.unreadable.has(name)) {
          cache.dirty.add(key);
          failed = true;
          continue;
        }
        const path = join(dir, name);
        try {
          const body = cache.serialize(key, version);
          if (body === undefined) {
            await unlink(path).catch(() => undefined);
            continue;
          }
          await writeFileAtomic(path, body);
        } catch {
          cache.dirty.add(key);
          failed = true;
        }
      }
      if (!failed && cache.legacyPath) {
        // The renames must be durable before the only other copy goes away.
        await syncDir(dir);
        await unlink(cache.legacyPath).catch(() => undefined);
        cache.legacyPath = undefined;
      }
    });
  pendingWrites.set(dir, next);
  next.finally(() => {
    if (pendingWrites.get(dir) === next) pendingWrites.delete(dir);
  }).catch(() => undefined);
  return next;
}
