/**
 * @file data/seed.test.ts
 * Unit tests for the relative-date demo store (today pinned to 2026-11-19).
 */

import { PARTICIPANTS, resetStore, addDays, activeVisit, travelBookings, rescheduleCount } from './seed';

describe('seed store', () => {
  it('generates visit dates relative to today', () => {
    const v = PARTICIPANTS['P-1042'].upcomingVisits[0];
    expect(v.scheduledDateTime).toBe('2026-11-20T09:00:00');
    expect(v.window).toEqual({ targetDate: '2026-11-20', earliestDate: '2026-11-17', latestDate: '2026-11-24' });
  });

  it('resetStore restores data in place, keeping object identity for live sessions', () => {
    const maria = PARTICIPANTS['P-1042'];
    maria.upcomingVisits[0].status = 'rescheduled';
    travelBookings.push({} as never);
    rescheduleCount['P-1042:V-1042-04'] = 2;
    resetStore();
    expect(PARTICIPANTS['P-1042']).toBe(maria);
    expect(maria.upcomingVisits[0].status).toBe('scheduled');
    expect(travelBookings).toHaveLength(0);
    expect(rescheduleCount).toEqual({ 'P-1087:V-1087-03': 1 });
  });

  it('activeVisit prefers a missed visit whose window is still open', () => {
    const linda = PARTICIPANTS['P-1103'];
    expect(activeVisit(linda)?.visitId).toBe('V-1103-03');
    linda.upcomingVisits[0].status = 'missed';
    expect(activeVisit(linda)?.visitId).toBe('V-1103-02');
    resetStore();
  });

  it('addDays crosses month boundaries', () => {
    expect(addDays('2026-11-29', 3)).toBe('2026-12-02');
  });
});
