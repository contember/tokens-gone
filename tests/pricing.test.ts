import { describe, expect, it } from 'bun:test';
import { costBreakdownForEntry, costForRequest, getPricing } from '../server/pricing';
import { costBreakdown, costForEntry } from '../src/pricing';

describe('pricing', () => {
  it('prices Astra across the full-request context boundary on server and client', () => {
    for (const model of ['gpt-6-astra', 'openai/gpt-6-astra']) {
      for (const cached of [250_000, 250_001]) {
        for (const fast of [false, true]) {
          const entry: Parameters<typeof costBreakdownForEntry>[0] = {
            m: model, i: 20_000, o: 10_000, cc: 2_000, cr: cached, f: fast ? 1 : 0,
          };
          const long = cached > 250_000;
          const mult = fast ? 2 : 1;
          const expected = {
            input: (long ? 0.4 : 0.2) * mult,
            output: (long ? 0.75 : 0.5) * mult,
            cacheWrite: (long ? 0.05 : 0.025) * mult,
            cacheRead: cached * (long ? 2 : 1) / 1_000_000 * mult,
          };
          const total = Object.values(expected).reduce((a, b) => a + b, 0);
          const server = costBreakdownForEntry(entry);
          const client = costBreakdown(entry);
          expect(server.input).toBeCloseTo(expected.input, 10);
          expect(server.output).toBeCloseTo(expected.output, 10);
          expect(server.cacheWrite).toBeCloseTo(expected.cacheWrite, 10);
          expect(server.cacheRead).toBeCloseTo(expected.cacheRead, 10);
          expect(client.input).toBeCloseTo(expected.input, 10);
          expect(client.output).toBeCloseTo(expected.output, 10);
          expect(client.cwrite).toBeCloseTo(expected.cacheWrite, 10);
          expect(client.cread).toBeCloseTo(expected.cacheRead, 10);
          expect(costForEntry(entry)).toBeCloseTo(total, 10);
          expect(costForRequest({ input: entry.i, output: entry.o, cacheWrite: entry.cc, cacheRead: entry.cr }, model, fast)).toBeCloseTo(total, 10);
        }
      }
    }
  });

  it('prices fable 5 / mythos 5 at $10/$50 per M with $1 cache reads', () => {
    for (const model of [
      'claude-fable-5',
      'claude-fable-5-20260601',
      'anthropic/claude-fable-5',
      'claude-mythos-5',
      'claude-mythos-preview',
    ]) {
      const p = getPricing(model);
      expect(p?.input).toBe(10 / 1_000_000);
      expect(p?.output).toBe(50 / 1_000_000);
      expect(p?.cacheWrite).toBe(12.5 / 1_000_000);
      expect(p?.cacheRead).toBe(1 / 1_000_000);
      expect(p?.fastMultiplier).toBeUndefined();
      expect(p?.tiered).toBeUndefined();
    }
  });

  it('prices fable 5.1 / mythos 5.1 cache reads at $0.25 per M', () => {
    for (const model of [
      'claude-fable-5.1',
      'claude-fable-5-1-20260901',
      'anthropic/claude-fable-5.1',
      'claude-mythos-5.1',
      'claude-mythos-5-1',
      'claude-fable-5-1[1m]',
    ]) {
      const p = getPricing(model);
      expect(p?.input).toBe(10 / 1_000_000);
      expect(p?.output).toBe(50 / 1_000_000);
      expect(p?.cacheWrite).toBe(12.5 / 1_000_000);
      expect(p?.cacheRead).toBe(0.25 / 1_000_000);
      expect(p?.fastMultiplier).toBeUndefined();
      expect(p?.tiered).toBeUndefined();
    }
  });

  it('opus 4.5+ uses cheap tier ($5/$25 per M)', () => {
    for (const model of [
      'claude-opus-4-5',
      'claude-opus-4-5-20251101',
      'claude-opus-4-6',
      'claude-opus-4-7',
      'claude-opus-4-7-20260416',
      'anthropic/claude-opus-4-7',
    ]) {
      const p = getPricing(model);
      expect(p?.input).toBe(5 / 1_000_000);
      expect(p?.output).toBe(25 / 1_000_000);
      expect(p?.cacheWrite).toBe(6.25 / 1_000_000);
      expect(p?.cacheRead).toBe(0.5 / 1_000_000);
    }
  });

  it('opus 4.8 / 5 stay at $5/$25 per M', () => {
    for (const model of ['claude-opus-4-8', 'claude-opus-5', 'anthropic/claude-opus-4.8']) {
      const p = getPricing(model);
      expect(p?.input).toBe(5 / 1_000_000);
      expect(p?.output).toBe(25 / 1_000_000);
      expect(p?.cacheRead).toBe(0.5 / 1_000_000);
    }
  });

  it('prices opus 5.5 at $4/$20 per M with $0.20 cache reads', () => {
    for (const model of [
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'anthropic/claude-opus-5.5',
    ]) {
      const p = getPricing(model);
      expect(p?.input).toBe(4 / 1_000_000);
      expect(p?.output).toBe(20 / 1_000_000);
      expect(p?.cacheWrite).toBe(5 / 1_000_000);
      expect(p?.cacheRead).toBe(0.2 / 1_000_000);
    }
  });

  // Rows of platform.claude.com/docs/en/about-claude/pricing, in its column order.
  const CLAUDE_PRICE_LIST = [
    ['claude-fable-5-2', 8, 10, 16, 0.2, 40],
    ['claude-mythos-5-2', 8, 10, 16, 0.2, 40],
    ['claude-fable-5-1', 10, 12.5, 20, 0.25, 50],
    ['claude-mythos-5-1', 10, 12.5, 20, 0.25, 50],
    ['claude-fable-5', 10, 12.5, 20, 1, 50],
    ['claude-mythos-5', 10, 12.5, 20, 1, 50],
    ['claude-opus-5-6', 4, 5, 8, 0.2, 20],
    ['claude-opus-5-5', 4, 5, 8, 0.2, 20],
    ['claude-opus-5', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-8', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-7', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-6', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-5', 5, 6.25, 10, 0.5, 25],
    ['claude-opus-4-1', 15, 18.75, 30, 1.5, 75],
    ['claude-opus-4', 15, 18.75, 30, 1.5, 75],
    ['claude-sonnet-5-6', 2, 2.5, 4, 0.1, 10],
    ['claude-sonnet-5-5', 2, 2.5, 4, 0.1, 10],
    ['claude-sonnet-5', 2, 2.5, 4, 0.2, 10],
    ['claude-sonnet-4-6', 3, 3.75, 6, 0.3, 15],
    ['claude-sonnet-4-5', 3, 3.75, 6, 0.3, 15],
    ['claude-sonnet-4', 3, 3.75, 6, 0.3, 15],
    ['claude-haiku-5-5', 0.1, 0.125, 0.2, 0.01, 0.5],
    ['claude-haiku-4-5', 1, 1.25, 2, 0.1, 5],
  ] as const;

  it.each(CLAUDE_PRICE_LIST)('matches the price list for %s on server and client', (m, input, write5m, write1h, read, output) => {
    // 50k tokens of each type stay below every long-context threshold when priced one at a time.
    const n = 50_000;
    const none = { m, i: 0, o: 0, cc: 0, cr: 0, f: 0 } as const;
    for (const [entry, rate] of [
      [{ ...none, i: n }, input],
      [{ ...none, cc: n }, write5m],
      [{ ...none, cc: n, cc1h: n }, write1h],
      [{ ...none, cr: n }, read],
      [{ ...none, o: n }, output],
    ] as const) {
      const expected = (n * rate) / 1_000_000;
      const server = costBreakdownForEntry(entry);
      expect(server.input + server.output + server.cacheWrite + server.cacheRead).toBeCloseTo(expected, 10);
      expect(costForEntry(entry)).toBeCloseTo(expected, 10);
    }
  });

  it('prices the 1-hour part of the cache writes apart from the 5-minute part', () => {
    const entry = { m: 'claude-opus-5-6', i: 0, o: 0, cc: 100_000, cc1h: 60_000, cr: 0, f: 0 } as const;
    // 40k at $5 + 60k at $8.
    expect(costBreakdownForEntry(entry).cacheWrite).toBeCloseTo(0.68, 10);
    expect(costBreakdown(entry).cwrite).toBeCloseTo(0.68, 10);
    expect(costForRequest({ input: 0, output: 0, cacheWrite: 100_000, cacheWrite1h: 60_000, cacheRead: 0 }, entry.m))
      .toBeCloseTo(0.68, 10);
    expect(costBreakdownForEntry({ ...entry, f: 1 }).cacheWrite).toBeCloseTo(1.36, 10);
  });

  it('applies the 200k tier once to cache writes of both lifetimes', () => {
    // 300k writes, a third above the tier: 5-minute $3.75/$7.50, 1-hour $6/$12.
    const entry = { m: 'claude-sonnet-4-5', i: 0, o: 0, cc: 300_000, cc1h: 100_000, cr: 0, f: 0 } as const;
    expect(costBreakdownForEntry({ ...entry, cc1h: 0 }).cacheWrite).toBeCloseTo(1.5, 10);
    expect(costBreakdownForEntry(entry).cacheWrite).toBeCloseTo(1.8, 10);
    expect(costBreakdown(entry).cwrite).toBeCloseTo(1.8, 10);
  });

  it('prices a whole haiku 5.5 request higher once its prompt exceeds 100k tokens', () => {
    const at = { m: 'claude-haiku-5-5', i: 10_000, o: 1_000, cc: 20_000, cc1h: 20_000, cr: 70_000, f: 0 } as const;
    const over = { ...at, cr: 70_001 };
    expect(costForEntry(at)).toBeCloseTo(0.0062, 10);
    expect(costForEntry(over)).toBeCloseTo(0.03100005, 10);
    for (const e of [at, over]) {
      const server = costBreakdownForEntry(e);
      expect(server.input + server.output + server.cacheWrite + server.cacheRead).toBeCloseTo(costForEntry(e), 12);
    }
  });

  it('prices sonnet 5 at $2/$10 per M', () => {
    for (const model of ['claude-sonnet-5', 'anthropic/claude-sonnet-5']) {
      const p = getPricing(model);
      expect(p?.input).toBe(2 / 1_000_000);
      expect(p?.output).toBe(10 / 1_000_000);
      expect(p?.cacheWrite).toBe(2.5 / 1_000_000);
      expect(p?.cacheRead).toBe(0.2 / 1_000_000);
      expect(p?.tiered).toBeUndefined();
    }
  });

  it('opus 4/4.1 stays on legacy expensive tier ($15/$75 per M)', () => {
    for (const model of [
      'claude-opus-4-1',
      'claude-opus-4-1-20250805',
      'claude-opus-4-20250514',
      'claude-3-opus-20240229',
    ]) {
      const p = getPricing(model);
      expect(p?.input).toBe(15 / 1_000_000);
      expect(p?.output).toBe(75 / 1_000_000);
    }
  });

  it('sonnet 4.5 has tiered 1M-context pricing; sonnet 4.6 does not', () => {
    expect(getPricing('claude-sonnet-4-5')?.tiered).toBeDefined();
    expect(getPricing('claude-sonnet-4-5-20250929')?.tiered).toBeDefined();
    expect(getPricing('claude-sonnet-4-6')?.tiered).toBeUndefined();
  });

  it('haiku', () => {
    const p = getPricing('claude-haiku-4-5-20251001');
    expect(p?.input).toBe(1 / 1_000_000);
    expect(p?.output).toBe(5 / 1_000_000);
  });

  it('bare aliases resolve to current generation', () => {
    // "sonnet" alias → tiered (covers Sonnet 4.5 era usage)
    expect(getPricing('sonnet')).toBeDefined();
    // unknown opus version → assumed current
    expect(getPricing('opus')?.input).toBe(15 / 1_000_000); // bare "opus" matches legacy
  });

  it('returns null for unknown providers', () => {
    expect(getPricing('llama-3-70b')).toBeNull();
    expect(getPricing('gemini-2-flash')).toBeNull();
    expect(getPricing('')).toBeNull();
  });

  it('prices base gpt-5 / gpt-5.1 / gpt-5.1-codex at $1.25 / $10', () => {
    for (const model of ['gpt-5', 'gpt-5.1', 'gpt-5.1-codex', 'gpt-5-codex']) {
      const p = getPricing(model);
      expect(p?.input).toBe(1.25 / 1_000_000);
      expect(p?.output).toBe(10 / 1_000_000);
      expect(p?.cacheRead).toBe(0.125 / 1_000_000);
    }
  });

  it('prices gpt-5.2-codex above base ($1.75 / $14)', () => {
    const p = getPricing('gpt-5.2-codex');
    expect(p?.input).toBe(1.75 / 1_000_000);
    expect(p?.output).toBe(14 / 1_000_000);
    expect(p?.cacheRead).toBe(0.175 / 1_000_000);
  });

  it('prices gpt-5.4 family ($2.50 / $15 base, mini and nano variants)', () => {
    expect(getPricing('gpt-5.4')?.input).toBe(2.5 / 1_000_000);
    expect(getPricing('gpt-5.4')?.output).toBe(15 / 1_000_000);
    expect(getPricing('gpt-5.4-mini')?.input).toBe(0.75 / 1_000_000);
    expect(getPricing('gpt-5.4-nano')?.input).toBe(0.2 / 1_000_000);
  });

  it('prices gpt-5.5 and gpt-5.5-pro separately', () => {
    expect(getPricing('gpt-5.5')?.input).toBe(5 / 1_000_000);
    expect(getPricing('gpt-5.5')?.output).toBe(30 / 1_000_000);
    // -pro must not fall through to plain 5.5
    expect(getPricing('gpt-5.5-pro')?.input).toBe(30 / 1_000_000);
    expect(getPricing('gpt-5.5-pro')?.output).toBe(180 / 1_000_000);
  });

  it('prices the gpt-5.6 and gpt-6 families including cache writes and reads', () => {
    for (const [model, input, output, cacheWrite, cacheRead] of [
      ['gpt-5.6-sol', 4, 20, 5, 0.4],
      ['gpt-5.6-terra', 2, 12, 2.5, 0.2],
      ['gpt-5.6-luna', 0.2, 1.2, 0.25, 0.02],
      ['gpt-6-sol', 2, 10, 2.5, 0.2],
      ['gpt-6-luna', 0.1, 0.5, 0.125, 0.01],
    ] as const) {
      const p = getPricing(model);
      expect(p?.input).toBe(input / 1_000_000);
      expect(p?.output).toBe(output / 1_000_000);
      expect(p?.cacheWrite).toBe(cacheWrite / 1_000_000);
      expect(p?.cacheRead).toBe(cacheRead / 1_000_000);
      expect(p?.fastMultiplier).toBe(2);
    }

    expect(getPricing('openai/gpt-5.6-sol-20260626')?.input).toBe(4 / 1_000_000);
    expect(getPricing('openai/gpt-6-sol-pro')?.input).toBe(2 / 1_000_000);
  });

  it('prices gpt-5.3-codex and gpt-5.4-pro on their own rates', () => {
    expect(getPricing('gpt-5.3-codex')?.input).toBe(1.75 / 1_000_000);
    expect(getPricing('gpt-5.3-codex')?.output).toBe(14 / 1_000_000);
    expect(getPricing('gpt-5.4-pro')?.input).toBe(30 / 1_000_000);
    expect(getPricing('gpt-5.4-pro')?.output).toBe(180 / 1_000_000);
  });

  it('bills gpt-5.4+ requests above 272k input tokens at the long-context rate', () => {
    for (const [model, shortInput, longInput] of [
      ['gpt-5.4', 2.5, 5],
      ['gpt-5.5', 5, 10],
      ['gpt-5.6-sol', 4, 8],
      ['gpt-6-luna', 0.1, 0.2],
    ] as const) {
      const short = costForRequest({ input: 272_000, output: 0, cacheWrite: 0, cacheRead: 0 }, model);
      const long = costForRequest({ input: 272_001, output: 0, cacheWrite: 0, cacheRead: 0 }, model);
      expect(short).toBeCloseTo(272_000 * shortInput / 1_000_000, 10);
      expect(long).toBeCloseTo(272_001 * longInput / 1_000_000, 10);
    }
  });

  it('gpt-5 models have no fast multiplier or tiered pricing', () => {
    for (const model of ['gpt-5', 'gpt-5.5', 'gpt-5.2-codex']) {
      const p = getPricing(model);
      expect(p?.fastMultiplier).toBeUndefined();
      expect(p?.tiered).toBeUndefined();
    }
  });

  it('reproduces ccusage cost for opus-4-7 daily figure', () => {
    // From ccusage daily --json on 2026-05-10 (verified independently):
    // opus-4-7: in=26582, out=1338164, c.w=7972135, c.r=403044843 → $284.94
    const cost = costForRequest(
      { input: 26582, output: 1338164, cacheWrite: 7972135, cacheRead: 403044843 },
      'claude-opus-4-7',
    );
    expect(cost).toBeCloseTo(284.94, 1);
  });

  it('applies tiered pricing above 200k for sonnet-4-5', () => {
    const cost = costForRequest(
      { input: 300_000, output: 0, cacheWrite: 0, cacheRead: 0 },
      'claude-sonnet-4-5',
    );
    const expected = 200_000 * (3 / 1_000_000) + 100_000 * (6 / 1_000_000);
    expect(cost).toBeCloseTo(expected, 10);
  });

  it('does not apply tiered pricing for sonnet-4-6 or opus', () => {
    const opus = costForRequest(
      { input: 300_000, output: 0, cacheWrite: 0, cacheRead: 0 },
      'claude-opus-4-7',
    );
    expect(opus).toBeCloseTo(300_000 * (5 / 1_000_000), 10);

    const sonnet = costForRequest(
      { input: 300_000, output: 0, cacheWrite: 0, cacheRead: 0 },
      'claude-sonnet-4-6',
    );
    expect(sonnet).toBeCloseTo(300_000 * (3 / 1_000_000), 10);
  });

  it('applies 6x fast multiplier on opus 4.6 and 2x on opus 4.8+', () => {
    for (const [model, multiplier] of [
      ['claude-opus-4-6', 6],
      ['claude-opus-4-8', 2],
      ['claude-opus-5', 2],
      ['claude-opus-5-5', 2],
      ['claude-opus-5-6', 2],
      ['claude-fable-5-2', 2],
    ] as const) {
      const base = costForRequest(
        { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 },
        model,
        false,
      );
      const fast = costForRequest(
        { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 },
        model,
        true,
      );
      expect(fast).toBeCloseTo(base * multiplier, 10);
    }
  });

  it('does not apply fast multiplier on sonnet or haiku', () => {
    for (const model of ['claude-sonnet-4-6', 'claude-haiku-4-5']) {
      const base = costForRequest(
        { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 },
        model,
        false,
      );
      const fast = costForRequest(
        { input: 1000, output: 0, cacheWrite: 0, cacheRead: 0 },
        model,
        true,
      );
      expect(fast).toBeCloseTo(base, 10);
    }
  });

  it('client and server agree on cost calculation', () => {
    const tokens = { input: 12345, output: 6789, cacheWrite: 50000, cacheRead: 200000 };
    for (const model of [
      'claude-fable-5',
      'claude-fable-5.1',
      'claude-mythos-5',
      'claude-opus-5-5',
      'claude-opus-5-5[1m]',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-opus-4-1',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5-20250929',
      'claude-haiku-4-5',
      'gpt-5',
      'gpt-5.1-codex',
      'gpt-5.2-codex',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.3-codex',
      'gpt-5.4-pro',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-6-sol',
      'gpt-6.1-sol',
      'gpt-6-luna',
    ]) {
      const server = costForRequest(tokens, model, false);
      const client = costForEntry({
        m: model,
        i: tokens.input,
        o: tokens.output,
        cc: tokens.cacheWrite,
        cr: tokens.cacheRead,
        f: 0,
      });
      expect(client).toBeCloseTo(server, 12);
    }
  });

  it('prices GPT-6.1 Sol at standard, long-context and fast rates', () => {
    for (const model of ['gpt-6.1-sol', 'openai/gpt-6.1-sol']) {
      expect(getPricing(model)?.cacheRead).toBe(0.1 / 1_000_000);
      const short = { input: 100_000, output: 10_000, cacheWrite: 20_000, cacheRead: 152_000 };
      const long = { ...short, cacheRead: 152_001 };
      expect(costForRequest(short, model)).toBeCloseTo(0.3652, 10);
      expect(costForRequest(long, model)).toBeCloseTo(0.6804002, 10);
      expect(costForRequest(long, model, true)).toBeCloseTo(1.3608004, 10);
      expect(costForEntry({
        m: model,
        i: long.input,
        o: long.output,
        cc: long.cacheWrite,
        cr: long.cacheRead,
        f: 1,
      })).toBeCloseTo(1.3608004, 10);
    }
  });

  it('uses explicit provider cost components when present', () => {
    const cost = costForEntry({
      m: 'provider/model-without-static-pricing',
      i: 1000,
      o: 1000,
      cc: 1000,
      cr: 1000,
      f: 0,
      ci: 0.01,
      co: 0.02,
      cwc: 0.003,
      crc: 0.004,
    });
    expect(cost).toBeCloseTo(0.037, 12);
  });

  it('server and client agree on the per-type cost split', () => {
    // The server rolls up entries using its own breakdown; the client
    // reprices raw per-request entries with its copy. They must not drift.
    for (const model of ['claude-fable-5', 'claude-fable-5.1', 'claude-opus-4-7', 'claude-opus-5-5', 'claude-sonnet-4-5', 'gpt-5.6-sol', 'gpt-6-sol']) {
      for (const f of [0, 1] as const) {
        // Input above 200k exercises the tier on sonnet 4.5.
        const e = { m: model, i: 250_000, o: 3_000, cc: 40_000, cr: 900_000, f };
        const server = costBreakdownForEntry(e);
        const client = costBreakdown(e);
        expect(client.input).toBeCloseTo(server.input, 12);
        expect(client.output).toBeCloseTo(server.output, 12);
        expect(client.cwrite).toBeCloseTo(server.cacheWrite, 12);
        expect(client.cread).toBeCloseTo(server.cacheRead, 12);
      }
    }
  });
});
