import { afterEach, describe, expect, it } from 'bun:test';
import { dayKey, hourBucket, weekBucket } from '../src/aggregate';

const originalTz = process.env.TZ;

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

/**
 * The buckets are cached, so the order matters: each case asks for an instant
 * next to a local midnight first, then for one deep inside the neighbouring day.
 * Winter and summer are both covered, so whichever half of the year the tests
 * run in, one of them is the other half. Every zone uses its own dates.
 */
describe('local buckets across DST', () => {
  // [instant, local day, Monday of its week as local midnight]
  const PRAGUE: Record<string, [string, string, string][]> = {
    'summer time': [
      ['2025-07-13T22:30:00Z', '2025-07-14', '2025-07-13T22:00:00Z'], // Mon 00:30
      ['2025-07-13T10:00:00Z', '2025-07-13', '2025-07-06T22:00:00Z'], // Sun 12:00
      ['2025-07-13T21:59:59Z', '2025-07-13', '2025-07-06T22:00:00Z'], // Sun 23:59:59
      ['2025-07-14T10:00:00Z', '2025-07-14', '2025-07-13T22:00:00Z'], // Mon 12:00
    ],
    'winter time': [
      ['2025-01-12T22:30:00Z', '2025-01-12', '2025-01-05T23:00:00Z'], // Sun 23:30
      ['2025-01-13T10:00:00Z', '2025-01-13', '2025-01-12T23:00:00Z'], // Mon 11:00
      ['2025-01-12T23:00:00Z', '2025-01-13', '2025-01-12T23:00:00Z'], // Mon 00:00
      ['2025-01-12T10:00:00Z', '2025-01-12', '2025-01-05T23:00:00Z'], // Sun 11:00
    ],
    'the switch to summer time': [
      ['2025-03-30T22:30:00Z', '2025-03-31', '2025-03-30T22:00:00Z'], // Mon 00:30, summer
      ['2025-03-29T23:30:00Z', '2025-03-30', '2025-03-23T23:00:00Z'], // Sun 00:30, winter
      ['2025-03-30T10:00:00Z', '2025-03-30', '2025-03-23T23:00:00Z'], // Sun 12:00, summer
      ['2025-03-29T22:30:00Z', '2025-03-29', '2025-03-23T23:00:00Z'], // Sat 23:30, winter
    ],
    'the switch to winter time': [
      ['2025-10-26T22:30:00Z', '2025-10-26', '2025-10-19T22:00:00Z'], // Sun 23:30, winter
      ['2025-10-25T22:30:00Z', '2025-10-26', '2025-10-19T22:00:00Z'], // Sun 00:30, summer
      ['2025-10-26T23:00:00Z', '2025-10-27', '2025-10-26T23:00:00Z'], // Mon 00:00, winter
      ['2025-10-25T21:30:00Z', '2025-10-25', '2025-10-19T22:00:00Z'], // Sat 23:30, summer
    ],
  };

  for (const [season, cases] of Object.entries(PRAGUE)) {
    it(`dayKey and weekBucket give the entry's own local day and week: ${season}`, () => {
      process.env.TZ = 'Europe/Prague';
      for (const [instant, day, week] of cases) {
        const t = Date.parse(instant);
        expect([instant, dayKey(t)]).toEqual([instant, day]);
        expect([instant, new Date(weekBucket(t)).toISOString()]).toEqual([instant, week.replace('Z', '.000Z')]);
      }
    });
  }

  it('hourBucket gives the local hour where DST shifts by half an hour', () => {
    process.env.TZ = 'Australia/Lord_Howe'; // +10:30, +11:00 in summer (January)
    const start = (instant: string) => new Date(hourBucket(Date.parse(instant))).toISOString();
    expect(start('2024-07-10T05:10:00Z')).toBe('2024-07-10T04:30:00.000Z');
    expect(start('2024-07-10T05:40:00Z')).toBe('2024-07-10T05:30:00.000Z');
    expect(start('2024-01-10T05:10:00Z')).toBe('2024-01-10T05:00:00.000Z');
    expect(start('2024-01-10T05:40:00Z')).toBe('2024-01-10T05:00:00.000Z');
    expect(start('2024-01-10T04:40:00Z')).toBe('2024-01-10T04:00:00.000Z');
  });
});
