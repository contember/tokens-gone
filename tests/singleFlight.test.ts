import { describe, expect, it } from 'bun:test';
import { singleFlight } from '../server/singleFlight';

describe('singleFlight', () => {
  it('shares one run between calls made while it is in progress', async () => {
    let runs = 0;
    const gate = Promise.withResolvers<void>();
    const call = singleFlight(() => {
      runs++;
      return gate.promise;
    });
    const both = Promise.all([call(), call()]);
    expect(runs).toBe(1);
    gate.resolve();
    await both;
    await call();
    expect(runs).toBe(2);
  });

  it('fails every call sharing a failed run, then runs again', async () => {
    let runs = 0;
    const call = singleFlight(async () => {
      if (++runs === 1) throw new Error('unreadable log');
    });
    const results = await Promise.allSettled([call(), call()]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(runs).toBe(1);
    await call();
    expect(runs).toBe(2);
  });
});
