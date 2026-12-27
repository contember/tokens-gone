import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import index from '../index.html';
import type { ApiData } from '../src/types';

/** What the fake API answers next; each test sets its own. */
let dataAnswer: () => Response;
let refreshAnswer: () => Response;

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  development: false,
  routes: {
    '/': index,
    '/api/data': () => dataAnswer(),
    '/api/refresh': { POST: () => refreshAnswer() },
    '/api/requests': () => Response.json({ entries: [], total: 0 }),
  },
});

afterAll(async () => {
  Bun.WebView.closeAll();
  await server.stop(true);
});

beforeEach(() => {
  dataAnswer = () => usage(1);
  refreshAnswer = () => Response.json({ ok: true });
});

const failure = () => Response.json({ error: 'Error: scan failed' }, { status: 500 });

function usage(requests: number): Response {
  const data: ApiData = {
    entries: [],
    requests,
    sessionMeta: {},
    stats: { files: 1, cachedFiles: 0, parsedLines: 1, tookMs: 1 },
    providers: [],
    promptActivity: [],
    generatedAt: Date.now(),
  };
  return Response.json(data);
}

/** `url: false`: never attach to a Chrome the developer has running. */
async function openDashboard(): Promise<Bun.WebView> {
  const view = new Bun.WebView({ backend: { type: 'chrome', url: false } });
  await view.navigate(server.url.href);
  return view;
}

/** Resolves with the page text once it contains `text`, or after 3 s without it. */
async function pageText(view: Bun.WebView, text: string): Promise<string> {
  const deadline = Date.now() + 3000;
  while (true) {
    const body = await view.evaluate<string>('document.body.innerText');
    if (body.includes(text) || Date.now() > deadline) return body;
    await Bun.sleep(20);
  }
}

function clickButton(view: Bun.WebView, label: string): Promise<void> {
  return view.evaluate(
    `[...document.querySelectorAll('button')].find((b) => b.textContent === '${label}').click()`,
  );
}

describe('dashboard page', () => {
  it('shows a failed first load and retries it', async () => {
    dataAnswer = failure;
    await using view = await openDashboard();
    expect(await pageText(view, 'scan failed')).toContain('scan failed');

    dataAnswer = () => usage(1);
    await clickButton(view, 'Retry');
    const recovered = await pageText(view, '1 entries');
    expect(recovered).toContain('1 entries');
    expect(recovered).not.toContain('scan failed');
  }, 20_000);

  // A failed scan answers 500 to the refresh while `/api/data` still serves the
  // previous scan, so both answers have to be checked.
  for (const failing of ['/api/refresh', '/api/data']) {
    it(`keeps the last data when ${failing} fails on a refresh`, async () => {
      await using view = await openDashboard();
      expect(await pageText(view, '1 entries')).toContain('1 entries');

      if (failing === '/api/data') dataAnswer = failure;
      else refreshAnswer = failure;
      await clickButton(view, 'Refresh');
      const failed = await pageText(view, 'scan failed');
      expect(failed).toContain('scan failed');
      expect(failed).toContain('1 entries');

      refreshAnswer = () => Response.json({ ok: true });
      dataAnswer = () => usage(2);
      await clickButton(view, 'Retry');
      const recovered = await pageText(view, '2 entries');
      expect(recovered).toContain('2 entries');
      expect(recovered).not.toContain('scan failed');
    }, 20_000);
  }
});
