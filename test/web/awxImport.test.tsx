// AFS-46: the AWX import's words: a schedule as the server will run it (made off), or why it is
// not imported.
import { describe, expect, it } from 'vitest';
import { scheduleWords } from '../../src/web/awxImport';

describe('AWX import words', () => {
  it('says a schedule as the server runs it, or why not', () => {
    const base = { name: 'Nightly', enabledInAwx: true };
    expect(scheduleWords({ ...base, cron: '0 2 * * *', timezone: 'Europe/Berlin' })).toBe(
      'every day at 02:00, Europe/Berlin',
    );
    expect(scheduleWords({ ...base, cron: '0 2 * * 6', timezone: 'Europe/Berlin' })).toBe(
      'every Saturday at 02:00, Europe/Berlin',
    );
    expect(scheduleWords({ ...base, cron: '*/15 * * * *', timezone: 'UTC' })).toBe(
      '*/15 * * * *, UTC',
    );
    expect(scheduleWords({ ...base, onceAt: '2026-12-05T23:00:00', timezone: 'UTC' })).toBe(
      'once, at 2026-12-05 23:00:00, UTC',
    );
    expect(scheduleWords({ ...base, unsupported: 'cron cannot say BYSETPOS' })).toBe(
      'cron cannot say BYSETPOS',
    );
  });
});
