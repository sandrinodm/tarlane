import { describe, expect, it } from 'vite-plus/test';

import { dailyDownloadsSql, parseDownloadPeriod, zeroFillDailyDownloads } from './downloads.ts';

describe('parseDownloadPeriod', () => {
  const now = new Date('2026-10-04T12:00:00Z');

  it('parses named periods ending yesterday', () => {
    expect(parseDownloadPeriod('last-day', now)).toEqual({
      start: '2026-10-03',
      end: '2026-10-03',
    });
    expect(parseDownloadPeriod('last-week', now)).toEqual({
      start: '2026-09-27',
      end: '2026-10-03',
    });
  });

  it('parses explicit days and ranges and rejects bad input', () => {
    expect(parseDownloadPeriod('2026-01-02', now)).toEqual({
      start: '2026-01-02',
      end: '2026-01-02',
    });
    expect(parseDownloadPeriod('2026-01-01:2026-01-31', now)).toEqual({
      start: '2026-01-01',
      end: '2026-01-31',
    });
    expect(parseDownloadPeriod('2026-02-30', now)).toBeNull();
    expect(parseDownloadPeriod('2026-02-01:2026-01-01', now)).toBeNull();
    expect(parseDownloadPeriod('2020-01-01:2026-01-01', now)).toBeNull();
    expect(parseDownloadPeriod('yesterday', now)).toBeNull();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])(
    'rejects the inherited property name %s as a period',
    (value) => {
      expect(parseDownloadPeriod(value, now)).toBeNull();
    },
  );

  it('accepts exactly one or two date components', () => {
    expect(parseDownloadPeriod('2026-01-01:2026-01-02:bad', now)).toBeNull();
    expect(parseDownloadPeriod('2026-01-01:2026-01-02:2026-01-03', now)).toBeNull();
    expect(parseDownloadPeriod('2026-01-01:', now)).toBeNull();
    expect(parseDownloadPeriod('2026-01-01:2026-01-02', now)).toEqual({
      start: '2026-01-01',
      end: '2026-01-02',
    });
  });

  it('rejects 9999-12-31 so the exclusive upper bound stays a 4-digit ISO year', () => {
    expect(parseDownloadPeriod('9999-12-31', now)).toBeNull();
    expect(parseDownloadPeriod('9999-12-30:9999-12-31', now)).toBeNull();
    expect(parseDownloadPeriod('9999-12-30', now)).toEqual({
      start: '9999-12-30',
      end: '9999-12-30',
    });
  });
});

describe('zeroFillDailyDownloads', () => {
  it('terminates on year-9999 boundaries and caps oversized ranges', () => {
    expect(zeroFillDailyDownloads({ start: '9999-12-31', end: '9999-12-31' }, [])).toEqual([
      { day: '9999-12-31', downloads: 0 },
    ]);
    expect(
      zeroFillDailyDownloads({ start: '9999-12-30', end: '9999-12-31' }, [
        { day: '9999-12-31 00:00:00', downloads: 4 },
      ]),
    ).toEqual([
      { day: '9999-12-30', downloads: 0 },
      { day: '9999-12-31', downloads: 4 },
    ]);
    expect(zeroFillDailyDownloads({ start: '2000-01-01', end: '9999-12-31' }, [])).toHaveLength(
      549,
    );
    expect(zeroFillDailyDownloads({ start: '2026-01-02', end: '2026-01-01' }, [])).toEqual([]);
    expect(zeroFillDailyDownloads({ start: 'not-a-day', end: '2026-01-01' }, [])).toEqual([]);
  });
});

describe('dailyDownloadsSql', () => {
  it('sanitizes the dataset and quotes valid package names', () => {
    const period = { start: '2026-01-01', end: '2026-01-01' };
    expect(dailyDownloadsSql('weird;drop', '@scope/pkg.name_1~x-y', period)).toContain(
      'FROM weirddrop',
    );
    expect(dailyDownloadsSql('d', '@scope/pkg.name_1~x-y', period)).toContain(
      "index1 = '@scope/pkg.name_1~x-y'",
    );
  });

  it('rejects names outside the allow-list instead of escaping them', () => {
    const period = { start: '2026-01-01', end: '2026-01-01' };

    for (const name of [
      "it's",
      String.raw`x\' OR 1=1 --`,
      String.raw`x\'`,
      'a b',
      'a;b',
      'a"b',
      'Upper',
      'a\nb',
      '',
      'a'.repeat(215),
      '/* */',
    ]) {
      expect(() => dailyDownloadsSql('d', name, period)).toThrow(RangeError);
    }
  });

  it('rejects out-of-range year-9999 end dates in dailyDownloadsSql', () => {
    expect(() =>
      dailyDownloadsSql('d', 'left-pad', { start: '9999-12-31', end: '9999-12-31' }),
    ).toThrow(RangeError);
    expect(() =>
      dailyDownloadsSql('d', 'left-pad', { start: '9999-12-30', end: '9999-12-31' }),
    ).toThrow(RangeError);
    expect(
      dailyDownloadsSql('d', 'left-pad', { start: '9999-12-30', end: '9999-12-30' }),
    ).toContain("toDateTime('9999-12-31 00:00:00')");
  });
});
