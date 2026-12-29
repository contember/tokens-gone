import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, truncate, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { flushCacheWrites, JsonlLines, listJsonlFiles } from '../server/providers/base';
import { claudeProvider } from '../server/providers/claude';
import { codexProvider } from '../server/providers/codex';
import type { Provider } from '../server/providers/types';

let dir: string;
let data: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'packed-logs-'));
  data = join(dir, 'data');
});

afterEach(async () => {
  await flushCacheWrites();
  await rm(dir, { recursive: true, force: true });
});

type Suffix = '.zst' | '.gz';

/** What `zstd --rm` and `gzip` do: the packed file replaces the plain one and keeps its mtime. */
async function pack(path: string, suffix: Suffix): Promise<string> {
  const { atime, mtime } = await stat(path);
  const plain = await readFile(path);
  const packed = path + suffix;
  await writeFile(packed, suffix === '.gz' ? gzipSync(plain) : zstdCompressSync(plain));
  await utimes(packed, atime, mtime);
  await unlink(path);
  return packed;
}

async function unpack(packed: string): Promise<string> {
  const { atime, mtime } = await stat(packed);
  const content = await readFile(packed);
  const path = packed.replace(/\.(zst|gz)$/, '');
  await writeFile(path, packed.endsWith('.gz') ? gunzipSync(content) : zstdDecompressSync(content));
  await utimes(path, atime, mtime);
  await unlink(packed);
  return path;
}

async function writeLog(path: string, lines: string[]): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${lines.join('\n')}\n`);
  // Whole seconds survive the Date round trip of utimes above.
  const time = new Date('2026-05-01T10:00:00Z');
  await utimes(path, time, time);
  return path;
}

function claudeLine(n: number): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess',
    cwd: '/home/user/demo',
    timestamp: `2026-05-01T09:00:0${n}Z`,
    requestId: `req-${n}`,
    message: { id: `msg-${n}`, role: 'assistant', model: 'claude-opus-4-7', usage: { input_tokens: n, output_tokens: 10 } },
  });
}

function codexMeta(): string {
  return JSON.stringify({ timestamp: '2026-05-01T09:00:00Z', type: 'session_meta', payload: { id: 'sess', cwd: '/home/user/demo' } });
}

function codexLine(n: number): string {
  return JSON.stringify({
    timestamp: `2026-05-01T09:00:0${n}Z`,
    type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n, cached_input_tokens: 0, output_tokens: 10 } } },
  });
}

const cases: { name: string; provider: Provider; path: string; lines: string[]; next: string }[] = [
  {
    name: 'claude',
    provider: claudeProvider,
    path: join('-home-user-demo', 'sess', 'subagents', 'agent-a1.jsonl'),
    lines: [claudeLine(1), claudeLine(2)],
    next: claudeLine(3),
  },
  {
    name: 'codex',
    provider: codexProvider,
    path: join('2026', '05', '01', 'rollout-1.jsonl'),
    lines: [codexMeta(), codexLine(1), codexLine(2)],
    next: codexLine(3),
  },
];

const inputs = (entries: { i: number }[]) => entries.map((e) => e.i);

for (const { name, provider, path, lines, next } of cases) {
  for (const suffix of ['.zst', '.gz'] as const) {
    describe(`${name} log packed as ${suffix}`, () => {
      const scan = (cache = 'cache') => provider.scan({ dataDir: data, cachePath: join(dir, cache) });

      it('keeps its usage from the cache and is not parsed again, packed or unpacked', async () => {
        const log = await writeLog(join(data, path), lines);
        const before = await scan();
        expect(inputs(before.entries)).toEqual([1, 2]);

        const packed = await pack(log, suffix);
        const after = await scan();
        expect(after.entries).toEqual(before.entries);
        expect(after.stats).toMatchObject({ files: 1, cachedFiles: 1, parsedLines: 0 });

        await unpack(packed);
        expect((await scan()).stats).toMatchObject({ files: 1, cachedFiles: 1, parsedLines: 0 });
      });

      it('is parsed like the plain one without a cache', async () => {
        const log = await writeLog(join(data, path), lines);
        const plain = await scan('plain');
        const packed = await pack(log, suffix);
        const cold = await scan('cold');
        expect(cold.entries).toEqual(plain.entries);
        expect(cold.sessionMeta).toEqual(plain.sessionMeta);
        expect(cold.stats.parsedLines).toBe(lines.length);

        // Its record then fits the unpacked file, so a resumed session is read from where it grew.
        const unpacked = await unpack(packed);
        expect((await scan('cold')).stats.parsedLines).toBe(0);
        await appendFile(unpacked, `${next}\n`);
        const resumed = await scan('cold');
        expect(inputs(resumed.entries)).toEqual([1, 2, 3]);
        expect(resumed.stats.parsedLines).toBe(1);
      });

      it('is parsed again when it grew between the last scan and the packing', async () => {
        const log = await writeLog(join(data, path), lines);
        await scan();
        await appendFile(log, `${next}\n`);
        await pack(log, suffix);
        expect(inputs((await scan()).entries)).toEqual([1, 2, 3]);
      });

      it('shows its transcript under the plain path', async () => {
        const log = await writeLog(join(data, path), lines);
        const read = (cache: string) => provider.readTranscript?.('sess', { dataDir: data, cachePath: join(dir, cache) });
        await scan();
        const plain = await read('cache');
        await pack(log, suffix);
        expect(plain?.streams.length).toBe(1);
        expect(await read('cache')).toEqual(plain);
        expect(await read('never-scanned')).toEqual(plain);
      });

      it('does not fail the scan and keeps its cached usage when it is corrupt', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const log = await writeLog(join(data, path), lines);
          await scan();
          const packed = await pack(log, suffix);
          await writeFile(packed, 'not a packed file');
          expect(inputs((await scan()).entries)).toEqual([1, 2]);
          await scan();
          expect(warn).toHaveBeenCalledTimes(1);
          expect((await scan('cold')).entries).toEqual([]);
        } finally {
          warn.mockRestore();
        }
      });
    });
  }
}

describe('packed log files', () => {
  it('lists a log once, plain when both files exist', async () => {
    const both = await writeLog(join(data, 'both.jsonl'), ['{}']);
    await writeFile(`${both}.zst`, '');
    await writeFile(`${both}.gz`, '');
    await writeFile(join(data, 'packed.jsonl.gz'), '');
    await writeFile(join(data, 'other.json.gz'), '');
    await writeFile(join(data, 'packed.jsonl.zst.tmp'), '');
    expect((await listJsonlFiles(data)).sort()).toEqual([both, join(data, 'packed.jsonl.gz')]);
  });

  it('joins lines across unpacked chunks and stops early without an error', async () => {
    const long = JSON.stringify({ blob: 'žluťoučký '.repeat(200_000) });
    const packed = await pack(await writeLog(join(data, 'long.jsonl'), ['{"a":1}', long, '{"b":2}']), '.zst');
    const lines: string[] = [];
    const reader = new JsonlLines(packed, 0);
    for await (const line of reader) lines.push(line);
    expect(lines).toEqual(['{"a":1}', long, '{"b":2}']);
    expect(reader.endOffset).toBe(Buffer.byteLength(lines.join('\n')) + 1);
    for await (const line of new JsonlLines(packed, 0)) {
      expect(line).toBe('{"a":1}');
      break;
    }
  });

  it('reports a truncated gzip file', async () => {
    const packed = await pack(await writeLog(join(data, 'cut.jsonl'), ['{"a":1}', '{"b":2}']), '.gz');
    await truncate(packed, (await stat(packed)).size - 10);
    const read = async () => {
      for await (const _ of new JsonlLines(packed, 0)) {
        // Only the error matters.
      }
    };
    await expect(read()).rejects.toThrow();
  });
});
