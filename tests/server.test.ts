import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const CLI = join(import.meta.dir, '..', 'server', 'cli.ts');

let dir: string;
let log: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tokens-gone-server-'));
  const project = join(dir, 'claude', 'projects', '-home-user-app');
  await mkdir(project, { recursive: true });
  log = join(project, 's1.jsonl');
  await writeFile(log, JSON.stringify({
    type: 'assistant',
    timestamp: '2026-04-15T10:00:00Z',
    sessionId: 's1',
    cwd: '/home/user/app',
    requestId: 'req-1',
    message: { id: 'msg-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 20 } },
  }));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The dashboard in its own process, so it reads and caches only under `dir`. */
function startDashboard() {
  const home = join(dir, 'home');
  return Bun.spawn([process.execPath, CLI, '--port', '0', '--no-open'], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      CLAUDE_CONFIG_DIR: join(dir, 'claude'),
      CODEX_HOME: join(home, 'none'),
      XDG_DATA_HOME: join(home, 'none'),
      PI_CODING_AGENT_DIR: join(home, 'none'),
      OMP_CODING_AGENT_DIR: join(home, 'none'),
    },
    stdout: 'pipe',
    stderr: 'ignore',
  });
}

async function readPort(stdout: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  const reader = stdout.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the dashboard printed no URL: ${text}`);
    text += decoder.decode(value, { stream: true });
    const port = /http:\/\/localhost:(\d+)\s/.exec(text)?.[1];
    if (port) return port;
  }
}

describe('dashboard server', () => {
  it('scans again after a failed scan', async () => {
    await chmod(log, 0o000);
    const dashboard = startDashboard();
    try {
      const base = `http://127.0.0.1:${await readPort(dashboard.stdout)}`;
      const refresh = () => fetch(`${base}/api/refresh`, { method: 'POST' });

      expect((await fetch(`${base}/api/data`)).status).toBe(500);
      expect((await refresh()).status).toBe(500);

      await chmod(log, 0o600);
      const refreshed = await refresh();
      expect(refreshed.status).toBe(200);
      expect(await refreshed.json()).toMatchObject({ ok: true, entries: 1 });
      expect((await fetch(`${base}/api/data`)).status).toBe(200);
    } finally {
      dashboard.kill();
      await dashboard.exited;
    }
  });
});
