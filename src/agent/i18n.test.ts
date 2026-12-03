/**
 * @file agent/i18n.test.ts
 * Unit tests for localised dates and system-sent messages.
 */

import { localDate, MSG } from './i18n';

describe('localDate', () => {
  it('formats a date-time in English, Spanish and Chinese', () => {
    expect(localDate('2026-11-23T10:30:00', 'en')).toBe('Monday, November 23 at 10:30 AM');
    expect(localDate('2026-11-23T10:30:00', 'zh')).toContain('11月23日');
    expect(localDate('2026-11-23T10:30:00', 'es')).toContain('noviembre');
  });

  it('formats a bare date without a time and passes bad input through', () => {
    expect(localDate('2026-11-23', 'en')).toBe('Monday, November 23');
    expect(localDate('not a date')).toBe('not a date');
    expect(localDate('')).toBe('');
  });
});

describe('MSG', () => {
  it('builds reminders with relative wording per language', () => {
    const args = { days: 1, dateTime: '2026-11-23T10:30:00', site: 'NYU Langone Medical Center' };
    expect(MSG.reminder('en', args)).toContain('**tomorrow**');
    expect(MSG.reminder('zh', args)).toContain('**明天**');
    expect(MSG.reminder('es', args)).toContain('**mañana**');
  });

  it('keeps amounts and confirmation codes intact in every language', () => {
    for (const lang of ['en', 'es', 'zh'] as const) {
      const text = MSG.travelApproved(lang, { name: 'Harry', summary: 'Flight', amount: 400, codes: 'TRV-1', visit: 'x' });
      expect(text).toContain('$400');
      expect(text).toContain('TRV-1');
      expect(MSG.claimApproved(lang, { id: 'RMB-1', amount: 24 })).toContain('$24.00');
    }
  });

  it('includes a coordinator note only when one is given', () => {
    expect(MSG.resolved('zh', '已为您改期')).toContain('已为您改期');
    expect(MSG.resolved('en')).not.toContain('"');
  });
});
